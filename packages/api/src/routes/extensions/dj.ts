/**
 * DJ, the dj module (vault "tagave - DJ Module").
 *
 *   GET  /api/v1/me/dj/tracks?ids=a,b,c          player.use: DjTrackInfo[] (≤ 50 ids), queues the missing analyses
 *   GET  /api/v1/me/dj/peaks/:localTrackId       player.use: { peaks } 0–1, ~900 bins (empty until measured)
 *   POST /api/v1/me/dj/analyze                   player.use: { localTrackIds } measure these next (the queue's next tracks)
 *   GET  /api/v1/me/dj/mixes-well/:localTrackId  player.use: DjMixesWellView, ?limit= 1–20 (12)
 *   GET  /api/v1/settings/dj                     system.manage: Settings › Modules › DJ
 *   PUT  /api/v1/settings/dj                     system.manage + fresh step-up: { enabled }
 *   POST /api/v1/settings/dj/remove-data         system.manage + fresh step-up: turn it off, delete its rows
 *
 * Off: every /me/dj route answers 404, nothing is queued. A track's
 * analysis is served while its row has no error, even when its file changed
 * since (a re-tag keeps it; dj.analyze checks and replaces it if the audio
 * changed). What the player asks for runs ahead of the sweep (priority 10).
 *
 * Loudness: the integrity lab's (file_audio_analysis) when it measured the
 * file as it is now (same size and mtime), never for a cue track (a window
 * of the file); else the analysis' own.
 *
 * Mixes well: tracks of the source's library (every signed-in person reads
 * every library, lib/player.ts libraryById) within 6% of its BPM, or of half
 * or double it, inside 80–180 BPM; in a key that mixes with its key (any key
 * while it has none); not in the caller's queue; only tracks that can be
 * queued and play now (no cue track, none on an offline folder or marked
 * for deletion; one ranked set of up to 5 per suggestion asked, at most 100,
 * resolved in order; the player server asked about at most 12 albums, for
 * about 3 s, per request). Best
 * first: the BPM gap in percent, plus the key's distance, less a shared
 * artist or genre.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { djEnabled, moduleSettings, removeDjData, setDjEnabled, DJ_MODULE_ID } from '@tagave/db';
import { peaksToUnit } from '@tagave/core/dj';
import {
  DJ_TRACKS_MAX, MIXES_WELL_MAX, camelotCompatible, camelotNeighbours, djAnalyzeSchema, djModuleSchema,
  type DjAnalyzeResult, type DjMixesWellItem, type DjMixesWellView, type DjModuleView, type DjPeaks, type DjTrackInfo, type PlayerQueueView, type QueueTrack,
} from '@tagave/shared';
import { ApiError } from '../../middleware/errorHandler.js';
import { getAuthHandle } from '../../middleware/auth.js';
import { getBoss } from '../../boss.js';
import { requireFreshStepUp } from '../core/stepUp.js';
import { sameSite } from '../../lib/sameSite.js';
import { PlayerNotInstalled, queueTracks } from '../../lib/playQueue.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** pg-boss priorities (worker › jobs/djAnalyze.ts DJ_PRIORITY): the player's asks first. */
const ASKED_PRIORITY = 10;
const SWEEP_PRIORITY = 0;

type Sql = ReturnType<typeof getAuthHandle>['sql'];

function user(request: FastifyRequest): { id: string } {
  if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
  return request.user;
}

async function requireOn(sql: Sql): Promise<void> {
  if (!(await djEnabled(sql))) throw new ApiError(404, 'Not Found', 'DJ is turned off');
}

/**
 * A row in need of dj.analyze: none, its file changed since (or analysed
 * before key and loudness: migration 0105 clears its mtime), or a failure a
 * week old (the sweep's rule, worker › jobs/djAnalyze.ts).
 */
const NEEDS_ANALYSIS = `(d.local_track_id is null
  or d.file_size_bytes is distinct from f.size_bytes
  or d.file_mtime is distinct from f.mtime
  or (d.error is not null and d.analyzed_at < now() - interval '7 days'))`;

