/**
 * Pure compiler from a tagave Focus 2.0 `AlbumsQuery` to Navidrome's `.nsp`
 * smart playlist JSON format (https://www.navidrome.org/docs/usage/smartplaylists/).
 *
 * Never silently drops tagave-only filters: every unsupported filter produces a
 * clear, human-readable entry in `warnings`.
 */
import type { AlbumsQuery } from '@tagave/shared';

export type NspRule = Record<string, unknown>;

export interface NavidromeSmartPlaylist {
  name: string;
  comment: string;
  all: NspRule[];
  sort: string;
  order: 'asc' | 'desc';
  limit?: number;
}

export interface CompiledNsp {
  filename: string;
  nsp: NavidromeSmartPlaylist;
  warnings: string[];
}

const LOSSLESS_EXTS = ['.flac', '.alac', '.wav', '.aiff', '.aif', '.wv', '.ape', '.dsf', '.dff'] as const;
const CD_LOSSLESS_EXTS = ['.flac', '.alac', '.wav', '.aiff', '.aif', '.wv', '.ape'] as const;
const LOSSY_EXTS = ['.mp3', '.aac', '.ogg', '.opus', '.m4a', '.wma'] as const;

const SORT_MAP: Record<NonNullable<AlbumsQuery['sort']>, { sort: string; order: 'asc' | 'desc' }> = {
  artist: { sort: 'albumArtist', order: 'asc' },
  title: { sort: 'album', order: 'asc' },
  year: { sort: 'year', order: 'desc' },
  added_date: { sort: 'dateAdded', order: 'desc' },
  rating: { sort: 'rating', order: 'desc' },
  listened: { sort: 'lastPlayed', order: 'desc' },
};

/** Safe ASCII slug for `.nsp` filenames (lowercase letters, digits, hyphens). */
export function nspSlug(name: string, maxLen = 80): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || 'smart-view';
}

/** Filename for a browser download (`<slug>.nsp`). */
export function nspDownloadFilename(name: string): string {
  return `${nspSlug(name, 80)}.nsp`;
}

/** Stable collision-free filename for disk sync (`<slug>-<shortId>.nsp`, <= 120 chars). */
export function nspSyncFilename(name: string, viewId: string): string {
  const shortId = viewId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'view';
  const maxSlug = 120 - shortId.length - 5; // '-' + '.nsp'
  return `${nspSlug(name, maxSlug)}-${shortId}.nsp`;
}

function anyOrSingle(rules: NspRule[]): NspRule {
  return rules.length === 1 ? rules[0]! : { any: rules };
}

function extRules(exts: readonly string[]): NspRule {
  return anyOrSingle(exts.map((ext) => ({ endsWith: { filePath: ext } })));
}

function formatRule(fmt: string, warnings: string[], negated: boolean): NspRule | null {
  const lower = fmt.toLowerCase();
  if (lower === 'mixed') {
    warnings.push(
      negated
        ? 'Excluded format "mixed" is tagave-only (album-level mix of lossless and lossy) and was omitted.'
        : 'Format "mixed" is tagave-only (album-level mix of lossless and lossy) and was omitted.',
    );
    return null;
  }
  if (lower === 'lossless') return extRules(LOSSLESS_EXTS);
  if (lower === 'lossy') return extRules(LOSSY_EXTS);
  const ext = lower.startsWith('.') ? lower : `.${lower}`;
  return { endsWith: { filePath: ext } };
}

function resolutionRule(res: string): NspRule | null {
  if (res === 'hi_res') {
    return { any: [{ gt: { bitDepth: 16 } }, { gt: { sampleRate: 48000 } }] };
  }
  if (res === 'dsd') {
    return extRules(['.dsf', '.dff']);
  }
  if (res === 'cd') {
    return {
      all: [
        { is: { bitDepth: 16 } },
        { lt: { sampleRate: 48001 } },
        extRules(CD_LOSSLESS_EXTS),
      ],
    };
  }
  if (res === 'lossy') {
    return extRules(LOSSY_EXTS);
  }
  return null;
}

/**
 * Compile a tagave Saved View (`name` + `AlbumsQuery`) into a Navidrome `.nsp`
 * smart playlist plus explicit warnings for any tagave-only filters.
 */
