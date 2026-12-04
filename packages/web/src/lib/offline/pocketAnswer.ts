/**
 * Answers from the pocket index (pocketDb.ts) when the network does not: a
 * phone in a record shop with no signal still says "do I own this?". These
 * turn pocket rows into what the online pages show, and decide when the
 * pocket answers instead of the server.
 */
import { pocketSearchText, type BarcodeLookupView } from '@tagave/shared';
import type { PocketDb, PocketRow } from './pocketDb';
import type { PocketStatus } from './pocketSync';
import { isGoneStatus } from '../api/appDown';

/** How long the network has before the pocket answers. */
export const POCKET_FALLBACK_MS = 2000;

const browserOnline = () => globalThis.navigator?.onLine ?? true;

/** fetch rejects with a TypeError when there is no network; a server's error answer is not one. */
export const isNetworkFailure = (err: unknown): boolean => err instanceof TypeError;

/**
 * The server cannot answer: no network, or a 502/503/504 from in front of the
 * app while it restarts (as the outage detector reads them, isGoneStatus).
 * Any other answer, 401 and 403 above all, is the server's and stands.
 */
export function isUnavailable(err: unknown): boolean {
  if (isNetworkFailure(err)) return true;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && isGoneStatus(status);
}

/**
 * The network's answer, or the pocket's when the network is not there: at
 * once while offline, and after `timeoutMs` (or a network TypeError, or a
 * gateway 502/503/504) while online. Past the timeout the two still race: a
 * network answer that comes while the pocket is reading wins. A null pocket
 * answer means "nothing stored": then the network's own result (or error)
 * stands. A network answer that comes after the pocket answered is not used
 * for this call.
 */
export async function withPocketFallback<T>(
  online: () => Promise<T>,
  offline: () => Promise<T | null>,
  opts: { timeoutMs?: number; isOnline?: () => boolean } = {},
): Promise<{ value: T; from: 'network' | 'pocket' }> {
  const isOnline = opts.isOnline ?? browserOnline;
  const pocket = async (): Promise<T | null> => {
    try {
      return await offline();
    } catch {
      return null;
    }
  };

  if (!isOnline()) {
    const value = await pocket();
    if (value !== null) return { value, from: 'pocket' };
    return { value: await online(), from: 'network' };
  }

  const network = online();
  // observed here so a late rejection after the pocket answered is never unhandled
  network.catch(() => undefined);
  const settled = network.then((value) => ({ value }), (error: unknown) => ({ error }));

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), opts.timeoutMs ?? POCKET_FALLBACK_MS);
  });
  try {
    const first = await Promise.race([settled, timedOut]);
    if (first !== 'timeout') {
      if ('value' in first) return { value: first.value, from: 'network' };
      if (!isUnavailable(first.error)) throw first.error;
      // the network failed: only the pocket is left
      const value = await pocket();
      if (value !== null) return { value, from: 'pocket' };
      throw first.error;
    }
  } finally {
    clearTimeout(timer);
  }

  // past the timeout: the pocket read races the network still on its way
  const reading = pocket().then((value) => ({ pocket: value }));
  const next = await Promise.race([settled, reading]);
  if ('value' in next) return { value: next.value, from: 'network' };
  if ('error' in next) {
    if (!isUnavailable(next.error)) throw next.error;
    const value = (await reading).pocket;
    if (value !== null) return { value, from: 'pocket' };
    throw next.error;
  }
  if (next.pocket !== null) return { value: next.pocket, from: 'pocket' };
  return { value: await network, from: 'network' };
}

/**
 * withPocketFallback for a query: when the pocket answered and the network
 * answers after all, `onLate` gets the network's value (the caller puts it in
 * place of the pocket's on the next render). A late failure goes to
 * `opts.onLateError` (a session check acts on a late 401), else nowhere.
 */
export async function answerWithPocket<T>(
  online: () => Promise<T>,
  offline: () => Promise<T | null>,
  onLate: (value: T) => void,
  opts: { timeoutMs?: number; isOnline?: () => boolean; onLateError?: (err: unknown) => void } = {},
): Promise<{ value: T; from: 'network' | 'pocket' }> {
  const { onLateError, ...fallback } = opts;
  let network: Promise<T> | null = null;
  const result = await withPocketFallback(() => (network = online()), offline, fallback);
  if (result.from === 'pocket' && network) (network as Promise<T>).then(onLate, (err: unknown) => onLateError?.(err));
  return result;
}

/** A stored pocket index with something in it. */
export function pocketHasRows(status: Pick<PocketStatus, 'enabled' | 'syncedAt' | 'counts'>): boolean {
  const c = status.counts;
  return status.enabled && !!status.syncedAt && !!c && c.albums + c.physical + c.wantlist > 0;
}

/**
 * While the app is down: the full down screen, or (with a pocket index that
 * has rows, so the pages still answer) only the offline status line.
 */
export function pocketCover(down: boolean, status: Pick<PocketStatus, 'enabled' | 'syncedAt' | 'counts'>): 'screen' | 'line' | null {
  if (!down) return null;
  return pocketHasRows(status) ? 'line' : 'screen';
}

/**
 * The library whose pocket index this page may read: the stored one, unless
 * the page knows its library and it is another, or knows the signed-in
 * person and the copy is someone else's. Null while the index is off.
 */
