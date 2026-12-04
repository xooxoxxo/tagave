import { createHash, timingSafeEqual } from 'node:crypto';
import { SUBSONIC_API_VERSION } from '@tagave/core/player';

export type SubsonicCredential =
  | { kind: 'token'; username: string; token: string; salt: string }
  | { kind: 'password'; username: string; password: string };

/** Subsonic error 10 = a required parameter is missing or malformed, 42 = unsupported auth form. */
export function parseSubsonicCredential(params: URLSearchParams): SubsonicCredential | { error: 10 | 42 } {
  if (params.has('apiKey')) return { error: 42 };
  const u = params.get('u');
  if (!u) return { error: 10 };
  const username = u.toLowerCase();
  const t = params.get('t');
  const s = params.get('s');
  if (t !== null || s !== null) {
    if (!t || !s) return { error: 10 };
    return { kind: 'token', username, token: t.toLowerCase(), salt: s };
  }
  const p = params.get('p');
  if (!p) return { error: 10 };
  if (p.startsWith('enc:')) {
    const hex = p.slice(4);
    if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return { error: 10 };
    return { kind: 'password', username, password: Buffer.from(hex, 'hex').toString('utf8') };
  }
  return { kind: 'password', username, password: p };
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

export function credentialMatches(cred: SubsonicCredential, plainPassword: string): boolean {
  if (cred.kind === 'password') return timingSafeEqual(sha256(cred.password), sha256(plainPassword));
  const expected = createHash('md5').update(plainPassword + cred.salt, 'utf8').digest('hex');
  return timingSafeEqual(sha256(cred.token), sha256(expected));
}

/** Hash of the username and credential parts; raw values never appear in the key. */
export function credentialCacheKey(cred: SubsonicCredential): string {
  const parts = cred.kind === 'token' ? ['token', cred.username, cred.token, cred.salt] : ['password', cred.username, cred.password];
  const h = createHash('sha256');
  for (const part of parts) h.update(`${Buffer.byteLength(part)}:`).update(part);
  return h.digest('hex');
}

const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function subsonicError(code: number, message: string, format: string | null): { contentType: string; body: string } {
  if (format === 'json') {
    return {
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ 'subsonic-response': { status: 'failed', version: SUBSONIC_API_VERSION, error: { code, message } } }),
    };
  }
  return {
    contentType: 'text/xml; charset=utf-8',
    body: `<?xml version="1.0" encoding="UTF-8"?>\n<subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="${SUBSONIC_API_VERSION}"><error code="${code}" message="${xmlEscape(message)}"/></subsonic-response>`,
  };
}
