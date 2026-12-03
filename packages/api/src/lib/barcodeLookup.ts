/**
 * Barcode lookup (Record Store Mode, Track 4 Bet #4): GET
 * /libraries/:lib/collection/barcode/:code.
 *
 * The library first, so a shop with no reception still answers the question
 * that matters ("do I own this?"): copies on the shelf with this barcode, or
 * of a release that carries it, and albums on disk of such a release. Then,
 * unless `remote` is off, MusicBrainz (barcode search) and Discogs (only with
 * the library's token) name the pressings, each marked owned on disk, owned
 * on the shelf, or on the wantlist.
 *
 * Remote calls keep the install's shared provider budget (provider_state, the
 * worker's pacer): a slot is claimed the same way, and when the next slot is
 * more than a few seconds away, or the provider is cooling down, the lookup
 * skips it rather than keep a person in a shop waiting. One call each, no
 * retry, a short timeout; a provider that fails says 'failed', never a 500.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  DiscogsProvider, MusicBrainzProvider, ProviderRateLimitError, barcodeVariants, isSealed, openSecret, physicalFormatLabel, type CallContext, type CanonicalRelease, type ReleaseQuery,
} from '@tagave/core';
import type { BarcodeCandidate, BarcodeLookupView, BarcodeOwnedDigital, BarcodeOwnedPhysical, BarcodeRemoteState } from '@tagave/shared';
import { albumLiveSql } from '@tagave/db';
import type { getDb } from '../db.js';

type Db = ReturnType<typeof getDb>;

/** The worker's pacer intervals (worker/src/lib/pacer.ts PROVIDER_INTERVALS). */
const INTERVAL_MS = { musicbrainz: 1100, discogsAuth: 1091 } as const;
/** Longer than this to the next free slot: skip the provider, answer from the library. */
const MAX_WAIT_MS = 4_000;
const CALL_TIMEOUT_MS = 8_000;
/** A search by barcode alone (both providers skip an empty title). */
const BY_BARCODE = (barcode: string): ReleaseQuery => ({ albumTitle: '', barcode });
const INTERACTIVE: CallContext = { priority: 'interactive' };

/** "FLAC 24/96", "FLAC 16/44.1", "MP3"; null without a format. */
export function qualityLine(formats: readonly string[] | null, bitDepth: number | null, sampleRate: number | null): string | null {
  const format = formats?.find(Boolean)?.toUpperCase() ?? null;
  if (!format) return null;
  if (!bitDepth || !sampleRate) return format;
  const khz = sampleRate / 1000;
  return `${format} ${bitDepth}/${Number.isInteger(khz) ? khz : khz.toFixed(1)}`;
}