/** Queue the player's asks; never fails the request. */
async function queueAsked(request: FastifyRequest, ids: readonly string[]): Promise<number> {
  if (!ids.length) return 0;
  try {
    const boss = await getBoss();
    let queued = 0;
    for (const id of ids) {
      // its own key: a track the sweep queued at its low priority still jumps ahead
      if (await boss.send('dj.analyze', { localTrackId: id }, { singletonKey: `dj:now:${id}`, priority: ASKED_PRIORITY, retryLimit: 1 })) queued++;
    }
    return queued;
  } catch (err) {
    request.log.warn({ err, count: ids.length }, 'dj.analyze not queued');
    return 0;
  }
}

async function queueSweep(request: FastifyRequest): Promise<void> {
  try {
    const boss = await getBoss();
    await boss.send('dj.analyze', { sweep: true }, { singletonKey: 'dj:sweep', priority: SWEEP_PRIORITY, retryLimit: 1 });
  } catch (err) {
    request.log.warn({ err }, 'dj sweep not queued');
  }
}

function parseIds(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.join(',') : typeof raw === 'string' ? raw : '';
  const ids = [...new Set(text.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!ids.length) throw new ApiError(400, 'Bad Request', 'ids (comma-separated track ids) is required');
  if (ids.length > DJ_TRACKS_MAX) throw new ApiError(400, 'Bad Request', `At most ${DJ_TRACKS_MAX} ids`);
  if (ids.some((id) => !UUID_RE.test(id))) throw new ApiError(400, 'Bad Request', 'ids must be track ids');
  return ids.map((id) => id.toLowerCase());
}

interface TrackRow {
  id: string;
  album: string | null;
  track_no: number | null;
  disc_no: number | null;
  duration_ms: number | null;
  ok: boolean;
  bpm: string | null;
  bpm_confidence: number | null;
  first_beat_ms: number | null;
  trim_start_ms: number | null;
  trim_end_ms: number | null;
  lab_lufs: number | null;
  lab_peak: number | null;
  lufs: number | null;
  true_peak: number | null;
  camelot_key: string | null;
  musical_key: string | null;
  needs: boolean;
  same_file: boolean;
}

const MIXES_WELL_DEFAULT = 12;
/** The ranked set read per request: this many per suggestion asked, at most MIXES_WELL_CANDIDATES_MAX. */
const MIXES_WELL_CANDIDATES = 5;
const MIXES_WELL_CANDIDATES_MAX = 100;
/** Per request, the player server is asked about at most this many albums, for about this long. */
const MIXES_WELL_REMOTE_ALBUMS = 12;
const MIXES_WELL_BUDGET_MS = 3000;
/** How far a track's BPM may be from the source's (or half or double it), as a share of it. */
const TEMPO_SPAN = 0.06;
/** Added to the BPM gap (in percent) by how the keys mix; no key, or none to compare: 3. */
const KEY_DISTANCE: Record<'same' | 'adjacent' | 'relative', number> = { same: 0, relative: 1, adjacent: 1.5 };
const NO_KEY_DISTANCE = 3;
const SAME_ARTIST = 1.5;
const SAME_GENRE = 1;
/** Half or double time mixes, but not as easily as the same tempo. */
const OTHER_TEMPO = 0.5;

function parseLimit(raw: unknown): number {
  if (raw === undefined) return MIXES_WELL_DEFAULT;
  const n = typeof raw === 'string' && /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1 && n <= MIXES_WELL_MAX)) throw new ApiError(400, 'Bad Request', `limit is a whole number from 1 to ${MIXES_WELL_MAX}`);
  return n;
}

const oneDecimal = (n: number) => Math.round(n * 10) / 10;

/** The analyser's BPM range (core › dj): no track is measured outside it. */
const BPM_MIN = 80;
const BPM_MAX = 180;
const TEMPOS = [['same', 1], ['half', 0.5], ['double', 2]] as const;

