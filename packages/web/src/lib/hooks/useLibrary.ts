/**
 * Library and album data hooks
 */

import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { AlbumSummary } from '@tagave/shared';
import { api } from '../api/api';
import { pocketChanged } from '../offline/pocketChanged';
import { ScanRoot, Library, LibrarySettingsView, PatchLibrarySettings, CreateScanRootRequest, type StartScanResponse } from '@tagave/shared';

export const dropPoolKey = (libraryId: string | undefined) => ['drop-pool', libraryId] as const;

export interface LibraryState extends Library {
  stats?: {
    albumCount: number;
    trackCount: number;
    totalDurationMs: number;
    losslessShare: number;
    storageBytesUsed: number;
  };
}

export interface LocalAlbum {
  id: string;
  libraryId: string;
  rootId: string;
  displayPath: string;
  fileCount: number;
  totalDuration: number;
  files: unknown[];
  observedAlbum?: string;
  observedArtist?: string;
  observedAlbumArtist?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScanRootWithStatus extends ScanRoot {
  currentScanJobId?: string;
  albumsFound: number;
  tracksFound: number;
}

const LIBRARY_QUERY_KEY = ['library'];
export const LIBRARIES_QUERY_KEY = ['libraries'];
const ALBUMS_QUERY_KEY = ['albums'];
const SCAN_ROOTS_QUERY_KEY = ['scan-roots'];

/** The libraries query, for useLibraries and for asking it outside a hook (the offline fallback). */
export const librariesQuery = () => ({
  queryKey: LIBRARIES_QUERY_KEY,
  queryFn: async () => {
    const response = await api.get<{ data: Library[] }>('/libraries');
    return response.data;
  },
  staleTime: 1000 * 60 * 5, // 5 minutes
});

export function useLibraries() {
  return useQuery(librariesQuery());
}

export function useLibrary(libraryId?: string) {
  return useQuery({
    queryKey: [...LIBRARY_QUERY_KEY, libraryId],
    queryFn: () => api.get<LibraryState>(`/libraries/${libraryId}`),
    enabled: !!libraryId,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

export interface AlbumsFilterOptions {
  artist?: string | undefined;
  offset?: number;
  limit?: number;
  search?: string;
  sort?: 'added_date' | 'added' | 'title' | 'artist' | 'year' | 'rating' | 'listened';
  filter?: string;
  decided?: string;
  review?: string;
  genre?: string;
  decade?: number;
  format?: string;
  label?: string;
  owned?: string;
  gap?: string;
  order?: 'asc' | 'desc';
  // M1+: will add filter support for identification state, format, etc
}

export function useAlbums(libraryId: string | undefined, options: AlbumsFilterOptions = {}) {
  return useQuery({
    queryKey: [...ALBUMS_QUERY_KEY, libraryId, options],
    queryFn: () => {
      const params = new URLSearchParams();
      if (options.offset !== undefined) params.set('offset', String(options.offset));
      if (options.limit !== undefined) params.set('limit', String(options.limit));
      if (options.search) params.set('search', options.search);
      if (options.artist) params.set('artist', options.artist);
      if (options.sort) params.set('sort', options.sort);
      if (options.filter) params.set('filter', options.filter);
      if (options.decided) params.set('decided', options.decided);
      if (options.review) params.set('review', options.review);
      if (options.genre) params.set('genre', options.genre);
      if (options.decade !== undefined) params.set('decade', String(options.decade));
      if (options.format) params.set('format', options.format);
      if (options.label) params.set('label', options.label);
      if (options.owned) params.set('owned', options.owned);
      if (options.gap) params.set('gap', options.gap);
      if (options.order) params.set('order', options.order);
      return api.get<{ items: AlbumSummary[]; nextCursor: string | null }>(`/libraries/${libraryId}/albums?${params}`);
    },
    enabled: !!libraryId,
    staleTime: 1000 * 60 * 2, // 2 minutes
    gcTime: 1000 * 60 * 5, // Keep for 5 minutes
  });
}

export function useAlbum(libraryId: string | undefined, albumId: string | undefined) {
  return useQuery({
    queryKey: [...ALBUMS_QUERY_KEY, libraryId, 'detail', albumId],
    queryFn: () => api.get<LocalAlbum>(`/libraries/${libraryId}/albums/${albumId}`),
    enabled: !!libraryId && !!albumId,
    staleTime: 1000 * 60 * 5,
  });
}

export const scanRootsKey = (libraryId: string | undefined) => [...SCAN_ROOTS_QUERY_KEY, libraryId];

export function fetchScanRoots(libraryId: string): Promise<ScanRootWithStatus[]> {
  return api.get<{ data: ScanRootWithStatus[] }>(`/libraries/${libraryId}/scan-roots`).then((r) => r.data);
}

export function useScanRoots(libraryId: string | undefined) {
  return useQuery({
    queryKey: scanRootsKey(libraryId),
    queryFn: () => fetchScanRoots(libraryId!),
    enabled: !!libraryId,
    staleTime: 1000 * 30, // 30 seconds
    refetchInterval: (query) => {
      const hasPending = (query.state.data as ScanRootWithStatus[] | undefined)?.some(
        (r) => r.validationStatus === 'pending'
      );
      return hasPending ? 1000 * 3 : false; // Poll every 3s while pending, stop when all validated
    },
  });
}

export function useCreateScanRoot(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: CreateScanRootRequest) =>
      api.post<ScanRoot>(`/libraries/${libraryId}/scan-roots`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...SCAN_ROOTS_QUERY_KEY, libraryId] });
      void queryClient.invalidateQueries({ queryKey: dropPoolKey(libraryId) });
    },
  });
}

