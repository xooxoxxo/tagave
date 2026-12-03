import { describe, expect, it } from 'vitest';
import {
  CREDIT_ROLE_GROUPS,
  ROLE_GROUP_PRIORITY,
  compareRoleGroups,
  normalizeRoleGroup,
  splitDiscogsRole,
  stripDiscogsDisambiguation,
} from './normalize.js';

describe('normalizeRoleGroup', () => {
  it('maps MusicBrainz relation types into canonical role groups', () => {
    expect(normalizeRoleGroup('producer', 'musicbrainz')).toBe('producer');
    expect(normalizeRoleGroup('co-producer', 'musicbrainz')).toBe('producer');
    expect(normalizeRoleGroup('executive producer', 'musicbrainz')).toBe('producer');
    expect(normalizeRoleGroup('mix', 'musicbrainz')).toBe('mixing');
    expect(normalizeRoleGroup('mix-DJ', 'musicbrainz')).toBe('mixing');
    expect(normalizeRoleGroup('mastering', 'musicbrainz')).toBe('mastering');
    expect(normalizeRoleGroup('engineer', 'musicbrainz')).toBe('engineer');
    expect(normalizeRoleGroup('recording', 'musicbrainz')).toBe('engineer');
    expect(normalizeRoleGroup('balance', 'musicbrainz')).toBe('engineer');
    expect(normalizeRoleGroup('recorded at', 'musicbrainz')).toBe('studio');
    expect(normalizeRoleGroup('mixed at', 'musicbrainz')).toBe('studio');
    expect(normalizeRoleGroup('mastered at', 'musicbrainz')).toBe('studio');
    expect(normalizeRoleGroup('engineered at', 'musicbrainz')).toBe('studio');
    expect(normalizeRoleGroup('instrument', 'musicbrainz')).toBe('musician');
    expect(normalizeRoleGroup('vocal', 'musicbrainz')).toBe('musician');
    expect(normalizeRoleGroup('arranger', 'musicbrainz')).toBe('musician');
    expect(normalizeRoleGroup('composer', 'musicbrainz')).toBe('musician');
    expect(normalizeRoleGroup('artwork', 'musicbrainz')).toBe('other');
    expect(normalizeRoleGroup('liner notes', 'musicbrainz')).toBe('other');
  });

  it('maps Discogs extraartists and companies roles into canonical role groups', () => {
    expect(normalizeRoleGroup('Producer', 'discogs')).toBe('producer');
    expect(normalizeRoleGroup('Executive-Producer', 'discogs')).toBe('producer');
    expect(normalizeRoleGroup('Mixed By', 'discogs')).toBe('mixing');
    expect(normalizeRoleGroup('Remix', 'discogs')).toBe('mixing');
    expect(normalizeRoleGroup('Mastered By', 'discogs')).toBe('mastering');
    expect(normalizeRoleGroup('Lacquer Cut By', 'discogs')).toBe('mastering');
    expect(normalizeRoleGroup('Remastered By', 'discogs')).toBe('mastering');
    expect(normalizeRoleGroup('Engineer', 'discogs')).toBe('engineer');
    expect(normalizeRoleGroup('Recorded By', 'discogs')).toBe('engineer');
    expect(normalizeRoleGroup('Assistant', 'discogs')).toBe('engineer');
    expect(normalizeRoleGroup('Recorded At', 'discogs')).toBe('studio');
    expect(normalizeRoleGroup('Mixed At', 'discogs')).toBe('studio');
    expect(normalizeRoleGroup('Mastered At', 'discogs')).toBe('studio');
    expect(normalizeRoleGroup('Vocals', 'discogs')).toBe('musician');
    expect(normalizeRoleGroup('Written-By', 'discogs')).toBe('musician');
    expect(normalizeRoleGroup('Tenor Saxophone', 'discogs')).toBe('musician');
    expect(normalizeRoleGroup('Photography', 'discogs')).toBe('other');
    expect(normalizeRoleGroup('Phonographic Copyright (p)', 'discogs')).toBe('other');
    expect(normalizeRoleGroup('', 'discogs')).toBe('other');
  });

  it('orders role groups by canonical display priority', () => {
    const shuffled = ['other', 'musician', 'producer', 'studio', 'mastering', 'engineer', 'mixing'] as const;
    expect([...shuffled].sort(compareRoleGroups)).toEqual([...CREDIT_ROLE_GROUPS]);
    expect(ROLE_GROUP_PRIORITY.producer).toBeLessThan(ROLE_GROUP_PRIORITY.mixing);
    expect(ROLE_GROUP_PRIORITY.mixing).toBeLessThan(ROLE_GROUP_PRIORITY.mastering);
    expect(ROLE_GROUP_PRIORITY.mastering).toBeLessThan(ROLE_GROUP_PRIORITY.engineer);
    expect(ROLE_GROUP_PRIORITY.engineer).toBeLessThan(ROLE_GROUP_PRIORITY.studio);
    expect(ROLE_GROUP_PRIORITY.studio).toBeLessThan(ROLE_GROUP_PRIORITY.musician);
    expect(ROLE_GROUP_PRIORITY.musician).toBeLessThan(ROLE_GROUP_PRIORITY.other);
  });
});

describe('splitDiscogsRole', () => {
  it('splits on commas outside brackets and extracts bracketed attributes', () => {
    expect(splitDiscogsRole('Producer, Mixed By, Guitar [Acoustic, Electric], Vocals [Backing]')).toEqual([
      { role: 'Producer', attributes: [] },
      { role: 'Mixed By', attributes: [] },
      { role: 'Guitar', attributes: ['Acoustic', 'Electric'] },
      { role: 'Vocals', attributes: ['Backing'] },
    ]);
  });

  it('handles simple and empty roles', () => {
    expect(splitDiscogsRole('Mastered By')).toEqual([{ role: 'Mastered By', attributes: [] }]);
    expect(splitDiscogsRole('')).toEqual([]);
  });
});

describe('stripDiscogsDisambiguation', () => {
  it('removes trailing numeric disambiguation suffixes only', () => {
    expect(stripDiscogsDisambiguation('Nigel Godrich (2)')).toBe('Nigel Godrich');
    expect(stripDiscogsDisambiguation('Abbey Road Studios (12)')).toBe('Abbey Road Studios');
    expect(stripDiscogsDisambiguation('Sun Ra (Arkestra)')).toBe('Sun Ra (Arkestra)');
  });
});
