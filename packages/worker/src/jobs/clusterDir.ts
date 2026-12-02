import type postgres from 'postgres';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import { cancelQueuedIdentify } from '../lib/cancelIdentify.js';
import { albumsChanged } from '../lib/albumCare.js';
import { scopeHoldState } from '../lib/clusterHold.js';
import { albumKeyLock, files, clusterOverrides, localTracks, scanRoots, sidecarFiles } from '@tagave/db';
import { parseCueSheet, type VirtualTrack, type CueSheet } from '@tagave/core';
import { VARIOUS_ARTISTS, stripTrackNumberPrefix } from '@tagave/shared';
import type { WorkerContext } from '../lib/context.js';
import { fileGate } from '../lib/fileGate.js';
import { isAbsent } from '../lib/folderOffline.js';
import { MUSIC_HANDLERS } from '../lib/musicFiles.js';
import { expandFilesWithCues } from '../lib/cueExpand.js';
import { upsertTracks, type TrackRowInput } from '../lib/trackUpsert.js';
import {
  clusterKey, discDirNumber, discTokenOfFolder, extractYear, extOf,
  filenameDiscPrefix, filenameDiscPrefixesApply, tagDiscsPlausible, normKey,
  relBasename, relDirname, stripDiscTokenFromTitle, titleFromName, trackNoFromName,
} from '../lib/helpers.js';

export interface ClusterDirJobData {
  libraryId: string;
  scanRootId: string;
  /** NFC rel dir the parse batch touched. */
  dirPath: string;
}

interface FileTags {
  album: string | null;
  albumartist: string | null;
  artist: string | null;
  disc: number | null;
  track: number | null;
  title: string | null;
  year: number | null;
}

/** What cluster.dir writes on a local album (besides key, state and updated_at). */
interface AlbumValues {
  titleGuess: string | null;
  artistGuess: string | null;
  /** tag: an album tag or a cue sheet title; folder: titled after its folder */
  titleSource: 'tag' | 'folder' | null;
  yearGuess: number | null;
  /** tag: a file's tags or its cue sheet; folder: the folder name; null: no year */
  yearSource: 'tag' | 'folder' | null;
  dirPaths: string[];
  discCount: number;
  trackCount: number;
  totalDurationMs: number;
  formats: string[];
}

/** The column of every AlbumValues field: a field without one fails to compile. */
export const ALBUM_COLUMNS = {
  titleGuess: 'title_guess',
  artistGuess: 'artist_guess',
  titleSource: 'title_source',
  yearGuess: 'year_guess',
  yearSource: 'year_source',
  dirPaths: 'dir_paths',
  discCount: 'disc_count',
  trackCount: 'track_count',
  totalDurationMs: 'total_duration_ms',
  formats: 'formats',
} as const satisfies Record<keyof AlbumValues, string>;

/** Deadlock and serialization failures: the transaction is worth one more try. */
const RETRYABLE = new Set(['40P01', '40001']);

async function retryOnce<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!RETRYABLE.has((err as { code?: string }).code ?? '')) throw err;
    return fn();
  }
}

interface FileRow {
  id: string;
  relPath: string;
  durationMs: number | null;
  format: string;
  tags: FileTags;
  /** scan.parse has read the file's tags (a row the walk only indexed has none yet) */
  parsed: boolean;
  virtual?: {
    tracks: VirtualTrack[];
    cueRelPath: string;
    sheet: CueSheet;
  };
}

