import { useQuery } from '@tanstack/react-query';
import type { HomeView } from '@tagave/shared';
import { api } from '../../lib/api/api';

export const homeKey = ['home'] as const;

export function useHome(libraryId: string | undefined) {
  return useQuery({
    queryKey: [...homeKey, libraryId],
    queryFn: () => api.get<HomeView>(`/libraries/${libraryId}/home`),
    enabled: !!libraryId,
    staleTime: 30_000,
  });
}
