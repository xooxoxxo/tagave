import type { FastifyRequest } from 'fastify';
import type postgres from 'postgres';
import {
  AUTOTAGGER_MODULE_ID, AUTOTAGGER_TABLES, albumPopulation, autotaggerConfig, autotaggerEnabled, checkBudget,
  deciderRunSingletonKey, loadEvidence, loadEvidenceMany, meanCallCost, monthSpendByCurrency, populationAlbumIds, priceFor,
  deciderRunJobWaiting, staleDeciderRunJobs, runSpendByCurrency, sendDeciderRun, typesafeKeyHint,
  type AutotaggerConfig, type LoadedEvidence,
  bandTable, type SpotCheckRow, type DeciderModelRow,
} from '@tagave/db';
import {
  LOCAL_DECIDER_ID, NotSendableError, bandGate, hashOf, requestForAlbum, requestOptions,
  type AlbumEvidence, type AlbumRequest, type CandidateEvidence, type BandId as CoreBandId,
} from '@tagave/core';
import {
  AUTOTAGGER_DECIDER_ID, DEFAULT_AUTOTAGGER_CONFIG, deciderLabel, BAND_IDS,
  type LocalModelMetrics, type LocalModelView, type AutotaggerLibraryView, type AutotaggerModuleView,
  type BandId, type BandRow, type DeciderPrice, type PayloadPreview, type Population,
  type RunView, type SpotCheckItem, type SpotCheckVerdictView,
} from '@tagave/shared';
import { labelSummary, mediaSummary } from './releaseSummary.js';
import { getBoss } from '../boss.js';
import { ApiError } from '../middleware/errorHandler.js';
import { getAuthHandle } from '../middleware/auth.js';
import { callerCan } from '../permissions/guard.js';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Postgres: relation does not exist (the module's migration has not run). */
const UNDEFINED_TABLE = '42P01';

export const sql = () => getAuthHandle().sql;

/** The read's answer, or `fallback` when the module's tables are not there. */
export async function orMissing<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if ((err as { code?: string }).code === UNDEFINED_TABLE) return fallback;
    throw err;
  }
}

/** A 400 naming the fields that failed, never the values sent. */
export function badRequest(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>, fallback: string): ApiError {
  const first = issues[0];
  return new ApiError(400, 'Bad Request', first ? `${first.path.map(String).join('.') || 'body'}: ${first.message}` : fallback);
}

export async function assertLibrary(libraryId: string): Promise<void> {
  if (!UUID.test(libraryId)) throw new ApiError(404, 'Not Found', 'Library not found');
  const [row] = await sql()`select 1 as x from libraries where id = ${libraryId}`;
  if (!row) throw new ApiError(404, 'Not Found', 'Library not found');
}

export async function on(): Promise<void> {
  if (!(await autotaggerEnabled(sql()))) throw new ApiError(409, 'Conflict', 'Autotagger is off');
}

/**
 * Run `write` in one transaction with the module's switch row share-locked
 * and on: deleting its data locks the row for update, so it cannot run
 * between the check and the write. Off (or no row): 409.
 */
export async function whileOn<T>(write: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return sql().begin(async (tx) => {
    const [row] = await orMissing(
      () => tx<Array<{ enabled: boolean }>>`select enabled from installed_modules where id = ${AUTOTAGGER_MODULE_ID} for share`,
      [] as Array<{ enabled: boolean }>,
    );
    if (row?.enabled !== true) throw new ApiError(409, 'Conflict', 'Autotagger is off');
    return write(tx);
  }) as Promise<T>;
}

/** How many of the module's tables this database has. */
export async function tablesPresent(): Promise<number> {
  const [r] = await sql()<Array<{ n: number }>>`
    select count(*)::int as n from unnest(${[...AUTOTAGGER_TABLES]}::text[]) as t(name) where to_regclass(t.name) is not null`;
  return r!.n;
}

async function prices(): Promise<DeciderPrice[]> {
  return orMissing(async () => {
    const rows = await sql()<Array<{ model: string; per_million_input: string; currency: string }>>`
      select model, per_million_input::text, currency from decider_prices where decider_id = ${AUTOTAGGER_DECIDER_ID} order by model`;
    return rows.map((r) => ({ model: r.model, perMillionInput: Number(r.per_million_input), currency: r.currency }));
  }, []);
}

