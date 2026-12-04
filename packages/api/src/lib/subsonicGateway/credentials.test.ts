import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { credentialCacheKey, credentialMatches, parseSubsonicCredential, subsonicError } from './credentials.js';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const parse = (q: string) => parseSubsonicCredential(new URLSearchParams(q));

describe('parseSubsonicCredential + credentialMatches', () => {
  it('accepts a salted token', () => {
    const cred = parse(`u=Ann&t=${md5('sesame' + 'abc')}&s=abc`);
    expect('error' in cred).toBe(false);
    if ('error' in cred) return;
    expect(cred.username).toBe('ann');
    expect(credentialMatches(cred, 'sesame')).toBe(true);
    expect(credentialMatches(cred, 'wrong')).toBe(false);
  });

  it('accepts a plain password', () => {
    const cred = parse('u=ann&p=sesame');
    if ('error' in cred) throw new Error('parse');
    expect(credentialMatches(cred, 'sesame')).toBe(true);
    expect(credentialMatches(cred, 'sesame2')).toBe(false);
  });

  it.each(['lower', 'upper'])('accepts an enc: password in %s-case hex', (c) => {
    const hex = Buffer.from('sesame').toString('hex');
    const cred = parse(`u=ann&p=enc:${c === 'upper' ? hex.toUpperCase() : hex}`);
    if ('error' in cred) throw new Error('parse');
    expect(credentialMatches(cred, 'sesame')).toBe(true);
  });

  it('errors', () => {
    expect(parse('u=ann&s=abc')).toEqual({ error: 10 });
    expect(parse('u=ann')).toEqual({ error: 10 });
    expect(parse('p=sesame')).toEqual({ error: 10 });
    expect(parse('u=ann&p=enc:zz')).toEqual({ error: 10 });
    expect(parse('u=ann&apiKey=x')).toEqual({ error: 42 });
  });
});

describe('credentialCacheKey', () => {
  it('ignores username case and hides raw values', () => {
    const a = parse('u=Ann&p=sesame');
    const b = parse('u=ANN&p=sesame');
    if ('error' in a || 'error' in b) throw new Error('parse');
    expect(credentialCacheKey(a)).toBe(credentialCacheKey(b));
    expect(credentialCacheKey(a)).not.toContain('sesame');
    expect(credentialCacheKey(a)).toMatch(/^[0-9a-f]{64}$/);
    const c = parse('u=ann&p=other');
    if ('error' in c) throw new Error('parse');
    expect(credentialCacheKey(c)).not.toBe(credentialCacheKey(a));
  });
});

describe('subsonicError', () => {
  it('renders JSON', () => {
    const r = subsonicError(40, 'Wrong username or password', 'json');
    expect(r.contentType).toContain('application/json');
    expect(JSON.parse(r.body)).toEqual({
      'subsonic-response': { status: 'failed', version: '1.16.1', error: { code: 40, message: 'Wrong username or password' } },
    });
  });
  it('renders escaped XML otherwise', () => {
    const r = subsonicError(10, 'a <b> & "c"', null);
    expect(r.contentType).toContain('xml');
    expect(r.body).toContain('xmlns="http://subsonic.org/restapi" status="failed" version="1.16.1"');
    expect(r.body).toContain('<error code="10" message="a &lt;b&gt; &amp; &quot;c&quot;"/>');
  });
});
