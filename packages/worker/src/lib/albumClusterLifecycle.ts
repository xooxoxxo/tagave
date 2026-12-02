import { albumKeyLock } from '@tagave/db';
import { stripTrackNumberPrefix } from '@tagave/shared';
import type { WorkerContext } from './context.js';
import { extractYear, normKey } from './helpers.js';

export interface FileTags {
  album: string | null;
  albumartist: string | null;
  artist: string | null;
  disc: number | null;
  track: number | null;
  title: string | null;
  year: number | null;
}

export function tagsOf(tagsRaw: unknown): FileTags {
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
