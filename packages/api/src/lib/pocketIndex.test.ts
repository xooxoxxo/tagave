/**
 * The pocket index's pure parts: gzip negotiation that honours a refusal, and
 * a manifest version bound to the account it was computed for.
 */
import { describe, expect, it } from 'vitest';
import { acceptsGzip, pocketBuckets, pocketManifest } from './pocketIndex.js';

describe('acceptsGzip', () => {
  it('takes gzip when the client lists it', () => {
    expect(acceptsGzip('gzip, deflate, br')).toBe(true);
    expect(acceptsGzip('GZIP')).toBe(true);
    expect(acceptsGzip('br;q=1.0, gzip;q=0.8')).toBe(true);
    expect(acceptsGzip('x-gzip')).toBe(true);
  });
  it('refuses gzip the client refused or never named', () => {
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip('gzip; q=0.000, deflate')).toBe(false);
    expect(acceptsGzip('br, deflate')).toBe(false);
    expect(acceptsGzip('')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
    expect(acceptsGzip('identity')).toBe(false);
  });
  it('reads a wildcard unless gzip is named', () => {
    expect(acceptsGzip('*')).toBe(true);
    expect(acceptsGzip('*;q=0')).toBe(false);
    expect(acceptsGzip('gzip;q=0, *')).toBe(false);
    expect(acceptsGzip('gzip, *;q=0')).toBe(true);
  });
  it('takes the header as an array of lines', () => {
    expect(acceptsGzip(['deflate', 'gzip'])).toBe(true);
  });
});

describe('pocketManifest', () => {
  const rows = { albums: [], physical: [], wantlist: [] };
  const counts = { albums: 0, physical: 0, wantlist: 0 };
  it('names the account and binds the version to it', () => {
    const a = pocketManifest(pocketBuckets(rows), counts, 'user-a');
    const b = pocketManifest(pocketBuckets(rows), counts, 'user-b');
    expect(a.userId).toBe('user-a');
    expect(b.userId).toBe('user-b');
    expect(a.version).toMatch(/^[0-9a-f]{16}$/);
    expect(a.version).not.toBe(b.version);
    expect(a.buckets).toEqual(b.buckets);
  });
});
