/**
 * Discogs credit mappers for Living Liner (Track 4 §3.3):
 * extracts release-level `extraartists[]`, track-level `tracklist[].extraartists[]`,
 * and studio `companies[]` (`Recorded At`, `Mixed At`, `Mastered At`, etc.).
 */
import { normalizeRoleGroup, splitDiscogsRole, stripDiscogsDisambiguation } from '../credits/normalize.js';
import { mergeCanonicalCredits } from './musicbrainzMappers.js';
import type { CanonicalCredit } from './types.js';

export interface DiscogsExtraArtistInput {
  id?: number | null | undefined;
  name: string;
  anv?: string | null | undefined;
  role?: string | null | undefined;
  tracks?: string | null | undefined;
}

export interface DiscogsCompanyInput {
  id?: number | null | undefined;
  name: string;
  entity_type_name?: string | null | undefined;
  catno?: string | null | undefined;
}

export interface DiscogsTrackCreditsInput {
  position?: string | null | undefined;
  type_?: string | null | undefined;
  duration?: string | null | undefined;
  extraartists?: DiscogsExtraArtistInput[] | null | undefined;
  sub_tracks?: DiscogsTrackCreditsInput[] | null | undefined;
}

export interface DiscogsReleaseCreditsInput {
  extraartists?: DiscogsExtraArtistInput[] | null | undefined;
  companies?: DiscogsCompanyInput[] | null | undefined;
  tracklist?: DiscogsTrackCreditsInput[] | null | undefined;
}

function extraArtistsToCredits(
  list: DiscogsExtraArtistInput[] | null | undefined,
  trackPosition?: number,
): CanonicalCredit[] {
  if (!list?.length) return [];
  const out: CanonicalCredit[] = [];
  for (const ea of list) {
    const rawName = (ea.anv?.trim() || ea.name?.trim() || '').trim();
    const creditedName = stripDiscogsDisambiguation(rawName).slice(0, 255);
    if (!creditedName) continue;
    const roleStr = ea.role?.trim();
    if (!roleStr) continue;
    const artistDiscogsId = typeof ea.id === 'number' && ea.id > 0 ? ea.id : undefined;

    for (const { role, attributes } of splitDiscogsRole(roleStr)) {
      out.push({
        entityType: 'release',
        ...(artistDiscogsId !== undefined ? { artistDiscogsId } : {}),
        creditedName,
        role: role.slice(0, 100),
        roleGroup: normalizeRoleGroup(role, 'discogs'),
        ...(attributes.length > 0 ? { attributes } : {}),
        ...(trackPosition !== undefined ? { trackPosition } : {}),
        source: 'discogs',
      });
    }
  }
  return out;
}

/**
 * Extract release-level extraartists, track-level extraartists, and studio companies
 * from a Discogs release payload.
 */
export function extractDiscogsReleaseCredits(raw: DiscogsReleaseCreditsInput): CanonicalCredit[] {
  const out: CanonicalCredit[] = [];

  // 1. Release-level extraartists
  out.push(...extraArtistsToCredits(raw.extraartists));

  // 2. Studio companies (Recorded At, Mixed At, Mastered At, Engineered At, ...)
  if (raw.companies?.length) {
    for (const company of raw.companies) {
      const entityRole = company.entity_type_name?.trim();
      if (!entityRole) continue;
      if (normalizeRoleGroup(entityRole, 'discogs') !== 'studio') continue;
      const placeName = stripDiscogsDisambiguation(company.name).slice(0, 255);
      if (!placeName) continue;
      out.push({
        entityType: 'release',
        placeName,
        role: entityRole.slice(0, 100),
        roleGroup: 'studio',
        source: 'discogs',
      });
    }
  }

  // 3. Track-level extraartists (numbered in the same order tracks are emitted)
  if (raw.tracklist?.length) {
    let flatTrackPos = 0;
    for (const track of raw.tracklist) {
      if (track.type_ === 'heading' || track.type_ === 'index') {
        if (track.sub_tracks?.length) {
          for (const sub of track.sub_tracks) {
            flatTrackPos += 1;
            out.push(...extraArtistsToCredits(sub.extraartists, flatTrackPos));
          }
        }
        continue;
      }

      if (track.sub_tracks?.length && !track.duration) {
        for (const sub of track.sub_tracks) {
          flatTrackPos += 1;
          out.push(...extraArtistsToCredits(sub.extraartists, flatTrackPos));
        }
      } else {
        flatTrackPos += 1;
        out.push(...extraArtistsToCredits(track.extraartists, flatTrackPos));
      }
    }
  }

  return mergeCanonicalCredits(out);
}