// Root id is the mutation variable, so one hook instance at the top of a
// page serves every row (hooks must not be created inside handlers).
export function useUpdateScanRoot(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ rootId, data }: { rootId: string; data: Partial<ScanRoot> }) =>
      api.patch<ScanRoot>(`/libraries/${libraryId}/scan-roots/${rootId}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...SCAN_ROOTS_QUERY_KEY, libraryId] });
      void queryClient.invalidateQueries({ queryKey: dropPoolKey(libraryId) });
    },
  });
}

export function useDeleteScanRoot(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (rootId: string) => api.delete(`/libraries/${libraryId}/scan-roots/${rootId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...SCAN_ROOTS_QUERY_KEY, libraryId] });
      void queryClient.invalidateQueries({ queryKey: dropPoolKey(libraryId) });
    },
  });
}

export function useStartScan(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    // 202; `waiting: true` when the folder is offline and the scan waits for it
    mutationFn: (rootId: string) => api.post<StartScanResponse>(`/libraries/${libraryId}/scan-roots/${rootId}/scan`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...SCAN_ROOTS_QUERY_KEY, libraryId] });
      queryClient.invalidateQueries({ queryKey: [...ALBUMS_QUERY_KEY, libraryId] });
    },
  });
}

export function useValidateScanRoot(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (rootId: string) => api.post(`/libraries/${libraryId}/scan-roots/${rootId}/validate`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...SCAN_ROOTS_QUERY_KEY, libraryId] });
    },
  });
}

const LIBRARY_SETTINGS_QUERY_KEY = ['library-settings'];

export function useLibrarySettings(libraryId: string | undefined) {
  return useQuery({
    queryKey: [...LIBRARY_SETTINGS_QUERY_KEY, libraryId],
    queryFn: () => api.get<LibrarySettingsView>(`/libraries/${libraryId}/settings`),
    enabled: !!libraryId,
    staleTime: 1000 * 60, // 1 minute
  });
}

export function useUpdateLibrarySettings(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: PatchLibrarySettings) =>
      api.patch<LibrarySettingsView>(`/libraries/${libraryId}/settings`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...LIBRARY_SETTINGS_QUERY_KEY, libraryId] });
    },
  });
}

