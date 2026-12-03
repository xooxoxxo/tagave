/**
 * Record Store Mode (Track 4 Bet #4): add a copy kept in tagave alone, change
 * a copy's details, and look a barcode up (api › routes/music/collection.ts).
 */
import { useMutation } from '@tanstack/react-query';
import type { BarcodeLookupView, PhysicalAddRequest, PhysicalPatchRequest } from '@tagave/shared';
import { api } from '../../lib/api/api';
import { useInvalidatePhysical } from '../../lib/hooks/useLibrary';

export function useAddPhysicalCopy(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: (body: PhysicalAddRequest) => api.post<{ itemId: string; created: boolean }>(`/libraries/${libraryId}/collection/items`, body),
    onSuccess: invalidate,
  });
}

export function useUpdatePhysicalCopy(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: ({ itemId, ...body }: PhysicalPatchRequest & { itemId: string }) =>
      api.patch<{ id: string; pushQueued: boolean }>(`/libraries/${libraryId}/collection/items/${itemId}`, body),
    onSuccess: invalidate,
  });
}

/**
 * One lookup per press (not a cached query): a shop's barcode is asked about
 * once. `remote: false` asks the library alone, which answers at once.
 */
export function useBarcodeLookup(libraryId: string | undefined, opts: { remote?: boolean } = {}) {
  const remote = opts.remote ?? true;
  return useMutation({
    mutationFn: (code: string) =>
      api.get<BarcodeLookupView>(`/libraries/${libraryId}/collection/barcode/${encodeURIComponent(code)}${remote ? '' : '?remote=0'}`),
  });
}
