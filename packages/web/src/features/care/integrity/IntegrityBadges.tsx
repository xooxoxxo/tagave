/**
 * Quiet DR14 / AccurateRip / transcode marks (Track 4 §4.1, PR 3B): borderless
 * dot-status text for the editions popover and the Maintenance inspector.
 * Nothing renders for a copy that was not measured: a missing badge never
 * reads as a bad one.
 */
import type { AudioAccurateRipStatus } from '@tagave/shared';
import { Badge } from '../../../ui/primitives';
import { accurateRipLabel, accurateRipTone, drTone } from './integrityModel';
import styles from './IntegrityBadges.module.css';

export interface IntegrityBadgesProps {
  drScore?: number | null | undefined;
  accurateRipStatus?: AudioAccurateRipStatus | null | undefined;
  accurateRipConfidence?: number | null | undefined;
  suspectTracks?: number | undefined;
  corruptTracks?: number | undefined;
}

const TONE = { ok: 'success', warn: 'warning', neutral: 'neutral' } as const;

export function hasIntegrityBadges(p: IntegrityBadgesProps): boolean {
  return p.drScore != null || (p.accurateRipStatus != null && p.accurateRipStatus !== 'none') || (p.suspectTracks ?? 0) > 0 || (p.corruptTracks ?? 0) > 0;
}

export function IntegrityBadges(p: IntegrityBadgesProps) {
  if (!hasIntegrityBadges(p)) return null;
  const suspect = p.suspectTracks ?? 0;
  const corrupt = p.corruptTracks ?? 0;
  return (
    <span className={styles.badges}>
      {p.drScore != null && (
        <Badge dot size="sm" tone={TONE[drTone(p.drScore)]}>
          <span title="Dynamic range (DR14 meter)">DR{p.drScore}</span>
        </Badge>
      )}
      {p.accurateRipStatus != null && p.accurateRipStatus !== 'none' && (
        <Badge dot size="sm" tone={TONE[accurateRipTone(p.accurateRipStatus)]}>
          {accurateRipLabel(p.accurateRipStatus, p.accurateRipConfidence)}
        </Badge>
      )}
      {suspect > 0 && (
        <Badge dot size="sm" tone="warning">{suspect === 1 ? '1 likely transcode' : `${suspect} likely transcodes`}</Badge>
      )}
      {corrupt > 0 && (
        <Badge dot size="sm" tone="danger">{corrupt === 1 ? '1 corrupt file' : `${corrupt} corrupt files`}</Badge>
      )}
    </span>
  );
}
