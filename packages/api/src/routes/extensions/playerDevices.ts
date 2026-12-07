/**
 * Play in one place: the person's devices and their live events
 * (@tagave/shared › playerDevices for the shapes, lib/playerPresence.ts for
 * the memory behind them).
 *
 *   GET    /api/v1/me/player/events             server-sent events for the signed-in person (the session cookie):
 *                                               hello, then devices (now and on every change), queue (the queue was
 *                                               written), command (for one of their devices). A comment every 15 s
 *                                               keeps proxies open; the browser reconnects by itself. At each
 *                                               comment the session is checked: signed out, expired, or its
 *                                               person turned off or removed, and the stream ends.
 *   PUT    /api/v1/me/player/device             this device's state (its heartbeat)
 *   DELETE /api/v1/me/player/device/:deviceId   this device closed
 *   POST   /api/v1/me/player/command            to another device of the person's (404 when it is not online)
 *   POST   /api/v1/me/player/handoff            play a queue on another device of the person's: the queue is written
 *                                               (mode play, that device) and a transfer command sent; 404 and no
 *                                               change when it is already offline at the check (a device that leaves
 *                                               between the check and the write still gets the queue: logged).
 *                                               The command names the revision written, so a target that gets it
 *                                               late leaves a device that played since alone
 *
 * Everything is per person: a stream hears only its person's devices, and a
 * command reaches only their own.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { playerCommandSchema, playerDeviceIdSchema, playerDeviceStateSchema, playerHandoffSchema } from '@tagave/shared';
import { ApiError } from '../../middleware/errorHandler.js';
import { getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import { permission, requirePlayer } from '../../lib/playerAccess.js';
import { connectPresenceBus, playerPresence } from '../../lib/playerPresence.js';
import { resolveItems, writeQueue } from '../../lib/playQueue.js';
import { EVENTS_PING_MS, sessionWatch } from '../../lib/streamSession.js';
import { guarded } from './playerQueue.js';

/** PUT /me/player/device per person: about 4 a second, with a burst of 8 (the heartbeats of a few tabs plus their changes). */
export const DEVICE_RATE_PER_SEC = 4;
export const DEVICE_BURST = 8;

