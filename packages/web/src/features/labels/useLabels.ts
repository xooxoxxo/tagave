/**
 * React Query hooks for Label Catalogues (Living Liner §3.4):
 * - `GET /api/v1/libraries/:libraryId/labels`
 * - `GET /api/v1/libraries/:libraryId/labels/:labelId`
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { LabelDetailResponse, LabelsListResponse } from '@tagave/shared';
import { api } from '../../lib/api/api';

export type LabelCatalogueSort = 'year' | 'catalog' | 'artist';

export function useLabelsList(
  libraryId: string | undefined,
  opts: { q?: string; sort?: 'albums' | 'name'; limit?: number; offset?: number } = {},
) {
  return useQuery({
    queryKey: ['labels-list', libraryId, opts.q ?? '', opts.sort ?? 'albums', opts.limit ?? 100, opts.offset ?? 0],
    queryFn: () => {
      const params = new URLSearchParams();
      if (opts.q?.trim()) params.set('q', opts.q.trim());
      if (opts.sort) params.set('sort', opts.sort);
      params.set('limit', String(opts.limit ?? 100));
      if (opts.offset) params.set('offset', String(opts.offset));
      return api.get<LabelsListResponse>(`/libraries/${libraryId}/labels?${params.toString()}`);
    },
    enabled: !!libraryId,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

export function useLabelDetail(
  libraryId: string | undefined,
  labelId: string | undefined,
  sort: LabelCatalogueSort = 'year',
) {
  return useQuery({
    queryKey: ['label-detail', libraryId, labelId, sort],
    queryFn: () =>
      api.get<LabelDetailResponse>(
        `/libraries/${libraryId}/labels/${labelId}?sort=${encodeURIComponent(sort)}`,
      ),
    enabled: !!libraryId && !!labelId,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}
