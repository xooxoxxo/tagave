/**
 * MusicBrainz relation and label mappers for Living Liner (Track 4 §3.3).
 */
import { normalizeRoleGroup } from '../credits/normalize.js';
import type { CanonicalCredit, CanonicalLabel } from './types.js';

export interface MbRelationInput {
  type?: string | null | undefined;
  'target-type'?: string | null | undefined;
  'target-credit'?: string | null | undefined;
  attributes?: string[] | null | undefined;
  'attribute-credits'?: Record<string, string> | null | undefined;
  artist?: { id: string; name: string; 'sort-name'?: string | null | undefined } | null | undefined;
  place?: { id: string; name: string; type?: string | null | undefined } | null | undefined;
}

export interface MbLabelInfoInput {
  label?: {
    id?: string | null | undefined;
    name: string;
    country?: string | null | undefined;
    area?: { 'iso-3166-1-codes'?: string[] | undefined } | null | undefined;
  } | null | undefined;
  'catalog-number'?: string | null | undefined;
}

export interface MbReleaseCreditsInput {
  relations?: MbRelationInput[] | null | undefined;
  media?: Array<{
    tracks?: Array<{
      recording?: {
        id: string;
        relations?: MbRelationInput[] | null | undefined;
      } | null | undefined;
    }> | null | undefined;
  }> | null | undefined;
}

function cleanAttributes(
  attrs?: string[] | null,
  attrCredits?: Record<string, string> | null,
): string[] {
  if (!attrs?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of attrs) {
    const label = (attrCredits?.[raw] || raw).trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(label);
    }
  }
  return out;
}

function relationToCredit(
  rel: MbRelationInput,
  trackPosition?: number,
  recordingMbid?: string,
): CanonicalCredit | null {
  const role = rel.type?.trim();
  if (!role) return null;

  const targetType = rel['target-type'];
  const attrs = cleanAttributes(rel.attributes, rel['attribute-credits']);

  if (targetType === 'artist' && rel.artist?.id && rel.artist.name) {
    const creditedName = (rel['target-credit']?.trim() || rel.artist.name.trim()).slice(0, 255);
    return {
      entityType: 'release',
      artistMbid: rel.artist.id,
      creditedName,
      role: role.slice(0, 100),
      roleGroup: normalizeRoleGroup(role, 'musicbrainz'),
      ...(attrs.length > 0 ? { attributes: attrs } : {}),
      ...(trackPosition !== undefined ? { trackPosition } : {}),
      ...(recordingMbid ? { recordingMbid } : {}),
      source: 'musicbrainz',
    };
  }

  if (targetType === 'place' && rel.place?.name) {
    const placeName = (rel['target-credit']?.trim() || rel.place.name.trim()).slice(0, 255);
    if (!placeName) return null;
    return {
      entityType: 'release',
      placeName,
      ...(rel.place.id ? { placeMbid: rel.place.id } : {}),
      role: role.slice(0, 100),
      roleGroup: normalizeRoleGroup(role, 'musicbrainz'),
      ...(attrs.length > 0 ? { attributes: attrs } : {}),
      ...(trackPosition !== undefined ? { trackPosition } : {}),
      ...(recordingMbid ? { recordingMbid } : {}),
      source: 'musicbrainz',
    };
  }

  return null;
}

/**
 * Deduplicate credits sharing the same natural key, merging any distinct attributes.
 */
export function mergeCanonicalCredits(credits: CanonicalCredit[]): CanonicalCredit[] {
  const byKey = new Map<string, CanonicalCredit>();
  for (const c of credits) {
    const actorKey = c.artistMbid
      ? `mb:${c.artistMbid}`
      : c.artistDiscogsId != null
        ? `dg:${c.artistDiscogsId}`
        : `name:${(c.creditedName ?? '').toLowerCase()}`;
    const placeKey = (c.placeMbid || c.placeName || '').toLowerCase();
    const key = `${c.entityType}|${actorKey}|${placeKey}|${c.role.toLowerCase()}|${c.source}|${c.trackPosition ?? 0}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...c,
        ...(c.attributes?.length ? { attributes: [...c.attributes] } : {}),
      });
    } else if (c.attributes?.length) {
      const merged = existing.attributes ? [...existing.attributes] : [];
      const seen = new Set(merged.map((a) => a.toLowerCase()));
      for (const attr of c.attributes) {
        if (!seen.has(attr.toLowerCase())) {
          seen.add(attr.toLowerCase());
          merged.push(attr);
        }
      }
      existing.attributes = merged;
    }
  }
  return [...byKey.values()];
}

/**
 * Extract release-level and recording-level artist/place credits from a MusicBrainz release payload.
 */
export function extractMbReleaseCredits(mbRelease: MbReleaseCreditsInput): CanonicalCredit[] {
  const raw: CanonicalCredit[] = [];

  if (mbRelease.relations) {
    for (const rel of mbRelease.relations) {
      const credit = relationToCredit(rel);
      if (credit) raw.push(credit);
    }
  }

  if (mbRelease.media) {
    let flatTrackPos = 0;
    for (const medium of mbRelease.media) {
      if (!medium.tracks) continue;
      for (const track of medium.tracks) {
        flatTrackPos += 1;
        const rec = track.recording;
        if (!rec?.relations?.length) continue;
        for (const rel of rec.relations) {
          const credit = relationToCredit(rel, flatTrackPos, rec.id);
          if (credit) raw.push(credit);
        }
      }
    }
  }

  return mergeCanonicalCredits(raw);
}

/**
 * Extract structured labels (with MBID, country, and catalog number) from MB `label-info`.
 */
export function extractMbLabels(labelInfo?: MbLabelInfoInput[] | null): CanonicalLabel[] {
  if (!labelInfo?.length) return [];
  const out: CanonicalLabel[] = [];
  const seen = new Set<string>();
  for (const li of labelInfo) {
    const name = li.label?.name?.trim();
    if (!name) continue;
    const catalogNumber = li['catalog-number']?.trim() || undefined;
    const mbid = li.label?.id?.trim() || undefined;
    const rawCountry = (li.label?.country ?? li.label?.area?.['iso-3166-1-codes']?.[0])?.trim().toUpperCase();
    const country = rawCountry && /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : undefined;
    const key = `${name.toLowerCase()}|${(catalogNumber ?? '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: name.slice(0, 255),
      ...(catalogNumber ? { catalogNumber: catalogNumber.slice(0, 120) } : {}),
      ...(mbid ? { mbid } : {}),
      ...(country ? { country } : {}),
    });
  }
  return out;
}
