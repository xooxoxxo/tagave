/**
 * Data queries, mutations, and action handlers for `AlbumDetailPage`.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type { AlbumMoveView } from '@tagave/shared';
import { api } from '../../../lib/api/api';
import { movedToast, undoneToast } from '../../../lib/format/offlinePaused';
import {
  isAlreadyOwned,
  useAddAlbumToCollection,
  useAlbumEditions,
  useClearAnyEdition,
  useInvalidatePhysical,
  useMatchAnyEdition,
  useRefreshEditions,
  type PreviousPhysicalLink,
} from '../../../lib/hooks/useLibrary';
import { confirmDialog, dismissToast, showToast, updateToast } from '../../../ui/primitives';
import { useAlbumFolderActions } from '../../care/AlbumMaintenanceActions';
import { useFingerprintAlbum } from '../../care/useFingerprint';
import { useFlacUpgrade } from '../../care/useFlacUpgrade';
import { invalidateAlbumCare } from '../../care/useGaps';
import { useMaintenanceAction } from '../../care/useMaintenance';
import { UNDO_MS } from '../../collection/collectionRemoval';
import type { AlbumTab } from '../albumAttention';
import { artPollMs } from '../albumFormat';
import { invalidateAfterMove, useUndoMove } from '../useAlbumMove';
import { useMergeAlbums, useUnmergeAlbum } from '../useCompilations';
import { useCoverEmbed } from '../useCoverEmbed';
import type { AlbumDetail } from './albumDetailTypes';

/** Resolved tasks the owner already saw ("Got it"), per browser. */
const ACK_KEY = 'tagave-acked-tasks';

