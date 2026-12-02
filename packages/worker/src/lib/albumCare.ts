/**
 * "These albums changed" on the worker side (rr85): thin adapter over
 * `@tagave/db` › `notifyAlbumsChanged`.
 */
import { notifyAlbumsChanged } from '@tagave/db';
import type { WorkerContext } from './context.js';

export async function albumsChanged(
  ctx: Pick<WorkerContext, 'sql' | 'boss' | 'logger'>,
  libraryId: string,
  albumIds: ReadonlyArray<string | null | undefined>,
  opts: { queue?: boolean } = {},
): Promise<void> {
  await notifyAlbumsChanged(
    ctx.sql,
    (lib, ids) => ctx.boss.send('gaps.recompute', { libraryId: lib, albumIds: ids }, {}),
    ctx.logger,
    libraryId,
    albumIds,
    opts,
  );
}
