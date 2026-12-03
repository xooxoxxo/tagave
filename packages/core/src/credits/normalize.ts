/**
 * Pure credit role normalizer for MusicBrainz relation types and Discogs
 * extraartists / companies roles (Track 4 §3.3).
 */

export const CREDIT_ROLE_GROUPS = [
  'producer',
  'mixing',
  'mastering',
  'engineer',
  'studio',
  'musician',
  'other',
] as const;

export type CreditRoleGroup = (typeof CREDIT_ROLE_GROUPS)[number];

export const ROLE_GROUP_PRIORITY: Readonly<Record<CreditRoleGroup, number>> = {
  producer: 1,
  mixing: 2,
  mastering: 3,
  engineer: 4,
  studio: 5,
  musician: 6,
  other: 7,
};

export const ROLE_GROUP_LABELS: Readonly<Record<CreditRoleGroup, string>> = {
  producer: 'Production',
  mixing: 'Mixing',
  mastering: 'Mastering',
  engineer: 'Engineering',
  studio: 'Studios',
  musician: 'Performers',
  other: 'Artwork & Liner notes',
};

const PRODUCER_EXACT = new Set([
  'producer',
  'co-producer',
  'coproducer',
  'executive producer',
  'executive-producer',
  'associate producer',
  'reissue producer',
  'produced by',
  'production',
  'co-produced by',
]);

const MIXING_EXACT = new Set([
  'mix',
  'mix-dj',
  'mixed by',
  'mixing',
  'remix',
  'remixed by',
  'remixer',
  'mixing engineer',
  'mix engineer',
  'surround mix',
]);

const MASTERING_EXACT = new Set([
  'mastering',
  'mastered by',
  'lacquer cut by',
  'lacquer cut',
  'remastered by',
  'remastering',
  'mastering engineer',
  'vinyl mastering',
  'half-speed mastering',
]);

const ENGINEER_EXACT = new Set([
  'engineer',
  'engineered by',
  'recording',
  'recorded by',
  'recording engineer',
  'sound',
  'sound engineer',
  'audio',
  'audio engineer',
  'balance',
  'balance engineer',
  'editor',
  'edited by',
  'editing',
  'tracking',
  'tracking engineer',
  'assistant',
  'assistant engineer',
  'engineer [assistant]',
  'tape op',
  'technical',
]);

const STUDIO_EXACT = new Set([
  'recorded at',
  'mixed at',
  'mastered at',
  'engineered at',
  'edited at',
  'produced at',
  'overdubbed at',
  'remixed at',
  'remastered at',
]);

const MUSICIAN_EXACT = new Set([
  'instrument',
  'vocal',
  'vocals',
  'lead vocals',
  'backing vocals',
  'performer',
  'orchestra',
  'arranger',
  'arranged by',
  'arrangement',
  'composer',
  'composed by',
  'lyricist',
  'lyrics by',
  'writer',
  'written-by',
  'written by',
  'songwriter',
  'words by',
  'music by',
  'featuring',
  'featured',
  'conductor',
  'conducted by',
  'chorus master',
  'concertmaster',
  'orchestration',
  'guitar',
  'electric guitar',
  'acoustic guitar',
  'bass',
  'bass guitar',
  'double bass',
  'upright bass',
  'drums',
  'percussion',
  'keyboards',
  'piano',
  'organ',
  'synthesizer',
  'synth',
  'saxophone',
  'tenor saxophone',
  'alto saxophone',
  'trumpet',
  'trombone',
  'horns',
  'brass',
  'strings',
  'violin',
  'viola',
  'cello',
  'flute',
  'clarinet',
  'harmonica',
  'programming',
  'drum programming',
  'turntables',
  'scratches',
  'electronics',
  'beats',
  'cello',
  'harp',
  'banjo',
  'mandolin',
  'accordion',
]);

const OTHER_EXACT = new Set([
  'artwork',
  'design',
  'graphic design',
  'photography',
  'photography by',
  'liner notes',
  'art direction',
  'sleeve',
  'layout',
  'illustration',
  'cover',
  'typography',
  'creative direction',
  'management',
  'a&r',
  'booking',
  'legal',
]);