export function useEnrichSweep(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => api.post(`/libraries/${libraryId}/enrich-sweep`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...ALBUMS_QUERY_KEY, libraryId] });
    },
  });
}

export interface Edition {
  releaseId: string;
  mbid: string;
  title: string;
  disambiguation?: string;
  status?: string | null;
  date?: string | null;
  country?: string | null;
  barcode?: string | null;
  packaging?: string | null;
  labels: Array<{ name: string; catalogNumber?: string | null }>;
  media: Array<{ position?: string | number | null; format?: string | null; trackCount?: number | null }>;
  trackCount: number;
  owned: boolean;
  ownedByOtherAlbums: number;
}

export interface EditionsData {
  fetchedAt: string | null;
  /** an editions.fetch job for this release group is queued or running */
  fetching?: boolean;
  releaseGroupMbid: string | null;
  editions: Edition[];
}

/**
 * Editions are read-only here: nothing is fetched from MusicBrainz by opening
 * the page. `enabled` lets the album page mount the query only on its Editions
 * tab; polling (3 s, ≤ 60 s) runs only while a fetch the owner started is in
 * flight (`fetching` in the payload).
 */
export function useAlbumEditions(libraryId: string | undefined, albumId: string | undefined, opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: [...ALBUMS_QUERY_KEY, libraryId, 'editions', albumId],
    queryFn: () => api.get<EditionsData>(`/libraries/${libraryId}/albums/${albumId}/editions`),
    enabled: !!libraryId && !!albumId && (opts.enabled ?? true),
    refetchInterval: (query) => {
      const data = query.state.data as EditionsData | undefined;
      if (!data?.fetching) return false;
      return query.state.dataUpdateCount > 20 ? false : 3000;
    },
  });
}

export function useRefreshEditions(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (albumId: string) =>
      api.post(`/libraries/${libraryId}/albums/${albumId}/editions/refresh`),
    onSuccess: (_, albumId) => {
      queryClient.invalidateQueries({ queryKey: [...ALBUMS_QUERY_KEY, libraryId, 'editions', albumId] });
    },
  });
}

export function useMatchAnyEdition(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (albumId: string) =>
      api.post(`/libraries/${libraryId}/albums/${albumId}/match-any-edition`),
    onSuccess: (_, albumId) => {
      queryClient.invalidateQueries({ queryKey: ['album', albumId] });
    },
  });
}

export function useClearAnyEdition(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (albumId: string) =>
      api.delete(`/libraries/${libraryId}/albums/${albumId}/match-any-edition`),
    onSuccess: (_, albumId) => {
      queryClient.invalidateQueries({ queryKey: ['album', albumId] });
    },
  });
}

const COLLECTION_QUERY_KEY = ['collection'];

