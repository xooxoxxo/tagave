/**
 * Integrity Lab data (Track 4 §4.1): an album's measurements, a fresh audit
 * or decode check, and the opt-in ReplayGain 2.0 tag plan.
 */
import { useMutation, useQueries, useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import type { AlbumIntegrityResponse, CreateTagPlan, TagPlan, TagPolicies, TriggerIntegrityResponse } from '@tagave/shared';
import { api } from '../../../lib/api/api';
import { useLibrarySettings } from '../../plans/usePlanWizard';

export const integrityKey = (libraryId: string | null | undefined, albumId: string | null | undefined) => ['album-integrity', libraryId, albumId] as const;

function fetchIntegrity(libraryId: string, albumId: string) {
  return api.get<AlbumIntegrityResponse>(`/libraries/${libraryId}/albums/${albumId}/integrity`);
}

/** The newest measurement or decode check in a response (server time), '' when none. */
export function latestCheck(data: AlbumIntegrityResponse | undefined): string {
  let latest = '';
  for (const t of data?.tracks ?? []) {
    for (const at of [t.analyzedAt, t.integrityCheckedAt]) if (at && at > latest) latest = at;
  }
  return latest;
}

/**
 * Albums whose audit or decode check was just queued (both endpoints answer
 * 202 before the job runs): their query polls until a newer measurement
 * shows up, then refreshes what shows it elsewhere (edition badges); it
 * gives up after WATCH_MS (the folder may be offline).
 */
const watching = new Map<string, { after: string; until: number; onDone: () => void }>();
const WATCH_MS = 5 * 60_000;
const POLL_MS = 4_000;

function refetchWhileWatched(query: Query<AlbumIntegrityResponse, Error, AlbumIntegrityResponse, readonly unknown[]>): number | false {
  const key = JSON.stringify(query.queryKey);
  const w = watching.get(key);
  if (!w) return false;
  if (latestCheck(query.state.data) > w.after) {
    watching.delete(key);
    w.onDone();
    return false;
  }
  if (Date.now() > w.until) {
    watching.delete(key);
    return false;
  }
  return POLL_MS;
}

export function useAlbumIntegrity(libraryId: string | null | undefined, albumId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: integrityKey(libraryId, albumId),
    queryFn: () => fetchIntegrity(libraryId!, albumId!),
    enabled: enabled && !!libraryId && !!albumId,
    staleTime: 60_000,
    retry: false,
    refetchInterval: refetchWhileWatched,
  });
}

/** Several albums at once (the copies of a duplicate). */
export function useAlbumsIntegrity(libraryId: string | null | undefined, albumIds: readonly string[]) {
  return useQueries({
    queries: albumIds.map((albumId) => ({
      queryKey: integrityKey(libraryId, albumId),
      queryFn: () => fetchIntegrity(libraryId!, albumId),
      enabled: !!libraryId,
      staleTime: 60_000,
      retry: false,
      refetchInterval: refetchWhileWatched,
    })),
  });
}

/**
 * Measure again (quality.audit) or check decoding again (quality.integrity)
 * for one album. The album's measurements refresh once the job has written
 * them, and its edition badges with them.
 */
export function useIntegrityCheck(libraryId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ albumId, kind }: { albumId: string; kind: 'audit' | 'verify' }) =>
      api.post<TriggerIntegrityResponse>(`/libraries/${libraryId}/integrity/${kind}`, { albumId, force: true }),
    onSuccess: (_r, { albumId }) => {
      const key = integrityKey(libraryId, albumId);
      watching.set(JSON.stringify(key), {
        after: latestCheck(qc.getQueryData<AlbumIntegrityResponse>(key)),
        until: Date.now() + WATCH_MS,
        onDone: () => {
          void qc.invalidateQueries({ queryKey: ['album'] });
          void qc.invalidateQueries({ queryKey: ['gaps'] });
        },
      });
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

/** The ReplayGain plan's body: only the four ReplayGain tags, no organize, no split, the library's ID3 version and separator. */
export function replayGainPlanBody(albumId: string, title: string, saved?: Pick<TagPolicies, 'id3Version' | 'multiValueSeparator'>): CreateTagPlan {
  return {
    name: `ReplayGain 2.0 · ${title}`,
    scope: { type: 'albumIds', albumIds: [albumId] },
    policy: {
      preset: 'replaygain',
      id3Version: saved?.id3Version ?? '2.4',
      multiValueSeparator: saved?.multiValueSeparator ?? '; ',
      organize: false,
      split: false,
    },
  };
}

/**
 * Write ReplayGain 2.0 tags: creates the plan and starts its preview; the
 * caller opens the plan, where the owner reviews the diff and applies it
 * (audio hash checked, Undo kept), as with every other tag change.
 */
export function useWriteReplayGain(libraryId: string | null | undefined) {
  const qc = useQueryClient();
  const settings = useLibrarySettings(libraryId ?? undefined);
  return useMutation({
    mutationFn: async ({ albumId, title }: { albumId: string; title: string }) => {
      // the saved tag policy (Settings › Tag writing): a library kept on ID3v2.3 stays on it
      const saved = settings.data ?? await settings.refetch().then((r) => r.data);
      const plan = await api.post<TagPlan>(`/libraries/${libraryId}/tag-plans`, replayGainPlanBody(albumId, title, saved?.tagPolicy));
      await api.post(`/libraries/${libraryId}/tag-plans/${plan.id}/preview`, {});
      return plan;
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['tag-plans', libraryId] }),
  });
}