async function count(table: 'decider_runs' | 'decider_decisions'): Promise<number> {
  return orMissing(async () => {
    const [r] = await sql()<Array<{ n: number }>>`select count(*)::int as n from ${sql()(table)}`;
    return r!.n;
  }, 0);
}

export async function moduleView(): Promise<AutotaggerModuleView> {
  return { enabled: await autotaggerEnabled(sql()), runs: await count('decider_runs'), decisions: await count('decider_decisions'), prices: await prices() };
}

export async function libraryView(request: FastifyRequest, libraryId: string): Promise<AutotaggerLibraryView> {
  const config = await orMissing(() => autotaggerConfig(sql(), libraryId), { ...DEFAULT_AUTOTAGGER_CONFIG });
  const hint = await orMissing(() => typesafeKeyHint(sql(), libraryId), null);
  // this calendar month (UTC), per currency: the settings' currency, and any other apart
  const spent = await monthSpendByCurrency(sql(), libraryId);
  const owner = callerCan(request, 'system.manage');
  return {
    enabled: await autotaggerEnabled(sql()),
    keySet: hint !== null,
    keyHint: owner ? hint : null,
    config: owner ? config : { ...config, payloadSeenBy: null },
    spentThisMonth: spent.find((s) => s.currency === config.currency)?.amount ?? 0,
    spentOther: spent.filter((s) => s.currency !== config.currency),
    currency: config.currency,
  };
}

// ---- runs and the payload preview ----

/** Runs listed per library, newest first. */
const RUN_LIST_LIMIT = 20;
/** Albums the preview looks through for one with two or more groups, in loads of PREVIEW_CHUNK. */
const PREVIEW_SCAN_LIMIT = 1000;
const PREVIEW_CHUNK = 100;
/** A run that can still go on (one per library at a time). */
export const ACTIVE_STATES = ['queued', 'running', 'paused'];
/** A run that resume picks up where it stopped. */
export const RESUMABLE_STATES = ['paused', 'failed'];

type Loaded = LoadedEvidence<AlbumEvidence, CandidateEvidence>;
type Tx = postgres.TransactionSql;

/**
 * One album's Jev request, exactly as its run would make it: the Jev
 * builder the Jev decider builds with, and the options the run takes from
 * requestOptions too.
 */
function requestFor(ev: Loaded, config: AutotaggerConfig, population: Population): AlbumRequest {
  return requestForAlbum(ev.album, ev.candidates, requestOptions(population, config, ev));
}

function previewOf(ev: Loaded, built: AlbumRequest): PayloadPreview {
  return { albumId: ev.albumId, title: ev.album.title, artist: ev.album.artist, bytes: built.bytes, groups: built.sent.length, request: built.request };
}

/** Why an album is not sent, as a label (never the album's data). */
function notSendable(err: unknown): ApiError {
  const reason = err instanceof NotSendableError ? err.reason : 'invalid_evidence';
  return new ApiError(409, 'Conflict', `Not sendable: ${reason}`);
}

/** The album asked for: in the library and in a run's population, built as that run builds it. */
export async function previewOfAlbum(libraryId: string, albumId: string, config: AutotaggerConfig): Promise<PayloadPreview> {
  if (!UUID.test(albumId)) throw new ApiError(404, 'Not Found', 'Album not found');
  const [album] = await sql()`select 1 as x from local_albums where id = ${albumId} and library_id = ${libraryId}`;
  if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
  const population = await albumPopulation(sql(), libraryId, albumId);
  if (!population) throw new ApiError(409, 'Conflict', 'Not sendable: population');
  // one snapshot, as the run loads it
  const ev = await sql().begin('isolation level repeatable read read only', (tx) => loadEvidence<AlbumEvidence, CandidateEvidence>(tx, albumId));
  if (!ev) throw new ApiError(409, 'Conflict', 'Not sendable: no_evidence');
  try {
    return previewOf(ev, requestFor(ev, config, population));
  } catch (err) {
    throw notSendable(err);
  }
}

/**
 * The first album in review (by id) whose request has two or more groups,
 * else the first with one; looked for among the first PREVIEW_SCAN_LIMIT.
 * Null when there is none.
 */
