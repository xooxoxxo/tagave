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
  return useMutation(barcodeLookup(libraryId, opts.remote ?? true));
}

/**
 * The lookup mutation. 'always': a tab that went offline in place runs it and
 * fails at once (the scanner then answers from the pocket or says so); the
 * default mode would pause it and leave the scanner spinning.
 */
export function barcodeLookup(
  libraryId: string | undefined,
  remote: boolean,
  get: (path: string) => Promise<BarcodeLookupView> = (path) => api.get<BarcodeLookupView>(path),
) {
  return {
    networkMode: 'always' as const,
    mutationFn: (code: string) =>
      get(`/libraries/${libraryId}/collection/barcode/${encodeURIComponent(code)}${remote ? '' : '?remote=0'}`),
  };
}
