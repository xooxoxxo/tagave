/**
 * Unit tests for O-01 (`textMatch.ts`) and O-20 (`artistRows.ts` LIKE escaping,
 * `filterCounts.ts` indexed lower-array genre predicate).
 */
import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { escapeArtistLike } from '@tagave/db';
import { containsPattern, escapeLike, foldedColumn, foldedValue, textMatches, textSimilar } from './textMatch.js';
import { summaryConds } from './filterCounts.js';

const pg = new PgDialect();

describe('textMatch (O-01)', () => {
  it('escapes LIKE wildcards (%, _, \\) literally', () => {
    expect(escapeLike('100% pure_sound\\mix')).toBe('100\\% pure\\_sound\\\\mix');
    expect(containsPattern('a%b_c')).toBe('%a\\%b\\_c%');
    expect(escapeArtistLike('100% pure_sound\\mix')).toBe('100\\% pure\\_sound\\\\mix');
  });

  it('textMatches queries immutable_unaccent(lower(...)) matching the 0100 GIN indexes', () => {
    const q = pg.sqlToQuery(textMatches(sql`la.title_guess`, '%bjork%'));
    expect(q.sql).toBe('immutable_unaccent(lower(la.title_guess)) like immutable_unaccent(lower($1::text))');
    expect(q.params).toEqual(['%bjork%']);
    expect(q.sql).not.toMatch(/\bor\b/i);
  });

  it('textSimilar uses the indexed immutable_unaccent(lower(...)) % operator', () => {
    const q = pg.sqlToQuery(textSimilar(sql`la.title_guess`, 'Homogenic'));
    expect(q.sql).toBe('immutable_unaccent(lower(la.title_guess)) % immutable_unaccent(lower($1::text))');
    expect(q.params).toEqual(['Homogenic']);
  });

  it('foldedColumn and foldedValue use immutable_unaccent(lower(...))', () => {
    expect(pg.sqlToQuery(foldedValue('Björk')).sql).toBe('immutable_unaccent(lower($1::text))');
    expect(pg.sqlToQuery(foldedColumn(sql`a.name`)).sql).toBe("immutable_unaccent(lower(coalesce(a.name, '')))");
  });
});

describe('filterCounts summaryConds (O-20)', () => {
  it('uses immutable_lower_array(af.genres) && instead of unnest/lower', () => {
    const conds = summaryConds('00000000-0000-0000-0000-000000000001', { genre: ['Post-Rock', 'AMBIENT'] });
    const rendered = conds.map((c) => pg.sqlToQuery(c));
    const genreCond = rendered.find((r) => r.sql.includes('af.genres'));
    expect(genreCond).toBeDefined();
    expect(genreCond!.sql).toBe('immutable_lower_array(af.genres) && array[$1, $2]::text[]');
    expect(genreCond!.params).toEqual(['post-rock', 'ambient']);
    expect(genreCond!.sql).not.toContain('unnest');
  });
});