export async function firstPreview(libraryId: string, config: AutotaggerConfig): Promise<PayloadPreview | null> {
  const ids = (await populationAlbumIds(sql(), libraryId, 'needs_review')).slice(0, PREVIEW_SCAN_LIMIT);
  let single: PayloadPreview | null = null;
  for (let i = 0; i < ids.length; i += PREVIEW_CHUNK) {
    const chunk = ids.slice(i, i + PREVIEW_CHUNK);
    const loaded = await sql().begin('isolation level repeatable read read only', (tx) => loadEvidenceMany<AlbumEvidence, CandidateEvidence>(tx, chunk));
    for (const id of chunk) {
      const ev = loaded.get(id);
      if (!ev) continue;
      let built: AlbumRequest;
      try {
        built = requestFor(ev, config, 'needs_review');
      } catch {
        continue; // not sent by a run either
      }
      if (built.sent.length >= 2) return previewOf(ev, built);
      single ??= previewOf(ev, built);
    }
  }
  return single;
}

interface RunRow {
  id: string; decider_id: string; population: Population; state: string; pause_reason: string | null; message: string | null; decider_version: string | null;
  model_requested: string; seed: number; created_at: string | Date; started_by: string | null;
}

export async function runRows(libraryId: string, runId?: string): Promise<RunRow[]> {
  const one = runId ?? null;
  return orMissing(() => sql()<RunRow[]>`
    select r.id, r.decider_id, r.population, r.state, r.pause_reason, r.message, r.decider_version, r.model_requested, r.seed, r.created_at,
           u.display_name as started_by
      from decider_runs r
      left join users u on u.id = r.started_by_user_id
     where r.library_id = ${libraryId} and (${one}::uuid is null or r.id = ${one}::uuid)
     order by r.created_at desc, r.id desc
     limit ${RUN_LIST_LIMIT}`, [] as RunRow[]);
}

export async function runViews(libraryId: string, rows: RunRow[]): Promise<RunView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const counts = await sql()<Array<{ run_id: string; outcome: string; n: number }>>`
    select run_id, outcome, count(*)::int as n from decider_decisions where run_id = any(${ids}::uuid[]) group by run_id, outcome`;
  const outcomes = new Map<string, Record<string, number>>();
  for (const c of counts) outcomes.set(c.run_id, { ...(outcomes.get(c.run_id) ?? {}), [c.outcome]: c.n });
  const config = await autotaggerConfig(sql(), libraryId);
  const spend = await runSpendByCurrency(sql(), ids);
  const mean = await meanCallCost(sql(), libraryId, config.currency);
  const views: RunView[] = [];
  for (const r of rows) {
    const o = outcomes.get(r.id) ?? {};
    // a run that can go on covers its population as it is now; one that ended, the albums it decided
    const albums = ACTIVE_STATES.includes(r.state)
      ? (await populationAlbumIds(sql(), libraryId, r.population, { seed: r.seed })).length
      : Object.values(o).reduce((a, b) => a + b, 0);
    views.push({
      id: r.id,
      deciderId: r.decider_id,
      population: r.population,
      state: r.state,
      pauseReason: r.pause_reason,
      message: r.message,
      modelLabel: deciderLabel(r.decider_id, r.decider_version ?? r.model_requested),
      createdAt: new Date(r.created_at).toISOString(),
      startedBy: r.started_by,
      albums,
      outcomes: o,
      // only the settings' currency: amounts in different currencies are never added
      spent: spend.get(r.id)?.find((s) => s.currency === config.currency)?.amount ?? 0,
      spentOther: spend.get(r.id)?.filter((s) => s.currency !== config.currency) ?? [],
      currency: config.currency,
      projected: mean === null ? null : Math.round(albums * mean * 1e6) / 1e6,
    });
  }
  return views;
}

export async function runView(libraryId: string, runId: string): Promise<RunView> {
  if (!UUID.test(runId)) throw new ApiError(404, 'Not Found', 'Run not found');
  const [view] = await runViews(libraryId, await runRows(libraryId, runId));
  if (!view) throw new ApiError(404, 'Not Found', 'Run not found');
  return view;
}

/**
 * What a run needs before it may go: the API key, the payload seen, and
 * (except the measurement, which keeps its own limit) a cap and a price
 * for `model` in the cap's currency, checked as the run checks them before
 * each call; and no other run of the library that can still go on. 409
 * naming what is missing.
 */
