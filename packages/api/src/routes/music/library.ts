import type { FastifyInstance } from 'fastify';
import { createLibrarySettingsRoutes } from './librarySettings.js';
import { createScanRootRoutes } from './scanRoots.js';

export { listedSettings, formatLibrarySettingsView } from './librarySettings.js';
export { checkAllowedScanRootPrefix } from './scanRoots.js';

export async function createLibraryRoutes(fastify: FastifyInstance) {
  await createLibrarySettingsRoutes(fastify);
  await createScanRootRoutes(fastify);
}