/**
 * The BPM windows a track may fall in, for the same tempo, half and double
 * time, inside 80–180; an empty one as [1, 0] (no BPM is between them).
 * They never overlap, so the window a track is in says its tempo.
 */
function tempoWindows(bpm: number): Array<[number, number]> {
  return TEMPOS.map(([, factor]): [number, number] => {
    const lo = Math.max(BPM_MIN, bpm * factor * (1 - TEMPO_SPAN));
    const hi = Math.min(BPM_MAX, bpm * factor * (1 + TEMPO_SPAN));
    return lo <= hi ? [lo, hi] : [1, 0];
  });
}

/** The ids in the person's queue (player_queue_state.items), read as readQueue does. */
async function queuedIds(sql: Sql, userId: string): Promise<string[]> {
  const [row] = await sql<Array<{ items: unknown }>>`select items from player_queue_state where user_id = ${userId}`;
  const items = Array.isArray(row?.items) ? (row.items as Array<{ id?: unknown }>) : [];
  return items.flatMap((i) => (typeof i?.id === 'string' && UUID_RE.test(i.id) ? [i.id] : []));
}

interface MixSource {
  library_id: string;
  artist: string | null;
  bpm: number | null;
  camelot_key: string | null;
  genres: string[];
}

interface MixCandidate {
  id: string;
  album: string;
  bpm: number;
  camelot_key: string | null;
  tempo: DjMixesWellItem['tempo'];
}

async function moduleView(sql: Sql): Promise<DjModuleView> {
  const [c] = await sql<Array<{ analyzed: number; tracks: number }>>`
    select (select count(*)::int from dj_track_analysis where error is null) as analyzed,
           (select count(*)::int from local_tracks) as tracks`;
  return { enabled: await djEnabled(sql), analyzed: c!.analyzed, tracks: c!.tracks, settings: await moduleSettings(sql, DJ_MODULE_ID) };
}

