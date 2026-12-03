/**
 * Mixes well (api › GET /me/dj/mixes-well/:localTrackId): the tracks of the
 * library that mix with the heard deck's track, best first. 404 while the
 * DJ module is off (the DJ view then shows no Mixes well tab).
 */
import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { DjMixesWellView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import type { DecksState } from './djDecks';

/**
 * The query's options: by the track, kept a minute, off without a track.
 * When the heard track changes the last list stays until the new one comes.
 */
export function mixesWellQuery(localTrackId: string | null) {
  return {
    queryKey: ['dj', 'mixes-well', localTrackId] as const,
    queryFn: () => api.get<DjMixesWellView>(`/me/dj/mixes-well/${encodeURIComponent(localTrackId ?? '')}`),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    enabled: localTrackId != null,
    retry: false,
  };
}

export function useMixesWell(localTrackId: string | null): UseQueryResult<DjMixesWellView> {
  return useQuery(mixesWellQuery(localTrackId));
}

/** The track Mixes well is for: the heard deck's. */
export function mixesWellSource(state: Pick<DecksState, 'heard' | 'decks'>): string | null {
  return state.decks[state.heard].trackId ?? null;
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
