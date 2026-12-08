import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { oddSessionCookie } from './auth.js';

const req = (cookie: string | undefined) => ({ raw: { headers: cookie === undefined ? {} : { cookie } } }) as unknown as FastifyRequest;
const S = '__Secure-tagave.session_token';

describe('oddSessionCookie (raw Cookie header, latin1)', () => {
  it('flags a quote or a byte at or above 0x80 in a session cookie name or value', () => {
    expect(oddSessionCookie(req(`${S}="tok.sig"`))).toBe(true);
    expect(oddSessionCookie(req(` ${S}=tok.sig`))).toBe(true);
    expect(oddSessionCookie(req(`${S}= tok.sig`))).toBe(true);
    expect(oddSessionCookie(req(`other=1; tagave.session_token=tok.sigé`))).toBe(true);
    expect(oddSessionCookie(req(`"${S}"=tok.sig`))).toBe(true);
  });

  it('leaves well-formed cookies and other cookies alone', () => {
    expect(oddSessionCookie(req(undefined))).toBe(false);
    expect(oddSessionCookie(req(`${S}=tok.sig%3D; theme="dark"; x=é`))).toBe(false);
    expect(oddSessionCookie(req(` tagave.session_token=tok.sig ;  a=b`))).toBe(false);
  });
});