/**
 * Normalize a MusicBrainz relation type or Discogs role token into one of the
 * 7 canonical Living Liner role groups.
 */
export function normalizeRoleGroup(
  rawRole: string,
  _source?: 'musicbrainz' | 'discogs',
): CreditRoleGroup {
  const role = rawRole.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!role) return 'other';

  // Studio / place relations take precedence so "recorded at" doesn't match "recorded"
  if (STUDIO_EXACT.has(role) || /\b(?:recorded|mixed|mastered|engineered|edited|produced|overdubbed)\s+at\b/.test(role)) {
    return 'studio';
  }
  if (PRODUCER_EXACT.has(role)) return 'producer';
  if (MIXING_EXACT.has(role)) return 'mixing';
  if (MASTERING_EXACT.has(role)) return 'mastering';
  if (ENGINEER_EXACT.has(role)) return 'engineer';
  if (MUSICIAN_EXACT.has(role)) return 'musician';
  if (OTHER_EXACT.has(role)) return 'other';

  // Pattern fallbacks for compound Discogs/MB roles
  if (/\b(?:co-?producer|executive[- ]producer|producer|produced by)\b/.test(role)) return 'producer';
  if (/\b(?:lacquer cut|re-?master(?:ed|ing)?|master(?:ed|ing))\b/.test(role)) return 'mastering';
  if (/\b(?:re-?mix(?:ed|ing|er)?|mix(?:ed|ing)|mix-dj)\b/.test(role)) return 'mixing';
  if (/\b(?:engineer|recorded by|recording|tracking|assistant|balance|sound|audio|editor)\b/.test(role)) return 'engineer';
  if (
    /\b(?:vocal|guitar|bass|drum|percussion|keyboard|piano|organ|synth|sax|trumpet|trombone|violin|viola|cello|flute|clarinet|horn|string|brass|harp|banjo|mandolin|instrument|performer|orchestra|arrang|compos|lyric|written|writer|conductor|featuring|program|turntable)\b/.test(
      role,
    )
  ) {
    return 'musician';
  }

  return 'other';
}

/**
 * Strip Discogs disambiguation suffix like "Nigel Godrich (2)" -> "Nigel Godrich".
 */
export function stripDiscogsDisambiguation(name: string): string {
  return name.trim().replace(/\s+\(\d+\)$/, '');
}

/**
 * Split a Discogs `extraartists[].role` string on commas outside `[...]` brackets,
 * extracting any bracketed qualifiers into `attributes`.
 *
 * Example: `"Producer, Guitar [Acoustic, Electric], Vocals [Backing]"` ->
 *   - `{ role: 'Producer', attributes: [] }`
 *   - `{ role: 'Guitar', attributes: ['Acoustic', 'Electric'] }`
 *   - `{ role: 'Vocals', attributes: ['Backing'] }`
 */
export function splitDiscogsRole(roleStr: string): Array<{ role: string; attributes: string[] }> {
  const tokens: string[] = [];
  let depth = 0;
  let current = '';

  for (let i = 0; i < roleStr.length; i++) {
    const ch = roleStr[i]!;
    if (ch === '[') {
      depth++;
      current += ch;
    } else if (ch === ']') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) tokens.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) tokens.push(tail);

  const out: Array<{ role: string; attributes: string[] }> = [];
  for (const token of tokens) {
    const attributes: string[] = [];
    const base = token
      .replace(/\[([^\]]+)\]/g, (_m, inner: string) => {
        for (const part of inner.split(',')) {
          const clean = part.trim();
          if (clean) attributes.push(clean);
        }
        return '';
      })
      .replace(/\s+/g, ' ')
      .trim();
    if (base) {
      out.push({ role: base, attributes });
    }
  }
  return out;
}

/**
 * Compare two credit role groups by canonical display priority (Producer first, Other last).
 */
export function compareRoleGroups(a: CreditRoleGroup, b: CreditRoleGroup): number {
  return ROLE_GROUP_PRIORITY[a] - ROLE_GROUP_PRIORITY[b];
}
