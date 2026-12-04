/**
 * The Subsonic gateway (/rest/*) against the test database and a fake
 * Navidrome: tagave checks the phone password before anything is forwarded,
 * counts failures per username and per address, caps parallel streams per
 * person, and forwards only /rest/* with the query or form body unchanged.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { openSecret } from '@tagave/core';
import { close, fakeNavidrome, listen } from '../../testkit/playerFakes.js';

vi.mock('../../boss.js', () => ({ getBoss: async () => ({ send: async () => 'job' }) }));

// lets a test make the gateway's database lookup fail (Postgres down)
const dbFault = vi.hoisted(() => ({ fail: false }));
vi.mock('../../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../db.js')>();
  return {
    ...real,
    getSql: () => {
      if (dbFault.fail) throw new Error('database is down');
      return real.getSql();
    },
  };
});

const ADMIN_PASSWORD = 'nav-admin-pw';
const PHONE = 'phone-pw-anna';

const md5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex');
/** The token form phone apps use, with a fresh salt each time (so no cached credential is reused by accident). */
function tokenQuery(username: string, password: string, extra: Record<string, string> = {}): string {
  const s = randomBytes(6).toString('hex');
  return new URLSearchParams({ u: username, t: md5(password + s), s, v: '1.16.1', c: 'test', f: 'json', ...extra }).toString();
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('the Subsonic gateway', () => {
  let app: FastifyInstance;
  let base = '';
  let sql: any;
  const nav = fakeNavidrome(ADMIN_PASSWORD);
  const anna = randomUUID();
  const ben = randomUUID();
  const cleo = randomUUID();
  const dan = randomUUID();
  const names: Record<string, string> = {};
  const envKeys = ['TAGAVE_PLAYER_URL', 'TAGAVE_PLAYER_USER', 'TAGAVE_PLAYER_PASSWORD', 'APP_SECRET'] as const;
  const savedEnv: Record<string, string | undefined> = {};
  let gw: typeof import('./subsonicGateway.js');
  let cache: typeof import('../../lib/subsonicGateway/cache.js');
  let people: typeof import('../../lib/playerPeople.js');
  let backend: any;

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env['APP_SECRET'] = 'test-app-secret-'.padEnd(48, 'g');
    const navUrl = await listen(nav.server);
    process.env['TAGAVE_PLAYER_URL'] = navUrl;
    process.env['TAGAVE_PLAYER_USER'] = 'admin';
    process.env['TAGAVE_PLAYER_PASSWORD'] = ADMIN_PASSWORD;

    const { initDb } = await import('../../db.js');
    sql = (await initDb(process.env.TEST_DATABASE_URL!)).client;
    await sql`insert into users (id, email, display_name, password_hash, role) values
      (${anna}, ${`anna-${anna}@t.com`}, ${`Gw Anna ${anna.slice(0, 6)}`}, 'x', 'listener'),
      (${ben}, ${`ben-${ben}@t.com`}, ${`Gw Ben ${ben.slice(0, 6)}`}, 'x', 'listener'),
      (${cleo}, ${`cleo-${cleo}@t.com`}, ${`Gw Cleo ${cleo.slice(0, 6)}`}, 'x', 'listener'),
      (${dan}, ${`dan-${dan}@t.com`}, ${`Gw Dan ${dan.slice(0, 6)}`}, 'x', 'listener')`;

    people = await import('../../lib/playerPeople.js');
    const { backendFor, clearCapabilityCache } = await import('../../lib/player.js');
    clearCapabilityCache();
    backend = backendFor({});
    names.anna = (await people.setPhonePassword(sql, backend, anna, PHONE)).username;
    names.ben = (await people.ensureBundledUser(sql, backend, ben)).username; // never set a phone password
    names.cleo = (await people.setPhonePassword(sql, backend, cleo, 'phone-pw-cleo')).username;
    names.dan = (await people.setPhonePassword(sql, backend, dan, 'phone-pw-dan')).username;

    gw = await import('./subsonicGateway.js');
    cache = await import('../../lib/subsonicGateway/cache.js');
    const { errorHandler } = await import('../../middleware/errorHandler.js');
    app = Fastify({ logger: false, forceCloseConnections: true });
    await errorHandler(app);
    // what the root auth hook does in production: a header of tagave's own on every request
    app.addHook('onRequest', async (request) => { request.headers['x-tagave-client-ip'] = request.ip; });
    await app.register(gw.createSubsonicGatewayRoutes);
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  beforeEach(() => {
    gw.resetGatewayLimits();
    cache.clearGatewayCredentials();
    nav.state.hold = false;
    nav.state.requests.length = 0;
    nav.state.requestHeaders.length = 0;
  });

  afterAll(async () => {
    await app?.close();
    await close(nav.server);
    if (sql) {
      await sql`delete from audit_log where action = 'phone_login_locked' and payload->>'username' in ${sql(Object.values(names))}`;
      await sql`delete from users where id in (${anna}, ${ben}, ${cleo}, ${dan})`;
      await sql.end({ timeout: 5 });
    }
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  const get = (url: string, opts: { ip?: string; headers?: Record<string, string> } = {}) =>
    app.inject({ method: 'GET', url, remoteAddress: opts.ip ?? '10.0.0.1', headers: opts.headers ?? {} });
  const errorCode = (body: string) => JSON.parse(body)['subsonic-response']?.error?.code;

  it('forwards a good token to /rest/ping with the same query and passes the answer through', async () => {
    const q = tokenQuery(names.anna!, PHONE);
    const res = await get(`/rest/ping?${q}`);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)['subsonic-response'].status).toBe('ok');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(nav.state.requests).toEqual(['/rest/ping']);
  });

  it('accepts the plain and enc: password forms, and a username in any case', async () => {
    // the fake answers 40 to a p= form (as Navidrome would to a wrong one); what matters is that it was forwarded
    let res = await get(`/rest/ping?u=${names.anna!.toUpperCase()}&p=${PHONE}&v=1.16.1&c=t&f=json`);
    expect(res.statusCode).toBe(200);
    res = await get(`/rest/ping?u=${names.anna}&p=enc:${Buffer.from(PHONE).toString('hex')}&v=1.16.1&c=t&f=json`);
    expect(res.statusCode).toBe(200);
    expect(nav.state.requests).toEqual(['/rest/ping', '/rest/ping']);
  });

  it('answers error 40 and forwards nothing for a wrong password', async () => {
    const res = await get(`/rest/ping?${tokenQuery(names.anna!, 'wrong')}`);
    expect(errorCode(res.body)).toBe(40);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(nav.state.requests).toEqual([]);
  });

  it('answers error 40 in XML when no format is asked for', async () => {
    const res = await get(`/rest/ping?u=${names.anna}&p=wrong&v=1.16.1&c=t`);
    expect(res.headers['content-type']).toMatch(/xml/);
    expect(res.body).toContain('code="40"');
    expect(nav.state.requests).toEqual([]);
  });

  it('refuses someone who never set a phone password, even with the right one', async () => {
    const [row] = await sql`select password_sealed from player_users where user_id = ${ben}`;
    const real = openSecret(row.password_sealed, process.env['APP_SECRET']!);
    const res = await get(`/rest/ping?${tokenQuery(names.ben!, real)}`);
    expect(errorCode(res.body)).toBe(40);
    expect(nav.state.requests).toEqual([]);
  });

  it('refuses a player account that is locked (state disabled)', async () => {
    await sql`update player_users set state = 'disabled' where user_id = ${cleo}`;
    try {
      const res = await get(`/rest/ping?${tokenQuery(names.cleo!, 'phone-pw-cleo')}`);
      expect(errorCode(res.body)).toBe(40);
      expect(nav.state.requests).toEqual([]);
    } finally {
      await sql`update player_users set state = 'active' where user_id = ${cleo}`;
    }
  });

  it('refuses a tagave account that is turned off', async () => {
    await sql`update users set disabled_at = now() where id = ${dan}`;
    try {
      const res = await get(`/rest/ping?${tokenQuery(names.dan!, 'phone-pw-dan')}`);
      expect(errorCode(res.body)).toBe(40);
      expect(nav.state.requests).toEqual([]);
    } finally {
      await sql`update users set disabled_at = null where id = ${dan}`;
    }
  });

  it('refuses the Navidrome admin', async () => {
    const res = await get(`/rest/ping?${tokenQuery('admin', ADMIN_PASSWORD)}`);
    expect(errorCode(res.body)).toBe(40);
    expect(nav.state.requests).toEqual([]);
  });

  it('refuses an empty or unreadable stored phone password (md5 of the salt alone)', async () => {
    // sealSecret refuses '', so an empty password can only be a broken row: it must never match md5('' + salt)
    const [row] = await sql`select password_sealed from player_users where user_id = ${dan}`;
    await sql`update player_users set password_sealed = '' where user_id = ${dan}`;
    try {
      const res = await get(`/rest/ping?${tokenQuery(names.dan!, '')}`);
      expect(errorCode(res.body)).toBe(40);
      expect(nav.state.requests).toEqual([]);
    } finally {
      await sql`update player_users set password_sealed = ${row.password_sealed} where user_id = ${dan}`;
    }
  });

  it('refuses duplicate auth parameters with error 10, in the query or across query and form body', async () => {
    const good = tokenQuery(names.anna!, PHONE);
    let res = await get(`/rest/ping?${good}&u=admin`);
    expect(errorCode(res.body)).toBe(10);
    res = await app.inject({
      method: 'POST', url: `/rest/ping?u=${names.anna}`, remoteAddress: '10.0.0.1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: good,
    });
    expect(errorCode(res.body)).toBe(10);
    expect(nav.state.requests).toEqual([]);
  });

  it('forwards a POST form body unchanged', async () => {
    const res = await app.inject({
      method: 'POST', url: '/rest/ping', remoteAddress: '10.0.0.1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: tokenQuery(names.anna!, PHONE),
    });
    // the fake reads the query only: it answers 40, which proves the body was checked here and forwarded there
    expect(res.statusCode).toBe(200);
    expect(nav.state.requests).toEqual(['/rest/ping']);
    expect(nav.state.requestHeaders[0]!['content-type']).toBe('application/x-www-form-urlencoded');
  });

  it('answers error 42 to an apiKey and 10 to no credentials, forwarding nothing', async () => {
    expect(errorCode((await get('/rest/ping?apiKey=abc&f=json')).body)).toBe(42);
    expect(errorCode((await get('/rest/ping?f=json')).body)).toBe(10);
    expect(nav.state.requests).toEqual([]);
  });

  it('locks a username after 10 failures in 15 minutes: 429 with Retry-After and one audit row', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await get(`/rest/ping?${tokenQuery(names.cleo!, 'wrong')}`, { ip: `10.1.0.${i + 1}` });
      expect(errorCode(res.body)).toBe(40);
    }
    const res = await get(`/rest/ping?${tokenQuery(names.cleo!, 'wrong')}`, { ip: '10.1.0.50' });
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.headers['cache-control']).toBe('private, no-store');
    // the right password is refused too while the username is locked
    expect((await get(`/rest/ping?${tokenQuery(names.cleo!, 'phone-pw-cleo')}`, { ip: '10.1.0.51' })).statusCode).toBe(429);
    const rows = await sql`select actor_user_id, payload from audit_log where action = 'phone_login_locked' and payload->>'username' = ${names.cleo}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_user_id).toBe(cleo);
    expect(JSON.stringify(rows[0].payload)).not.toContain('wrong');
    expect(nav.state.requests).toEqual([]);
  });

  it('refuses an address after 30 failures in 15 minutes', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await get(`/rest/ping?${tokenQuery(`nobody-${i}`, 'wrong')}`, { ip: '10.2.0.1' });
      expect(errorCode(res.body)).toBe(40);
    }
    const res = await get(`/rest/ping?${tokenQuery('nobody-31', 'wrong')}`, { ip: '10.2.0.1' });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('an address past its 30 failures adds nothing to the user names it sends', async () => {
    for (let i = 0; i < 30; i++) await get(`/rest/ping?${tokenQuery(`nobody-${i}`, 'wrong')}`, { ip: '10.3.0.1' });
    // 15 more from the same address, all at Dan's name: refused by the address count
    for (let i = 0; i < 15; i++) {
      expect((await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`, { ip: '10.3.0.1' })).statusCode).toBe(429);
    }
    // Dan's count is untouched: he signs in from another address, and 9 more failures still leave him unlocked
    expect((await get(`/rest/ping?${tokenQuery(names.dan!, 'phone-pw-dan')}`, { ip: '10.3.0.2' })).statusCode).toBe(200);
    for (let i = 0; i < 9; i++) {
      expect(errorCode((await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`, { ip: `10.3.1.${i + 1}` })).body)).toBe(40);
    }
    expect(errorCode((await get(`/rest/ping?${tokenQuery(names.dan!, 'phone-pw-dan')}`, { ip: '10.3.0.3' })).body)).toBeUndefined();
    const rows = await sql`select 1 from audit_log where action = 'phone_login_locked' and payload->>'username' = ${names.dan}`;
    expect(rows).toHaveLength(0);
  });

  it('a phone already signed in keeps working while its user name is locked', async () => {
    const q = tokenQuery(names.dan!, 'phone-pw-dan');
    expect((await get(`/rest/ping?${q}`, { ip: '10.4.0.1' })).statusCode).toBe(200);
    for (let i = 0; i < 10; i++) await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`, { ip: `10.4.1.${i + 1}` });
    expect((await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`, { ip: '10.4.1.50' })).statusCode).toBe(429);
    // the credential the phone proved a moment ago: passes, and is forwarded
    const before = nav.state.requests.length;
    const res = await get(`/rest/ping?${q}`, { ip: '10.4.0.1' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)['subsonic-response'].status).toBe('ok');
    expect(nav.state.requests.length).toBe(before + 1);
    // the right password in a credential not yet proven (a fresh salt): still locked
    expect((await get(`/rest/ping?${tokenQuery(names.dan!, 'phone-pw-dan')}`, { ip: '10.4.0.1' })).statusCode).toBe(429);
  });

  it('a changed password wins over a cached credential on a locked user name', async () => {
    const q = tokenQuery(names.dan!, 'phone-pw-dan');
    expect((await get(`/rest/ping?${q}`, { ip: '10.5.0.1' })).statusCode).toBe(200);
    for (let i = 0; i < 11; i++) await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`, { ip: `10.5.1.${i + 1}` });
    await people.setPhonePassword(sql, backend, dan, 'phone-pw-dan-2');
    try {
      const res = await get(`/rest/ping?${q}`, { ip: '10.5.0.1' });
      expect(res.statusCode).toBe(429);
    } finally {
      await people.setPhonePassword(sql, backend, dan, 'phone-pw-dan');
    }
  });

  it('the cached credential lasts a minute from its last use', async () => {
    const c = cache;
    c.rememberGatewayUser('k', 'u1', 0);
    expect(c.cachedGatewayUser('k', 50_000)).toBe('u1');
    expect(c.cachedGatewayUser('k', 100_000)).toBe('u1');
    expect(c.cachedGatewayUser('k', 160_001)).toBeNull();
    c.rememberGatewayUser('k2', 'u2', 0);
    c.invalidateGatewayCredentials('u2');
    expect(c.cachedGatewayUser('k2', 1)).toBeNull();
  });

  it('a burst of more than 10 right passwords with fresh salts at once never locks the name', async () => {
    const burst = await Promise.all(Array.from({ length: 16 }, () => get(`/rest/ping?${tokenQuery(names.anna!, PHONE)}`, { ip: '10.6.0.1' })));
    for (const res of burst) {
      expect(res.statusCode).toBe(200);
      expect(errorCode(res.body)).toBeUndefined();
    }
    // nothing was counted: 10 failures still pass through as error 40 before the lock
    for (let i = 0; i < 10; i++) {
      expect(errorCode((await get(`/rest/ping?${tokenQuery(names.anna!, 'wrong')}`, { ip: `10.6.1.${i + 1}` })).body)).toBe(40);
    }
    expect((await get(`/rest/ping?${tokenQuery(names.anna!, 'wrong')}`, { ip: '10.6.1.50' })).statusCode).toBe(429);
    const rows = await sql`select 1 from audit_log where action = 'phone_login_locked' and payload->>'username' = ${names.anna}`;
    expect(rows).toHaveLength(1);
    await sql`delete from audit_log where action = 'phone_login_locked' and payload->>'username' = ${names.anna}`;
  });

  it('a lookup that fails on the server hands both hits back (a phone retrying during an outage is not locked out)', async () => {
    dbFault.fail = true;
    try {
      for (let i = 0; i < 12; i++) {
        expect((await get(`/rest/ping?${tokenQuery(names.anna!, PHONE)}`, { ip: '10.7.0.1' })).statusCode).toBe(500);
      }
    } finally {
      dbFault.fail = false;
    }
    expect((await get(`/rest/ping?${tokenQuery(names.anna!, PHONE)}`, { ip: '10.7.0.1' })).statusCode).toBe(200);
    // a real mismatch still counts: 10 failures answer 40, the 11th locks
    for (let i = 0; i < 10; i++) {
      expect(errorCode((await get(`/rest/ping?${tokenQuery(names.anna!, 'wrong')}`, { ip: `10.7.1.${i + 1}` })).body)).toBe(40);
    }
    expect((await get(`/rest/ping?${tokenQuery(names.anna!, 'wrong')}`, { ip: '10.7.1.50' })).statusCode).toBe(429);
    await sql`delete from audit_log where action = 'phone_login_locked' and payload->>'username' = ${names.anna}`;
  });

  it('answers 40 to a user name tagave never makes, without a lookup, and counts it against the address', async () => {
    const huge = 'x'.repeat(20_000);
    for (const u of [huge, 'ben smith', 'bén']) {
      const res = await get(`/rest/ping?${tokenQuery(u, 'wrong')}`, { ip: '10.8.0.1' });
      expect(res.statusCode).toBe(200);
      expect(errorCode(res.body)).toBe(40);
    }
    for (let i = 3; i < 30; i++) expect(errorCode((await get(`/rest/ping?${tokenQuery(huge, 'wrong')}`, { ip: '10.8.0.1' })).body)).toBe(40);
    const res = await get(`/rest/ping?${tokenQuery(huge, 'wrong')}`, { ip: '10.8.0.1' });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    // a refusal is not a failure: the address count stays at 30, and other addresses are untouched
    expect((await get(`/rest/ping?${tokenQuery(names.anna!, PHONE)}`, { ip: '10.8.0.2' })).statusCode).toBe(200);
    expect(nav.state.requests).toEqual(['/rest/ping']);
  });

  it('a success gives its hit back', async () => {
    // 9 failures, then a success (the 10th try, handed back), then a failure: still under the limit of 10
    for (let i = 0; i < 9; i++) await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`);
    expect((await get(`/rest/ping?${tokenQuery(names.dan!, 'phone-pw-dan')}`)).statusCode).toBe(200);
    const after = await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`);
    expect(after.statusCode).toBe(200);
    expect(errorCode(after.body)).toBe(40);
    // the next failure is the 11th counted: locked
    expect((await get(`/rest/ping?${tokenQuery(names.dan!, 'wrong')}`)).statusCode).toBe(429);
  });

  it('passes Range through: 206 with Content-Range', async () => {
    const res = await get(`/rest/stream?${tokenQuery(names.anna!, PHONE, { id: 's-1', format: 'raw' })}`, { headers: { range: 'bytes=0-99' } });
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes 0-99/${nav.AUDIO.length}`);
    expect(res.rawPayload.length).toBe(100);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(nav.state.streams.at(-1)).toMatchObject({ id: 's-1', range: 'bytes=0-99' });
  });

  it('caps parallel streams per person (the 7th gets 429); an aborted stream frees its place and stops the upstream', async () => {
    nav.state.hold = true;
    nav.state.holds.length = 0;
    const aborts: AbortController[] = [];
    const open = async () => {
      const a = new AbortController();
      aborts.push(a);
      return fetch(`${base}/rest/stream?${tokenQuery(names.anna!, PHONE, { id: 's-1' })}`, { signal: a.signal });
    };
    const first = await Promise.all(Array.from({ length: 6 }, () => open()));
    for (const r of first) expect(r.status).toBe(200);
    expect(gw.phoneStreamCount(anna)).toBe(6);
    const seventh = await open();
    expect(seventh.status).toBe(429);
    expect(seventh.headers.get('retry-after')).toBeTruthy();
    await seventh.text();
    expect(nav.state.holds).toHaveLength(6);

    // the phone gives up on one stream mid-way
    const upstream = nav.state.holds[0]!;
    const upstreamClosed = new Promise<void>((r) => (upstream.destroyed ? r() : upstream.once('close', () => r())));
    aborts[0]!.abort();
    await upstreamClosed;
    await vi.waitFor(() => expect(gw.phoneStreamCount(anna)).toBe(5));
    const again = await open();
    expect(again.status).toBe(200);

    for (const a of aborts) a.abort();
    for (const h of nav.state.holds) h.end();
    nav.state.hold = false;
    await vi.waitFor(() => expect(gw.phoneStreamCount(anna)).toBe(0));
  }, 20_000);

  it('never forwards cookies or tagave headers', async () => {
    const res = await get(`/rest/ping?${tokenQuery(names.anna!, PHONE)}`, {
      headers: { cookie: 'tagave.session=secret', 'x-tagave-step-up': 'yes', authorization: 'Bearer x', 'user-agent': 'Symfonium' },
    });
    expect(res.statusCode).toBe(200);
    const sent = nav.state.requestHeaders[0]!;
    expect(sent['cookie']).toBeUndefined();
    expect(sent['authorization']).toBeUndefined();
    expect(Object.keys(sent).filter((h) => h.startsWith('x-tagave-'))).toEqual([]);
    expect(sent['user-agent']).toBe('Symfonium');
  });

  it('answers 404 when there is no bundled player', async () => {
    const saved = process.env['TAGAVE_PLAYER_URL'];
    delete process.env['TAGAVE_PLAYER_URL'];
    try {
      const res = await get(`/rest/ping?${tokenQuery(names.anna!, PHONE)}`);
      expect(res.statusCode).toBe(404);
      expect(res.headers['cache-control']).toBe('private, no-store');
    } finally {
      process.env['TAGAVE_PLAYER_URL'] = saved;
    }
    expect(nav.state.requests).toEqual([]);
  });

  it('never reaches anything but /rest/* upstream', async () => {
    const q = tokenQuery(names.anna!, PHONE);
    for (const path of ['/rest/../api/v1/health', '/rest/..%2Fapi%2Fv1%2Fhealth', '/rest%2F..', '/rest/%2e%2e/app', '/rest/ping/../../app', '/rest/a/b']) {
      // a raw socket request: nothing on the way normalises the path
      const res = await fetchRaw(base, `${path}?${q}`);
      expect(res, path).not.toMatch(/^HTTP\/1\.1 200/);
    }
    for (const p of nav.state.requests) expect(p.startsWith('/rest/')).toBe(true);
    expect(nav.state.requests).toEqual([]);
  });

  it('a changed phone password drops the cached credential', async () => {
    const rest = () => nav.state.requests.filter((p) => p.startsWith('/rest/'));
    expect((await get(`/rest/ping?u=${names.dan}&p=phone-pw-dan&f=json`)).statusCode).toBe(200);
    expect(rest()).toHaveLength(1);
    await people.setPhonePassword(sql, backend, dan, 'phone-pw-dan-2');
    const res = await get(`/rest/ping?u=${names.dan}&p=phone-pw-dan&f=json`);
    expect(errorCode(res.body)).toBe(40);
    expect(rest()).toHaveLength(1);
    await people.setPhonePassword(sql, backend, dan, 'phone-pw-dan');
  });

  it('a disabled tagave account drops the cached credential', async () => {
    const users = await import('../../lib/users.js');
    // the same query twice: the second would be a cache hit
    const q = tokenQuery(names.cleo!, 'phone-pw-cleo');
    const warm = await get(`/rest/ping?${q}`);
    expect(JSON.parse(warm.body)['subsonic-response'].status).toBe('ok');
    await users.changeUser(sql, anna, cleo, { disabled: true });
    try {
      const res = await get(`/rest/ping?${q}`);
      expect(errorCode(res.body)).toBe(40);
      expect(nav.state.requests.filter((p) => p.startsWith('/rest/'))).toHaveLength(1);
    } finally {
      await sql`update users set disabled_at = null where id = ${cleo}`;
    }
  });
});

/** One HTTP/1.1 request over a plain socket, the path sent exactly as given. */
async function fetchRaw(base: string, path: string): Promise<string> {
  const { connect } = await import('node:net');
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
    });
    let out = '';
    socket.on('data', (c) => { out += c.toString('latin1'); });
    socket.on('end', () => resolve(out));
    socket.on('error', reject);
  });
}