function tagsOf(tagsRaw: unknown): FileTags {
  const common = ((tagsRaw as { common?: Record<string, unknown> } | null)?.common ?? {}) as Record<string, unknown>;
  const str = (k: string): string | null => {
    const v = common[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
    return null;
  };
  const no = (k: string): number | null => {
    const v = common[k] as { no?: unknown } | undefined;
    const n = typeof v?.no === 'number' ? v.no : typeof v?.no === 'string' ? parseInt(v.no, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const yearV = common['year'];
  const track = no('track');
  const albumartist = str('albumartist');
  return {
    album: str('album'),
    // "02. Stephane Pompougnac" on track 2: the ripper wrote the track number
    // into the album artist, which made every track of a compilation its own
    // artist and its own album. The prefix only comes off when it IS the
    // file's track number, so a name that starts with a number stays whole.
    albumartist: albumartist === null ? null : stripTrackNumberPrefix(albumartist, track),
    artist: str('artist'),
    disc: no('disk'),
    track,
    title: str('title'),
    year: typeof yearV === 'number' && yearV > 1000 ? yearV : extractYear(str('date')),
  };
}

/**
 * A cue sheet's bytes, through the file gate, trying the stored spelling,
 * then NFD and NFC (like openVariant in artFetch.ts); null when no spelling
 * opens. Only an absent spelling (isAbsent) tries the next. Anything else
 * throws (an offline folder's FolderOfflineError parks the job, a failed
 * helper fails it): the sheet decides the album's tracks, so cluster.dir
 * must not group the folder without it, and it writes nothing before this.
 */
export async function readCueSheet(scanRootId: string, rootPath: string, relPath: string): Promise<Buffer | null> {
  for (const cand of [relPath, relPath.normalize('NFD'), relPath.normalize('NFC')]) {
    try {
      const bytes = await fileGate().run<Uint8Array>(scanRootId, { op: 'readSmall', path: rootPath + '/' + cand });
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (err) {
      if (!isAbsent(err)) throw err;
      /* try next */
    }
  }
  return null;
}

/**
 * spec LIB-6. Clusters the files of one directory scope into local albums.
 * Scope = the directory itself, or — when the directory (or its siblings)
 * are disc dirs ("CD1", "Disc 2") — the common parent, so multi-disc albums
 * become one cluster.
 */
export async function clusterDirJob(ctx: WorkerContext, data: ClusterDirJobData): Promise<void> {
  // Disc dir ("CD1") → operate on the parent scope.
  const base = relBasename(data.dirPath);
  let scope = data.dirPath !== '' && discDirNumber(base) !== null
    ? relDirname(data.dirPath)
    : data.dirPath;

  // A disc token appended to the album folder itself ("… CD1", "… (Disc 2)")
  // splits one album across sibling folders. When the parent holds two or more
  // such siblings with the same stripped title and different numbers, the
  // scope is the parent and only those siblings are in it — one cluster, one
  // disc per folder. Resolution is a pure function of the stripped title, so
  // every sibling that triggers the job lands on the same scope and key.
  //
  // Only the unambiguous cd/disc/disk spellings merge. "Vol. n" is as often a
  // series as a disc, and merging on it folded whole series into one album on
  // prod ("Guardians of Hellenism, Vol. 2" … "Vol. 14" — ten folders, ten
  // albums, one cluster). A "Vol. n" folder is its own album, and carries no
  // disc number of its own either.
  let siblingDirs: string[] | null = null;
  /** dir → disc number implied by a cd/disc/disk token on the folder name */
  const dirTokenDisc = new Map<string, number>();
  const scopeToken = scope === '' ? null : discTokenOfFolder(relBasename(scope));
  if (scopeToken && scopeToken.kind === 'disc') {
    const parent = relDirname(scope);
    const wanted = normKey(scopeToken.title);
    const group: Array<{ dir: string; disc: number }> = [];
    for (const d of await subdirsOf(ctx, data.scanRootId, parent)) {
      const t = discTokenOfFolder(relBasename(d));
      if (t && t.kind === 'disc' && normKey(t.title) === wanted) group.push({ dir: d, disc: t.disc });
    }
    if (group.length >= 2 && new Set(group.map((g) => g.disc)).size >= 2) {
      scope = parent;
      siblingDirs = group.map((g) => g.dir).sort();
      for (const g of group) dirTokenDisc.set(g.dir, g.disc);
    } else {
      // A lone "… CD2" folder still names its disc (spec: folder token tier).
      dirTokenDisc.set(scope, scopeToken.disc);
    }
  }

  // Files directly in scope + files exactly one level below (disc subdirs);
  // with sibling folders, the same two levels under each sibling.
  // Enforce depth in SQL so scope === '' (root-level loose files or disc folders)
  // never pulls all 500k files + tags_raw JSONB in the scan root into RAM (B-04).
  const prefix = scope === '' ? '' : scope + '/';
  const pathFilter = siblingDirs
    ? or(...siblingDirs.map((d) => {
        const p = d + '/';
        return and(
          like(files.relPath, likeEscape(p) + '%'),
          sql`substring(${files.relPath} from length(${p}) + 1) not like '%/%/%'`,
        );
      }))
    : prefix === ''
      ? sql`(${files.relPath} not like '%/%/%')`
      : and(
          like(files.relPath, likeEscape(prefix) + '%'),
          sql`substring(${files.relPath} from length(${prefix}) + 1) not like '%/%/%'`,
        );
  const candidates = await ctx.db
    .select({
      id: files.id,
      relPath: files.relPath,
      durationMs: files.durationMs,
      tagsRaw: files.tagsRaw,
      status: files.status,
    })
    .from(files)
    .where(and(
      eq(files.scanRootId, data.scanRootId),
      or(eq(files.status, 'present'), eq(files.status, 'error')),
      // only files music groups (its manifest's handlers): a book in an album folder is not a track
      inArray(files.handler, [...MUSIC_HANDLERS]),
      sql`not exists (select 1 from file_deletions fd where fd.file_id = ${files.id}
        and (fd.state = 'holding' or fd.trash_rel_path like '.tagave-trash/upgrade-%'))`,
      pathFilter,
    ));

  const sibSet = siblingDirs ? new Set(siblingDirs) : null;
  const inScopeDir = (dir: string): boolean => {
    if (sibSet) {
      return sibSet.has(dir)
        || (sibSet.has(relDirname(dir)) && discDirNumber(relBasename(dir)) !== null);
    }
    return dir === scope
      || (relDirname(dir) === scope && discDirNumber(relBasename(dir)) !== null);
  };

  const inScope: FileRow[] = [];
  for (const r of candidates) {
    if (inScopeDir(relDirname(r.relPath))) inScope.push(toFileRow(r));
  }
  if (inScope.length === 0) return;

  // A moved file with a new mtime is only recognised after parsing (Tier 2):
  // building an album now would make a new pending album next to the old one.
  // No re-send: pg-boss 'stately' would drop the release's own send, and the
  // release sends one anyway once the hold ends (parsed, or after an hour).
  if ((await scopeHoldState(ctx, inScope.map((f) => f.id))) === 'held') {
    ctx.logger.info({ scope }, 'cluster.dir: folder held until its new files are checked for moves');
    return;
  }

  // Library care (rr85): every album this run touches gets its gaps
  // rechecked at the end — the albums the files sit on now, the ones they
  // land on, the ones removed.
  const touchedAlbums = new Set(((await ctx.sql`
    select distinct local_album_id::text as id from local_tracks
     where audio_file_id = any(${inScope.map((f) => f.id)}::uuid[]) and local_album_id is not null`) as unknown as Array<{ id: string }>)
    .map((r) => r.id));

  /**
   * Disc number per file (spec: cue sheet > tag disk.no > disc subfolder >
   * folder disc token > "n-tt" filename prefix > unknown). null keeps the
   * existing meaning: "no disc information", read as disc 1 downstream.
   * The weakest tier is gated on the whole cluster looking like a real box
   * set — see filenameDiscPrefixesApply; a 3-CD set whose disc 1 is
   * unprefixed still qualifies on discs 2 and 3.
   */
  const resolveDiscs = (files: FileRow[]): Map<string, number | null> => {
    const prefixApplies = filenameDiscPrefixesApply(files.map((f) => relBasename(f.relPath)));
    // Tags that put each file's track number into disk.no are not discs.
    const tagsPlausible = tagDiscsPlausible(files.map((f) => ({ disc: f.tags.disc, track: f.tags.track })));

    const out = new Map<string, number | null>();
    for (const f of files) {
      const dir = relDirname(f.relPath);
      let disc: number | null = f.virtual?.sheet.discNumber ?? (tagsPlausible ? f.tags.disc : null) ?? null;
      if (disc === null) disc = discDirNumber(relBasename(dir));
      if (disc === null) disc = dirTokenDisc.get(dir) ?? null;
      if (disc === null && prefixApplies) disc = filenameDiscPrefix(relBasename(f.relPath))?.disc ?? null;
      out.set(f.id, disc);
    }
    return out;
  };

  // Load and parse cue files (spec XO-314). Get scan root path for file I/O.
  const roots = await ctx.db
    .select({ id: scanRoots.id, path: scanRoots.path })
    .from(scanRoots)
    .where(eq(scanRoots.id, data.scanRootId));
  const rootPath = roots[0]?.path;

  if (rootPath) {
    const scopeDirs = [...new Set(inScope.map((f) => relDirname(f.relPath)))];
    const prefix = scope === '' ? '' : scope + '/';
    const cueSidecars = await ctx.db
      .select({ relPath: sidecarFiles.relPath })
      .from(sidecarFiles)
      .where(and(
        eq(sidecarFiles.scanRootId, data.scanRootId),
        eq(sidecarFiles.kind, 'cue'),
        prefix === '' ? undefined : like(sidecarFiles.relPath, prefix.replaceAll('%', '\\%').replaceAll('_', '\\_') + '%'),
      ));

    // Parse cues, filtering to scope dirs
    const cueInfos: Array<{ relPath: string; sheet: CueSheet }> = [];
    for (const sc of cueSidecars) {
      const cueDir = relDirname(sc.relPath);
      if (!scopeDirs.includes(cueDir)) continue;

      const bytes = await readCueSheet(data.scanRootId, rootPath, sc.relPath);

      if (!bytes) {
        ctx.logger.warn({ cue: sc.relPath }, 'cue file not accessible');
        continue;
      }

      try {
        const sheet = parseCueSheet(bytes);
        cueInfos.push({ relPath: sc.relPath, sheet });
      } catch (err) {
        ctx.logger.warn({ cue: sc.relPath, error: String(err) }, 'failed to parse cue sheet');
      }
    }

    // Expand files with cues
    if (cueInfos.length > 0) {
      const expanded = expandFilesWithCues(inScope, cueInfos);
      for (const [fileId, cueData] of expanded) {
        const f = inScope.find((x) => x.id === fileId);
        if (f) {
          f.virtual = cueData;
          ctx.logger.info(
            {
              relPath: f.relPath,
              cue: cueData.cueRelPath,
              tracks: cueData.tracks.length,
            },
            'expanded file with cue sheet',
          );
        }
      }
    }
  }

  // Owner overrides pin files to albums regardless of rules (IDN-4).
  const overrides = await ctx.db
    .select({ audioFileId: clusterOverrides.audioFileId, localAlbumId: clusterOverrides.localAlbumId })
    .from(clusterOverrides)
    .where(inArray(clusterOverrides.audioFileId, inScope.map((f) => f.id)));
  const pinned = new Map(overrides.map((o) => [o.audioFileId, o.localAlbumId]));

  // Group by album tag first; the artist identity of a cluster is decided
  // per album AFTER seeing every member, so VA compilations (per-track
  // artists, no albumartist) stay one cluster instead of one per artist —
  // same >3-distinct-artists rule the 2026-08 archive cleanup validated on
  // this collection (M0 decisions doc).
  // Cue sheet title serves as album when file has no tag (spec XO-314).
  // Whenever the scope spans discs, "Liebe ist fur alle da CD1"/"… CD2" album
  // tags name the same album — the disc token comes off the tag too, or the
  // halves group apart and never become one cluster. That is true of sibling
  // folders AND of the plain "Album/CD1", "Album/CD2" layout, where the tags
  // carry the token just as often (prod: "Final Fantasy VI Original Sound
  // Version [Disc 1]" / "… CD2" / "… (Disc 3)" under one album folder, three
  // clusters instead of one).
  //
  // The test is what the in-scope FILES show, never which directory triggered
  // the job: cluster_key is derived from the album key, so the job must reach
  // the same answer whether it was handed "Album", "Album/CD1" or "Album/CD2".
  const spansDiscDirs = inScope.some((f) => {
    const dir = relDirname(f.relPath);
    return dir !== scope && discDirNumber(relBasename(dir)) !== null;
  });
  const scopeSpansDiscs = siblingDirs !== null || spansDiscDirs;
  const stripDiscToken = (title: string): string =>
    scopeSpansDiscs ? stripDiscTokenFromTitle(title) : title;

  interface Group { albumKey: string; artistKey: string; files: FileRow[]; dirs: Set<string>; various: boolean; untagged?: boolean }
  const byAlbum = new Map<string, FileRow[]>();
  const loose: FileRow[] = [];
  const untagged: FileRow[] = [];
  for (const f of inScope) {
    if (pinned.has(f.id)) continue;
    const albumTag = f.tags.album ?? (f.virtual?.sheet.title ?? null);
    if (!albumTag) {
      // A parsed file without an album tag used to stay a loose track row,
      // in no album, and so in no list, search or Library care issue (QA
      // 2026-10-26 Q-05). The folder's untagged files form one album of
      // their own, named after the folder. A row not parsed yet stays loose:
      // its tags are unknown, and the re-cluster after parsing places it. So
      // does a file without a duration (null or 0 ms): a damaged or empty
      // file would make an album of nothing ("Broken", 0 ms).
      (f.parsed && (f.durationMs ?? 0) > 0 ? untagged : loose).push(f);
      continue;
    }
    const albumKey = normKey(stripDiscToken(albumTag));
    const arr = byAlbum.get(albumKey);
    if (arr) arr.push(f);
    else byAlbum.set(albumKey, [f]);
  }
  const groups = new Map<string, Group>();
  for (const [albumKey, files] of byAlbum) {
    const albumartists = new Set(files.map((f) => f.tags.albumartist).filter(Boolean).map((a) => normKey(a as string)));
    const artists = new Set(files.map((f) => f.tags.artist).filter(Boolean).map((a) => normKey(a as string)));
    const assign = (artistKey: string, fs: FileRow[], various = false) => {
      const key = albumKey + '\n' + artistKey;
      let g = groups.get(key);
      if (!g) {
        g = { albumKey, artistKey, files: [], dirs: new Set(), various };
        groups.set(key, g);
      }
      for (const f of fs) {
        g.files.push(f);
        g.dirs.add(relDirname(f.relPath));
      }
    };
    if (albumartists.size > 0) {
      // Albumartist is authoritative when present; files without it join the
      // sole albumartist cluster rather than splintering.
      if (albumartists.size === 1) {
        assign([...albumartists][0] as string, files);
      } else if ((albumartists.size > 3 || new Set(files.map((f) => relDirname(f.relPath))).size === 1)
        && files.every((f) => !f.tags.albumartist || !f.tags.artist
          || normKey(f.tags.albumartist) === normKey(f.tags.artist))) {
        // Taggers that copy each track's artist into ALBUMARTIST make a
        // compilation look like one album per artist. Distinct album artists
        // that are exactly the track artists is a compilation: always when
        // the files share one folder and one album title (a 2-3 artist split
        // or compilation), and across folders from the same >3 rule as
        // untagged VA below.
        assign('various artists', files, true);
      } else {
        for (const f of files) {
          assign(normKey(f.tags.albumartist ?? f.tags.artist ?? ''), [f]);
        }
      }
    } else if (artists.size > 3) {
      assign('various artists', files, true);
    } else {
      for (const f of files) assign(normKey(f.tags.artist ?? ''), [f]);
    }
  }

  // One tagged album in the folder and untagged files beside it is most
  // often an album with a track that lost its album tag: the files join it,
  // unless one names a different artist. With two or more tagged albums
  // there is no telling which one they belong to, so they stay a folder
  // album of their own.
  const tagged = [...groups.values()];
  const only = tagged.length === 1 ? tagged[0]! : null;
  if (only && untagged.length > 0 && untagged.every((f) => {
    const a = f.tags.albumartist ?? f.tags.artist;
    return only.various || !a || normKey(a) === only.artistKey;
  })) {
    for (const f of untagged.splice(0)) {
      only.files.push(f);
      only.dirs.add(relDirname(f.relPath));
    }
  }

  if (untagged.length > 0) {
    // The album key '' never comes from a tag (normKey of a non-blank album
    // title is never blank), and the artist key names the group: tagging the
    // files later gives them a real key, and carryOverRekeyedAlbum keeps the
    // album's id across that change.
    groups.set(UNTAGGED_ARTIST_KEY, {
      albumKey: '', artistKey: UNTAGGED_ARTIST_KEY, files: untagged,
      dirs: new Set(untagged.map((f) => relDirname(f.relPath))), various: false, untagged: true,
    });
  }

  /** an album this run inserted (not one that already existed) */
  let created = false;
  for (const g of groups.values()) {
    const dirPaths = [...g.dirs].sort();
    const ckey = clusterKey(data.libraryId, dirPaths, g.albumKey, g.artistKey);

    const sample = g.files.find((f) => f.tags.album) ?? g.files[0]!;
    const discs = resolveDiscs(g.files);
    const discNos = new Set<number>();
    let totalDuration = 0;
    const formats = new Set<string>();
    let trackCount = 0;
    for (const f of g.files) {
      discNos.add(discs.get(f.id) ?? 1);
      totalDuration += f.durationMs ?? 0;
      formats.add(f.format);
      // Track count: sum of virtual tracks per file, or 1 if plain file
      trackCount += f.virtual ? f.virtual.tracks.length : 1;
    }

    const tagYear = g.files.map((f) => f.tags.year).find((y) => y !== null)
      ?? g.files.map((f) => f.virtual?.sheet.date ?? null).find((y) => y !== null) ?? null;
    const folderYear = tagYear === null ? extractYear(relBasename(dirPaths[0] ?? '')) ?? null : null;

    const albumValues: AlbumValues = {
      titleGuess: g.untagged
        ? folderTitle(siblingDirs !== null && scopeToken ? scopeToken.title : relBasename(scope))
        : sample.tags.album
          ? stripDiscToken(sample.tags.album)
          : sample.virtual?.sheet.title ?? null,
      // Every tagged group was keyed on an album tag or a cue sheet title.
      // Untagged files folded into the folder's lone tagged album take 'tag'
      // too: the album's title still comes from that tagged group.
      titleSource: g.untagged ? 'folder' : 'tag',
      artistGuess: g.various
        ? VARIOUS_ARTISTS
        : g.untagged
          ? soleArtist(g.files)
          : sample.tags.albumartist ?? sample.tags.artist ?? sample.virtual?.sheet.performer ?? null,
      yearGuess: tagYear ?? folderYear,
      yearSource: tagYear !== null ? 'tag' : folderYear !== null ? 'folder' : null,
      dirPaths,
      discCount: discNos.size,
      trackCount,
      totalDurationMs: totalDuration,
      formats: [...formats].sort(),
      // updated_at is now(): Postgres' clock, not this worker's.
      // cluster.repairDiscs takes its `since` marker from select now() and
      // then asks which albums were written after it; a worker whose clock
      // trails the database would stamp its own re-clusters as older than the
      // sweep that caused them.
    };

    // Idempotent upsert by (library_id, cluster_key): unchanged clusters keep
    // id/state/history. It is a real ON CONFLICT (migration 0025 owns the
    // unique index) because two sibling folders of the same album can be
    // clustered concurrently — a select-then-insert let both jobs miss and
    // both insert, leaving two rows nothing could reconcile. state is set on
    // insert only; an existing album keeps whatever it reached.
    await carryOverRekeyedAlbum(ctx, data.libraryId, ckey, g.files.map((f) => f.id));

    // The upsert and the album's tracks commit together under the album key
    // lock: a new album is never visible without its tracks, and a concurrent
    // zero-track sweep (retireEmptyAlbums) waits for the lock instead of
    // deleting an album that is being filled.
    //
    // Every album row the transaction writes is locked up front, in id order:
    // the album of this key (when it exists) and the albums the files' track
    // rows sit on now (the relink clears their tracks_linked_at). Two jobs
    // whose files swapped albums then queue on the same order instead of
    // each holding one album row and waiting for the other's. A deadlock or
    // serialization failure that still happens is retried once.
    const fileIds = g.files.map((f) => f.id);
    const columns = Object.fromEntries(
      (Object.keys(ALBUM_COLUMNS) as Array<keyof AlbumValues>).map((k) => [ALBUM_COLUMNS[k], albumValues[k]]),
    );
    await retryOnce(() => ctx.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${albumKeyLock(data.libraryId, ckey)}, 0))`;
      await tx`
        select id from local_albums
         where id in (select local_album_id from local_tracks where audio_file_id = any(${fileIds}::uuid[]) and local_album_id is not null)
            or (library_id = ${data.libraryId} and cluster_key = ${ckey})
         order by id
           for update`;
      const [row] = await tx`
        insert into local_albums ${tx({ library_id: data.libraryId, cluster_key: ckey, state: 'pending', ...columns })}
        on conflict (library_id, cluster_key) do update set ${tx(columns)}, updated_at = now()
        returning id::text as id, (xmax = 0) as inserted`;
      if (!row) throw new Error('local_albums upsert returned no row');
      if (row['inserted'] === true) created = true;
      touchedAlbums.add(row['id'] as string);
      await replaceTracks(ctx, row['id'] as string, g.files, discs, tx);
    }));
  }

  // Loose tracks: local_tracks rows with no album (spec LIB-6).
  if (loose.length > 0) await replaceTracks(ctx, null, loose, resolveDiscs(loose));

  // Pinned files keep their override album; refresh their track rows there.
  for (const [fileId, albumId] of pinned) {
    const f = inScope.find((x) => x.id === fileId);
    if (f) await replaceTracks(ctx, albumId ?? null, [f], resolveDiscs([f]));
  }
  // An album built from pins (a split-off copy, albums merged into one) is
  // never upserted above, so its counters come from its track rows here —
  // otherwise a rescan of one of its folders would leave them stale.
  const pinnedAlbums = [...new Set([...pinned.values()].filter((id): id is string => !!id))];
  if (pinnedAlbums.length > 0) {
    await refreshAlbumCounters(ctx, pinnedAlbums);
    await refreshPinnedAlbumNames(ctx, pinnedAlbums);
  }

  const touchedDirs = new Set<string>([scope, ...(siblingDirs ?? [])]);
  for (const f of inScope) touchedDirs.add(relDirname(f.relPath));
  const { reaped, superseded } = await retireEmptyAlbums(ctx, data.libraryId, scope, [...touchedDirs]);
  if (superseded.length > 0) {
    ctx.logger.info({ scope, retired: superseded }, 'retired superseded local albums');
  }
  // Identify jobs queued for the albums just removed would only find them gone.
  // Best effort: a job that slips through stops quietly on its own.
  const removedIds = [...reaped, ...superseded].map((r) => r.id);
  for (const id of [...pinnedAlbums, ...removedIds]) touchedAlbums.add(id);
  // The set-based gaps now (the gaps of removed albums resolve). The quality
  // check is queued only when an album past identification changed: a rescan
  // or a re-cluster after an operation. A first scan's pending albums, folder
  // by folder, are left to scan.root's library-wide check at its end.
  const decided = touchedAlbums.size > 0 && ((await ctx.sql`
    select 1 from local_albums where id = any(${[...touchedAlbums]}::uuid[]) and state <> 'pending' limit 1`) as unknown as unknown[]).length > 0;
  await albumsChanged(ctx, data.libraryId, [...touchedAlbums], { queue: decided });
  if (removedIds.length > 0) {
    try {
      await cancelQueuedIdentify(ctx, removedIds);
    } catch (err) {
      ctx.logger.warn({ scope, err: (err as Error).message }, 'could not cancel identify jobs of removed albums');
    }
  }

  // A new album is identified soon after the scan that found it, not at the
  // next five-minute sweep. One identify.sweep top-up per library, throttled
  // to a 30 s slot (singletonNextSlot keeps one more for the next slot, so
  // an album made just after a sweep started is not missed): the sweep picks
  // the pending albums itself and stops at its low-water mark, so a first
  // scan of tens of thousands of folders sends a sweep every 30 s at most,
  // never one identify job per album past the queue's cap. Best effort: the
  // scheduled sweep still covers a send that fails.
  if (created) {
    try {
      await ctx.boss.send('identify.sweep', { libraryId: data.libraryId, topUp: true }, {
        singletonKey: identifySweepKey(data.libraryId),
        singletonSeconds: 30,
        singletonNextSlot: true,
        startAfter: 15,
      });
    } catch (err) {
      ctx.logger.warn({ scope, err: (err as Error).message }, 'could not queue identification of the new albums');
    }
  }

  ctx.logger.debug(
    { scope, siblingDirs, groups: groups.size, untagged: untagged.length, loose: loose.length, pinned: pinned.size, created },
    'clustered directory',
  );
}

/** The artist key of a folder's files without album tags (see clusterDirJob). */
const UNTAGGED_ARTIST_KEY = '\u0000untagged';

/** Same key the Jobs page uses to retry the sweep (api › lib/jobView.ts). */
export const identifySweepKey = (libraryId: string): string => `identify.sweep:${libraryId}`;

/**
 * An album title from a folder name: "bjork_homogenic" reads "bjork
 * homogenic". Underscores only stand for spaces in a name without any.
 * null for the top of a root, which has no name of its own.
 */
export function folderTitle(name: string): string | null {
  const t = (/\s/.test(name) ? name : name.replaceAll('_', ' ')).replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
}

/** The one artist every untagged file that names one agrees on; null otherwise. */
function soleArtist(files: FileRow[]): string | null {
  const names = files.map((f) => f.tags.albumartist ?? f.tags.artist).filter((a): a is string => !!a);
  if (names.length === 0) return null;
  return new Set(names.map((a) => normKey(a))).size === 1 ? names[0]! : null;
}

export { albumKeyLock };

/**
 * The zero-track albums one cluster.dir run removes.
 *
 * reaped: clusters in scope that lost every track to regrouping are dead
 * weight; only untouched states are safe to reap.
 *
 * superseded: merging sibling folders supersedes the per-folder clusters they
 * used to form, and those are exactly the ones the query above cannot reach:
 * a new cluster_key means a new row, the old row keeps whatever state it
 * reached (the two-CD bug left both halves 'matched' against a one-disc
 * release), and its dir_paths name the sibling folder, never the parent
 * scope. So the directories this run actually touched are swept for
 * zero-track clusters in any state — nothing owns those files any more.
 */
export async function retireEmptyAlbums(
  ctx: Pick<WorkerContext, 'sql'>,
  libraryId: string,
  scope: string,
  touchedDirs: string[],
): Promise<{ reaped: Array<{ id: string }>; superseded: Array<{ id: string; state: string; title_guess: string | null }> }> {
  // Candidates first, then one delete per album under its key lock, with
  // the emptiness checked again after the lock: a job filling the album holds
  // that lock until its tracks commit. A plain delete ... where not exists
  // would wait on the filler's row lock and then delete anyway (the re-check
  // after a row lock wait does not re-run the subquery on a fresh snapshot),
  // taking the just-committed tracks with it by cascade.
  const candidates = (await ctx.sql`
    select la.id::text as id, la.cluster_key as "clusterKey",
           (la.state in ('pending', 'unidentified') and (${scope}::text = '' or la.dir_paths && ARRAY[${scope}]::text[])) as reap
      from local_albums la
     where la.library_id = ${libraryId}
       and ((la.state in ('pending', 'unidentified') and (${scope}::text = '' or la.dir_paths && ARRAY[${scope}]::text[]))
            or la.dir_paths && ${touchedDirs}::text[])
       and not exists (select 1 from local_tracks lt where lt.local_album_id = la.id)
     order by la.cluster_key`) as unknown as Array<{ id: string; clusterKey: string; reap: boolean }>;
  const reaped: Array<{ id: string }> = [];
  const superseded: Array<{ id: string; state: string; title_guess: string | null }> = [];
  for (const c of candidates) {
    const gone = (await ctx.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${albumKeyLock(libraryId, c.clusterKey)}, 0))`;
      return tx`
        delete from local_albums la
         where la.id = ${c.id}
           and ((la.state in ('pending', 'unidentified') and (${scope}::text = '' or la.dir_paths && ARRAY[${scope}]::text[]))
                or la.dir_paths && ${touchedDirs}::text[])
           and not exists (select 1 from local_tracks lt where lt.local_album_id = la.id)
        returning la.id::text as id, la.state, la.title_guess`;
    })) as unknown as Array<{ id: string; state: string; title_guess: string | null }>;
    const row = gone[0];
    if (!row) continue;
    if (c.reap) reaped.push({ id: row.id });
    else superseded.push(row);
  }
  return { reaped, superseded };
}