interface CollectionFilters {
  view?: 'active' | 'physical_only' | 'both' | 'unmapped' | 'removed' | 'duplicates' | 'all';
  folder?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export function useCollectionSources(libraryId: string | undefined, opts?: { polling?: boolean }) {
  return useQuery({
    queryKey: [...COLLECTION_QUERY_KEY, 'sources', libraryId],
    queryFn: () => api.get(`/libraries/${libraryId}/collection-sources`),
    enabled: !!libraryId,
    staleTime: 1000 * 5, // 5 seconds when syncing
    refetchInterval: (query) => {
      if (opts?.polling) return 3000;
      const data = query.state.data as { sources?: Array<{ status?: string }> } | undefined;
      return data?.sources?.some((s) => s.status === 'syncing') ? 3000 : false;
    },
  });
}

/** The collection list query, for useCollection and for asking it outside a hook (the offline fallback). */
export const collectionQuery = (libraryId: string | undefined, filters: CollectionFilters = {}) => ({
  queryKey: [...COLLECTION_QUERY_KEY, 'items', libraryId, filters],
  queryFn: () => {
    const params = new URLSearchParams();
    if (filters.view) params.set('view', filters.view);
    if (filters.folder) params.set('folder', filters.folder);
    if (filters.q) params.set('q', filters.q);
    if (filters.limit !== undefined) params.set('limit', String(filters.limit));
    if (filters.offset !== undefined) params.set('offset', String(filters.offset));
    return api.get<unknown>(`/libraries/${libraryId}/collection?${params}`);
  },
  staleTime: 1000 * 30, // 30 seconds
});

export function useCollection(
  libraryId: string | undefined,
  filters: CollectionFilters = {},
  opts?: { polling?: boolean },
) {
  return useQuery({
    ...collectionQuery(libraryId, filters),
    enabled: !!libraryId,
    refetchInterval: (query) => {
      if (opts?.polling) return 3000;
      const data = query.state.data as { items?: Array<{ pushState?: string | null }> } | undefined;
      return data?.items?.some((i) => i.pushState === 'pending' || i.pushState === 'removing') ? 3000 : false;
    },
  });
}

export function useReconciliation(libraryId: string | undefined) {
  return useQuery({
    queryKey: [...COLLECTION_QUERY_KEY, 'reconciliation', libraryId],
    queryFn: () => api.get(`/libraries/${libraryId}/collection/reconciliation`),
    enabled: !!libraryId,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

export function useSyncCollection(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => api.post(`/libraries/${libraryId}/collection-sources/sync`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...COLLECTION_QUERY_KEY, 'sources', libraryId] });
      queryClient.invalidateQueries({ queryKey: [...COLLECTION_QUERY_KEY, 'items', libraryId] });
    },
  });
}

export function useRemapCollection(libraryId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => api.post(`/libraries/${libraryId}/collection-sources/remap`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...COLLECTION_QUERY_KEY, 'items', libraryId] });
    },
  });
}

/**
 * Physical ownership shows on the collection page, the album page, the album
 * grid's "owned" facet and the artist page: every change refreshes all four.
 */
export function useInvalidatePhysical(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: COLLECTION_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: ['album'] });
    void queryClient.invalidateQueries({ queryKey: ['albums'] });
    void queryClient.invalidateQueries({ queryKey: ['artist', libraryId] });
    // the pocket index holds the copies too: it syncs now, not in 15 minutes
    pocketChanged();
  };
}

export function useMapCollectionItem(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: ({ itemId, input }: { itemId: string; input: string }) =>
      api.post(`/collection-items/${itemId}/map`, { input }),
    onSuccess: invalidate,
  });
}

export function useUnmapCollectionItem(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: (itemId: string) => api.delete(`/collection-items/${itemId}/map`),
    onSuccess: invalidate,
  });
}

export interface CollectionSuggestion {
  id: string;
  title: string | null;
  artist: string | null;
  year: number | null;
  trackCount: number | null;
  coverUrl: string | null;
  score: number;
  sameDiscogsRelease: boolean;
}

/** Albums in the library this unmapped record likely is, best first. */
export function useCollectionSuggestions(itemId: string, enabled = true) {
  return useQuery({
    queryKey: [...COLLECTION_QUERY_KEY, 'suggestions', itemId],
    queryFn: () => api.get<{ suggestions: CollectionSuggestion[] }>(`/collection-items/${itemId}/suggestions`),
    enabled,
    staleTime: 1000 * 60,
  });
}

/** "This is <album>" or "Not in my library". */
export function useLinkCollectionItem(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: ({ itemId, ...body }: { itemId: string; localAlbumId?: string; notInLibrary?: boolean }) =>
      api.post(`/collection-items/${itemId}/link`, body),
    onSuccess: invalidate,
  });
}

/** How a copy was placed before an add linked it: what Undo puts back. */
export interface PreviousPhysicalLink {
  releaseId: string | null;
  releaseGroupId: string | null;
  localAlbumId: string | null;
  mappingState: string | null;
  mappingSource: string | null;
  mappedAt: string | null;
}

