/**
 * Play in one place against a real database: each person's event stream
 * (GET /me/player/events) hears their devices, the queue's claims and the
 * commands for their devices, through Postgres LISTEN/NOTIFY, and never
 * another person's.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import { close, fakeNavidrome, listen } from '../../testkit/playerFakes.js';

vi.mock('../../boss.js', () => ({ getBoss: async () => ({ send: async () => 'job' }) }));

interface Heard { type: string; data: any }

/** An open event stream as `user`, collecting what it hears. */
function open(base: string, user: string): Promise<{ heard: Heard[]; close: () => void; next: (type: string, match?: (d: any) => boolean) => Promise<any> }> {
  return new Promise((resolve, reject) => {
    const heard: Heard[] = [];
    const waiters: Array<{ type: string; match: (d: any) => boolean; resolve: (d: any) => void }> = [];
    let buf = '';
    const req = http.get(`${base}/api/v1/me/player/events`, { headers: { 'x-test-user': user, 'x-test-role': 'listener' } }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`status ${res.statusCode}`)); return; }
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const type = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (!type || !data) continue;
          const h = { type, data: JSON.parse(data) };
          heard.push(h);
          for (const w of [...waiters]) if (w.type === type && w.match(h.data)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(h.data); }
        }
      });
      resolve({
        heard,
        close: () => req.destroy(),
        next: (type, match = () => true) => {
          const seen = heard.find((h) => h.type === type && match(h.data));
          if (seen) return Promise.resolve(seen.data);
          return new Promise((r, j) => {
            const w = { type, match, resolve: r };
            waiters.push(w);
            setTimeout(() => j(new Error(`no ${type} event`)), 3000);
          });
        },
      });
    });
    req.on('error', reject);
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('play in one place: events and commands per person', () => {
  let app: FastifyInstance;
  let base: string;
  let sql: any;
  const nav = fakeNavidrome('nav-admin-pw');
  const libraryId = randomUUID();
  const songs = ['One', 'Two', 'Three'].map((title) => ({ id: randomUUID(), title }));
  const envKeys = ['TAGAVE_PLAYER_URL', 'TAGAVE_PLAYER_USER', 'TAGAVE_PLAYER_PASSWORD', 'APP_SECRET'] as const;
  const savedEnv: Record<string, string | undefined> = {};
  const anna = randomUUID();
  const ben = randomUUID();
  const as = (user: string) => ({ 'x-test-user': user, 'x-test-role': 'listener' });
  const device = (deviceId: string, patch: Record<string, unknown> = {}) => ({
    deviceId, name: 'Chrome on Mac', track: null, index: -1, positionMs: 0, playing: false, blocked: false, volume: 1, hidden: false, casting: null, ...patch,
  });

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env['APP_SECRET'] = 'test-app-secret-'.padEnd(48, 'd');
    process.env['TAGAVE_PLAYER_URL'] = await listen(nav.server);
    process.env['TAGAVE_PLAYER_USER'] = 'admin';
    process.env['TAGAVE_PLAYER_PASSWORD'] = 'nav-admin-pw';
    const { initDb } = await import('../../db.js');
    sql = (await initDb(process.env.TEST_DATABASE_URL!)).client;
    await sql`insert into users (id, email, display_name, password_hash, role) values
      (${anna}, ${`anna-${anna}@t.com`}, 'Anna Devices', 'x', 'owner'), (${ben}, ${`ben-${ben}@t.com`}, 'Ben Devices', 'x', 'listener')`;
    // an album of three songs, for handoffs (their tracks are resolved)
    (await import('../../lib/player.js')).clearCapabilityCache();
    const [rootId, albumId] = [randomUUID(), randomUUID()];
    await sql`insert into libraries (id, owner_user_id, name, settings) values (${libraryId}, ${anna}, 'Handoff', '{}'::jsonb)`;
    await sql`insert into scan_roots (id, library_id, path, display_name, validation_status) values (${rootId}, ${libraryId}, '/mnt/music', 'Music', 'ok')`;
    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, year_guess, state) values (${albumId}, ${libraryId}, ${`ck-${albumId}`}, 'Handed', 'The Queues', 1999, 'matched')`;
    for (const [i, s] of songs.entries()) {
      const fileId = randomUUID();
      await sql`insert into files (id, library_id, scan_root_id, rel_path, container, codec, lossless, duration_ms, status, handler)
        values (${fileId}, ${libraryId}, ${rootId}, ${`The Queues/Handed/0${i + 1} ${s.title}.flac`}, 'flac', 'FLAC', true, 180000, 'present', 'audio')`;
      await sql`insert into local_tracks (id, local_album_id, audio_file_id, disc_no, track_no, title_guess, artist_guess, duration_ms, origin)
        values (${s.id}, ${albumId}, ${fileId}, 1, ${i + 1}, ${s.title}, 'The Queues', 180000, 'file')`;
    }
    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createPlayerQueueRoutes } = await import('./playerQueue.js');
    const { createPlayerDeviceRoutes } = await import('./playerDevices.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@t.com`, role: request.headers['x-test-role'] } as any) : undefined;
    });
    await app.register(createPlayerQueueRoutes, { prefix: '/api/v1' });
    await app.register(createPlayerDeviceRoutes, { prefix: '/api/v1' });
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await app?.close();
    await close(nav.server);
    if (sql) {
      await sql`delete from libraries where id = ${libraryId}`;
      await sql`delete from users where id in (${anna}, ${ben})`;
    }
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('a stream needs a signed-in person', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/me/player/events' });
    expect(res.statusCode).toBe(401);
  });

  it('hears the person’s devices, the claim and the commands for their devices; another person hears none of it', async () => {
    const a = await open(base, anna);
    const b = await open(base, ben);
    try {
      await a.next('hello');
      expect((await a.next('devices')).devices).toEqual([]);
      await b.next('devices');

      const mac = `mac-${randomUUID()}`;
      const phone = `phone-${randomUUID()}`;
      expect((await app.inject({ method: 'PUT', url: '/api/v1/me/player/device', headers: as(anna), payload: device(mac) })).statusCode).toBe(200);
      expect((await app.inject({ method: 'PUT', url: '/api/v1/me/player/device', headers: as(anna), payload: device(phone, { name: 'Safari on iPhone' }) })).statusCode).toBe(200);
      const listed = await a.next('devices', (d) => d.devices.length === 2);
      expect(listed.devices.map((d: any) => [d.name, d.online])).toEqual([['Chrome on Mac', true], ['Safari on iPhone', true]]);

      // the Mac plays: the queue's claim goes out, and the devices event names it
      const items = [{ id: randomUUID(), origin: 'context' }];
      const put = await app.inject({ method: 'PUT', url: '/api/v1/me/player/queue', headers: as(anna), payload: { items, context: null, index: 0, positionMs: 0, deviceId: mac, mode: 'play' } });
      expect(put.statusCode).toBe(200);
      const revision = put.json().revision;
      expect(await a.next('queue', (q) => q.mode === 'play')).toEqual({ deviceId: mac, revision, mode: 'play' });
      expect((await a.next('devices', (d) => d.active?.deviceId === mac)).active).toEqual({ deviceId: mac, revision });

      // the phone pauses the Mac
      const cmd = await app.inject({ method: 'POST', url: '/api/v1/me/player/command', headers: as(anna), payload: { deviceId: mac, action: 'pause', from: phone } });
      expect(cmd.statusCode).toBe(200);
      expect(await a.next('command')).toEqual({ to: mac, from: phone, action: 'pause', value: null, index: null });

      // a transfer carries the entry and the second
      await app.inject({ method: 'POST', url: '/api/v1/me/player/command', headers: as(anna), payload: { deviceId: phone, action: 'transfer', index: 0, value: 42.5, from: mac } });
      expect(await a.next('command', (c) => c.action === 'transfer')).toMatchObject({ to: phone, index: 0, value: 42.5 });

      // a device that is not online, a malformed command, and another person's device
      expect((await app.inject({ method: 'POST', url: '/api/v1/me/player/command', headers: as(anna), payload: { deviceId: 'nobody-here', action: 'play' } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: '/api/v1/me/player/command', headers: as(anna), payload: { deviceId: mac, action: 'seek' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/v1/me/player/command', headers: as(ben), payload: { deviceId: mac, action: 'play' } })).statusCode).toBe(404);

      // the phone closes: offline at once
      await app.inject({ method: 'DELETE', url: `/api/v1/me/player/device/${phone}`, headers: as(anna) });
      const after = await a.next('devices', (d) => d.devices.some((x: any) => x.deviceId === phone && !x.online));
      expect(after.devices.find((x: any) => x.deviceId === mac).online).toBe(true);

      await new Promise((r) => setTimeout(r, 100));
      expect(b.heard.map((h) => h.type)).toEqual(['hello', 'devices']);
      expect(b.heard[1]!.data).toEqual({ devices: [], active: null });
    } finally {
      a.close();
      b.close();
    }
  });

  it('a new stream starts from the queue’s device', async () => {
    const mac = `mac-${randomUUID()}`;
    await app.inject({ method: 'PUT', url: '/api/v1/me/player/queue', headers: as(anna), payload: { items: [{ id: randomUUID(), origin: 'context' }], context: null, index: 0, positionMs: 0, deviceId: mac, mode: 'play' } });
    const a = await open(base, anna);
    try {
      expect((await a.next('devices')).active?.deviceId).toBe(mac);
    } finally {
      a.close();
    }
  });

  describe('POST /me/player/handoff', () => {
    const stamp = async () => (await app.inject({ method: 'GET', url: '/api/v1/me/player/queue/stamp', headers: as(anna) })).json();
    const handoff = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/v1/me/player/handoff', headers: as(anna), payload });
    const items = () => [{ id: randomUUID(), origin: 'context' }, { id: randomUUID(), origin: 'context' }];

    it('an offline target: 404, and the queue and its revision stay as they were', async () => {
      const mac = `mac-${randomUUID()}`;
      const before = items();
      await app.inject({ method: 'PUT', url: '/api/v1/me/player/queue', headers: as(anna), payload: { items: before, context: null, index: 0, positionMs: 0, deviceId: mac, mode: 'play' } });
      const was = await stamp();
      const res = await handoff({ deviceId: `term-${randomUUID()}`, items: items(), context: null, index: 1, positionMs: 5000 });
      expect(res.statusCode).toBe(404);
      expect(res.json().detail).toBe('That device is not online');
      expect(await stamp()).toEqual(was);
      const [row] = await sql`select items from player_queue_state where user_id = ${anna}`;
      expect(row.items.map((i: any) => i.id)).toEqual(before.map((i) => i.id));
    });

    it('an online target gets the queue and one transfer command; a later play wins by revision', async () => {
      const a = await open(base, anna);
      const mac = `mac-${randomUUID()}`;
      const term = `term-${randomUUID()}`;
      try {
        await a.next('hello');
        expect((await app.inject({ method: 'PUT', url: '/api/v1/me/player/device', headers: as(anna), payload: device(term, { name: 'tagave on studio', kind: 'terminal' }) })).statusCode).toBe(200);
        await a.next('devices', (d) => d.devices.some((x: any) => x.deviceId === term));
        const was = (await stamp()).revision;

        const queue = [{ id: songs[0]!.id, origin: 'context' }, { id: songs[1]!.id, origin: 'context' }];
        const res = await handoff({ deviceId: term, items: queue, context: null, index: 1, positionMs: 42_500 });
        expect(res.statusCode).toBe(200);
        const { revision } = res.json();
        expect(revision).toBe(was + 1);
        expect(await stamp()).toMatchObject({ deviceId: term, revision });
        const [row] = await sql`select items, idx, position_ms from player_queue_state where user_id = ${anna}`;
        expect(row.items.map((i: any) => i.id)).toEqual(queue.map((i) => i.id));
        expect([row.idx, row.position_ms]).toEqual([1, 42_500]);

        expect(await a.next('queue', (q) => q.revision === revision)).toEqual({ deviceId: term, revision, mode: 'play' });
        expect(await a.next('command', (c) => c.to === term)).toEqual({ to: term, from: null, action: 'transfer', value: 42.5, index: 1, revision });
        await new Promise((r) => setTimeout(r, 100));
        expect(a.heard.filter((h) => h.type === 'command' && h.data.to === term)).toHaveLength(1);

        // another device plays after the handoff: its revision is newer, and the terminal's save is refused
        const play = await app.inject({ method: 'PUT', url: '/api/v1/me/player/queue', headers: as(anna), payload: { items: items(), context: null, index: 0, positionMs: 0, deviceId: mac, mode: 'play' } });
        expect(play.json().revision).toBe(revision + 1);
        expect(await stamp()).toMatchObject({ deviceId: mac, revision: revision + 1 });
        const save = await app.inject({ method: 'PUT', url: '/api/v1/me/player/queue', headers: as(anna), payload: { items: queue, context: null, index: 1, positionMs: 50_000, deviceId: term, mode: 'save', revision } });
        expect(save.statusCode).toBe(409);
      } finally {
        a.close();
      }
    });

    it('the target leaves during the write: 404, the previous player keeps its queue, and nobody hears of it', async () => {
      const a = await open(base, anna);
      const mac = `mac-${randomUUID()}`;
      const term = `term-${randomUUID()}`;
      const row = async () => (await sql`select items, idx, position_ms, device_id, revision, updated_at from player_queue_state where user_id = ${anna}`)[0];
      try {
        await a.next('hello');
        await app.inject({ method: 'PUT', url: '/api/v1/me/player/device', headers: as(anna), payload: device(term) });
        await a.next('devices', (d) => d.devices.some((x: any) => x.deviceId === term));
        await app.inject({ method: 'PUT', url: '/api/v1/me/player/queue', headers: as(anna), payload: { items: items(), context: null, index: 0, positionMs: 0, deviceId: mac, mode: 'play' } });
        const was = await row();
        await a.next('queue', (q) => q.revision === Number(was.revision));
        const heard = a.heard.length;
        let res: Promise<{ statusCode: number; json: () => any }> | undefined;
        // the queue's row is held, so the handoff's write waits while the target leaves
        await sql.begin(async (tx: any) => {
          await tx`select 1 from player_queue_state where user_id = ${anna} for update`;
          const [{ pid }] = await tx`select pg_backend_pid() as pid`;
          res = handoff({ deviceId: term, items: [{ id: songs[0]!.id, origin: 'context' }], context: null, index: 0, positionMs: 0 });
          let blocked = false;
          for (let i = 0; i < 100 && !blocked; i++) {
            await new Promise((r) => setTimeout(r, 20));
            blocked = (await sql`select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`).length > 0;
          }
          expect(blocked).toBe(true);
          expect((await app.inject({ method: 'DELETE', url: `/api/v1/me/player/device/${term}`, headers: as(anna) })).statusCode).toBe(200);
          await vi.waitFor(() => expect(a.heard.filter((h) => h.type === 'devices').at(-1)!.data.devices.find((x: any) => x.deviceId === term)?.online).toBe(false));
        });
        const answer = await res!;
        expect(answer.statusCode).toBe(404);
        expect(answer.json().detail).toBe('That device is not online');
        expect(await row()).toEqual(was);
        await new Promise((r) => setTimeout(r, 200));
        expect(a.heard.slice(heard).filter((h) => h.type === 'queue' || h.type === 'command')).toEqual([]);
      } finally {
        a.close();
      }
    });

    it('tracks gone from the library: the command names the place the target will read; none left, 400 and no change', async () => {
      const a = await open(base, anna);
      const term = `term-${randomUUID()}`;
      const gone = { id: randomUUID(), origin: 'context' };
      const [one, two, three] = songs.map((s) => ({ id: s.id, origin: 'context' }));
      try {
        await a.next('hello');
        expect((await app.inject({ method: 'PUT', url: '/api/v1/me/player/device', headers: as(anna), payload: device(term) })).statusCode).toBe(200);
        await a.next('devices', (d) => d.devices.some((x: any) => x.deviceId === term));
        // [what is handed over, the entry] → the entry and second to play
        for (const [queue, index, want] of [
          [[gone, one, two, three], 2, { index: 1, value: 42.5 }],
          // the chosen track itself is gone: the next one, from its start
          [[one, gone, three], 1, { index: 1, value: 0 }],
        ] as const) {
          const res = await handoff({ deviceId: term, items: queue, context: null, index, positionMs: 42_500 });
          expect(res.statusCode, res.body).toBe(200);
          const { revision } = res.json();
          expect(await a.next('command', (c) => c.revision === revision)).toMatchObject({ to: term, action: 'transfer', ...want });
          const read = (await app.inject({ method: 'GET', url: '/api/v1/me/player/queue', headers: as(anna) })).json();
          expect(read).toMatchObject({ revision, index: want.index, positionMs: want.value * 1000 });
        }
        const was = await stamp();
        expect((await handoff({ deviceId: term, items: [gone], context: null, index: 0, positionMs: 0 })).statusCode).toBe(400);
        expect(await stamp()).toEqual(was);
      } finally {
        a.close();
      }
    });

    it('refuses a handoff of the wrong shape', async () => {
      expect((await handoff({ deviceId: 'short', items: items(), context: null, index: 0, positionMs: 0 })).statusCode).toBe(400);
      expect((await handoff({ deviceId: `term-${randomUUID()}`, items: [], context: null, index: 0, positionMs: 0 })).statusCode).toBe(400);
      expect((await handoff({ deviceId: `term-${randomUUID()}`, items: items(), context: null, index: -1, positionMs: 0 })).statusCode).toBe(400);
    });
  });
});