export function readAcked(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(ACK_KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function writeAcked(ids: Set<string>) {
  try {
    globalThis.localStorage?.setItem(ACK_KEY, JSON.stringify([...ids].slice(-500)));
  } catch {
    // storage blocked: acknowledged for this visit only
  }
}

/** The API's problem+json `detail` is the message the owner should read. */
export const errorDetail = (m: { error: unknown }): string | null =>
  (m.error as { detail?: string } | null)?.detail ?? (m.error as Error | null)?.message ?? null;

export interface UseAlbumMutationsOptions {
  libraryId: string | undefined;
  albumId: string;
  tab: AlbumTab;
  maintenance: boolean;
  canSplit: boolean;
}

export function useAlbumMutations({ libraryId, albumId, tab, maintenance, canSplit }: UseAlbumMutationsOptions) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [mbidInput, setMbidInput] = useState('');
  const [manualOpen, setManualOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // A note is a passing status ("3 tracks are now one album."): it goes by itself.
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 12000);
    return () => clearTimeout(t);
  }, [note]);

  /** The owner asked for cover art on this visit: say how the lookup ends. */
  const [artAsked, setArtAsked] = useState(false);
  // Read inside the query's refetchInterval, which is not re-created per render.
  const artAskedRef = useRef(artAsked);
  artAskedRef.current = artAsked;
  const maintenanceRef = useRef(maintenance);
  maintenanceRef.current = maintenance;

  const refresh = (delayMs = 0) =>
    setTimeout(() => {
      // the album, the grid, and Library care (a match or Ignore changes what is incomplete or a duplicate)
      void invalidateAlbumCare(queryClient, { libraryId, albumId });
    }, delayMs);

  const albumQuery = useQuery({
    queryKey: ['album', albumId],
    queryFn: () => api.get<AlbumDetail>(`/libraries/${libraryId}/albums/${albumId}`),
    enabled: !!libraryId && !!albumId,
    // While a request is queued or running, ask again every few seconds: the
    // job can end without changing the album (a release group, an unknown
    // id), and then no queue event arrives to refresh the page.
    refetchInterval: (q) => {
      const r = (q.state.data as AlbumDetail | undefined)?.identifyRequest;
      const live = r ? r.status !== 'done' : !!(q.state.data as AlbumDetail | undefined)?.pendingIdentify;
      if (live) return 2500;
      // a cover-art lookup on its way: the page shows the art (or says none
      // was found) when it ends. Quickly when the owner is watching for it
      // (asked on this visit, or Maintenance shows the note); slowly for a
      // background sweep's job, which can sit in the queue for a long time.
      const art = (q.state.data as AlbumDetail | undefined)?.artFetch?.state;
      if (art === 'queued' || art === 'running') return artPollMs(artAskedRef.current, maintenanceRef.current);
      if (art === 'unavailable' || q.state.data?.artFetch?.task?.workerAvailable === false && (art === 'failed' || art === 'interrupted')) return 5000;
      // a physical copy on its way to Discogs: "adding to Discogs…" clears itself
      return (q.state.data as AlbumDetail | undefined)?.discogsCollectionItems?.some((i) => i.pushState === 'pending') ? 5000 : false;
    },
  });

  const album = albumQuery.data;
  const { data: editions } = useAlbumEditions(libraryId, albumId, { enabled: tab === 'editions' || tab === 'about' });
  const refreshEditions = useRefreshEditions(libraryId);
  const matchAnyEdition = useMatchAnyEdition(libraryId);
  const clearAnyEdition = useClearAnyEdition(libraryId);
  const merge = useMergeAlbums(libraryId);
  const unmerge = useUnmergeAlbum(libraryId);
  const folder = useAlbumFolderActions(libraryId, album);
  const upgrade = useFlacUpgrade(libraryId, albumId, canSplit);
  const undoMove = useUndoMove(libraryId);
  const coverAction = useMaintenanceAction(libraryId);
  const embed = useCoverEmbed(libraryId, albumId, canSplit && maintenance);
  const addPhysical = useAddAlbumToCollection(libraryId, albumId);
  const invalidatePhysical = useInvalidatePhysical(libraryId);
  const addingPhysical = useRef(false);
  const fingerprint = useFingerprintAlbum(libraryId);

  const reidentify = useMutation({
    mutationFn: () => api.post(`/libraries/${libraryId}/albums/${albumId}/identify`),
    onSuccess: () => refresh(0),
  });
  const fetchArt = useMutation({
    mutationFn: () => api.post(`/libraries/${libraryId}/albums/${albumId}/fetch-art`),
    onSuccess: () => { setArtAsked(true); refresh(0); },
  });
  const keepAsIs = useMutation({
    mutationFn: () => api.post(`/albums/${albumId}/as-is`),
    onSuccess: () => refresh(),
  });
  const ignore = useMutation({
    mutationFn: () => api.post(`/albums/${albumId}/ignore`),
    onSuccess: () => refresh(),
  });
  const acceptCandidate = useMutation({
    mutationFn: (candidateId: string) => api.post(`/albums/${albumId}/match`, { candidateId }),
    onSuccess: () => refresh(),
  });
  const excludeCandidate = useMutation({
    mutationFn: (candidateId: string) => api.post(`/albums/${albumId}/exclude-candidate`, { candidateId }),
    onSuccess: () => refresh(),
  });
  const matchMbid = useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean }>(`/libraries/${libraryId}/albums/${albumId}/match-mbid`, {
        input: mbidInput,
      }),
    onSuccess: () => {
      setMbidInput('');
      setManualOpen(false);
      refresh(0); // the detail now carries pendingIdentify; SSE clears it when the job decides
    },
  });
  const cancelRequest = useMutation({
    mutationFn: () => api.post(`/libraries/${libraryId}/albums/${albumId}/identify-request/cancel`, {}),
    onSuccess: () => refresh(0),
  });

  // "I own this on vinyl/CD": the album shows the copy at once (optimistic),
  // a toast says what happened and offers Undo, and a copy already in the
  // collection asks before adding a second one.
  const undoPhysical = async (itemId: string, previous?: PreviousPhysicalLink) => {
    const key = ['album', albumId];
    const before = queryClient.getQueryData<AlbumDetail>(key);
    if (before) {
      queryClient.setQueryData<AlbumDetail>(key, {
        ...before,
        discogsCollectionItems: (before.discogsCollectionItems ?? []).filter((i) => i.id !== itemId),
      });
    }
    const t = showToast({ message: previous ? 'Unlinking it again…' : 'Removing it again…', durationMs: 0 });
    try {
      if (previous) await api.post(`/collection-items/${itemId}/restore-link`, previous);
      else await api.delete(`/collection-items/${itemId}`);
      updateToast(t, { message: previous ? 'Unlinked: the copy stays in your collection' : 'Removed from your physical collection', durationMs: 5000 });
    } catch (err) {
      if (before) queryClient.setQueryData(key, before);
      updateToast(t, { message: `Could not undo: ${(err as { detail?: string })?.detail ?? 'the server did not answer'}`, tone: 'danger', durationMs: 10000 });
    } finally {
      invalidatePhysical();
    }
  };

  const ownPhysical = async (anotherCopy = false) => {
    if (addingPhysical.current || !album) return;
    addingPhysical.current = true;
    const key = ['album', albumId];
    const prev = queryClient.getQueryData<AlbumDetail>(key);
    if (prev) {
      queryClient.setQueryData<AlbumDetail>(key, {
        ...prev,
        discogsCollectionItems: [...(prev.discogsCollectionItems ?? []), { id: `pending-${Date.now()}`, folder: 'Uncategorized', pushState: 'pending' }],
      });
    }
    const t = showToast({ message: anotherCopy ? 'Adding another copy…' : 'Adding to your physical collection…', durationMs: 0 });
    try {
      const discogsReleaseId = album.release?.discogsReleaseId;
      const res = await addPhysical.mutateAsync({ ...(discogsReleaseId ? { discogsReleaseId } : {}), ...(anotherCopy ? { anotherCopy: true } : {}) });
      updateToast(t, {
        message: res.linkedExisting
          ? 'Linked the copy already in your collection'
          : res.created ? 'Added to your physical collection' : 'Already added: it is in your physical collection',
        action: { label: 'Undo', onClick: () => void undoPhysical(res.itemId, res.linkedExisting ? res.previous : undefined) },
        durationMs: 10000,
      });
    } catch (err) {
      if (prev) queryClient.setQueryData(key, prev);
      if (isAlreadyOwned(err)) {
        dismissToast(t);
        addingPhysical.current = false;
        const formats = [...new Set(err.existing.map((e) => e.format).filter(Boolean))].join(' and ');
        const ok = await confirmDialog({
          title: `You already have this${formats ? ` on ${formats}` : ''}. Add another copy?`,
          message: 'Add another copy only if you really own two. Each copy is its own item in your Discogs collection.',
          confirmLabel: 'Add another copy',
        });
        if (ok) await ownPhysical(true);
        return;
      }
      updateToast(t, { message: `Could not add it: ${(err as { detail?: string })?.detail ?? 'the server did not answer'}`, tone: 'danger', durationMs: 12000 });
    } finally {
      addingPhysical.current = false;
    }
  };

  const onMerge = async () => {
    if (!album) return;
    const candidates = album.mergeCandidates ?? [];
    setNote(null);
    try {
      const r = await merge.mutateAsync({ albumIds: [album.id, ...candidates.map((c) => c.id)], targetId: album.id });
      setNote(`${r.files} tracks are now one album.${r.identifyQueued ? ' Identification is queued with every track in view.' : ''}`);
    } catch (e) {
      setNote((e as { detail?: string })?.detail ?? 'The albums could not be merged.');
    }
  };

  const onUnmerge = async () => {
    if (!album) return;
    if (!(await confirmDialog({ title: 'Split this album back?', message: 'It goes back to the albums it was made from. Nothing on disk changes.', confirmLabel: 'Split back' }))) return;
    setNote(null);
    try {
      const r = await unmerge.mutateAsync(album.id);
      setNote(`Splitting back: ${r.folders} folder${r.folders === 1 ? '' : 's'} regroup in a few seconds.`);
    } catch (e) {
      setNote((e as { detail?: string })?.detail ?? 'The album could not be split back.');
    }
  };

  const startUpgrade = async () => {
    if (!await confirmDialog({
      title: 'Upgrade this album to FLAC?',
      message: 'tagave will use Lidarr to download this edition, verify and tag the FLAC files, then replace the album. The original will go to Trash.',
      confirmLabel: 'Upgrade to FLAC',
    })) return;
    upgrade.request.mutate(undefined, {
      onError: (err) => showToast({ message: (err as { detail?: string }).detail ?? 'Couldn’t queue the upgrade.', tone: 'danger' }),
    });
  };

  const handleMoved = (view: AlbumMoveView, visibleTrackIds: string[], moveIds: string[], clearPicked: () => void) => {
    const n = view.moved ?? 0;
    const whole = visibleTrackIds.length > 0 && visibleTrackIds.every((id) => moveIds.includes(id));
    clearPicked();
    const again = () => void invalidateAfterMove(queryClient, libraryId);
    again();
    // the folders are scanned again just after the move: look once more
    setTimeout(again, 4000);
    showToast({
      message: movedToast(n, view.error),
      durationMs: UNDO_MS,
      action: {
        label: 'Undo',
        onClick: () => undoMove.mutate(view.id, {
          onSuccess: () => {
            const id = showToast({ message: 'Undoing', durationMs: 60_000 });
            const poll = async (left: number): Promise<void> => {
              const v = await api.get<AlbumMoveView>(`/libraries/${libraryId}/moves/${view.id}`).catch(() => null);
              if (v && (v.state === 'undoing' || v.state === 'moving') && left > 0) { setTimeout(() => void poll(left - 1), 1000); return; }
              // an undo the offline folder cut off says so quietly, as Moved shows it
              updateToast(id, { ...undoneToast(v), durationMs: 5000 });
              await invalidateAfterMove(queryClient, libraryId);
              setTimeout(again, 4000);
            };
            void poll(60);
          },
          onError: () => showToast({ message: 'Not undone. Try again.', tone: 'danger' }),
        }),
      },
    });
    if (whole && view.targetAlbumId) void navigate({ to: '/albums/$albumId', params: { albumId: view.targetAlbumId } });
  };

  return {
    albumQuery,
    editions,
    refreshEditions,
    matchAnyEdition,
    clearAnyEdition,
    merge,
    unmerge,
    folder,
    upgrade,
    coverAction,
    embed,
    addPhysical,
    fingerprint,
    reidentify,
    fetchArt,
    keepAsIs,
    ignore,
    acceptCandidate,
    excludeCandidate,
    matchMbid,
    cancelRequest,
    mbidInput,
    setMbidInput,
    manualOpen,
    setManualOpen,
    note,
    setNote,
    artAsked,
    setArtAsked,
    refresh,
    ownPhysical,
    onMerge,
    onUnmerge,
    startUpgrade,
    handleMoved,
  };
}