export interface AddPhysicalResponse {
  itemId: string;
  created: boolean;
  /** the add linked a copy already in the collection instead of adding one */
  linkedExisting?: boolean;
  previous?: PreviousPhysicalLink;
}

/** 409 body when the collection already holds this Discogs release. */
export interface AlreadyOwnedError {
  status: 409;
  code: 'already_owned';
  detail: string;
  existing: Array<{ id: string; format: string | null; createdAt: string }>;
}

export function isAlreadyOwned(err: unknown): err is AlreadyOwnedError {
  return !!err && typeof err === 'object' && (err as { code?: string }).code === 'already_owned';
}

/** "I own this on vinyl/CD" from an album: linked to the album at once. */
export function useAddAlbumToCollection(libraryId: string | undefined, albumId: string) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: (body: { discogsReleaseId?: number; anotherCopy?: boolean }) =>
      api.post<AddPhysicalResponse>(`/libraries/${libraryId}/albums/${albumId}/collection`, body),
    onSettled: invalidate,
  });
}

/** `enabled` is false until a Discogs source exists; the endpoint answers 400 without one. */
export function useCollectionOptions(libraryId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: [...COLLECTION_QUERY_KEY, 'options', libraryId],
    queryFn: () => api.get(`/libraries/${libraryId}/collection-sources/options`),
    enabled: !!libraryId && enabled,
    retry: false,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

interface AddCollectionItemInput {
  input: string;
  folderId?: number;
  mediaCondition?: string;
  sleeveCondition?: string;
  notes?: string;
  rating?: number;
}

export function useAddCollectionItem(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: (data: AddCollectionItemInput & { anotherCopy?: boolean }) =>
      api.post<AddPhysicalResponse>(`/libraries/${libraryId}/collection/items`, data),
    onSuccess: invalidate,
  });
}

export function useRemoveCollectionItem(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: (itemId: string) => api.delete(`/collection-items/${itemId}`),
    onSuccess: invalidate,
  });
}

/**
 * Remove a record for real, once its Undo window is over (pages/collectionRemoval):
 * resolves after the collection has refetched without it. `keepalive` lets
 * the request outlive a closing tab.
 */
/**
 * A removal whose Undo window is over: the DELETE, then every page that shows
 * physical ownership refreshes, and the pocket index syncs now (the copy goes
 * from it too), only once the server took it.
 */
export async function commitCollectionRemoval(
  queryClient: QueryClient,
  libraryId: string | undefined,
  itemId: string,
  { keepalive }: { keepalive: boolean },
  del: (path: string, init?: { keepalive: boolean }) => Promise<unknown> = (path, init) => api.delete(path, init),
): Promise<void> {
  await del(`/collection-items/${itemId}`, keepalive ? { keepalive } : undefined);
  pocketChanged();
  void queryClient.invalidateQueries({ queryKey: ['album'] });
  void queryClient.invalidateQueries({ queryKey: ['albums'] });
  void queryClient.invalidateQueries({ queryKey: ['artist', libraryId] });
  // Single active refetch (avoid invalidate + refetchQueries double-fetch)
  await queryClient.invalidateQueries({ queryKey: COLLECTION_QUERY_KEY });
}

export function useCommitCollectionRemoval(libraryId: string | undefined) {
  const queryClient = useQueryClient();
  return (itemId: string, opts: { keepalive: boolean }) => commitCollectionRemoval(queryClient, libraryId, itemId, opts);
}

/** "I own both": the copies of a Discogs release are all real, none is a duplicate. */
export function useKeepBothCopies(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: (itemId: string) => api.post(`/collection-items/${itemId}/keep-both`),
    onSuccess: invalidate,
  });
}

export function useRetryPush(libraryId: string | undefined) {
  const invalidate = useInvalidatePhysical(libraryId);
  return useMutation({
    mutationFn: (itemId: string) => api.post(`/collection-items/${itemId}/retry-push`),
    onSuccess: invalidate,
  });
}
