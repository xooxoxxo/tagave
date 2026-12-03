/**
 * Which rip logs belong to which album (Track 4 §4.1): the one lookup the
 * integrity view and the edition badges share, so they never disagree.
 *
 * A log linked to the album (riplog.parse sets local_album_id) belongs to it.
 * A log whose link was lost (a recluster sets it null) belongs to the album
 * whose folder holds it: same folder path and the same music folder (scan
 * root) as one of the album's files.
 */
import { sql } from 'drizzle-orm';
import type { getDb } from '../db.js';

type Db = ReturnType<typeof getDb>;

/** album id → its rip logs' sidecar file ids */
export async function ripLogIdsByAlbum(db: Db, libraryId: string, albumIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (albumIds.length === 0) return out;
  const rows = (await db.execute(sql`
    select la.id::text as album_id, srl.sidecar_file_id::text as log_id
      from local_albums la
      join sidecar_rip_logs srl on srl.library_id = la.library_id
      join sidecar_files sf on sf.id = srl.sidecar_file_id
     where la.library_id = ${libraryId}::uuid
       and la.id in (${sql.join(albumIds.map((id) => sql`${id}::uuid`), sql`, `)})
       and (
         srl.local_album_id = la.id
         or (
           srl.local_album_id is null
           and coalesce(nullif(regexp_replace(sf.rel_path, '/[^/]+$', ''), sf.rel_path), '') = any(coalesce(la.dir_paths, '{}'::text[]))
           and sf.scan_root_id in (
             select f.scan_root_id from local_tracks lt join files f on f.id = lt.audio_file_id where lt.local_album_id = la.id
           )
         )
       )
  `)) as unknown as Array<{ album_id: string; log_id: string }>;
  for (const r of rows) out.set(r.album_id, [...(out.get(r.album_id) ?? []), r.log_id]);
  return out;
}

/** AccurateRip verdicts worst first: one mismatched disc outweighs a verified one */
export const ACCURATERIP_RANK: Record<string, number> = { mismatch: 5, verified: 4, partial: 3, not_in_db: 2, none: 1 };
