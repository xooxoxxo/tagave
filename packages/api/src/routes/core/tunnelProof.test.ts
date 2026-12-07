/**
 * GET /api/v1/tunnel/proof (no DB): the HMAC only this install can give, a
 * bad nonce refused, 60 a minute per client address, never cached.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { errorHandler } from '../../middleware/errorHandler.js';
import { ROUTE_PERMISSIONS } from '../../permissions/routeTable.js';
import { createTunnelProofRoutes, resetTunnelProofLimit, tunnelProof } from './tunnelProof.js';

const SECRET = 'a'.repeat(64);
const NONCE = '0123456789abcdef0123456789abcdef';
const expected = (secret: string, n: string) => createHmac('sha256', secret).update(`tagave-tunnel-proof\n${n}`).digest('hex');

describe('GET /api/v1/tunnel/proof', () => {
  let app: FastifyInstance;
  const saved = process.env['APP_SECRET'];

  beforeAll(async () => {
    process.env['APP_SECRET'] = SECRET;
    app = Fastify({ logger: false });
    await errorHandler(app);
    await app.register(createTunnelProofRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  beforeEach(() => resetTunnelProofLimit());

  afterAll(async () => {
    await app?.close();
    if (saved === undefined) delete process.env['APP_SECRET'];
    else process.env['APP_SECRET'] = saved;
  });

  it('is public in the route table, as health is', () => {
    expect(ROUTE_PERMISSIONS['GET /api/v1/tunnel/proof']).toBe('public');
  });

  it('answers HMAC-SHA256(APP_SECRET, "tagave-tunnel-proof\\n" + n), not cached', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/tunnel/proof?n=${NONCE}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ proof: expected(SECRET, NONCE) });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).not.toContain(SECRET);
    expect(tunnelProof(SECRET, NONCE)).toBe(expected(SECRET, NONCE));
  });

  it.each([
    ['missing', ''],
    ['short', '?n=0123456789abcdef'],
    ['upper case', `?n=${NONCE.toUpperCase()}`],
    ['not hex', `?n=${'g'.repeat(32)}`],
    ['too long', `?n=${NONCE}0`],
    ['twice', `?n=${NONCE}&n=${NONCE}`],
  ])('refuses a %s nonce with 400', async (_name, query) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/tunnel/proof${query}` });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('proof"');
  });

  it('allows 60 a minute per client address, then 429 with Retry-After', async () => {
    for (let i = 0; i < 60; i++) {
      expect((await app.inject({ method: 'GET', url: `/api/v1/tunnel/proof?n=${NONCE}` })).statusCode).toBe(200);
    }
    const res = await app.inject({ method: 'GET', url: `/api/v1/tunnel/proof?n=${NONCE}` });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    const other = await app.inject({ method: 'GET', url: `/api/v1/tunnel/proof?n=${NONCE}`, remoteAddress: '10.0.0.9' });
    expect(other.statusCode).toBe(200);
  });

  it('answers 503 with no proof when APP_SECRET is missing', async () => {
    delete process.env['APP_SECRET'];
    try {
      const res = await app.inject({ method: 'GET', url: `/api/v1/tunnel/proof?n=${NONCE}` });
      expect(res.statusCode).toBe(503);
      expect(res.body).not.toContain('proof"');
    } finally {
      process.env['APP_SECRET'] = SECRET;
    }
  });
});