/**
 * A rule change (numbered album artists, copied album artists) gives files a
 * new cluster key. Without this the upsert would create a fresh 'pending'
 * album and the superseded sweep would delete the old one in any state, its
 * match, history and album locks with it (33 numbered albums on prod alone).
 *
 * When no album holds the new key yet and the group's files currently belong
 * to albums that this group takes over completely (every file of theirs is
 * in it, so the sweep would retire them), the best of them — matched first,
 * then the most files — is re-keyed to the new key and the upsert lands on
 * it: same id, same history. If the group is larger than what that album
 * held, its match described fewer files, so identification starts over (the
 * id and history stay). The other albums absorbed into the group hand their
 * album locks to their files (track scope by audio file id) before the sweep
 * removes them. Pinned albums (merged, split-off) never take part.
 */
export async function carryOverRekeyedAlbum(
  ctx: Pick<WorkerContext, 'sql' | 'logger'>,
  libraryId: string,
  newKey: string,
  fileIds: string[],
): Promise<void> {
  if (fileIds.length === 0) return;
  const existing = await ctx.sql`
    select 1 from local_albums where library_id = ${libraryId} and cluster_key = ${newKey} limit 1`;
  if (existing.length > 0) return;

  // Albums holding these files now, with how many of their files are in the
  // group and how many they hold in all.
  const owners = (await ctx.sql`
    select la.id::text as id, la.state, la.cluster_key as "clusterKey", la.identify_reason as "identifyReason",
           count(distinct lt.audio_file_id) filter (where lt.audio_file_id = any(${fileIds}::uuid[]))::int as inside,
           -- only live files: an album that already had a missing track, or
           -- whose files left behind went missing, still carries over (a partial move)
           count(distinct lt.audio_file_id) filter (where af.status in ('present', 'error'))::int as total
      from local_albums la
      join local_tracks lt on lt.local_album_id = la.id
      join files af on af.id = lt.audio_file_id
     where la.library_id = ${libraryId}
       and la.cluster_key not like 'split:%'
       and la.cluster_key not like 'merge:%'
       and la.id in (select local_album_id from local_tracks where audio_file_id = any(${fileIds}::uuid[]) and local_album_id is not null)
     group by la.id`) as unknown as Array<{ id: string; state: string; clusterKey: string; identifyReason: string | null; inside: number; total: number }>;
  const absorbed = owners.filter((o) => o.inside === o.total && o.clusterKey !== newKey);
  if (absorbed.length === 0) return;
  const keep = [...absorbed].sort((a, b) =>
    Number(b.state === 'matched') - Number(a.state === 'matched') || b.inside - a.inside)[0]!;
  const grows = fileIds.length > keep.total;
  // An album given up on for want of tags (a folder of untagged files) that
  // now regroups under real tags has something to search with: try again.
  const retag = keep.state === 'unidentified' && keep.identifyReason === 'no_tags';

  try {
    await ctx.sql`
      update local_albums set
        cluster_key = ${newKey},
        ${grows && keep.state === 'matched'
          ? ctx.sql`state = 'pending', release_id = null, release_group_id = null, identify_reason = null, tracks_linked_at = null,`
          // last_identify_at too: the sweep's 6 h retry rule would hold it
          : retag ? ctx.sql`state = 'pending', identify_reason = null, last_identify_at = null,` : ctx.sql``}
        updated_at = now()
      where id = ${keep.id}
        and not exists (select 1 from local_albums o where o.library_id = ${libraryId} and o.cluster_key = ${newKey})`;
  } catch (err) {
    // a concurrent job took the key first; its row is the album now
    if ((err as { code?: string }).code !== '23505') throw err;
    return;
  }

  for (const other of absorbed) {
    if (other.id === keep.id) continue;
    await ctx.sql`
      insert into field_locks (library_id, scope, scope_id, field, value, reason, created_by, created_at)
      select fl.library_id, 'track', lt.audio_file_id, fl.field, fl.value,
             coalesce(fl.reason, 'kept from an album that regrouped into another'), fl.created_by, fl.created_at
        from field_locks fl
        join (select distinct audio_file_id from local_tracks where local_album_id = ${other.id}) lt on true
       where fl.scope = 'album' and fl.scope_id = ${other.id}`;
    await ctx.sql`delete from field_locks where scope = 'album' and scope_id = ${other.id}`;
  }
  ctx.logger.info({ albumId: keep.id, from: keep.clusterKey, absorbed: absorbed.length, grows }, 'album re-keyed by a clustering rule change; id and history kept');
}

