/**
 * Tests for shared provider HTTP helpers, timeouts (B-06), Lucene escaping (B-18),
 * and Last.fm error 29 handling inside pace() (B-17).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ProviderRateLimitError,
  parseRetryAfterMs,
  MusicBrainzProvider,
  escapeLucenePhrase,
  DiscogsProvider,
  AcoustIdClient,
  WikidataClient,
  WikipediaClient,
  CritiqueBrainzClient,
} from './index.js';
import { ListenLinkResolver } from '../listenLinks/resolve.js';
import { SimilarArtistsClient } from '../similarArtists/index.js';

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds strings', () => {
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('45')).toBe(45_000);
    expect(parseRetryAfterMs('  120  ')).toBe(120_000);
  });

  it('parses HTTP-date strings without returning NaN', () => {
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const future = new Date(now + 30_000).toUTCString();
    expect(parseRetryAfterMs(future, now)).toBe(30_000);

    const past = new Date(now - 10_000).toUTCString();
    expect(parseRetryAfterMs(past, now)).toBe(0);
  });

  it('returns undefined on missing or garbage headers', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs(undefined)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
  });
});

describe('MusicBrainz Lucene escaping (B-18)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escapes all quotes and backslashes globally', () => {
    expect(escapeLucenePhrase('"Heroes"')).toBe('\\"Heroes\\"');
    expect(escapeLucenePhrase('"Weird Al" Yankovic')).toBe('\\"Weird Al\\" Yankovic');
    expect(escapeLucenePhrase('AC\\DC "Live"')).toBe('AC\\\\DC \\"Live\\"');
  });

  it('escapes quotes across album, artist, barcode, and catno in searchReleases', async () => {
    let capturedUrl = '';
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      capturedUrl = String(input);
      capturedSignal = init?.signal ?? undefined;
      return new Response(JSON.stringify({ releases: [] }), { status: 200 });
    });

    const mb = new MusicBrainzProvider('tagave-test/1.0');
    await mb.searchReleases(
      { albumTitle: '"Heroes"', artistName: '"Weird Al" Yankovic', catalogNumber: 'CAT"1"' },
      { priority: 'background' },
    );

    const q = new URL(capturedUrl).searchParams.get('query') ?? '';
    expect(q).toContain('release:"\\"Heroes\\""');
    expect(q).toContain('artist:"\\"Weird Al\\" Yankovic"');
    expect(q).toContain('catno:"CAT\\"1\\""');
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
  });
});

describe('Provider AbortSignal.timeout coverage (B-06)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes AbortSignal on DiscogsProvider, AcoustIdClient, WikidataClient, WikipediaClient, CritiqueBrainzClient, and ListenLinkResolver', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const mockFetch = (async (url: unknown, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      const isWikidata = String(url).includes('wikidata');
      const body = isWikidata
        ? { results: { bindings: [] } }
        : { results: [], reviews: [], status: 'ok', releases: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;

    await new DiscogsProvider({ userAgent: 't', fetchImpl: mockFetch, timeoutMs: 5_000 })
      .searchReleases({ albumTitle: 'Test' }, { priority: 'background' });
    await new AcoustIdClient({ apiKey: 'k', userAgent: 't', fetchImpl: mockFetch, timeoutMs: 5_000 })
      .lookup('fp', 180);
    await new WikidataClient({ userAgent: 't', fetchImpl: mockFetch, timeoutMs: 5_000 })
      .findReleaseGroupIdentity('11111111-1111-1111-1111-111111111111');
    await new WikipediaClient({ userAgent: 't', fetchImpl: mockFetch, timeoutMs: 5_000 })
      .getReceptionSection('OK_Computer');
    await new CritiqueBrainzClient({ userAgent: 't', fetchImpl: mockFetch, timeoutMs: 5_000 })
      .getReviewsForReleaseGroup('11111111-1111-1111-1111-111111111111', { priority: 'background' });
    await new ListenLinkResolver({ userAgent: 't', fetchImpl: mockFetch, timeoutMs: 5_000 })
      .album({ mbid: '11111111-1111-1111-1111-111111111111', title: 'Test' }, ['spotify']);

    expect(signals.length).toBeGreaterThanOrEqual(6);
    for (const sig of signals) {
      expect(sig).toBeInstanceOf(AbortSignal);
    }
  });
});

describe('SimilarArtistsClient.lastfm error 29 inside pace() (B-17)', () => {
  it('throws ProviderRateLimitError inside pace() so the pacer can open cooldown and retry', async () => {
    let attempts = 0;
    let paceCaught: unknown = null;
    const mockFetch = (async () => {
      attempts++;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: 29, message: 'Rate limit exceeded' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ similarartists: { artist: [{ name: 'Portishead', mbid: '8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11', match: '0.85' }] } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const client = new SimilarArtistsClient({
      userAgent: 'tagave-test/1.0',
      fetchImpl: mockFetch,
      pace: async (_provider, fn) => {
        try {
          return await fn();
        } catch (err) {
          paceCaught = err;
          return fn();
        }
      },
    });

    const hits = await client.lastfm('a74b1b7f-71a5-4011-9441-d0b5e4122711', 'test-key');
    expect(paceCaught).toBeInstanceOf(ProviderRateLimitError);
    expect(attempts).toBe(2);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.name).toBe('Portishead');
  });
});