export async function refuseUnlessReady(
  tx: Tx, libraryId: string, population: Population, model: string, exceptRun: string | null, deciderId: string = AUTOTAGGER_DECIDER_ID,
): Promise<void> {
  // the local decider sends nothing and costs nothing: only one run at a time
  if (deciderId !== LOCAL_DECIDER_ID) await refuseUnlessPaidReady(tx, libraryId, population, model);
  const [active] = await tx<Array<{ id: string }>>`
    select id from decider_runs
     where library_id = ${libraryId} and state = any(${ACTIVE_STATES}::text[]) and (${exceptRun}::uuid is null or id <> ${exceptRun}::uuid)
     limit 1`;
  if (active) throw new ApiError(409, 'Conflict', 'A run is active');
}

/** A paid decider's needs: the key, the payload seen, a cap and a price in its currency. */
async function refuseUnlessPaidReady(tx: Tx, libraryId: string, population: Population, model: string): Promise<void> {
  if ((await typesafeKeyHint(tx, libraryId)) === null) throw new ApiError(409, 'Conflict', 'No TypeSafe key');
  const config = await autotaggerConfig(tx, libraryId);
  if (!config.payloadSeenAt) throw new ApiError(409, 'Conflict', 'See the payload first');
  if (population !== 'measure') {
    const price = await priceFor(tx, AUTOTAGGER_DECIDER_ID, model);
    const verdict = await checkBudget(tx, { libraryId, cap: config.monthlyCap, currency: config.currency, price, estimate: 0 });
    if (!verdict.ok) {
      if (verdict.reason === 'no_cap') throw new ApiError(409, 'Conflict', 'No monthly cap');
      if (verdict.reason === 'no_price') throw new ApiError(409, 'Conflict', `No price: ${model}`);
      if (verdict.reason === 'currency_mismatch') throw new ApiError(409, 'Conflict', `Price ${price!.currency}, cap ${config.currency}`);
      throw new ApiError(409, 'Conflict', `Cap reached: ${verdict.spent.toFixed(4)} of ${verdict.cap} ${config.currency}`);
    }
  }
}

export function modelView(m: DeciderModelRow): LocalModelView {
  return {
    id: m.id, version: m.version, createdAt: m.createdAt, active: m.active,
    counts: m.counts, metrics: m.metrics as LocalModelMetrics,
  };
}