/** A token bucket per person. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly perSec: number, private readonly burst: number, private readonly now: () => number = Date.now) {}

  take(key: string): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: t };
    b.tokens = Math.min(this.burst, b.tokens + ((t - b.at) / 1000) * this.perSec);
    b.at = t;
    if (!this.buckets.has(key) && this.buckets.size >= 10_000) this.buckets.clear();
    this.buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}

export async function createPlayerDeviceRoutes(fastify: FastifyInstance, opts: { limiter?: RateLimiter } = {}) {
  const limiter = opts.limiter ?? new RateLimiter(DEVICE_RATE_PER_SEC, DEVICE_BURST);
  const ready = () => connectPresenceBus(getSql() as never, playerPresence(), (err) => fastify.log.warn({ err }, 'LISTEN tagave_player failed; presence stays in this process'));

  fastify.get('/me/player/events', permission('player.use'), async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requirePlayer(request);
    // the stream may close while the bus and the queue's row are read: nothing is left behind then
    let closed = false;
    let cleanup = () => {};
    let finish = () => {};
    const ended = new Promise<void>((resolve) => {
      finish = () => {
        if (closed) return;
        closed = true;
        cleanup();
        resolve();
      };
      request.raw.on('close', finish);
    });
    await ready();
    const presence = playerPresence();
    const [row] = await getSql()<Array<{ device_id: string; revision: number | string }>>`select device_id, revision from player_queue_state where user_id = ${user.id}`;
    if (closed || request.raw.destroyed) {
      reply.hijack();
      return;
    }
    presence.setActive(user.id, row ? { deviceId: row.device_id, revision: Number(row.revision) } : null);

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const write = (frame: string) => {
      try { reply.raw.write(frame); } catch { /* closed; the close handler cleans up */ }
    };
    // a retry hint for the browser's own reconnect, then hello: the devices send their state at once
    write('retry: 2000\n\n');
    write('event: hello\ndata: {}\n\n');
    const unsubscribe = presence.subscribe(user.id, {
      send: (type, data) => write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`),
      // one stream too many for this person: the oldest ends
      close: () => { try { reply.raw.end(); } catch { /* gone */ } },
    });
    // signed out (Settings, `tagave logout`), expired, or the person turned off: the stream ends
    const checkSession = sessionWatch(request, () => {
      if (closed) return;
      finish();
      try { reply.raw.end(); } catch { /* gone */ }
    });
    const ping = setInterval(() => {
      write(': ping\n\n');
      checkSession();
    }, EVENTS_PING_MS);
    cleanup = () => {
      clearInterval(ping);
      unsubscribe();
    };
    if (closed) cleanup();
    await ended;
  });

  fastify.put('/me/player/device', permission('player.use'), async (request: FastifyRequest) => {
    const user = requirePlayer(request);
    if (!limiter.take(user.id)) throw new ApiError(429, 'Too Many Requests', 'Too many device updates');
    const parsed = playerDeviceStateSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Not a device state');
    await ready();
    if (!playerPresence().admits(user.id, parsed.data.deviceId)) throw new ApiError(429, 'Too Many Requests', 'Too many devices are online');
    await playerPresence().publish({ t: 'state', userId: user.id, state: parsed.data, at: Date.now() });
    return { ok: true };
  });

  fastify.delete('/me/player/device/:deviceId', permission('player.use'), async (request: FastifyRequest) => {
    const user = requirePlayer(request);
    const { deviceId } = request.params as { deviceId: string };
    if (!playerDeviceIdSchema.safeParse(deviceId).success) throw new ApiError(400, 'Bad Request', 'deviceId');
    await ready();
    await playerPresence().publish({ t: 'leave', userId: user.id, deviceId, at: Date.now() });
    return { ok: true };
  });

  fastify.post('/me/player/command', permission('player.use'), async (request: FastifyRequest) => {
    const user = requirePlayer(request);
    const parsed = playerCommandSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Not a command');
    const c = parsed.data;
    if ((c.action === 'seek' || c.action === 'volume') && c.value === undefined) throw new ApiError(400, 'Bad Request', 'value');
    if ((c.action === 'index' || c.action === 'transfer') && c.index === undefined) throw new ApiError(400, 'Bad Request', 'index');
    if (c.action === 'volume' && c.value! > 1) throw new ApiError(400, 'Bad Request', 'value: 0 to 1');
    await ready();
    const presence = playerPresence();
    if (!presence.hasDevice(user.id, c.deviceId)) throw new ApiError(404, 'Not Found', 'That device is not online');
    await presence.publish({
      t: 'command',
      userId: user.id,
      command: { to: c.deviceId, from: c.from ?? null, action: c.action, value: c.value ?? null, index: c.index ?? null },
    });
    return { ok: true };
  });

  fastify.post('/me/player/handoff', permission('player.use'), async (request: FastifyRequest): Promise<{ revision: number }> => {
    const user = requirePlayer(request);
    const parsed = playerHandoffSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ApiError(400, 'Bad Request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Not a handoff');
    }
    const h = parsed.data;
    await ready();
    const presence = playerPresence();
    // checked before anything is written: an offline device leaves the queue as it was
    if (!presence.hasDevice(user.id, h.deviceId)) throw new ApiError(404, 'Not Found', 'That device is not online');
    const index = Math.min(h.index, h.items.length - 1);
    // where the target will find itself once tracks gone from the library drop out (readQueue does the same)
    const sql = getSql();
    const cursor = await guarded(async () => resolveItems({ sql, boss: await getBoss().catch(() => null) }, h.items, index, h.positionMs));
    if (cursor.index < 0) throw new ApiError(400, 'Bad Request', 'items: none of these tracks is in the library');
    const saved = await writeQueue(sql, user.id, { items: h.items, context: h.context, index, positionMs: h.positionMs, deviceId: h.deviceId, mode: 'play' });
    // mode play always writes (its upsert has no condition), so saved.ok is always true here
    if (!saved.ok) throw new Error('writeQueue refused a play');
    // the device left between the check and the write: the queue names it anyway (any device can take it back)
    if (!presence.hasDevice(user.id, h.deviceId)) request.log.warn({ deviceId: h.deviceId, revision: saved.revision }, 'player handoff: the device went offline during the handoff');
    await presence.publish({ t: 'queue', userId: user.id, queue: { deviceId: saved.deviceId, revision: saved.revision, mode: 'play' } });
    await presence.publish({
      t: 'command',
      userId: user.id,
      command: { to: h.deviceId, from: null, action: 'transfer', value: cursor.positionMs / 1000, index: cursor.index, revision: saved.revision },
    });
    return { revision: saved.revision };
  });
}
