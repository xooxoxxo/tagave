/**
 * Discogs provider tests.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import {
  parseDiscogsDuration,
  parseDiscogsPosition,
  discogsCountryToIso,
  discogsBarcodeFromIdentifiers,
  discogsBarcodesFromSearchHit,
  mapDiscogsRelease,
  mapDiscogsSearchHit,
  parseDiscogsRef,
  conditionsFromNotes,
  DiscogsProvider,
} from './discogs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function loadFixture(name: string) {
  const path = join(__dirname, '__fixtures__', name);
  return JSON.parse(readFileSync(path, 'utf-8'));
}

describe('parseDiscogsDuration', () => {
  it('should parse MM:SS format', () => {
    expect(parseDiscogsDuration('3:32')).toBe(212000);
    expect(parseDiscogsDuration('0:05')).toBe(5000);
  });

  it('should parse H:MM:SS format', () => {
    expect(parseDiscogsDuration('1:02:30')).toBe(3750000);
  });

  it('should handle empty duration', () => {
    expect(parseDiscogsDuration('')).toBe(0);
    expect(parseDiscogsDuration(undefined)).toBe(0);
  });
});

describe('parseDiscogsPosition', () => {
  const cases: Array<[string, { medium: number; position: number }]> = [
    // Bare numbers
    ['7', { medium: 1, position: 7 }],
    ['1', { medium: 1, position: 1 }],

    // With dashes: "1-3" → medium 1 pos 3; "2-03" → medium 2 pos 3
    ['1-3', { medium: 1, position: 3 }],
    ['2-03', { medium: 2, position: 3 }],
    ['CD1-3', { medium: 1, position: 3 }],

    // Side letters: A,B → medium 1; C,D → medium 2; E,F → medium 3
    ['A1', { medium: 1, position: 1 }],
    ['B2', { medium: 1, position: 2 }],
    ['C1', { medium: 2, position: 1 }],
    ['D', { medium: 2, position: 0 }],

    // Double-A side
    ['AA1', { medium: 1, position: 1 }],
    ['AA2', { medium: 1, position: 2 }],
  ];

  for (const [input, expected] of cases) {
    it(`should parse "${input}" as medium ${expected.medium} position ${expected.position}`, () => {
      expect(parseDiscogsPosition(input)).toEqual(expected);
    });
  }
});

describe('discogsCountryToIso', () => {
  it('should handle direct codes', () => {
    expect(discogsCountryToIso('DE')).toBe('DE');
    expect(discogsCountryToIso('FR')).toBe('FR');
  });

  it('should map UK to GB', () => {
    expect(discogsCountryToIso('UK')).toBe('GB');
  });

  it('should map USA variations to US', () => {
    expect(discogsCountryToIso('USA')).toBe('US');
    expect(discogsCountryToIso('US')).toBe('US');
  });

  it('should map Europe regions', () => {
    expect(discogsCountryToIso('Europe')).toBe('XE');
    expect(discogsCountryToIso('UK & Europe')).toBe('XE');
    expect(discogsCountryToIso('Scandinavia')).toBe('XE');
  });

  it('should map full country names', () => {
    expect(discogsCountryToIso('Sweden')).toBe('SE');
    expect(discogsCountryToIso('Germany')).toBe('DE');
    expect(discogsCountryToIso('Japan')).toBe('JP');
  });

  it('should return null for unknown', () => {
    expect(discogsCountryToIso('Unknown')).toBeNull();
    expect(discogsCountryToIso('')).toBeNull();
  });
});

describe('discogsBarcodeFromIdentifiers', () => {
  it('should extract Barcode type identifier', () => {
    const identifiers = [
      { type: 'Barcode', value: '5012394144777' },
      { type: 'Label Code', value: 'LC 0316' },
    ];
    expect(discogsBarcodeFromIdentifiers(identifiers)).toBe('5012394144777');
  });

  it('should strip non-digits', () => {
    const identifiers = [
      { type: 'Barcode', value: 'UPC 5012394144777' },
    ];
    expect(discogsBarcodeFromIdentifiers(identifiers)).toBe('5012394144777');
  });

  it('should return undefined if no Barcode found', () => {
    const identifiers = [
      { type: 'Label Code', value: 'LC 0316' },
    ];
    expect(discogsBarcodeFromIdentifiers(identifiers)).toBeUndefined();
  });
});

describe('discogsBarcodesFromSearchHit', () => {
  it('should filter barcodes to ≥8 digits', () => {
    const barcodes = ['1234567', '5012394144777', 'LC 0316'];
    const result = discogsBarcodesFromSearchHit(barcodes);
    expect(result).toEqual(['5012394144777']);
  });

  it('should return empty array if none match', () => {
    const barcodes = ['123', 'ABC'];
    expect(discogsBarcodesFromSearchHit(barcodes)).toEqual([]);
  });
});

describe('parseDiscogsRef', () => {
  const cases: Array<[string, { kind: 'release' | 'master'; id: number } | null]> = [
    // Bracket notation
    ['[r123]', { kind: 'release', id: 123 }],
    ['[m456]', { kind: 'master', id: 456 }],

    // Prefix notation
    ['r123', { kind: 'release', id: 123 }],
    ['m456', { kind: 'master', id: 456 }],

    // URLs with locale prefix
    ['https://www.discogs.com/release/249504-Rick-Astley-Never-Gonna-Give-You-Up', { kind: 'release', id: 249504 }],
    ['https://www.discogs.com/de/release/249504', { kind: 'release', id: 249504 }],
    ['https://www.discogs.com/master/96559', { kind: 'master', id: 96559 }],

    // Bare digits
    ['249504', { kind: 'release', id: 249504 }],

    // Garbage
    ['not-a-ref', null],
  ];

  for (const [input, expected] of cases) {
    it(`should parse "${input}"`, () => {
      expect(parseDiscogsRef(input)).toEqual(expected);
    });
  }
});

describe('mapDiscogsRelease', () => {
  it('should map a realistic 7" single with A/B sides', () => {
    const fixture = loadFixture('discogs_release_249504.json');
    const canonical = mapDiscogsRelease(fixture);

    expect(canonical.id).toBe('249504');
    expect(canonical.title).toBe('Never Gonna Give You Up');
    expect(canonical.artists).toContain('Rick Astley');
    expect(canonical.year).toBe(1987);
    expect(canonical.country).toBe('GB');
    expect(canonical.barcode).toBe('5012394144777');
    expect(canonical.discogsMasterId).toBe('96559');

    // Check tracklist: A and B sides should be medium 1 positions 1 and 2
    expect(canonical.tracks.length).toBe(2);
    expect(canonical.tracks[0]!.position).toBe(1);
    expect(canonical.tracks[1]!.position).toBe(2);
    expect(canonical.tracks[0]!.mediumNumber).toBe(1);

  });
});

describe('mapDiscogsSearchHit', () => {
  it('should map a search hit', () => {
    const hit = {
      id: 249504,
      title: 'Rick Astley - Never Gonna Give You Up',
      resource_url: 'https://api.discogs.com/releases/249504',
      year: 1987,
      country: 'UK',
      format: ['7"', '45 RPM', 'Single'],
      label: ['RCA'],
      catno: 'PB 41447',
      barcode: ['5012394144777'],
      genre: ['Electronic', 'Pop'],
    };
    const canonical = mapDiscogsSearchHit(hit);

    expect(canonical.id).toBe('249504');
    expect(canonical.title).toBe('Never Gonna Give You Up');
    expect(canonical.artists).toContain('Rick Astley');
    expect(canonical.tracks).toEqual([]);
    expect(canonical.media).toBe('7"');
    expect(canonical.genres).toContain('Pop');
  });
});

describe('DiscogsProvider', () => {
  it('should authenticate when token provided', () => {
    const provider = new DiscogsProvider({
      token: 'mytoken',
      userAgent: 'test',
    });
    expect(provider.authenticated).toBe(true);
  });

  it('should not authenticate when no token', () => {
    const provider = new DiscogsProvider({
      userAgent: 'test',
    });
    expect(provider.authenticated).toBe(false);
  });

  it('should capture rate limit headers', async () => {
    const mockFetch = async (url: string, options: any) => {
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: {
          'X-Discogs-Ratelimit': '55',
          'X-Discogs-Ratelimit-Used': '10',
          'X-Discogs-Ratelimit-Remaining': '45',
        },
      });
    };

    const provider = new DiscogsProvider({
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    await provider.searchReleases({ albumTitle: 'test' }, { priority: 'background' });

    expect(provider.lastRateLimit).toEqual({
      limit: 55,
      used: 10,
      remaining: 45,
    });
  });

  it('should throw 429 with retryAfterMs property', async () => {
    const mockFetch = async (url: string, options: any) => {
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: {
          'Retry-After': '30',
        },
      });
    };

    const provider = new DiscogsProvider({
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    try {
      await provider.searchReleases({ albumTitle: 'test' }, { priority: 'background' });
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).toContain('rate limited (429)');
      expect(err.retryAfterMs).toBe(30000);
    }
  });
});

describe('search hit year as string (live payload shape)', () => {
  it('coerces "1987" to 1987 and drops junk', async () => {
    const fx = JSON.parse(readFileSync(new URL('./__fixtures__/discogs_search_noauth.json', import.meta.url), 'utf8'));
    fx.results[0].year = '1987';
    fx.results[1].year = 'n/a';
    const fetchImpl = (async () => new Response(JSON.stringify(fx), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const p = new DiscogsProvider({ userAgent: 'test', fetchImpl });
    const hits = await p.searchReleases({ albumTitle: 'Whenever You Need Somebody', artistName: 'Rick Astley' }, { priority: 'background' });
    expect(hits[0]!.release.year).toBe(1987);
    expect(hits[1]!.release.year).toBeUndefined();
  });
});

describe('conditionsFromNotes', () => {
  it('extracts media condition', () => {
    const fields = [{ id: 1, name: 'Media Condition' }];
    const notes = [{ fieldId: 1, value: 'Very Good Plus' }];
    const result = conditionsFromNotes(notes, fields);
    expect(result.mediaCondition).toBe('Very Good Plus');
    expect(result.sleeveCondition).toBeUndefined();
  });

  it('extracts sleeve condition case-insensitively', () => {
    const fields = [{ id: 2, name: 'SLEEVE CONDITION' }];
    const notes = [{ fieldId: 2, value: 'Mint' }];
    const result = conditionsFromNotes(notes, fields);
    expect(result.sleeveCondition).toBe('Mint');
    expect(result.mediaCondition).toBeUndefined();
  });

  it('extracts notes field', () => {
    const fields = [{ id: 3, name: 'Notes' }];
    const notes = [{ fieldId: 3, value: 'Some notes about the item' }];
    const result = conditionsFromNotes(notes, fields);
    expect(result.notes).toBe('Some notes about the item');
  });

  it('handles mixed conditions', () => {
    const fields = [
      { id: 1, name: 'Media Condition' },
      { id: 2, name: 'Sleeve Condition' },
      { id: 3, name: 'Notes' },
    ];
    const notes = [
      { fieldId: 1, value: 'Good' },
      { fieldId: 2, value: 'Fair' },
      { fieldId: 3, value: 'Slight crease' },
    ];
    const result = conditionsFromNotes(notes, fields);
    expect(result).toEqual({
      mediaCondition: 'Good',
      sleeveCondition: 'Fair',
      notes: 'Slight crease',
    });
  });

  it('ignores unknown field IDs', () => {
    const fields = [{ id: 1, name: 'Media Condition' }];
    const notes = [
      { fieldId: 1, value: 'Good' },
      { fieldId: 999, value: 'Unknown' },
    ];
    const result = conditionsFromNotes(notes, fields);
    expect(result.mediaCondition).toBe('Good');
  });

  it('handles values from unknown field names', () => {
    const fields = [{ id: 1, name: 'Custom Field' }];
    const notes = [{ fieldId: 1, value: 'Some value' }];
    const result = conditionsFromNotes(notes, fields);
    expect(result.mediaCondition).toBeUndefined();
    expect(result.sleeveCondition).toBeUndefined();
    expect(result.notes).toBeUndefined();
  });

  it('handles empty notes array', () => {
    const fields = [{ id: 1, name: 'Media Condition' }];
    const result = conditionsFromNotes([], fields);
    expect(result).toEqual({});
  });
});

describe('DiscogsProvider collection mutations', () => {
  it('should add release to collection with correct method and body', async () => {
    const mockFetch = async (url: string, options: any) => {
      expect(url).toContain('/users/testuser/collection/folders/1/releases/249504');
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body);
      expect(body).toEqual({});
      return new Response(JSON.stringify({ instance_id: 999, resource_url: 'http://example.com' }), {
        status: 201,
        headers: {
          'Content-Type': 'application/json',
          'X-Discogs-Ratelimit': '60',
          'X-Discogs-Ratelimit-Used': '5',
          'X-Discogs-Ratelimit-Remaining': '55',
        },
      });
    };

    const provider = new DiscogsProvider({
      token: 'testtoken',
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    const result = await provider.addToCollection('testuser', 1, 249504, { priority: 'background' });
    expect(result.instanceId).toBe(999);
  });

  it('should set collection field with correct method and body', async () => {
    const mockFetch = async (url: string, options: any) => {
      expect(url).toContain('/users/testuser/collection/folders/1/releases/249504/instances/999/fields/1');
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body);
      expect(body.value).toBe('Very Good Plus (VG+)');
      return new Response(null, {
        status: 204,
        headers: {
          'X-Discogs-Ratelimit': '60',
          'X-Discogs-Ratelimit-Used': '6',
          'X-Discogs-Ratelimit-Remaining': '54',
        },
      });
    };

    const provider = new DiscogsProvider({
      token: 'testtoken',
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    await provider.setCollectionField('testuser', 1, 249504, 999, 1, 'Very Good Plus (VG+)', { priority: 'background' });
  });

  it('should set collection rating with correct method and body', async () => {
    const mockFetch = async (url: string, options: any) => {
      expect(url).toContain('/users/testuser/collection/folders/1/releases/249504/instances/999');
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body);
      expect(body.rating).toBe(4);
      return new Response(null, {
        status: 204,
        headers: {
          'X-Discogs-Ratelimit': '60',
          'X-Discogs-Ratelimit-Used': '7',
          'X-Discogs-Ratelimit-Remaining': '53',
        },
      });
    };

    const provider = new DiscogsProvider({
      token: 'testtoken',
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    await provider.setCollectionRating('testuser', 1, 249504, 999, 4, { priority: 'background' });
  });

  it('should remove collection item with DELETE method', async () => {
    const mockFetch = async (url: string, options: any) => {
      expect(url).toContain('/users/testuser/collection/folders/1/releases/249504/instances/999');
      expect(options.method).toBe('DELETE');
      return new Response(null, {
        status: 204,
        headers: {
          'X-Discogs-Ratelimit': '60',
          'X-Discogs-Ratelimit-Used': '8',
          'X-Discogs-Ratelimit-Remaining': '52',
        },
      });
    };

    const provider = new DiscogsProvider({
      token: 'testtoken',
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    await provider.removeFromCollection('testuser', 1, 249504, 999, { priority: 'background' });
  });

  it('should handle 422 validation error with Discogs message', async () => {
    const mockFetch = async (url: string, options: any) => {
      return new Response(JSON.stringify({ message: 'Release not found' }), {
        status: 422,
        headers: {
          'Content-Type': 'application/json',
          'X-Discogs-Ratelimit': '60',
          'X-Discogs-Ratelimit-Used': '9',
          'X-Discogs-Ratelimit-Remaining': '51',
        },
      });
    };

    const provider = new DiscogsProvider({
      token: 'testtoken',
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    try {
      await provider.addToCollection('testuser', 1, 999999, { priority: 'background' });
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).toContain('Release not found');
      expect(err.status).toBe(422);
    }
  });

  it('should parse dropdown options from getCollectionFields', async () => {
    const mockFetch = async (url: string, options: any) => {
      return new Response(JSON.stringify({
        fields: [
          {
            id: 1,
            name: 'Media Condition',
            type: 'dropdown',
            options: [
              { name: 'Mint (M)' },
              { name: 'Near Mint (NM or M-)' },
              { name: 'Very Good Plus (VG+)' },
            ],
          },
          {
            id: 2,
            name: 'Sleeve Condition',
            type: 'dropdown',
            options: [
              { name: 'Mint (M)' },
              { name: 'Very Good (VG)' },
            ],
          },
          {
            id: 3,
            name: 'Notes',
            type: 'textarea',
          },
        ],
      }), {
        status: 200,
        headers: {
          'X-Discogs-Ratelimit': '60',
          'X-Discogs-Ratelimit-Used': '10',
          'X-Discogs-Ratelimit-Remaining': '50',
        },
      });
    };

    const provider = new DiscogsProvider({
      token: 'testtoken',
      userAgent: 'test',
      fetchImpl: mockFetch as any,
    });

    const fields = await provider.getCollectionFields('testuser', { priority: 'background' });

    expect(fields).toHaveLength(3);
    expect(fields[0]).toEqual({
      id: 1,
      name: 'Media Condition',
      type: 'dropdown',
      options: ['Mint (M)', 'Near Mint (NM or M-)', 'Very Good Plus (VG+)'],
    });
    expect(fields[1]).toEqual({
      id: 2,
      name: 'Sleeve Condition',
      type: 'dropdown',
      options: ['Mint (M)', 'Very Good (VG)'],
    });
    expect(fields[2]).toEqual({
      id: 3,
      name: 'Notes',
      type: 'textarea',
    });
  });
});

describe('getCollectionFields', () => {
  it('accepts dropdown options as plain strings (live Discogs shape) and as { name } objects', async () => {
    const body = { fields: [
      { id: 1, name: 'Media Condition', type: 'dropdown', options: ['Mint (M)', 'Near Mint (NM or M-)'] },
      { id: 3, name: 'Notes', type: 'textarea' },
      { id: 4, name: 'Legacy', type: 'dropdown', options: [{ name: 'A' }] },
    ] };
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const p = new DiscogsProvider({ userAgent: 'test', fetchImpl });
    const fields = await p.getCollectionFields('testuser', { priority: 'background' });
    expect(fields).toEqual([
      { id: 1, name: 'Media Condition', type: 'dropdown', options: ['Mint (M)', 'Near Mint (NM or M-)'] },
      { id: 3, name: 'Notes', type: 'textarea' },
      { id: 4, name: 'Legacy', type: 'dropdown', options: ['A'] },
    ]);
  });
});

describe('mapDiscogsRelease: Living Liner credits and label IDs', () => {
  it('extracts release extraartists, track extraartists, studio companies, and label discogsId', () => {
    const mapped = mapDiscogsRelease({
      id: 987654,
      title: 'Kind of Blue',
      resource_url: 'https://api.discogs.com/releases/987654',
      artists: [{ id: 23755, name: 'Miles Davis' }],
      labels: [{ id: 1866, name: 'Columbia', catno: 'CL 1355' }],
      extraartists: [
        { id: 4001, name: 'Teo Macero (2)', role: 'Producer, Mixed By' },
        { id: 4002, name: 'Mark Wilder', role: 'Remastered By, Lacquer Cut By' },
      ],
      companies: [
        { id: 9001, name: 'Columbia 30th Street Studio', entity_type_name: 'Recorded At' },
        { id: 9002, name: 'Sony Music', entity_type_name: 'Phonographic Copyright (p)' },
      ],
      tracklist: [
        {
          position: 'A1',
          title: 'So What',
          duration: '9:22',
          extraartists: [
            { id: 5001, name: 'John Coltrane', role: 'Saxophone [Tenor]' },
          ],
        },
        {
          position: 'A2',
          title: 'Freddie Freeloader',
          duration: '9:46',
          extraartists: [
            { id: 5002, name: 'Wynton Kelly', role: 'Piano' },
          ],
        },
      ],
    });

    expect(mapped.labels).toEqual([
      { name: 'Columbia', catalogNumber: 'CL 1355', discogsId: 1866 },
    ]);

    expect(mapped.credits).toEqual([
      {
        entityType: 'release',
        artistDiscogsId: 4001,
        creditedName: 'Teo Macero',
        role: 'Producer',
        roleGroup: 'producer',
        source: 'discogs',
      },
      {
        entityType: 'release',
        artistDiscogsId: 4001,
        creditedName: 'Teo Macero',
        role: 'Mixed By',
        roleGroup: 'mixing',
        source: 'discogs',
      },
      {
        entityType: 'release',
        artistDiscogsId: 4002,
        creditedName: 'Mark Wilder',
        role: 'Remastered By',
        roleGroup: 'mastering',
        source: 'discogs',
      },
      {
        entityType: 'release',
        artistDiscogsId: 4002,
        creditedName: 'Mark Wilder',
        role: 'Lacquer Cut By',
        roleGroup: 'mastering',
        source: 'discogs',
      },
      {
        entityType: 'release',
        placeName: 'Columbia 30th Street Studio',
        role: 'Recorded At',
        roleGroup: 'studio',
        source: 'discogs',
      },
      {
        entityType: 'release',
        artistDiscogsId: 5001,
        creditedName: 'John Coltrane',
        role: 'Saxophone',
        roleGroup: 'musician',
        attributes: ['Tenor'],
        trackPosition: 1,
        source: 'discogs',
      },
      {
        entityType: 'release',
        artistDiscogsId: 5002,
        creditedName: 'Wynton Kelly',
        role: 'Piano',
        roleGroup: 'musician',
        trackPosition: 2,
        source: 'discogs',
      },
    ]);
  });
});