/**
 * track_count, duration, formats, disc count and folders of albums from their
 * track rows. dir_paths is the union of the folders its files live in (an
 * album merged from several folders lists them all).
 */
export async function refreshAlbumCounters(ctx: Pick<WorkerContext, 'sql'>, albumIds: string[]): Promise<void> {
  if (albumIds.length === 0) return;
  await ctx.sql`
    update local_albums la set
      track_count = s.n,
      total_duration_ms = s.dur,
      formats = s.formats,
      disc_count = greatest(s.discs, 1),
      dir_paths = s.dirs,
      updated_at = now()
    from (
      select lt.local_album_id as id,
             count(*)::int as n,
             coalesce(sum(lt.duration_ms), 0)::int as dur,
             coalesce(array_agg(distinct lower(regexp_replace(af.rel_path, '^.*\.', ''))) filter (where af.rel_path like '%.%'), '{}') as formats,
             count(distinct coalesce(lt.disc_no, 1))::int as discs,
             array_agg(distinct case when strpos(af.rel_path, '/') = 0 then '' else regexp_replace(af.rel_path, '/[^/]*$', '') end) as dirs
        from local_tracks lt join files af on af.id = lt.audio_file_id
       where lt.local_album_id = any(${albumIds}::uuid[])
       group by lt.local_album_id
    ) s
    where la.id = s.id`;
}

