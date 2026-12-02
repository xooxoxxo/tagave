/**
 * Shared post-mutation Library Care refresh ("these albums changed", rr85).
 * Deduplicates and sorts album IDs, recomputes album-level gaps synchronously,
 * and queues a scoped `gaps.recompute` job for tag-lint quality flags.
 */
import type postgres from 'postgres';
import { recomputeAlbumGaps } from './albumGaps.js';

type Sql = postgres.Sql<any>;

export interface AlbumCareLogger {
  warn: (obj: object, msg: string) => void;
}

export type QueueGapsRecompute = (libraryId: string, albumIds: string[]) => Promise<unknown>;

export async function notifyAlbumsChanged(
  sql: Sql,
  queueGapsRecompute: QueueGapsRecompute | null,
  log: AlbumCareLogger | undefined,
  libraryId: string,
  albumIds: ReadonlyArray<string | null | undefined>,
  opts: { queue?: boolean } = {},
): Promise<void> {
  const ids = [...new Set(albumIds.filter((id): id is string => !!id))].sort();
  if (ids.length === 0) return;
  try {
    await recomputeAlbumGaps(sql, libraryId, ids);
  } catch (err) {
    log?.warn({ err: (err as Error).message, libraryId, albumIds: ids }, 'could not recheck Library care for the changed albums');
  }
  if (opts.queue === false || !queueGapsRecompute) return;
  try {
    await queueGapsRecompute(libraryId, ids);
  } catch (err) {
    log?.warn({ err: (err as Error).message, libraryId, albumIds: ids }, 'could not queue the quality check of the changed albums');
  }
}