/** A copy's title, artist (Discogs "(2)" suffixes dropped) and format label, from its basic_info and formats. */
export function physicalNames(basicInfo: Record<string, unknown> | null, formats: unknown): { title: string | null; artist: string | null; format: string | null } {
  const info = basicInfo ?? {};
  const artists = Array.isArray(info['artists']) ? (info['artists'] as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  return {
    title: typeof info['title'] === 'string' ? info['title'] : null,
    artist: artists.map((a) => a.replace(/\s*\(\d+\)$/, '')).join(', ') || null,
    format: physicalFormatLabel(formats) ?? physicalFormatLabel(info['formats']),
  };
}

/**
 * A copy on the shelf, the same copies as the library answer: not removed,
 * not being removed, shown. `ref` names the collection_items row in the query.
 */
export const SHELF_COPY = (libraryId: string, ref: 'ci' | 'collection_items' = 'ci'): SQL => {
  const t = sql.raw(ref);
  return sql`${t}.library_id = ${libraryId} and ${t}.removed_at is null and ${t}.push_state is distinct from 'removing'
    and collection_item_shown(${t})`;
};

/** An album still in the library: not every one of its tracks deleted (as the wantlist checks). */
const LIVE_LA = sql.raw(albumLiveSql('la.id'));

const inList = (values: readonly string[]): SQL => sql.join(values.map((v) => sql`${v}`), sql`, `);

async function localPhysical(db: Db, libraryId: string, codes: string[]): Promise<BarcodeOwnedPhysical[]> {
  const rows = await db.execute(sql`
    select ci.id, ci.basic_info, ci.formats, ci.shelf_location
      from collection_items ci
      left join releases r on r.id = ci.release_id
     where ci.library_id = ${libraryId} and ci.removed_at is null and ci.push_state is distinct from 'removing'
       and collection_item_shown(ci)
       and (ci.barcode in (${inList(codes)}) or r.barcode in (${inList(codes)}))
     order by ci.created_at
     limit 10`) as unknown as Array<{ id: string; basic_info: Record<string, unknown> | null; formats: unknown; shelf_location: string | null }>;
  return rows.map((r) => ({ itemId: r.id, ...physicalNames(r.basic_info, r.formats), shelfLocation: r.shelf_location }));
}

async function localDigital(db: Db, libraryId: string, codes: string[]): Promise<BarcodeOwnedDigital[]> {
  const rows = await db.execute(sql`
    select la.id, coalesce(r.title, la.title_guess) as title, la.artist_guess as artist, la.formats,
           afc.max_bit_depth, afc.max_sample_rate
      from local_albums la
      join releases r on r.id = la.release_id
      left join album_filter_counts afc on afc.album_id = la.id
     where la.library_id = ${libraryId} and la.state != 'ignored' and ${LIVE_LA} and r.barcode in (${inList(codes)})
     order by la.created_at
     limit 10`) as unknown as Array<{
      id: string; title: string | null; artist: string | null; formats: string[] | null; max_bit_depth: number | null; max_sample_rate: number | null;
    }>;
  return rows.map((r) => ({
    albumId: r.id, title: r.title, artist: r.artist, quality: qualityLine(r.formats, r.max_bit_depth, r.max_sample_rate),
  }));
}

/**
 * Claim the provider's next slot (shared with the worker) when it is near; false: skip it this time.
 * One atomic statement: the slot is reserved only if it starts within MAX_WAIT_MS (and the
 * provider is not cooling down), so lookups at once never take a far slot and call early.
 */
async function claimNearSlot(db: Db, provider: 'musicbrainz' | 'discogs', intervalMs: number): Promise<boolean> {
  const secs = intervalMs / 1000;
  const maxWait = MAX_WAIT_MS / 1000;
  const [slot] = await db.execute(sql`
    insert into provider_state (provider, window_started_at, requests_used, next_slot_at)
    values (${provider}, now(), 1, now() + make_interval(secs => ${secs}))
    on conflict (provider) do update set
      next_slot_at = greatest(coalesce(provider_state.next_slot_at, now()), now(), coalesce(provider_state.circuit_open_until, now()))
                     + make_interval(secs => ${secs}),
      requests_used = coalesce(provider_state.requests_used, 0) + 1
    where greatest(coalesce(provider_state.next_slot_at, now()), now(), coalesce(provider_state.circuit_open_until, now()))
          <= now() + make_interval(secs => ${maxWait})
    returning extract(epoch from (next_slot_at - make_interval(secs => ${secs}) - now())) * 1000 as wait_ms`) as unknown as Array<{ wait_ms: number | string }>;
  if (!slot) return false;
  const waitMs = Math.max(0, Math.round(Number(slot.wait_ms ?? 0)));
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  return true;
}

/** A provider that said "slow down": its shared cooldown, as the worker's pacer opens one (5 s to 5 min). */
async function openCooldown(db: Db, provider: 'musicbrainz' | 'discogs', err: unknown): Promise<void> {
  const retryAfterMs = (err as { retryAfterMs?: unknown }).retryAfterMs;
  const ms = Math.min(5 * 60_000, Math.max(5_000, typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? retryAfterMs : 0));
  const reason = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  await db.execute(sql`
    insert into provider_state (provider, window_started_at, requests_used, circuit_open_until, last_429_at, last_error)
    values (${provider}, now(), 0, now() + make_interval(secs => ${ms / 1000}), now(), ${reason})
    on conflict (provider) do update set
      circuit_open_until = greatest(coalesce(provider_state.circuit_open_until, now()), now() + make_interval(secs => ${ms / 1000})),
      last_429_at = now(), last_error = ${reason}`);
}

function isRateLimit(err: unknown): boolean {
  if (err instanceof ProviderRateLimitError) return true;
  const status = (err as { status?: unknown } | null)?.status;
  return status === 429 || status === 503 || (err as { isRateLimit?: unknown } | null)?.isRateLimit === true;
}

function withTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), CALL_TIMEOUT_MS);
    timer.unref();
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

interface Settings { contactString: string | null; discogsToken: string | null }

async function librarySettings(db: Db, libraryId: string): Promise<Settings> {
  const [row] = await db.execute(sql`
    select settings->>'contactString' as contact, settings->>'discogsToken' as token
      from libraries where id = ${libraryId}`) as unknown as Array<{ contact: string | null; token: string | null }>;
  let token = row?.token ?? null;
  if (token && isSealed(token)) {
    const secret = process.env['APP_SECRET'];
    try {
      token = secret ? openSecret(token, secret) : null;
    } catch {
      token = null;
    }
  }
  return { contactString: row?.contact ?? null, discogsToken: token };
}

