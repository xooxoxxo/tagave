import type { FastifyInstance } from 'fastify';

export interface CorsOptions {
  /** Comma-separated origins (defaults to process.env.ALLOWED_ORIGINS, or http://localhost:3001 outside production). */
  allowedOrigins?: string | undefined;
  /** Environment name (defaults to process.env.NODE_ENV). */
  nodeEnv?: string | undefined;
}

/**
 * Parse allowed CORS origins. Outside production, defaults to http://localhost:3001
 * when ALLOWED_ORIGINS is unset; in production, defaults to empty (same-origin only).
 */
export function parseAllowedOrigins(opts: CorsOptions = {}): string[] {
  const env = opts.nodeEnv ?? process.env.NODE_ENV;
  const raw = opts.allowedOrigins !== undefined
    ? opts.allowedOrigins
    : (process.env.ALLOWED_ORIGINS ?? (env === 'production' ? '' : 'http://localhost:3001'));
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Root-level CORS hook (B-26).
 *
 * - Registered directly on the root Fastify instance (not encapsulated in a child plugin).
 * - Never emits `Access-Control-Allow-Origin: *` alongside `Access-Control-Allow-Credentials: true`,
 *   and never reflects an arbitrary Origin with credentials when `*` is configured.
 */
export function registerCors(app: FastifyInstance, opts: CorsOptions = {}): void {
  const allowedOrigins = parseAllowedOrigins(opts);
  const explicitOrigins = new Set(allowedOrigins.filter((o) => o !== '*'));
  const allowWildcard = allowedOrigins.includes('*');

  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin) return;

    if (explicitOrigins.has(origin)) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token');
      reply.header('Access-Control-Allow-Credentials', 'true');
    } else if (allowWildcard) {
      // Wildcard CORS: never allow credentials with '*' and never reflect arbitrary origins.
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token');
    } else {
      return;
    }

    if (request.method === 'OPTIONS') {
      return reply.code(204).send();
    }
  });
}
