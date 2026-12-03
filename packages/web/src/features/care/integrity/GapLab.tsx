/**
 * The Integrity Lab inside Resolve gaps (Track 4 §4.1, PR 3B): the
 * containers that fetch an album's measurements and wire the lab's actions.
 * AttentionPanel hands `useGapLab()` to AttentionView as `renderLab`.
 *
 * Nothing here deletes on its own: Keep A goes through the library's delete
 * (Undo toast, then trash or mark), Keep both marks A preferred and closes the
 * duplicate as not a problem.
 */
import { useCallback, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../lib/api/api';
import { useModuleOn } from '../../../lib/hooks/useFacets';
import { showToast } from '../../../ui/primitives';
import { useDeleteAction } from '../../albums/deleteAction';
import { useLidarrGet } from '../useLidarr';
import { useDecideGap } from '../useGaps';
import type { AttentionGapItem } from '../AttentionPage';
import { DuplicateAdvisor } from './DuplicateAdvisor';
import { CorruptGapActions, DuplicateGapActions, TranscodeGapActions } from './GapLabActions';
import { IntegrityPane, isIntegrityFlag } from './IntegrityPane';
import { advisorCopy, recommendCopy, type AdvisorCopy } from './integrityModel';
import { useAlbumIntegrity, useAlbumsIntegrity, useIntegrityCheck } from './useIntegrity';

type Frame = (body: ReactNode, actions: ReactNode) => ReactNode;
type Choice = 'task' | 'not_a_problem' | 'wrong';

/** The duplicate's copies (gapsRecompute stores them as details.albumIds). */
export function duplicateAlbumIds(gap: Pick<AttentionGapItem, 'details'>): string[] {
  const ids = gap.details['albumIds'];
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
}

function useDecide(gap: AttentionGapItem) {
  const decide = useDecideGap();
  const mine = decide.variables?.id === gap.id;
  return {
    deciding: decide.isPending && mine ? ((decide.variables?.choice as Choice | undefined) ?? null) : null,
    decideError: decide.isError && mine,
    onDecide: (choice: Choice) => decide.mutate({ id: gap.id, choice } as Parameters<typeof decide.mutate>[0]),
  };
}

function IntegrityGapLab({ gap, frame, libraryId }: { gap: AttentionGapItem; frame: Frame; libraryId: string }) {
  const flag = gap.flag === 'corrupt_audio' ? 'corrupt_audio' : 'suspect_transcode';
  const q = useAlbumIntegrity(libraryId, gap.subjectId);
  const decide = useDecide(gap);
  const lidarrOn = useModuleOn('lidarr') === true;
  const lidarr = useLidarrGet(libraryId);
  const check = useIntegrityCheck(libraryId);
  const rg = q.data?.album?.releaseGroupId ?? null;

  const upgrade = lidarrOn && rg
    ? () => lidarr.mutate({ releaseGroupId: rg }, {
      onSuccess: () => showToast({ message: `${gap.subjectTitle ?? 'Album'} · Asked Lidarr for a lossless copy` }),
      onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Lidarr did not take the request.', tone: 'danger' }),
    })
    : undefined;

  const body = <IntegrityPane flag={flag} data={q.data} loading={q.isLoading} failed={q.isError} />;
  const actions = flag === 'corrupt_audio'
    ? (
      <CorruptGapActions
        {...decide}
        rechecking={check.isPending}
        onRecheck={() => check.mutate({ albumId: gap.subjectId, kind: 'verify' }, {
          onSuccess: () => showToast({ message: 'Checking the files again. The gap closes once they decode.' }),
        })}
      />
    )
    : <TranscodeGapActions {...decide} onUpgrade={upgrade} upgrading={lidarr.isPending} />;
  return <>{frame(body, actions)}</>;
}

function DuplicateGapLab({ gap, frame, libraryId }: { gap: AttentionGapItem; frame: Frame; libraryId: string }) {
  const ids = duplicateAlbumIds(gap);
  const pair = ids.slice(0, 2);
  const results = useAlbumsIntegrity(libraryId, pair);
  const decide = useDecide(gap);
  const del = useDeleteAction(libraryId);
  const qc = useQueryClient();
  const keepBoth = useMutation({
    mutationFn: async (albumId: string) => {
      await api.patch(`/libraries/${libraryId}/albums/${albumId}/prefer`, {});
      await api.post(`/gaps/${gap.id}/dismiss`, { reason: 'not_interested' });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['gaps'] });
      void qc.invalidateQueries({ queryKey: ['album'] });
      showToast({ message: `${gap.subjectTitle ?? 'Album'} · Kept both as versions` });
    },
    onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Couldn’t keep both. Try again.', tone: 'danger' }),
  });

  const loading = results.some((r) => r.isLoading);
  const failed = results.some((r) => r.isError);
  const copies = pair.length === 2 && results.every((r) => r.data)
    ? ([advisorCopy('A', results[0]!.data!), advisorCopy('B', results[1]!.data!)] as const)
    : null;
  const placeholder = (letter: string, albumId: string): AdvisorCopy => ({
    albumId, letter, folder: null, format: 'Unknown', lossless: false, bitDepth: null, sampleRate: null, tracks: 0, expectedTracks: null,
    drScore: null, suspectTracks: 0, corruptTracks: 0, analyzedTracks: 0, accurateRip: null, accurateRipConfidence: null, embeddedArt: false, playCount: 0,
  });
  if (pair.length < 2) return null;
  const shown = copies ?? ([placeholder('A', pair[0]!), placeholder('B', pair[1]!)] as const);
  const rec = copies ? recommendCopy(copies[0], copies[1]) : { keep: null, other: null, reasons: [] };
  const keep = rec.keep ?? shown[0];
  const other = rec.other ?? shown[1];
  const title = gap.subjectTitle ?? 'Album';

  const body = <DuplicateAdvisor copies={shown} recommendation={rec} loading={loading} failed={failed} moreCopies={Math.max(0, ids.length - 2)} />;
  const actions = (
    <DuplicateGapActions
      {...decide}
      keep={keep.letter}
      other={other.letter}
      trashLabel={del ? (del.mode === 'trash' ? 'Trash' : 'Mark') : null}
      onKeep={copies && del ? () => del.album(other.albumId, `${title} · copy ${other.letter}`) : undefined}
      onKeepBoth={copies ? () => keepBoth.mutate(keep.albumId) : undefined}
      keepingBoth={keepBoth.isPending}
    />
  );
  return <>{frame(body, actions)}</>;
}

/** AttentionView's `renderLab` for the live page. */
export function useGapLab(libraryId: string | null | undefined) {
  return useCallback((gap: AttentionGapItem, frame: Frame): ReactNode | null => {
    if (!libraryId) return null;
    if (gap.kind === 'quality' && gap.subjectType === 'local_album' && isIntegrityFlag(gap.flag)) {
      return <IntegrityGapLab key={gap.id} gap={gap} frame={frame} libraryId={libraryId} />;
    }
    if (gap.kind === 'duplicate' && duplicateAlbumIds(gap).length >= 2) {
      return <DuplicateGapLab key={gap.id} gap={gap} frame={frame} libraryId={libraryId} />;
    }
    return null;
  }, [libraryId]);
}