const yearOf = (r: CanonicalRelease): number | null => r.year ?? (r.date ? parseInt(r.date.slice(0, 4), 10) || null : null);

function candidateOf(r: CanonicalRelease, source: 'musicbrainz' | 'discogs'): BarcodeCandidate {
  const discogsId = source === 'discogs' ? parseInt(r.sourceId ?? r.id, 10) : NaN;
  return {
    source,
    releaseMbid: source === 'musicbrainz' ? r.id : null,
    releaseGroupMbid: source === 'musicbrainz' && r.releaseGroupId ? r.releaseGroupId : null,
    discogsReleaseId: Number.isFinite(discogsId) ? discogsId : null,
    title: r.title,
    artist: r.artists.join(', '),
    year: yearOf(r),
    country: r.country ?? null,
    format: r.media ?? physicalFormatLabel(r.mediaList) ?? null,
    label: r.label ?? r.labels?.[0]?.name ?? null,
    catalogNumber: r.catalogNumber ?? r.labels?.[0]?.catalogNumber ?? null,
    ownedDigital: false,
    ownedPhysical: false,
    inWantlist: false,
  };
}

/**
 * A wantlist entry this person sees (as GET /me/wantlist decides): one with
 * no owner (a Discogs wantlist, a standalone entry) or their own (a linked
 * app's suggestion they took, or one added as user:<id>).
 */
export const WANT_VISIBLE = (userId: string) => sql`(
  coalesce(
    (select s.user_id::text from mc_wantlist_suggestions s where s.wantlist_item_id = w.id limit 1),
    (select ml.user_id::text from mc_links ml where w.origin = 'mc:' || ml.id::text),
    case when w.origin ~* '^user:[0-9a-f-]{36}$' then lower(substring(w.origin from 6)) end
  ) is null
  or coalesce(
    (select s.user_id::text from mc_wantlist_suggestions s where s.wantlist_item_id = w.id limit 1),
    (select ml.user_id::text from mc_links ml where w.origin = 'mc:' || ml.id::text),
    case when w.origin ~* '^user:[0-9a-f-]{36}$' then lower(substring(w.origin from 6)) end
  ) = lower(${userId}))`;

/**
 * Mark each candidate owned on disk, on the shelf, or wanted. "On disk" is
 * the album in any pressing (the music is there); "On the shelf" is this
 * pressing only: a copy of the same MusicBrainz release (linked, or picked
 * and kept as release_mbid) or the same Discogs release. A copy known only by
 * the barcode says so in the headline, not on every pressing.
 */
async function annotate(db: Db, libraryId: string, userId: string, candidates: BarcodeCandidate[]): Promise<void> {
  if (candidates.length === 0) return;
  const relMbids = candidates.map((c) => c.releaseMbid).filter((x): x is string => !!x);
  const rgMbids = candidates.map((c) => c.releaseGroupMbid).filter((x): x is string => !!x);
  const discogsIds = candidates.map((c) => c.discogsReleaseId).filter((x): x is number => x != null);
  const discogsIn = discogsIds.length ? sql.join(discogsIds.map((x) => sql`${x}`), sql`, `) : null;
  const rgs = rgMbids.length ? sql`select id from release_groups where mbid::text in (${inList(rgMbids)})` : sql`select null::uuid where false`;
  // the same copies as the library answer: on the shelf, not being removed
  const shelfCopy = SHELF_COPY(libraryId);
  const [hit] = await db.execute(sql`
    select
      array(select r.mbid::text from local_albums la join releases r on r.id = la.release_id
             where la.library_id = ${libraryId} and la.state != 'ignored' and ${LIVE_LA}
               and ${relMbids.length ? sql`r.mbid::text in (${inList(relMbids)})` : sql`false`}) as digital_rel,
      array(select rg.mbid::text from local_albums la join release_groups rg on rg.id = la.release_group_id
             where la.library_id = ${libraryId} and la.state != 'ignored' and ${LIVE_LA} and la.release_group_id in (${rgs})) as digital_rg,
      array(select r.discogs_release_id::text from local_albums la join releases r on r.id = la.release_id or r.release_group_id = la.release_group_id
             where la.library_id = ${libraryId} and la.state != 'ignored' and ${LIVE_LA}
               and ${discogsIn ? sql`r.discogs_release_id in (${discogsIn})` : sql`false`}) as digital_discogs,
      array(select coalesce(r.mbid::text, ci.release_mbid::text) from collection_items ci left join releases r on r.id = ci.release_id
             where ${shelfCopy}
               and ${relMbids.length ? sql`coalesce(r.mbid::text, ci.release_mbid::text) in (${inList(relMbids)})` : sql`false`}) as shelf_rel,
      -- the copy's own Discogs id, or that of the release it is linked to (a MusicBrainz pick)
      array(select coalesce(ci.discogs_release_id, r.discogs_release_id)::text from collection_items ci left join releases r on r.id = ci.release_id
             where ${shelfCopy}
               and ${discogsIn ? sql`coalesce(ci.discogs_release_id, r.discogs_release_id) in (${discogsIn})` : sql`false`}) as shelf_discogs,
      array(select coalesce(w.release_group_mbid, rg.mbid::text) from wantlist_items w left join release_groups rg on rg.id = w.release_group_id
             where w.library_id = ${libraryId} and w.removed_at is null and ${WANT_VISIBLE(userId)}) as want_rg,
      array(select w.discogs_release_id::text from wantlist_items w
             where w.library_id = ${libraryId} and w.removed_at is null and w.discogs_release_id is not null
               and ${WANT_VISIBLE(userId)}) as want_discogs`) as unknown as Array<Record<string, string[] | null>>;
  const set = (k: string) => new Set((hit?.[k] ?? []).filter(Boolean));
  const digitalRel = set('digital_rel');
  const digitalRg = set('digital_rg');
  const digitalDiscogs = set('digital_discogs');
  const shelfRel = set('shelf_rel');
  const shelfDiscogs = set('shelf_discogs');
  const wantRg = set('want_rg');
  const wantDiscogs = set('want_discogs');
  for (const c of candidates) {
    const d = c.discogsReleaseId != null ? String(c.discogsReleaseId) : null;
    c.ownedDigital = (!!c.releaseMbid && digitalRel.has(c.releaseMbid)) || (!!c.releaseGroupMbid && digitalRg.has(c.releaseGroupMbid)) || (!!d && digitalDiscogs.has(d));
    c.ownedPhysical = (!!c.releaseMbid && shelfRel.has(c.releaseMbid)) || (!!d && shelfDiscogs.has(d));
    c.inWantlist = (!!c.releaseGroupMbid && wantRg.has(c.releaseGroupMbid)) || (!!d && wantDiscogs.has(d));
  }
}