export function pocketLibraryFor(
  status: Pick<PocketStatus, 'enabled' | 'libraryId'> & { userId?: string | null },
  currentLibraryId: string | null | undefined,
  currentUserId?: string | null,
): string | null {
  if (!status.enabled || !status.libraryId) return null;
  if (currentLibraryId && currentLibraryId !== status.libraryId) return null;
  if (currentUserId && status.userId && currentUserId !== status.userId) return null;
  return status.libraryId;
}

/**
 * The person a pocket read expects the copy to belong to: the signed-in
 * person when known, else (offline, before /auth/me) the copy's owner.
 */
export function pocketOwnerFor(status: { userId?: string | null }, currentUserId?: string | null): string | null {
  return currentUserId || status.userId || null;
}

/** A barcode lookup answered from the pocket: no candidates, no remote source asked. */
export function pocketBarcodeView(code: string, rows: PocketRow[]): BarcodeLookupView {
  return {
    code,
    physical: rows.filter((r) => r.kind === 'physical').map((r) => ({
      itemId: r.id, title: r.title, artist: r.artist, format: r.formatLabel, shelfLocation: r.shelfLocation,
    })),
    digital: rows.filter((r) => r.kind === 'album').map((r) => ({
      albumId: r.id, title: r.title, artist: r.artist, quality: r.quality,
    })),
    candidates: [],
    remote: { musicbrainz: 'skipped', discogs: 'skipped' },
  };
}

/**
 * A barcode answered from the pocket: what it finds, whether that is wanted
 * (a want row with the code, or one sharing a found row's release group:
 * want rows carry no barcode), and whether "nothing found" may be said. An
 * incomplete copy (a sync cut off) keeps its positive matches, but finding
 * nothing there proves nothing.
 */
export async function pocketBarcodeAnswer(
  db: Pick<PocketDb, 'findByBarcode' | 'list'>,
  libraryId: string,
  code: string,
  opts: { complete: boolean; owner: string },
): Promise<{ view: BarcodeLookupView; wanted: boolean; incomplete: boolean }> {
  const rows = await db.findByBarcode(libraryId, opts.owner, code);
  const groups = new Set(rows.map((r) => r.releaseGroupId).filter((g): g is string => !!g));
  let wanted = rows.some((r) => r.kind === 'want');
  if (!wanted && groups.size > 0) {
    wanted = (await db.list(libraryId, opts.owner, 'want')).some((w) => !!w.releaseGroupId && groups.has(w.releaseGroupId));
  }
  const owned = rows.some((r) => r.kind === 'physical' || r.kind === 'album');
  return { view: pocketBarcodeView(code, rows), wanted, incomplete: !opts.complete && !owned };
}

/** "Vinyl · Shelf B3": a record's format and shelf, missing parts dropped. */
export function pocketRecordLine(row: Pick<PocketRow, 'formatLabel' | 'shelfLocation'>): string {
  return [row.formatLabel, row.shelfLocation ? `Shelf ${row.shelfLocation}` : null].filter(Boolean).join(' · ');
}

function pocketSecondary(row: PocketRow): string {
  if (row.kind === 'album') return row.quality ? `On disk · ${row.quality}` : 'On disk';
  if (row.kind === 'physical') return pocketRecordLine(row);
  return 'On your wantlist';
}

export interface PocketSearchRow { type: 'pocket'; id: string; primary: string; secondary: string }

/**
 * Search rows from the pocket ("In your pocket", SearchModal's Row of type
 * 'pocket'): shown, never opened. Laid out as Search's own album rows: the
 * title, then "Artist · …" (Unknown without one).
 */
export function pocketSearchRows(rows: PocketRow[]): PocketSearchRow[] {
  return rows.map((r) => ({
    type: 'pocket',
    id: r.id,
    primary: r.title ?? 'Untitled',
    secondary: [r.artist ?? 'Unknown', pocketSecondary(r)].filter(Boolean).join(' · '),
  }));
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base' });

/** Titles equal to the words first, then titles starting with them, then the rest; ties by title. */
export function rankPocketRows(rows: PocketRow[], words: string): PocketRow[] {
  const query = pocketSearchText(words).replace(/\s+/g, ' ').trim();
  const rank = (r: PocketRow) => {
    const title = pocketSearchText(r.title).replace(/\s+/g, ' ').trim();
    if (query && title === query) return 0;
    if (query && title.startsWith(query)) return 1;
    return 2;
  };
  return rows
    .map((row) => ({ row, rank: rank(row) }))
    .sort((a, b) => a.rank - b.rank || collator.compare(a.row.title ?? '', b.row.title ?? ''))
    .map((r) => r.row);
}

/** How many pocket rows Search shows. */
export const POCKET_SEARCH_SHOWN = 30;

/**
 * Search's pocket rows: every match, ranked (rankPocketRows), then cut to
 * what is shown, so an exact title is never lost to pocketDb.search's own cap
 * (it stops in key order).
 */
export async function pocketSearch(
  db: Pick<PocketDb, 'search'>,
  libraryId: string,
  owner: string,
  words: string,
  shown = POCKET_SEARCH_SHOWN,
): Promise<PocketRow[]> {
  return rankPocketRows(await db.search(libraryId, owner, words, Number.POSITIVE_INFINITY), words).slice(0, shown);
}

/** The rows holding every word typed (all of them when nothing is typed). */
export function filterPocketRows(rows: PocketRow[], words: string): PocketRow[] {
  const terms = pocketSearchText(words).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return rows;
  return rows.filter((r) => terms.every((t) => r.search.includes(t)));
}