/**
 * The title, album artist and year a pinned album should show, from the tags
 * of every file it holds: a value changes only when all the files agree on
 * it, and a file without the tag never blanks one. Null means keep the
 * current value.
 */
export function agreedAlbumNames(files: FileTags[]): { title: string | null; artist: string | null; year: number | null } {
  const agreed = <T>(values: Array<T | null>, key: (v: T) => string): T | null => {
    if (values.length === 0 || values.some((v) => v === null)) return null;
    const first = values[0] as T;
    return values.every((v) => key(v as T) === key(first)) ? first : null;
  };
  return {
    title: agreed(files.map((f) => f.album), (v) => normKey(v)),
    artist: agreed(files.map((f) => f.albumartist), (v) => normKey(v)),
    year: agreed(files.map((f) => f.year), (v) => String(v)),
  };
}

/**
 * An album built from pins (merged folders, a split-off copy) is never
 * upserted from tags, so its title and artist stayed what the merge picked
 * even after the owner wrote new tags to every file ("The Last Tycoon [2008]"
 * by "Various Artists" after the files were tagged "The Last Tycoon" by
 * "Peter Moren"). Bring them in line when the files agree.
 */
export async function refreshPinnedAlbumNames(ctx: Pick<WorkerContext, 'sql'>, albumIds: string[]): Promise<void> {
  if (albumIds.length === 0) return;
  const rows = (await ctx.sql`
    select lt.local_album_id as id, af.tags_raw, la.title_guess, la.artist_guess, la.year_guess
      from local_tracks lt
      join files af on af.id = lt.audio_file_id
      join local_albums la on la.id = lt.local_album_id
     where lt.local_album_id = any(${albumIds}::uuid[])`) as unknown as Array<{
    id: string; tags_raw: unknown; title_guess: string | null; artist_guess: string | null; year_guess: number | null;
  }>;
  const byAlbum = new Map<string, { current: { title: string | null; artist: string | null; year: number | null }; files: FileTags[] }>();
  for (const r of rows) {
    const raw = typeof r.tags_raw === 'string' ? JSON.parse(r.tags_raw) : r.tags_raw;
    const entry = byAlbum.get(r.id) ?? { current: { title: r.title_guess, artist: r.artist_guess, year: r.year_guess }, files: [] };
    entry.files.push(tagsOf(raw));
    byAlbum.set(r.id, entry);
  }
  for (const [id, { current, files }] of byAlbum) {
    const next = agreedAlbumNames(files);
    const title = next.title ?? current.title;
    const artist = next.artist ?? current.artist;
    const year = next.year ?? current.year;
    if (title === current.title && artist === current.artist && year === current.year) continue;
    await ctx.sql`
      update local_albums
         set title_guess = ${title}, artist_guess = ${artist}, year_guess = ${year}, updated_at = now()
       where id = ${id}`;
  }
}

