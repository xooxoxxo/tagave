import type { FastifyInstance } from 'fastify';
import { createAlbumsBrowseRoutes } from './albumsBrowse.js';
import { createAlbumDetailRoutes } from './albumDetail.js';
import { createAlbumEditionRoutes } from './albumEditions.js';
import { createAlbumMutationRoutes } from './albumMutations.js';

export { albumQueryParts, bustFilterCountsCache } from './albumsBrowse.js';

export async function createAlbumRoutes(fastify: FastifyInstance) {
  await createAlbumsBrowseRoutes(fastify);
  await createAlbumDetailRoutes(fastify);
  await createAlbumEditionRoutes(fastify);
  await createAlbumMutationRoutes(fastify);
}