/** One start or resume of the library's runs at a time (until the transaction ends). */
export async function lockLibraryRuns(tx: Tx, libraryId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtext(${deciderRunSingletonKey(libraryId)}))`;
}

/**
 * Queue the run's job. pg-boss keeps one waiting job per library. When it
 * keeps another instead of this one: fine if the waiting job is this run's;
 * a waiting job of a run that can no longer go on (cancelled or ended) is
 * cancelled and the send tried again; otherwise nothing would ever work
 * the run, so `undo` puts it back and the caller gets a 503.
 */
export async function queueRun(libraryId: string, runId: string, undo: () => Promise<unknown>, log: FastifyRequest['log']): Promise<void> {
  try {
    const boss = await getBoss();
    if (await sendDeciderRun(boss, libraryId, runId)) return;
    if (await deciderRunJobWaiting(sql(), libraryId, runId)) return;
    const stale = await staleDeciderRunJobs(sql(), libraryId);
    if (stale.length > 0) {
      await boss.cancel('decider.run', stale);
      if (await sendDeciderRun(boss, libraryId, runId)) return;
    }
  } catch (err) {
    log.error({ err, event: 'autotagger.run_not_queued', libraryId, runId }, 'decider run not queued');
  }
  await undo();
  throw new ApiError(503, 'Service Unavailable', 'Run not queued; retry');
}

/** The run's state, or a 404 when the library has no such run (a cheap check before any work). */
export async function runStateOf(libraryId: string, runId: string): Promise<string> {
  if (!UUID.test(runId)) throw new ApiError(404, 'Not Found', 'Run not found');
  const [row] = await orMissing(
    () => sql()<Array<{ state: string }>>`select state from decider_runs where id = ${runId} and library_id = ${libraryId}`,
    [] as Array<{ state: string }>,
  );
  if (!row) throw new ApiError(404, 'Not Found', 'Run not found');
  return row.state;
}

// ---- spot checks ----

/** The bands @tagave/shared names are the decider's own (a compile error otherwise). */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const BANDS_AGREE: Same<CoreBandId, BandId> = true;
void BANDS_AGREE;

const isBand = (b: string): b is BandId => (BAND_IDS as readonly string[]).includes(b);

/**
 * The run's bands against the spot-check gate: the 95% Clopper-Pearson
 * bound over the checks drawn before the band's first pending one, with
 * wrong and unsure verdicts as errors, at most `maxRate` to be allowed. A
 * missing module table reads as no bands.
 */
export async function gatedBands(db: postgres.Sql<any> | Tx, runId: string, maxRate: number): Promise<BandRow[]> {
  const rows = await bandTable(db, runId);
  return rows.filter((r) => isBand(r.band)).map((r) => {
    const gate = bandGate(r.errors, r.checked, maxRate);
    return {
      band: r.band as BandId, picks: r.picks, drawn: r.drawn, checked: r.checked, errors: r.errors, unsure: r.unsure, pending: r.pending,
      upper: gate.upper, allowed: gate.allowed,
      // out of reach within the bound's search limit: JSON has no Infinity
      stillNeeded: Number.isFinite(gate.stillNeeded) ? gate.stillNeeded : null,
      accepted: r.accepted,
    };
  });
}

/** Whole seconds as m:ss (h:mm:ss from an hour); null when unknown. */
function lengthOf(seconds: number | null): string | null {
  if (seconds === null || !(seconds > 0)) return null;
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function spotCheckItem(r: SpotCheckRow, currentHash: string | null): SpotCheckItem {
  const year = r.releaseDate ? Number.parseInt(r.releaseDate.slice(0, 4), 10) : NaN;
  return {
    id: r.id,
    band: r.band as BandId,
    verdict: r.verdict as SpotCheckVerdictView,
    album: {
      id: r.albumId, title: r.albumTitle, artist: r.albumArtist, year: r.albumYear,
      tracks: r.albumTracks.map((t, i) => ({ n: i + 1, title: t.title, length: lengthOf(t.seconds) })),
    },
    chosen: {
      releaseId: r.releaseId,
      title: r.releaseTitle ?? '',
      year: Number.isFinite(year) ? year : null,
      country: r.releaseCountry,
      label: labelSummary(r.releaseLabels),
      format: mediaSummary(r.releaseMedia),
      source: r.releaseSource ?? '',
      tracks: r.releaseTracks.map((t, i) => ({ n: i + 1, title: t.title ?? '', length: lengthOf(t.seconds) })),
    },
    probability: r.probability,
    groupSize: r.groupSize,
    stale: r.evidenceHash !== currentHash,
  };
}

/**
 * Each album's evidence hash as it is now (one snapshot), as a decision is
 * pinned to it; null for an album with no evidence, or evidence that does
 * not hash.
 */
export async function currentHashes(albumIds: string[]): Promise<Map<string, string | null>> {
  if (albumIds.length === 0) return new Map();
  const loaded = await sql().begin('isolation level repeatable read read only', (tx) => loadEvidenceMany<AlbumEvidence, CandidateEvidence>(tx, albumIds));
  return new Map(albumIds.map((id) => {
    const ev = loaded.get(id);
    if (!ev) return [id, null];
    try {
      return [id, hashOf(ev)];
    } catch {
      return [id, null];
    }
  }));
}

/**
 * A run whose band may be accepted: done, over albums in review (or weak
 * ones), never a backtest or a measurement. 409 otherwise.
 */
export async function acceptableRun(db: postgres.Sql<any> | Tx, libraryId: string, runId: string) {
  const [run] = await (db as Tx)<Array<{ id: string; state: string; population: Population; decider_id: string; decider_version: string | null }>>`
    select id, state, population, decider_id, decider_version from decider_runs where id = ${runId} and library_id = ${libraryId}`;
  if (!run) throw new ApiError(404, 'Not Found', 'Run not found');
  if (run.population !== 'needs_review' && run.population !== 'weak') throw new ApiError(409, 'Conflict', `A ${run.population} run is never accepted`);
  if (run.state !== 'done') throw new ApiError(409, 'Conflict', `Run is ${run.state}`);
  return run;
}

export async function bandGateOf(db: postgres.Sql<any> | Tx, libraryId: string, runId: string, band: BandId): Promise<BandRow | null> {
  const config = await autotaggerConfig(db, libraryId);
  return (await gatedBands(db, runId, config.maxErrorRate)).find((b) => b.band === band) ?? null;
}