export interface BarcodeLookupOptions {
  remote: boolean;
  /** whose wantlist marks a pressing "Wanted" */
  userId: string;
  /** for tests: stand-ins for the two providers */
  providers?: { mb?: Pick<MusicBrainzProvider, 'searchReleases'>; discogs?: Pick<DiscogsProvider, 'searchReleases'> | null };
}

export async function lookupBarcode(db: Db, libraryId: string, code: string, opts: BarcodeLookupOptions): Promise<BarcodeLookupView> {
  const codes = barcodeVariants(code);
  const [physical, digital] = await Promise.all([localPhysical(db, libraryId, codes), localDigital(db, libraryId, codes)]);
  const remote: { musicbrainz: BarcodeRemoteState; discogs: BarcodeRemoteState } = { musicbrainz: 'skipped', discogs: 'skipped' };
  const candidates: BarcodeCandidate[] = [];
  if (opts.remote) {
    const settings = await librarySettings(db, libraryId);
    // the providers refuse to run without a contact string (spec §10.2.3)
    const userAgent = settings.contactString ? `tagave/0.1 (+${settings.contactString})` : null;
    const mb = opts.providers?.mb ?? (userAgent ? new MusicBrainzProvider(userAgent, CALL_TIMEOUT_MS) : null);
    const discogs = opts.providers && 'discogs' in opts.providers
      ? opts.providers.discogs
      : userAgent && settings.discogsToken ? new DiscogsProvider({ token: settings.discogsToken, userAgent }) : null;
    const ask = async (provider: 'musicbrainz' | 'discogs', interval: number, fn: () => Promise<CanonicalRelease[]>) => {
      if (!(await claimNearSlot(db, provider, interval))) return;
      try {
        const found = await withTimeout(fn());
        for (const r of found.slice(0, 8)) candidates.push(candidateOf(r, provider));
        remote[provider] = 'ok';
      } catch (err) {
        remote[provider] = 'failed';
        // keep the install's shared budget: the worker waits the cooldown out too
        if (isRateLimit(err)) await openCooldown(db, provider, err).catch(() => undefined);
      }
    };
    await Promise.all([
      mb ? ask('musicbrainz', INTERVAL_MS.musicbrainz, async () =>
        (await mb.searchReleases(BY_BARCODE(code), INTERACTIVE)).map((c) => c.release)) : undefined,
      discogs ? ask('discogs', INTERVAL_MS.discogsAuth, async () =>
        (await discogs.searchReleases(BY_BARCODE(code), INTERACTIVE)).map((c) => c.release)) : undefined,
    ]);
    await annotate(db, libraryId, opts.userId, candidates);
  }
  return { code, physical, digital, candidates, remote };
}
