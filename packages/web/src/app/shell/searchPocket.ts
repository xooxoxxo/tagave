/**
 * Search's pocket side (SearchModal): the query that answers from the pocket
 * index when the server cannot, and which of its rows a search shows.
 *
 * The query runs offlineFirst: an open tab that goes offline in place still
 * calls it (TanStack would pause an online-only query before it starts), and
 * it answers from the pocket at once. A pocket answer is keyed by the copy's
 * owner and snapshot, so another person signed in here, or a resync, reads
 * the copy again; evictStalePocketSearches drops the old ones.
 */
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api/api';
import { openPocket, type PocketRow } from '../../lib/offline/pocketDb';
import { answerWithPocket, pocketSearch } from '../../lib/offline/pocketAnswer';
import { shownKinds, type SearchInput } from './searchGrammar';
import type { SearchResult } from './SearchModal';

/** The search's answer: the server's, or the pocket index's rows. */
export type SearchAnswer = { network: SearchResult } | { pocket: PocketRow[] };

export interface SearchQueryArgs {
  libraryId: string | undefined;
  /** the library whose pocket copy may answer (pocketLibraryFor), or null */
  pocketLib: string | null;
  words: string;
  kind: string | null | undefined;
  /** a pocket copy with rows to answer from */
  hasIndex: boolean;
  /** online and the app not down */
  reachable: boolean;
  /** the copy's owner and snapshot (PocketStatus userId, snapshot) */
  owner: string | null;
  snapshot: string | null;
}

export interface SearchQueryDeps {
  get?: (path: string) => Promise<SearchResult>;
  pocket?: (libraryId: string, owner: string, words: string) => Promise<PocketRow[]>;
}

/** Where a pocket answer's owner and snapshot sit in the query key. */
const OWNER_AT = 7;
const SNAPSHOT_AT = 8;

export function searchQuery(queryClient: QueryClient, args: SearchQueryArgs, deps: SearchQueryDeps = {}) {
  const { libraryId, pocketLib, words, kind, hasIndex, reachable } = args;
  const get = deps.get ?? ((path: string) => api.get<SearchResult>(path));
  const pocket = deps.pocket ?? (async (lib: string, owner: string, w: string) => pocketSearch(await openPocket(), lib, owner, w));
  const queryKey = [
    'search', libraryId ?? pocketLib,
    // !!libraryId: a pocket answer taken while the library was loading is not reused once it is known
    !!libraryId, words, kind, hasIndex, hasIndex && reachable,
    hasIndex ? args.owner : null, hasIndex ? args.snapshot : null,
  ] as const;
  return {
    queryKey,
    networkMode: 'offlineFirst' as const,
    queryFn: async (): Promise<SearchAnswer> => {
      const online = async (): Promise<SearchAnswer> => {
        // offline at load the library is not known: only the pocket can answer
        if (!libraryId) throw new TypeError('library not known');
        return { network: await get(`/libraries/${libraryId}/search?q=${encodeURIComponent(words)}${kind ? `&kind=${kind}` : ''}`) };
      };
      const owner = args.owner;
      if (!hasIndex || !pocketLib || !owner) return online();
      const { value } = await answerWithPocket<SearchAnswer>(
        online,
        // read only while the copy is still this owner's (pocketDb checks it with the rows)
        async () => ({ pocket: await pocket(pocketLib, owner, words) }),
        (late) => queryClient.setQueryData(queryKey, late),
        { isOnline: () => reachable },
      );
      return value;
    },
  };
}

/** Drops cached search answers read from another owner's copy, or from an older snapshot of it. */
export function evictStalePocketSearches(queryClient: QueryClient, owner: string | null, snapshot: string | null): void {
  queryClient.removeQueries({
    queryKey: ['search'],
    predicate: (q) => {
      const key = q.queryKey;
      const keyOwner = key[OWNER_AT];
      const keySnapshot = key[SNAPSHOT_AT];
      if (keyOwner == null && keySnapshot == null) return false;
      return keyOwner !== owner || keySnapshot !== snapshot;
    },
  });
}

/**
 * The pocket rows a search shows: records answer a search for records (no
 * chip, or `@album`), never one narrowed to songs, artists or labels, and
 * never one with an action (`/play`): a pocket row cannot be played.
 */
export function pocketRowsShown<T>(input: Pick<SearchInput, 'act' | 'scope'>, rows: T[]): T[] {
  if (input.act) return [];
  return shownKinds(input).has('album') ? rows : [];
}
