/**
 * The Maintenance inspector's Integrity group (Track 4 §4.1, PR 3B): quiet
 * DR14 / AccurateRip marks, loudness and ReplayGain, and the lab's tools:
 * Write ReplayGain 2.0 tags (an opt-in tag plan the owner previews and
 * applies, with Undo) and Measure again. Asked for only while Maintenance is
 * on, so a listener's album page never pays for it.
 */
import { useNavigate } from '@tanstack/react-router';
import type { AlbumIntegrityResponse } from '@tagave/shared';
import { showToast } from '../../../ui/primitives';
import type { InspectorIntegrity, InspectorTool } from '../MaintenanceInspector';
import { IntegrityBadges } from './IntegrityBadges';
import { dbtp, gainDb, lufs } from './integrityModel';
import { useAlbumIntegrity, useIntegrityCheck, useWriteReplayGain } from './useIntegrity';

/** The group's content from an album's measurements (pure; stories use it too). */
export function inspectorIntegrityOf(data: AlbumIntegrityResponse | undefined, tools: InspectorTool[]): InspectorIntegrity {
  const s = data?.summary;
  if (!s || s.analyzedTracks === 0) {
    return { badges: null, facts: [], tools, note: data ? 'Not measured yet.' : 'Loading measurements…' };
  }
  const facts: Array<[string, string]> = [
    ['Loudness', lufs(s.avgLufsIntegrated)],
    ['True peak', dbtp(s.maxTruePeakDbtp)],
    ['Album gain', gainDb(s.rgAlbumGainDb)],
  ];
  if (s.analyzedTracks < s.totalTracks) facts.push(['Measured', `${s.analyzedTracks} of ${s.totalTracks} tracks`]);
  return {
    badges: (
      <IntegrityBadges
        drScore={s.albumDrScore}
        accurateRipStatus={s.accurateRipStatus}
        accurateRipConfidence={s.accurateRipConfidence}
        suspectTracks={s.suspectTranscodeTracks}
        corruptTracks={s.corruptTracks}
      />
    ),
    facts,
    tools,
  };
}

export function useInspectorIntegrity({ libraryId, albumId, title, enabled, canEdit }: {
  libraryId: string | null | undefined;
  albumId: string;
  title: string;
  enabled: boolean;
  canEdit: boolean;
}): InspectorIntegrity | null {
  const navigate = useNavigate();
  const q = useAlbumIntegrity(libraryId, albumId, enabled && canEdit);
  const write = useWriteReplayGain(libraryId);
  const check = useIntegrityCheck(libraryId);
  if (!enabled || !canEdit || q.isError) return null;
  const measured = (q.data?.summary.analyzedTracks ?? 0) > 0;
  const hasGain = q.data?.tracks.some((t) => t.rgTrackGainDb != null) ?? false;
  const tools: InspectorTool[] = [
    ...(hasGain ? [{
      key: 'replaygain',
      label: write.isPending ? 'Write ReplayGain 2.0 tags…' : 'Write ReplayGain 2.0 tags',
      disabled: write.isPending,
      onSelect: () => write.mutate({ albumId, title }, {
        onSuccess: (plan) => void navigate({ to: '/plans/$planId', params: { planId: plan.id } }),
        onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Couldn’t start the ReplayGain plan.', tone: 'danger' }),
      }),
    }] : []),
    {
      key: 'measure',
      label: measured ? 'Measure again' : 'Measure audio',
      disabled: check.isPending,
      onSelect: () => check.mutate({ albumId, kind: 'audit' }, {
        onSuccess: () => showToast({ message: `${title} · Measuring in the background` }),
        onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Couldn’t start the measurement.', tone: 'danger' }),
      }),
    },
  ];
  return inspectorIntegrityOf(q.data, tools);
}