export function compileAlbumsQueryToNsp(
  name: string,
  query: AlbumsQuery,
  opts: { limit?: number } = {},
): CompiledNsp {
  const all: NspRule[] = [];
  const warnings: string[] = [];

  if (query.q?.trim()) {
    const q = query.q.trim();
    all.push({
      any: [
        { contains: { title: q } },
        { contains: { album: q } },
        { contains: { artist: q } },
        { contains: { albumArtist: q } },
      ],
    });
  }

  if (query.artist?.trim()) {
    const artist = query.artist.trim();
    all.push({
      any: [{ is: { albumArtist: artist } }, { is: { artist } }],
    });
  }

  if (query.folder?.trim()) {
    const folder = query.folder.trim().replace(/\/+$/, '');
    all.push({ startsWith: { filePath: folder } });
  }
  if (query.root) {
    warnings.push('Scan root filter is tagave-only and was omitted.');
  }

  if (query.genre?.length) {
    all.push(anyOrSingle(query.genre.map((genre) => ({ is: { genre } }))));
  }
  if (query.not_genre?.length) {
    for (const genre of query.not_genre) {
      all.push({ isNot: { genre } });
    }
  }

  if (query.decade?.length) {
    all.push(anyOrSingle(query.decade.map((d) => ({ inTheRange: { year: [d, d + 9] } }))));
  }
  if (query.not_decade?.length) {
    for (const d of query.not_decade) {
      all.push({ not: { inTheRange: { year: [d, d + 9] } } });
    }
  }

  if (query.year_from !== undefined && query.year_to !== undefined) {
    all.push({ inTheRange: { year: [query.year_from, query.year_to] } });
  } else if (query.year_from !== undefined) {
    all.push({ gt: { year: query.year_from - 1 } });
  } else if (query.year_to !== undefined) {
    all.push({ lt: { year: query.year_to + 1 } });
  }

  if (query.format?.length) {
    const rules = query.format.map((f) => formatRule(f, warnings, false)).filter((r): r is NspRule => r !== null);
    if (rules.length) all.push(anyOrSingle(rules));
  }
  if (query.not_format?.length) {
    for (const f of query.not_format) {
      const rule = formatRule(f, warnings, true);
      if (rule) all.push({ not: rule });
    }
  }

  if (query.resolution?.length) {
    const rules = query.resolution.map(resolutionRule).filter((r): r is NspRule => r !== null);
    if (rules.length) all.push(anyOrSingle(rules));
  }
  if (query.not_resolution?.length) {
    for (const res of query.not_resolution) {
      const rule = resolutionRule(res);
      if (rule) all.push({ not: rule });
    }
  }

  if (query.min_bit_depth !== undefined) {
    all.push({ gt: { bitDepth: query.min_bit_depth - 1 } });
  }
  if (query.min_sample_rate !== undefined) {
    all.push({ gt: { sampleRate: query.min_sample_rate - 1 } });
  }

  if (query.liked === 'yes') {
    all.push({ is: { loved: true } });
  }

  if (query.played) {
    if (query.played === 'unplayed') all.push({ is: { playCount: 0 } });
    else if (query.played === 'played') all.push({ gt: { playCount: 0 } });
    else if (query.played === 'played_90d') all.push({ inTheLast: { lastPlayed: 90 } });
    else if (query.played === 'stale_1y') all.push({ notInTheLast: { lastPlayed: 365 } });
  }

  if (query.review) {
    if (query.review === 'unplayed') {
      if (!query.played) all.push({ is: { playCount: 0 } });
    } else if (query.review === 'listened') {
      if (!query.played) all.push({ gt: { playCount: 0 } });
    } else {
      warnings.push(`Review filter "${query.review}" is tagave-only and was omitted.`);
    }
  }

  if (query.min_plays !== undefined) {
    all.push({ gt: { playCount: query.min_plays - 1 } });
  }
  if (query.max_plays !== undefined) {
    all.push({ lt: { playCount: query.max_plays + 1 } });
  }

  // Tagave-only dimensions: always surface clear warnings, never drop silently.
  if (query.label?.length) {
    warnings.push(`Label filter (${query.label.join(', ')}) is not supported in Navidrome .nsp and was omitted.`);
  }
  if (query.not_label?.length) {
    warnings.push(`Excluded label filter (${query.not_label.join(', ')}) is not supported in Navidrome .nsp and was omitted.`);
  }
  if (query.release_type?.length) {
    warnings.push(`Release type filter (${query.release_type.join(', ')}) is not supported in Navidrome .nsp and was omitted.`);
  }
  if (query.not_release_type?.length) {
    warnings.push(`Excluded release type filter (${query.not_release_type.join(', ')}) is not supported in Navidrome .nsp and was omitted.`);
  }
  if (query.country?.length) {
    warnings.push(`Country filter (${query.country.join(', ')}) is not supported in Navidrome .nsp and was omitted.`);
  }
  if (query.not_country?.length) {
    warnings.push(`Excluded country filter (${query.not_country.join(', ')}) is not supported in Navidrome .nsp and was omitted.`);
  }
  if (query.owned) {
    warnings.push(`Physical collection filter ("${query.owned}") is tagave-only and was omitted.`);
  }
  if (query.gap?.length) {
    warnings.push(`Library issue filter (${query.gap.join(', ')}) is tagave-only and was omitted.`);
  }
  if (query.not_gap?.length) {
    warnings.push(`Excluded library issue filter (${query.not_gap.join(', ')}) is tagave-only and was omitted.`);
  }
  if (query.state?.length) {
    warnings.push(`Identification state filter (${query.state.join(', ')}) is tagave-only and was omitted.`);
  }
  if (query.not_state?.length) {
    warnings.push(`Excluded identification state filter (${query.not_state.join(', ')}) is tagave-only and was omitted.`);
  }
  if (query.decided) {
    warnings.push(`Match provenance filter ("${query.decided}") is tagave-only and was omitted.`);
  }

  const sortSpec = query.sort ? SORT_MAP[query.sort] : SORT_MAP.artist;
  const nsp: NavidromeSmartPlaylist = {
    name: name.trim() || 'Smart view',
    comment: `Generated by tagave from saved view "${name.trim() || 'Smart view'}"`,
    all,
    sort: sortSpec.sort,
    order: sortSpec.order,
    ...(opts.limit !== undefined && opts.limit > 0 ? { limit: opts.limit } : {}),
  };

  return {
    filename: nspDownloadFilename(name),
    nsp,
    warnings,
  };
}
