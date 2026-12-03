/**
 * React Query hooks for Living Liner album surfaces:
 * - Album credits (`GET /libraries/:libraryId/albums/:albumId/credits`)
 * - Album sidecars (`GET /libraries/:libraryId/albums/:albumId/sidecars`)
 * - Set preferred edition (`PATCH /libraries/:libraryId/albums/:albumId/prefer`)
 * - Label ID resolution (`GET /libraries/:libraryId/labels?q=<name>`)
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AlbumCreditsResponse,
  AlbumSidecarsResponse,
  LabelsListResponse,
  PreferAlbumResponse,
} from '@tagave/shared';
import { api } from '../../../lib/api/api';
import type { AlbumDetail } from './albumDetailTypes';

export function useAlbumCredits(libraryId: string | undefined, albumId: string | undefined) {
  return useQuery({
    queryKey: ['album-credits', libraryId, albumId],
    queryFn: () =>
      api.get<AlbumCreditsResponse>(`/libraries/${libraryId}/albums/${albumId}/credits`),
    enabled: !!libraryId && !!albumId,
    staleTime: 60_000,
  });
}

export function useAlbumSidecars(libraryId: string | undefined, albumId: string | undefined) {
  return useQuery({
    queryKey: ['album-sidecars', libraryId, albumId],
    queryFn: () =>
      api.get<AlbumSidecarsResponse>(`/libraries/${libraryId}/albums/${albumId}/sidecars`),
    enabled: !!libraryId && !!albumId,
    staleTime: 60_000,
  });
}

export function usePreferAlbum(libraryId: string | undefined, currentAlbumId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (targetAlbumId: string) =>
      api.patch<PreferAlbumResponse>(`/libraries/${libraryId}/albums/${targetAlbumId}/prefer`, {}),
    onSuccess: (res) => {
      queryClient.setQueryData<AlbumDetail>(['album', currentAlbumId], (prev) =>
        prev
          ? {
              ...prev,
              preferred: res.albumId === currentAlbumId ? res.preferred : false,
              versions: res.versions,
            }
          : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ['album', res.albumId] });
      void queryClient.invalidateQueries({ queryKey: ['album', currentAlbumId] });
      void queryClient.invalidateQueries({ queryKey: ['albums'] });
    },
  });
}

/**
 * Resolves a display label name from an album release to its normalized
 * `labels.id` UUID so clicking the label navigates straight to `/labels/$labelId`.
 */
export function useResolveLabelId(libraryId: string | undefined, labelName: string | null | undefined) {
  const trimmed = labelName?.trim() ?? '';
  return useQuery({
    queryKey: ['label-resolve', libraryId, trimmed.toLowerCase()],
    queryFn: async (): Promise<string | null> => {
      const res = await api.get<LabelsListResponse>(
        `/libraries/${libraryId}/labels?q=${encodeURIComponent(trimmed)}&limit=10`,
      );
      const exact = res.items.find((item) => item.name.trim().toLowerCase() === trimmed.toLowerCase());
      return exact?.id ?? null;
    },
    enabled: !!libraryId && trimmed.length > 0,
    staleTime: 5 * 60_000,
  });
}
