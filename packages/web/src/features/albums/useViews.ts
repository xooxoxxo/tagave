/**
 * Album grid facets, saved views, playable view queues, and Navidrome .nsp export (BRW-1 + Track 4).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AlbumFilterCounts,
  AlbumsQuery,
  AlbumsQueueRequest,
  CreateSavedView,
  PatchSavedView,
  QueryQueueResponse,
  SavedView,
  SavedViewQueueRequest,
} from '@tagave/shared';
import { api } from '../../lib/api/api';
import { apiSearchParams } from './albumsSearch';

export function facetParams(query: AlbumsQuery): URLSearchParams {
  const { sort: _sort, ...filters } = query;
  return apiSearchParams(filters);
}

export function useAlbumFilterCounts(libraryId: string | undefined, query: AlbumsQuery) {
  const params = facetParams(query).toString();
  return useQuery({
    queryKey: ['album-facets', libraryId, params],
    queryFn: () => api.get<AlbumFilterCounts>(`/libraries/${libraryId}/albums/facets?${params}`),
    enabled: !!libraryId,
    staleTime: 1000 * 60 * 2,
    placeholderData: (prev) => prev,
  });
}

const SAVED_VIEWS_KEY = ['saved-views'];

export function useSavedViews(libraryId: string | undefined) {
  return useQuery({
    queryKey: [...SAVED_VIEWS_KEY, libraryId],
    queryFn: () => api.get<{ items: SavedView[] }>(`/libraries/${libraryId}/saved-views`).then((r) => r.items),
    enabled: !!libraryId,
    staleTime: 1000 * 60 * 5,
  });
}

export function useCreateSavedView(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateSavedView) => api.post<SavedView>(`/libraries/${libraryId}/saved-views`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [...SAVED_VIEWS_KEY, libraryId] }),
  });
}

export function usePatchSavedView(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ viewId, body }: { viewId: string; body: PatchSavedView }) =>
      api.patch<SavedView>(`/saved-views/${viewId}`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [...SAVED_VIEWS_KEY, libraryId] }),
  });
}

export function useDeleteSavedView(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (viewId: string) => api.delete<{ ok: boolean }>(`/saved-views/${viewId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [...SAVED_VIEWS_KEY, libraryId] }),
  });
}

export function useQueueAlbumsQuery(libraryId: string | undefined) {
  return useMutation({
    mutationFn: (body: AlbumsQueueRequest) =>
      api.post<QueryQueueResponse>(`/libraries/${libraryId}/albums/queue`, body),
  });
}

export function useQueueSavedView() {
  return useMutation({
    mutationFn: ({ viewId, body }: { viewId: string; body: SavedViewQueueRequest }) =>
      api.post<QueryQueueResponse>(`/saved-views/${viewId}/queue`, body),
  });
}

/**
 * Download a Saved View as a Navidrome `.nsp` file and return any tagave-only
 * filter warnings reported via `X-Tagave-Nsp-Warnings`.
 */
export async function downloadSavedViewNsp(viewId: string): Promise<{ filename: string; warnings: string[] }> {
  const res = await fetch(`/api/v1/saved-views/${encodeURIComponent(viewId)}/nsp`, {
    credentials: 'include',
  });
  if (!res.ok) {
    let detail = 'Could not download smart playlist.';
    try {
      const err = (await res.json()) as { detail?: string; title?: string };
      detail = err.detail || err.title || detail;
    } catch {
      /* ignore */
    }
    throw new Error(detail);
  }
  const cd = res.headers.get('content-disposition') ?? '';
  const match = /filename="([^"]+)"/i.exec(cd);
  const filename = match?.[1] ?? 'smart-view.nsp';
  const rawWarnings = res.headers.get('x-tagave-nsp-warnings') ?? '';
  const warnings = rawWarnings
    .split('|')
    .map((w) => w.trim())
    .filter(Boolean);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
  return { filename, warnings };
}
