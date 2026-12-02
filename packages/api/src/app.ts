/**
 * Every /api route and the hooks in front of them, on the root instance.
 * index.ts calls this once; the route-permission tests build the same app
 * with it, so the table they check is the one production serves.
 */
import type { FastifyInstance } from 'fastify';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUI from '@fastify/swagger-ui';
import type { BackupService } from './lib/backupService.js';
import { authMiddleware } from './middleware/auth.js';
import { errorHandler } from './middleware/errorHandler.js';
import { registerCorePublicRoutes, registerCoreRoutes } from './routes/core/index.js';
import { registerMusicInternalRoutes, registerMusicRoutes } from './routes/music/index.js';
import { registerExtensionPublicRoutes, registerExtensionRoutes } from './routes/extensions/index.js';
import { createBooksRoutes } from './routes/books/books.js';

export interface ApiRouteDeps {
  backupService: BackupService;
  cacheDir?: string | undefined;
  /** Override whether /api/v1/openapi.json and /api/v1/docs are exposed (defaults to apiDocsEnabled()). */
  enableApiDocs?: boolean | undefined;
}

/**
 * OpenAPI / Swagger UI is off in production by default (O-16) unless
 * explicitly enabled with TAGAVE_ENABLE_API_DOCS=true.
 */
export function apiDocsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env['TAGAVE_ENABLE_API_DOCS']?.trim().toLowerCase();
  if (explicit === 'true' || explicit === '1') return true;
  if (explicit === 'false' || explicit === '0') return false;
  return env['NODE_ENV'] !== 'production';
}

export async function registerApiRoutes(app: FastifyInstance, deps: ApiRouteDeps): Promise<void> {
  // Error handler and the session + permission hooks must live on the ROOT
  // instance — registering them as plugins would encapsulate them away from
  // sibling route plugins.
  await errorHandler(app);
  await authMiddleware(app);

  // OpenAPI: registered first so it sees every route below; gated off in production (O-16).
  if (deps.enableApiDocs ?? apiDocsEnabled()) {
    await app.register(fastifySwagger, {
      openapi: {
        info: { title: 'tagave API', version: '1.0.0', description: 'Music archive catalog API' },
        servers: [{ url: '/api/v1', description: 'API v1' }],
      },
    });
    await app.register(fastifySwaggerUI, { routePrefix: '/api/v1/docs' });
    app.get('/api/v1/openapi.json', async () => app.swagger());
  }

  registerCorePublicRoutes(app);
  registerMusicInternalRoutes(app);
  registerExtensionPublicRoutes(app);

  // Every route below needs a session; what each role may do is in
  // permissions/routeTable.ts, checked by the root hook (middleware/auth.ts).
  app.register(async (instance) => {
    registerCoreRoutes(instance, { backupService: deps.backupService, cacheDir: deps.cacheDir });
    registerMusicRoutes(instance);
    registerExtensionRoutes(instance);
    // The books app (the spike): the Books page and its Settings › Modules row; 404 without TAGAVE_DEV_APPS=books
    instance.register(createBooksRoutes, { prefix: '/api/v1' });
  });
}