/** LIKE is used for path prefixes; the archive has folders with '%' and '_'. */
function likeEscape(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * Directories one level under `parent` that hold audio files (directly or in
 * a disc subfolder). Postgres does the distinct, so an artist folder costs one
 * small result set rather than every row under it.
 */
async function subdirsOf(ctx: WorkerContext, scanRootId: string, parent: string): Promise<string[]> {
  const prefix = parent === '' ? '' : parent + '/';
  const rows = (await ctx.sql`
    select distinct case when strpos(rel_path, '/') = 0 then ''
                         else regexp_replace(rel_path, '/[^/]*$', '') end as dir
    from files
    where scan_root_id = ${scanRootId}
      and status in ('present', 'error')
      and rel_path like ${likeEscape(prefix) + '%'}`) as unknown as Array<{ dir: string }>;
  const out = new Set<string>();
  for (const r of rows) {
    let d = r.dir;
    if (parent !== '' && !d.startsWith(prefix)) continue;
    // Walk up to the child of `parent` (a file may sit in "…/Album CD1/CD1").
    while (d !== '' && relDirname(d) !== parent) d = relDirname(d);
    if (d !== '' && relDirname(d) === parent) out.add(d);
  }
  return [...out];
}

function toFileRow(r: { id: string; relPath: string; durationMs: number | null; tagsRaw: unknown }): FileRow {
  return {
    id: r.id,
    relPath: r.relPath,
    durationMs: r.durationMs,
    format: extOf(relBasename(r.relPath)).slice(1),
    tags: tagsOf(r.tagsRaw),
    parsed: r.tagsRaw != null,
  };
}

/** The title a cue track gets when its sheet names none (core's virtualTracksForFile). */
const CUE_FALLBACK_TITLE = /^Track [0-9]+$/;

async function replaceTracks(
  ctx: WorkerContext,
  albumId: string | null,
  files: FileRow[],
  discs: Map<string, number | null>,
  inTx?: postgres.TransactionSql<any>,
): Promise<void> {
  // null disc_no keeps meaning "no disc information" for an ordinary
  // single-disc album. Inside a cluster that spans discs the distinction is
  // gone — an unnumbered file is disc 1 of the set (a box set whose disc 1
  // carries no "n-tt" prefix) — so it is written out, and every reader sees a
  // disc number on every track of a multi-disc album.
  const multiDisc = new Set([...discs.values()].map((d) => d ?? 1)).size >= 2;

  const rows: TrackRowInput[] = [];

  for (const f of files) {
    const name = relBasename(f.relPath);
    const discNo = discs.get(f.id) ?? (multiDisc ? 1 : null);

    if (f.virtual) {
      // Virtual tracks: one row per track from the cue sheet
      const vt = f.virtual;
      for (const track of vt.tracks) {
        rows.push({
          localAlbumId: albumId,
          audioFileId: f.id,
          discNo,
          trackNo: track.number,
          titleGuess: track.title ?? `Track ${track.number}`,
          // A cue track without a TITLE gets a generated "Track NN".
          titleSource: !track.title || CUE_FALLBACK_TITLE.test(track.title) ? 'none' : 'tag',
          artistGuess: track.performer ?? f.tags.artist ?? f.tags.albumartist ?? null,
          durationMs: track.durationMs,
          origin: 'cue',
          cueStartMs: track.startMs,
          cueRelPath: vt.cueRelPath,
        });
      }
    } else {
      // Plain file: one row
      rows.push({
        localAlbumId: albumId,
        audioFileId: f.id,
        discNo,
        trackNo: f.tags.track ?? filenameDiscPrefix(name)?.track ?? trackNoFromName(name),
        titleGuess: f.tags.title ?? titleFromName(name),
        titleSource: f.tags.title ? 'tag' : 'filename',
        artistGuess: f.tags.artist ?? f.tags.albumartist ?? null,
        durationMs: f.durationMs,
        origin: 'file',
        cueStartMs: null,
        cueRelPath: null,
      });
    }
  }

  // Upsert in place under a per-album lock (see lib/trackUpsert.ts): track
  // ids, canonical links and player map rows survive every re-cluster.
  const lockKey = albumId ?? `loose:${files.map((f) => f.id).sort()[0] ?? ''}`;
  await upsertTracks(ctx, lockKey, files.map((f) => f.id), rows, inTx);
}
