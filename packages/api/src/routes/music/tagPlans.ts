import type { FastifyInstance } from 'fastify';
import { createTagPlansCrudRoutes } from './tagPlansCrud.js';
import { createTagPlansLifecycleRoutes } from './tagPlansLifecycle.js';

export { splitsFirst, latestPreviewJob, deleteRefusal, planResults } from '../../lib/tagPlanQueries.js';

export async function createTagPlansRoutes(fastify: FastifyInstance) {
  await createTagPlansCrudRoutes(fastify);
  await createTagPlansLifecycleRoutes(fastify);
}
