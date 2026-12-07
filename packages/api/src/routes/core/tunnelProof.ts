/**
 * GET /api/v1/tunnel/proof?n=<nonce>: proof that an address reaches this
 * install. Before tagave switches to a tunnel address, the updater asks it
 * from the app container with a fresh nonce and checks the answer against
 * its own HMAC. Another tagave, or a Cloudflare Access page, cannot give it.
 *
 * Public (the updater's probe has no session), limited to 60 a minute per
 * client address: the probe asks every few seconds while it waits, and
 * everything through one proxy can share an address.
 * The answer is an HMAC of the nonce only: it gives away nothing about
 * APP_SECRET.
 */
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ApiError } from '../../middleware/errorHandler.js';
import { RateLimiter } from '../../lib/rateLimit.js';

const NONCE_RE = /^[0-9a-f]{32}$/;
const limit = new RateLimiter(60, 60_000);

export function resetTunnelProofLimit(): void {
  limit.reset();
}

/** hex(HMAC-SHA256(secret, "tagave-tunnel-proof\n" + nonce)); the updater's probe works it out the same way. */
export function tunnelProof(secret: string, nonce: string): string {
  return createHmac('sha256', secret).update(`tagave-tunnel-proof\n${nonce}`).digest('hex');
}

export async function createTunnelProofRoutes(fastify: FastifyInstance) {
  fastify.get('/tunnel/proof', async (request, reply) => {
    limit.check(`ip:${request.ip}`);
    const { n } = (request.query ?? {}) as { n?: unknown };
    if (typeof n !== 'string' || !NONCE_RE.test(n)) throw new ApiError(400, 'Bad Request', 'n must be 32 lower-case hex characters.');
    const secret = process.env['APP_SECRET'];
    if (!secret) throw new ApiError(503, 'Service Unavailable', 'APP_SECRET is not set.');
    reply.header('cache-control', 'no-store');
    return { proof: tunnelProof(secret, n) };
  });
}
