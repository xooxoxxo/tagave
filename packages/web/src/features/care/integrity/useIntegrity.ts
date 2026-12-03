/**
 * Integrity Lab data (Track 4 §4.1): an album's measurements, a fresh audit
 * or decode check, and the opt-in ReplayGain 2.0 tag plan.
 */
import { useMutation, useQueries, useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import { TAG_PLAN_NAME_MAX, type AlbumIntegrityResponse, type CreateTagPlan, type TagPlan, type TagPolicies, type TriggerIntegrityResponse } from '@tagave/shared';
import { api } from '../../../lib/api/api';
import { useLibrarySettings } from '../../plans/usePlanWizard';

export const integrityKey = (libraryId: string | null | undefined, albumId: string | null | undefined) => ['album-integrity', libraryId, albumId] as const;

function fetchIntegrity(libraryId: string, albumId: string) {
  return api.get<AlbumIntegrityResponse>(`/libraries/${libraryId}/albums/${albumId}/integrity`);
}

/**
 * Albums whose audit or decode check was just queued (both endpoints answer
 * 202 before the job runs). The jobs write file by file, so a newer
 * timestamp is no sign they are done: the query polls until a response
 * fetched after the request says nothing is queued or running for the album
 * (`measuring`, from the job queue), then refreshes what shows the results
 * elsewhere (edition badges, gaps). It gives up after WATCH_MS (the folder
 * may be offline). An album found measuring without a request here polls too.
 */
const watching = new Map<string, { since: number; until: number; onDone: () => void }>();
const WATCH_MS = 10 * 60_000;
const POLL_MS = 4_000;

/** The polling rule for one album's query (exported for tests). */
export function pollDecision(
  w: { since: number; until: number } | undefined,
  state: { data: AlbumIntegrityResponse | undefined; dataUpdatedAt: number },
  now: number,
): 'poll' | 'done' | 'stop' {
  if (!w) return state.data?.measuring ? 'poll' : 'stop';
  if (now > w.until) return 'stop';
  // only a response fetched after the request counts: an older one predates the job
  if (state.dataUpdatedAt > w.since && state.data && !state.data.measuring) return 'done';
  return 'poll';
}

function refetchWhileWatched(query: Query<AlbumIntegrityResponse, Error, AlbumIntegrityResponse, readonly unknown[]>): number | false {
  const key = JSON.stringify(query.queryKey);
  const w = watching.get(key);
  const d = pollDecision(w, query.state, Date.now());
  if (d === 'poll') return POLL_MS;
  if (w) {
    watching.delete(key);
    if (d === 'done') w.onDone();
  }
  return false;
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
 * Measure (quality.audit: loudness, DR, spectrum), check decoding
 * (quality.integrity), or both, for one album. The album's measurements
 * refresh once its jobs are done, and its edition badges and gaps with them.
 */
export type IntegrityCheckKind = 'audit' | 'verify' | 'both';

export function useIntegrityCheck(libraryId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ albumId, kind }: { albumId: string; kind: IntegrityCheckKind }) => {
      const kinds = kind === 'both' ? (['audit', 'verify'] as const) : [kind];
      for (const k of kinds) {
        await api.post<TriggerIntegrityResponse>(`/libraries/${libraryId}/integrity/${k}`, { albumId, force: true });
      }
    },
    onSuccess: (_r, { albumId }) => {
      const key = integrityKey(libraryId, albumId);
      watching.set(JSON.stringify(key), {
        since: Date.now(),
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

const PREFIX = 'ReplayGain 2.0 · ';

/** The ReplayGain plan's body: only the four ReplayGain tags, no organize, no split, the library's ID3 version and separator. */
export function replayGainPlanBody(albumId: string, title: string, saved?: Pick<TagPolicies, 'id3Version' | 'multiValueSeparator'>): CreateTagPlan {
  return {
    name: `${PREFIX}${title}`.slice(0, TAG_PLAN_NAME_MAX),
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
      // a failed read stops here: defaults could turn an ID3v2.3 library into v2.4
      let saved = settings.data;
      if (!saved) {
        const r = await settings.refetch();
        if (r.isError || !r.data) throw new Error('Couldn’t read the library’s tag settings. Try again.');
        saved = r.data;
      }
      const plan = await api.post<TagPlan>(`/libraries/${libraryId}/tag-plans`, replayGainPlanBody(albumId, title, saved?.tagPolicy));
      await api.post(`/libraries/${libraryId}/tag-plans/${plan.id}/preview`, {});
      return plan;
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['tag-plans', libraryId] }),
  });
}
