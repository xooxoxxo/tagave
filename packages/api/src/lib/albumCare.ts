/**
 * "These albums changed" (rr85): thin API adapter over `@tagave/db` › `notifyAlbumsChanged`.
 */
import { notifyAlbumsChanged, type AlbumCareLogger } from '@tagave/db';
import { getSql } from '../db.js';
import { getBoss } from '../boss.js';

export async function albumsChanged(
  libraryId: string,
  albumIds: ReadonlyArray<string | null | undefined>,
  log?: AlbumCareLogger,
): Promise<void> {
  await notifyAlbumsChanged(
    getSql(),
    async (lib, ids) => {
      const boss = await getBoss();
      // not among the queues the api creates at boot (as routes/gaps.ts)
      await boss.createQueue('gaps.recompute');
      await boss.send('gaps.recompute', { libraryId: lib, albumIds: ids }, {});
    },
    log,
    libraryId,
    albumIds,
  );
}