export async function createDjRoutes(fastify: FastifyInstance) {
  fastify.get('/me/dj/tracks', async (request): Promise<DjTrackInfo[]> => {
    user(request);
    const ids = parseIds((request.query as { ids?: unknown } | undefined)?.ids);
    const { sql } = getAuthHandle();
    await requireOn(sql);
    const rows = await sql<TrackRow[]>`
      select lt.id::text as id, lt.local_album_id::text as album, lt.track_no, lt.disc_no,
             coalesce(lt.duration_ms, f.duration_ms, d.duration_ms) as duration_ms,
             (d.local_track_id is not null and d.error is null) as ok,
             d.bpm::text as bpm, d.bpm_confidence, d.first_beat_ms, d.trim_start_ms, d.trim_end_ms,
             faa.lufs_integrated as lab_lufs, faa.true_peak_dbtp as lab_peak, d.lufs_integrated as lufs, d.true_peak_dbtp as true_peak,
             d.camelot_key, d.musical_key,
             (f.status = 'present' and ${sql.unsafe(NEEDS_ANALYSIS)}) as needs,
             (d.file_size_bytes is not distinct from f.size_bytes and d.file_mtime is not distinct from f.mtime) as same_file
        from local_tracks lt
        join files f on f.id = lt.audio_file_id
        left join dj_track_analysis d on d.local_track_id = lt.id
        -- the lab's measurement of this very file (worker › jobs/extensions/djAnalyze.ts prefers it the same way)
        left join file_audio_analysis faa on faa.file_id = f.id and lt.origin <> 'cue'
              and faa.file_size_bytes is not distinct from f.size_bytes and faa.file_mtime is not distinct from f.mtime
              and faa.lufs_integrated is not null
       where lt.id = any(${ids}::uuid[])`;
    const byId = new Map(rows.map((r) => [r.id, r]));
    await queueAsked(request, rows.filter((r) => r.needs).map((r) => r.id));
    return ids.flatMap((id): DjTrackInfo[] => {
      const r = byId.get(id);
      if (!r) return [];
      return [{
        localTrackId: r.id,
        bpm: r.ok && r.bpm != null ? Number(r.bpm) : null,
        bpmConfidence: r.ok ? r.bpm_confidence : null,
        firstBeatMs: r.ok ? r.first_beat_ms : null,
        trimStartMs: r.ok ? r.trim_start_ms : null,
        trimEndMs: r.ok ? r.trim_end_ms : null,
        // the lab's, served even before dj.analyze has a row; the analysis' own only from a clean row of the file as it
        // is now (a replaced file may be other audio: its old loudness would boost it wrongly; the grid stays meanwhile)
        lufsIntegrated: r.lab_lufs ?? (r.ok && r.same_file ? r.lufs : null),
        truePeakDbtp: r.lab_peak ?? (r.ok && r.same_file ? r.true_peak : null),
        camelotKey: r.ok ? r.camelot_key : null,
        musicalKey: r.ok ? r.musical_key : null,
        durationMs: r.duration_ms ?? 0,
        albumKey: r.album,
        trackNo: r.track_no,
        discNo: r.disc_no,
        analysisPending: r.needs === true,
      }];
    });
  });

  fastify.get('/me/dj/peaks/:localTrackId', async (request): Promise<DjPeaks> => {
    user(request);
    const { localTrackId } = request.params as { localTrackId: string };
    const { sql } = getAuthHandle();
    await requireOn(sql);
    if (!UUID_RE.test(localTrackId)) throw new ApiError(404, 'Not Found', 'Track not found');
    const [r] = await sql<Array<{ peaks: Buffer | null; ok: boolean; needs: boolean }>>`
      select d.peaks, (d.local_track_id is not null and d.error is null) as ok,
             (f.status = 'present' and ${sql.unsafe(NEEDS_ANALYSIS)}) as needs
        from local_tracks lt
        join files f on f.id = lt.audio_file_id
        left join dj_track_analysis d on d.local_track_id = lt.id
       where lt.id = ${localTrackId}`;
    if (!r) throw new ApiError(404, 'Not Found', 'Track not found');
    if (r.needs) await queueAsked(request, [localTrackId]);
    return { peaks: r.ok && r.peaks ? peaksToUnit(new Uint8Array(r.peaks)) : [] };
  });

  fastify.post('/me/dj/analyze', async (request): Promise<DjAnalyzeResult> => {
    user(request);
    sameSite(request);
    const parsed = djAnalyzeSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', `localTrackIds (1 to ${DJ_TRACKS_MAX} track ids) is required`);
    const { sql } = getAuthHandle();
    await requireOn(sql);
    const ids = [...new Set(parsed.data.localTrackIds.map((id) => id.toLowerCase()))];
    const rows = await sql<Array<{ id: string }>>`
      select lt.id::text as id
        from local_tracks lt
        join files f on f.id = lt.audio_file_id and f.status = 'present'
        left join dj_track_analysis d on d.local_track_id = lt.id
       where lt.id = any(${ids}::uuid[]) and ${sql.unsafe(NEEDS_ANALYSIS)}`;
    // in the order asked: the next track first
    const need = new Set(rows.map((r) => r.id));
    return { queued: await queueAsked(request, ids.filter((id) => need.has(id))) };
  });

  fastify.get('/me/dj/mixes-well/:localTrackId', async (request): Promise<DjMixesWellView> => {
    const me = user(request);
    const { localTrackId } = request.params as { localTrackId: string };
    const { sql } = getAuthHandle();
    await requireOn(sql);
    if (!UUID_RE.test(localTrackId)) throw new ApiError(404, 'Not Found', 'Track not found');
    const limit = parseLimit((request.query as { limit?: unknown } | undefined)?.limit);
    const [src] = await sql<MixSource[]>`
      select f.library_id::text as library_id, lt.artist_guess as artist,
             case when d.error is null then d.bpm::float8 end as bpm,
             case when d.error is null then d.camelot_key end as camelot_key,
             coalesce(afc.genres, '{}') as genres
        from local_tracks lt
        join files f on f.id = lt.audio_file_id
        left join dj_track_analysis d on d.local_track_id = lt.id
        left join album_filter_counts afc on afc.album_id = lt.local_album_id
       where lt.id = ${localTrackId}`;
    if (!src) throw new ApiError(404, 'Not Found', 'Track not found');
    const source = { localTrackId: localTrackId.toLowerCase(), bpm: src.bpm == null ? null : oneDecimal(src.bpm), camelotKey: src.camelot_key };
    if (src.bpm == null) return { source, items: [] };
    // the keys that mix with the source's and how far each is; none: any key, all equally far
    const keys = src.camelot_key ? camelotNeighbours(src.camelot_key) : [];
    const distances = keys.map((k) => KEY_DISTANCE[camelotCompatible(src.camelot_key!, k)!]);
    const [[sLo, sHi], [hLo, hHi], [dLo, dHi]] = tempoWindows(src.bpm) as [[number, number], [number, number], [number, number]];
    const leaveOut = [localTrackId, ...(await queuedIds(sql, me.id))];
    // with a key: index range scans on idx_dj_analysis_bpm_key (camelot_key, bpm), ≤ 4 keys × 3 windows
    const byKey = keys.length ? sql`and d.camelot_key = any(${keys}::text[])` : sql``;
    // only what can be queued: no cue track (a window of a file), none without an album, none on a music folder that is
    // not online or marked for deletion; best first. One ranked set, read once (a snapshot: a track the sweep measures
    // meanwhile never moves one already taken), then resolved against the player server in that order.
    const rows = await sql<MixCandidate[]>`
      select c.id, c.album, c.bpm, c.camelot_key, c.tempo
        from (
          select lt.id::text as id, lt.local_album_id::text as album, d.bpm::float8 as bpm, d.camelot_key, lt.artist_guess, lt.local_album_id, d.bpm as exact,
                 case when d.bpm between ${sLo}::numeric and ${sHi}::numeric then 'same'
                      when d.bpm between ${hLo}::numeric and ${hHi}::numeric then 'half' else 'double' end as tempo
            from dj_track_analysis d
            join local_tracks lt on lt.id = d.local_track_id and lt.origin <> 'cue' and lt.local_album_id is not null
            join files f on f.id = lt.audio_file_id and f.status = 'present' and f.library_id = ${src.library_id}
            join scan_roots sr on sr.id = f.scan_root_id and not (sr.enabled and sr.reach in ('offline', 'unmounted'))
           where d.error is null and d.bpm is not null
             and (d.bpm between ${sLo}::numeric and ${sHi}::numeric or d.bpm between ${hLo}::numeric and ${hHi}::numeric
                  or d.bpm between ${dLo}::numeric and ${dHi}::numeric)
             ${byKey}
             and lt.id <> all(${leaveOut}::uuid[])
             and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
        ) c
        left join album_filter_counts afc on afc.album_id = c.local_album_id
        cross join lateral (select ${src.bpm}::numeric * case c.tempo when 'half' then 0.5 when 'double' then 2 else 1 end as target) t
       order by abs(c.exact - t.target) / t.target * 100
              + coalesce((${distances}::numeric[])[array_position(${keys}::text[], c.camelot_key)], ${NO_KEY_DISTANCE}::numeric)
              + case when c.tempo <> 'same' then ${OTHER_TEMPO}::numeric else 0 end
              - case when lower(c.artist_guess) = lower(${src.artist}::text) then ${SAME_ARTIST}::numeric else 0 end
              - case when afc.genres && ${src.genres}::text[] then ${SAME_GENRE}::numeric else 0 end,
                c.id
       limit ${Math.min(limit * MIXES_WELL_CANDIDATES, MIXES_WELL_CANDIDATES_MAX)}`;
    // a limit's worth at a time, each album resolved once for the whole request (its unavailable tracks too), until the
    // limit is filled or the set runs out: a track the server cannot play yet gives way to the next. Never a scan
    // request for a suggestion nobody chose. The player server is asked about MIXES_WELL_REMOTE_ALBUMS albums at most,
    // for about MIXES_WELL_BUDGET_MS; then what was found is the answer.
    const albums = new Map<string, PlayerQueueView | null>();
    const found = new Map<string, QueueTrack>();
    let remote = 0;
    let remoteAlbums = 0;
    const deadline = Date.now() + MIXES_WELL_BUDGET_MS;
    const deps = { sql, boss: null, fetchImpl: ((input, init) => { remote++; return fetch(input, init); }) as typeof fetch };
    const tracks: QueueTrack[] = [];
    let spent = false;
    try {
      for (let i = 0; i < rows.length && tracks.length < limit && !spent; i += limit) {
        const batch = rows.slice(i, i + limit);
        for (const album of [...new Set(batch.map((r) => r.album))]) {
          if (albums.has(album)) continue;
          if (remoteAlbums >= MIXES_WELL_REMOTE_ALBUMS || Date.now() > deadline) {
            spent = true;
            break;
          }
          const before = remote;
          const got = await queueTracks(deps, batch.filter((r) => r.album === album).map((r) => r.id), { requestScan: false, albums });
          if (remote > before) remoteAlbums++;
          for (const t of got) found.set(t.localTrackId, t);
        }
        // in rank order; an album left unresolved when the budget ran out is skipped
        for (const r of batch) {
          if (tracks.length >= limit) break;
          if (!albums.has(r.album)) continue;
          // a track of an album resolved for an earlier batch: from the cache, no lookup
          const t = found.get(r.id) ?? (await queueTracks(deps, [r.id], { requestScan: false, albums }))[0];
          if (t?.available) tracks.push(t);
        }
      }
    } catch (err) {
      if (err instanceof PlayerNotInstalled) throw new ApiError(404, 'Not Found', 'The player is not installed on this server');
      throw err;
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      source,
      items: tracks.slice(0, limit).map((track): DjMixesWellItem => {
        const r = byId.get(track.localTrackId)!;
        return {
          track,
          bpm: oneDecimal(r.bpm),
          camelotKey: r.camelot_key,
          keyMatch: src.camelot_key && r.camelot_key ? camelotCompatible(src.camelot_key, r.camelot_key) : null,
          tempo: r.tempo,
        };
      }),
    };
  });

  fastify.get('/settings/dj', async (): Promise<DjModuleView> => moduleView(getAuthHandle().sql));

  fastify.put('/settings/dj', async (request): Promise<DjModuleView> => {
    sameSite(request);
    const parsed = djModuleSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', 'enabled (true or false) is required');
    await requireFreshStepUp(request);
    const { sql } = getAuthHandle();
    await setDjEnabled(sql, parsed.data.enabled);
    request.log.info({ event: parsed.data.enabled ? 'module.enable' : 'module.disable', module: DJ_MODULE_ID, userId: request.user?.id }, 'dj switched');
    // on: the sweep starts now, not at the next hour
    if (parsed.data.enabled) await queueSweep(request);
    return moduleView(sql);
  });

  fastify.post('/settings/dj/remove-data', async (request): Promise<DjModuleView & { removed: Record<string, number> }> => {
    sameSite(request);
    await requireFreshStepUp(request);
    const { sql } = getAuthHandle();
    // off first: no analysis starts while the rows go
    await setDjEnabled(sql, false);
    const removed = await removeDjData(sql);
    await sql`insert into audit_log (library_id, actor_user_id, action, subject_type, payload)
              values (null, ${request.user?.id ?? null}, 'module.remove_data', 'module', ${JSON.stringify({ module: DJ_MODULE_ID, ...removed })}::text::jsonb)`;
    request.log.info({ event: 'module.remove_data', module: DJ_MODULE_ID, userId: request.user?.id, ...removed }, 'dj data removed');
    return { ...(await moduleView(sql)), removed };
  });
}
