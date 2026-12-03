/**
 * Integrity Lab data (Track 4 §4.1): an album's measurements, a fresh audit
 * or decode check, and the opt-in ReplayGain 2.0 tag plan.
 */
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AlbumIntegrityResponse, CreateTagPlan, TagPlan, TriggerIntegrityResponse } from '@tagave/shared';
import { api } from '../../../lib/api/api';

export const integrityKey = (libraryId: string | null | undefined, albumId: string | null | undefined) => ['album-integrity', libraryId, albumId] as const;

function fetchIntegrity(libraryId: string, albumId: string) {
  return api.get<AlbumIntegrityResponse>(`/libraries/${libraryId}/albums/${albumId}/integrity`);
}

export function useAlbumIntegrity(libraryId: string | null | undefined, albumId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: integrityKey(libraryId, albumId),
    queryFn: () => fetchIntegrity(libraryId!, albumId!),
    enabled: enabled && !!libraryId && !!albumId,
    staleTime: 60_000,
    retry: false,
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
    })),
  });
}

/** Measure again (quality.audit) or check decoding again (quality.integrity) for one album. */
export function useIntegrityCheck(libraryId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ albumId, kind }: { albumId: string; kind: 'audit' | 'verify' }) =>
      api.post<TriggerIntegrityResponse>(`/libraries/${libraryId}/integrity/${kind}`, { albumId, force: true }),
    onSuccess: (_r, { albumId }) => void qc.invalidateQueries({ queryKey: integrityKey(libraryId, albumId) }),
  });
}

/** The ReplayGain plan's body: only the four ReplayGain tags, no organize, no split. */
export function replayGainPlanBody(albumId: string, title: string): CreateTagPlan {
  return {
    name: `ReplayGain 2.0 · ${title}`,
    scope: { type: 'albumIds', albumIds: [albumId] },
    policy: { preset: 'replaygain', id3Version: '2.4', multiValueSeparator: '; ', organize: false, split: false },
  };
}

/**
 * Write ReplayGain 2.0 tags: creates the plan and starts its preview; the
 * caller opens the plan, where the owner reviews the diff and applies it
 * (audio hash checked, Undo kept), as with every other tag change.
 */
export function useWriteReplayGain(libraryId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ albumId, title }: { albumId: string; title: string }) => {
      const plan = await api.post<TagPlan>(`/libraries/${libraryId}/tag-plans`, replayGainPlanBody(albumId, title));
      await api.post(`/libraries/${libraryId}/tag-plans/${plan.id}/preview`, {});
      return plan;
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['tag-plans', libraryId] }),
  });
}
