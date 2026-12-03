/**
 * The Integrity Lab inside Resolve gaps (Track 4 §4.1, PR 3B): the
 * containers that fetch an album's measurements and wire the lab's actions.
 * AttentionPanel hands `useGapLab()` to AttentionView as `renderLab`.
 *
 * Nothing here deletes on its own: Keep A goes through the library's delete
 * (Undo toast, then trash or mark), and the pane waits while that copy is on
 * its way out. The pane compares and does not pick: copies on one release
 * group can be different editions. Keep A or Keep B needs both copies freshly
 * loaded and still on the gap's release group. Keep both closes the
 * duplicate as not a problem for these two copies (a further copy reopens
 * it); with three or more copies it is not offered.
 */
import { useCallback, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { AlbumIntegrityResponse } from '@tagave/shared';
import { api } from '../../../lib/api/api';
import { showToast } from '../../../ui/primitives';
import { useDeleteAction, useHiddenDeletions } from '../../albums/deleteAction';
import { useDecideGap } from '../useGaps';
import type { AttentionGapItem } from '../AttentionPage';
import { DuplicateAdvisor } from './DuplicateAdvisor';
import { CorruptGapActions, DuplicateGapActions, TranscodeGapActions, type KeepChoice } from './GapLabActions';
import { IntegrityPane, isIntegrityFlag } from './IntegrityPane';
import { advisorCopy, type AdvisorCopy } from './integrityModel';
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
  const check = useIntegrityCheck(libraryId);

  const body = <IntegrityPane flag={flag} data={q.data} loading={q.isLoading} failed={q.isError} />;
  const actions = flag === 'corrupt_audio'
    ? (
      <CorruptGapActions
        {...decide}
        rechecking={check.isPending}
        onRecheck={() => check.mutate({ albumId: gap.subjectId, kind: 'verify' }, {
          onSuccess: () => showToast({ message: 'Checking the files again. The gap closes once they all decode.' }),
        })}
      />
    )
    : <TranscodeGapActions {...decide} />;
  return <>{frame(body, actions)}</>;
}

function DuplicateGapLab({ gap, frame, libraryId }: { gap: AttentionGapItem; frame: Frame; libraryId: string }) {
  const ids = duplicateAlbumIds(gap);
  const pair = ids.slice(0, 2);
  const results = useAlbumsIntegrity(libraryId, pair);
  const decide = useDecide(gap);
  const del = useDeleteAction(libraryId);
  const hidden = useHiddenDeletions();
  const check = useIntegrityCheck(libraryId);
  const qc = useQueryClient();
  const keepBoth = useMutation({
    mutationFn: () => api.post(`/gaps/${gap.id}/dismiss`, { reason: 'not_interested' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['gaps'] });
      showToast({ message: `${gap.subjectTitle ?? 'Album'} · Kept both as versions` });
    },
    onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Couldn’t keep both. Try again.', tone: 'danger' }),
  });

  if (pair.length < 2) return null;
  const loading = results.some((r) => r.isLoading);
  const failed = results.some((r) => r.isError);
  const { copies, sameGroup } = currentCopies(results, gap.subjectId);
  const shown = copies ?? ([placeholder('A', pair[0]!), placeholder('B', pair[1]!)] as const);
  const title = gap.subjectTitle ?? 'Album';
  // a copy waiting out its Undo: nothing else may be decided until it is gone or back
  const removing = shown.find((c) => hidden.album(c.albumId))?.letter ?? null;
  const keepOf = (keep: AdvisorCopy, other: AdvisorCopy): KeepChoice => ({
    keep: keep.letter,
    other: other.letter,
    onKeep: () => del?.album(other.albumId, `${title} · copy ${other.letter}`),
  });
  // no pick: the owner chooses (editions can differ in tracks)
  const choices: KeepChoice[] = copies && sameGroup && del ? [keepOf(copies[0], copies[1]), keepOf(copies[1], copies[0])] : [];
  const measuring = results.some((r) => r.data?.measuring) || check.isPending;
  const measureBoth = () => {
    for (const id of pair) {
      check.mutate({ albumId: id, kind: 'both' }, {
        onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Couldn’t start the measurement.', tone: 'danger' }),
      });
    }
  };

  const body = (
    <DuplicateAdvisor
      copies={shown}
      loading={loading}
      failed={failed || (!!copies && !sameGroup)}
      moreCopies={Math.max(0, ids.length - 2)}
      onMeasure={del ? measureBoth : undefined}
      measuring={measuring}
    />
  );
  const actions = (
    <DuplicateGapActions
      {...decide}
      choices={choices}
      trashLabel={del ? (del.mode === 'trash' ? 'Trash' : 'Mark') : null}
      onKeepBoth={copies && sameGroup && ids.length === 2 ? () => keepBoth.mutate() : undefined}
      keepingBoth={keepBoth.isPending}
      removing={removing}
    />
  );
  return <>{frame(body, actions)}</>;
}

/**
 * The two copies, only from current results: React Query keeps a query's
 * last data after a failed refetch, so a copy counts only while its latest
 * fetch succeeded. `sameGroup`: both are still on the gap's release group (a
 * copy re-identified since is not this duplicate). Keep actions need both.
 */
export function currentCopies(
  results: ReadonlyArray<{ isSuccess: boolean; isError: boolean; data?: AlbumIntegrityResponse | undefined }>,
  releaseGroupId: string,
): { copies: readonly [AdvisorCopy, AdvisorCopy] | null; sameGroup: boolean } {
  const [a, b] = results;
  if (!a || !b || results.some((r) => r.isError || !r.isSuccess || !r.data)) return { copies: null, sameGroup: false };
  const copies = [advisorCopy('A', a.data!), advisorCopy('B', b.data!)] as const;
  return { copies, sameGroup: copies.every((c) => c.releaseGroupId === releaseGroupId) };
}

function placeholder(letter: string, albumId: string): AdvisorCopy {
  return {
    albumId, letter, folder: null, releaseGroupId: null, format: 'Unknown', lossless: false, bitDepth: null, sampleRate: null, mixedFormat: false, tracks: 0, expectedTracks: null,
    drScore: null, spectralChecked: 0, losslessVerdicts: 0, suspectTracks: 0, decodeOk: 0, corruptTracks: 0, staleTracks: 0,
    accurateRip: null, accurateRipConfidence: null, embeddedArt: false, playCount: 0,
  };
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
