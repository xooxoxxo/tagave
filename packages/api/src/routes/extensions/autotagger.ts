import type { FastifyInstance } from 'fastify';
import { createAutotaggerSettingsRoutes } from './autotaggerSettings.js';
import { createAutotaggerRunsRoutes } from './autotaggerRuns.js';

export { gatedBands } from '../../lib/autotaggerViews.js';

export async function createAutotaggerRoutes(fastify: FastifyInstance) {
  await createAutotaggerSettingsRoutes(fastify);
  await createAutotaggerRunsRoutes(fastify);
}
