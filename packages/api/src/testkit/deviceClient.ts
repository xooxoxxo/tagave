/**
 * Terminal sign-in for DB tests, through the real device grant (RFC 8628):
 *
 *   const c = deviceClient(() => app, () => sql);
 *   const token = await c.signInTerminal(person, 'tagave on studio');
 *
 * The app is one built with buildAuthApp (testkit/authApp.ts); `sql` reaches
 * its database.
 */
import { expect } from 'vitest';
import type postgres from 'postgres';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { TEST_PUBLIC_URL } from './authApp.js';
import type { TestUser } from './users.js';

export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** The stored value inside a terminal's credential or device code (`value.signature`). */
export const rowToken = (credential: string): string => credential.split('.')[0]!;

export interface CodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

/** The calls a test makes, against one app. */
export function deviceClient(app: () => FastifyInstance, sql: () => postgres.Sql) {
  const json = { 'content-type': 'application/json' };
  const browser = (u: TestUser) => ({ ...json, origin: TEST_PUBLIC_URL, cookie: u.cookie });
  const at = (ip?: string) => (ip ? { remoteAddress: ip } : {});
  type Res = Promise<LightMyRequestResponse>;
  const c = {
    requestCode: (payload: object, ip?: string): Res =>
      app().inject({ method: 'POST', url: '/api/auth/device/code', headers: json, payload, ...at(ip) }),
    claim: (u: TestUser, userCode: string): Res =>
      app().inject({ method: 'GET', url: `/api/auth/device?user_code=${encodeURIComponent(userCode)}`, headers: { origin: TEST_PUBLIC_URL, cookie: u.cookie } }),
    approve: (u: TestUser, userCode: string, ip?: string): Res =>
      app().inject({ method: 'POST', url: '/api/auth/device/approve', headers: browser(u), payload: { userCode }, ...at(ip) }),
    deny: (u: TestUser, userCode: string, ip?: string): Res =>
      app().inject({ method: 'POST', url: '/api/auth/device/deny', headers: browser(u), payload: { userCode }, ...at(ip) }),
    poll: (deviceCode: string, clientId = 'tagave-cli'): Res =>
      app().inject({ method: 'POST', url: '/api/auth/device/token', headers: json, payload: { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: clientId } }),
    /** `u` re-verifies now (an explicit step-up on each browser session), so approval never leans on sign-in age. */
    freshen: async (u: TestUser): Promise<void> => {
      await sql()`insert into auth_step_ups (session_id, user_id, method, verified_at)
                  select id, user_id, 'password', now() from auth_sessions where user_id = ${u.userId} and client_kind = 'browser'
                  on conflict (session_id) do update set verified_at = excluded.verified_at`;
    },
    me: (token: string): Res =>
      app().inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } }),
    async newCode(clientName?: string): Promise<CodeResponse> {
      const res = await c.requestCode({ client_id: 'tagave-cli', ...(clientName !== undefined ? { client_name: clientName } : {}) });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as CodeResponse;
    },
    /** code → claim → approve → token, as `u`; returns the access token. */
    async signInTerminal(u: TestUser, clientName?: string): Promise<string> {
      const code = await c.newCode(clientName);
      expect((await c.claim(u, code.user_code)).statusCode).toBe(200);
      await c.freshen(u);
      const ok = await c.approve(u, code.user_code);
      expect(ok.statusCode, ok.body).toBe(200);
      const res = await c.poll(code.device_code);
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { access_token: string }).access_token;
    },
  };
  return c;
}
