/**
 * Mixes well (api › GET /me/dj/mixes-well/:localTrackId): the tracks of the
 * library that mix with the heard deck's track, best first. 404 while the
 * DJ module is off (the DJ view then shows no Mixes well tab).
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { DjMixesWellView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import type { DecksState } from './djDecks';
import { queueSaved, subscribeQueueSaved } from './engine';

/** While the source is being measured: asked again this often, at most this many times. */
const PENDING_EVERY_MS = 15_000;
const PENDING_MAX_ANSWERS = 20;

/**
 * The query's options: by the track, kept a minute, off without a track.
 * When the heard track changes the last list stays until the new one comes
 * (mixesWellStale says so). While the source's analysis is pending it is
 * asked again every 15 s (at most 20 answers or failures; never after a 404).
 */
export function mixesWellQuery(localTrackId: string | null, pending = false) {
  return {
    queryKey: ['dj', 'mixes-well', localTrackId] as const,
    queryFn: () => api.get<DjMixesWellView>(`/me/dj/mixes-well/${encodeURIComponent(localTrackId ?? '')}`),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    refetchInterval: (query: { state: { dataUpdateCount: number; errorUpdateCount: number; error: Error | null } }) => {
      const { dataUpdateCount, errorUpdateCount, error } = query.state;
      // answers and failures alike count; the module off (404) ends it
      if (!pending || (error as { status?: number } | null)?.status === 404) return false;
      return dataUpdateCount + errorUpdateCount < PENDING_MAX_ANSWERS ? PENDING_EVERY_MS : false;
    },
    enabled: localTrackId != null,
    retry: false,
  };
}

/**
 * Mixes well for the heard track; asked again once more when its analysis
 * finishes, and when a change to the queue is saved or synced (the server
 * leaves the saved queue out: a track taken out of it may come back).
 */
export function useMixesWell(localTrackId: string | null, pending = false): UseQueryResult<DjMixesWellView> {
  const query = useQuery(mixesWellQuery(localTrackId, pending));
  const was = useRef(pending);
  const { refetch } = query;
  useEffect(() => {
    if (was.current && !pending && localTrackId) void refetch();
    was.current = pending;
  }, [pending, localTrackId, refetch]);
  const saved = useSyncExternalStore(subscribeQueueSaved, queueSaved, queueSaved);
  const seen = useRef(saved);
  useEffect(() => {
    if (saved === seen.current) return;
    seen.current = saved;
    if (localTrackId) void refetch();
  }, [saved, localTrackId, refetch]);
  return query;
}

/** The track Mixes well is for: the heard deck's. */
export function mixesWellSource(state: Pick<DecksState, 'heard' | 'decks'>): string | null {
  return state.decks[state.heard].trackId ?? null;
}

/** The list shown is another track's (kept while the heard track's is asked for): its actions wait. */
export function mixesWellStale(view: DjMixesWellView | undefined, source: string | null): boolean {
  return !!view && !!source && view.source.localTrackId.toLowerCase() !== source.toLowerCase();
}

/**
 * The suggestions without what is in the queue now: the server leaves the
 * queue out too, but a track just sent with Play next or Load deck goes at
 * once, before the list is asked for again.
 */
export function withoutQueued(view: DjMixesWellView | undefined, queue: ReadonlyArray<{ localTrackId: string }>): DjMixesWellView | undefined {
  if (!view) return view;
  const queued = new Set(queue.map((t) => t.localTrackId));
  return { ...view, items: view.items.filter((i) => !queued.has(i.track.localTrackId)) };
}

/** The heading's track: the heard one, or while the list is another's, that one's title (from `seen`, id → title). */
export function mixesWellTitle(view: DjMixesWellView | undefined, source: string | null, heardTitle: string, seen: ReadonlyMap<string, string>): string {
  if (!view || !mixesWellStale(view, source)) return heardTitle;
  return seen.get(view.source.localTrackId.toLowerCase()) ?? heardTitle;
}
