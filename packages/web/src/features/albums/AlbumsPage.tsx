import { Button, Chip, confirmDialog, CoverArt, KebabIcon, Menu, PageShell, embossClassName, showToast, type MenuItem } from '../../ui/primitives';
import { useLikeSets, useLikesOn, useToggleLike } from '../player/useLikes';
import { usePlaybackAvailable, usePlayerSettings } from '../player/usePlayer';
import { enqueueResolvedTracks, playResolvedTracks } from '../player/engine';
import { useDeleteAction, useHiddenDeletions } from './deleteAction';
/**
 * Album grid (spec BRW-1 + Track 4 Focus 2.0): virtualized infinite grid/list
 * over the whole library, three-state filter rail with facet counts, playable
 * smart views, and bulk actions on a selection (§14.2). Every filter, the sort
 * and the view mode live in the URL so a view is bookmarkable; saved views store
 * that same query.
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  isExcludeFilterKey,
  type AlbumSummary,
  type BulkAlbumAction,
  type BulkAlbumsResult,
  type IncludeMultiFilterKey,
  type MultiFilterKey,
  type SavedView,
} from '@tagave/shared';
import { useCan } from '../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import {
  downloadSavedViewNsp,
  useAlbumFilterCounts,
  useCreateSavedView,
  useDeleteSavedView,
  usePatchSavedView,
  useQueueAlbumsQuery,
  useQueueSavedView,
  useSavedViews,
} from './useViews';
import { useAlbumsInfinite, useBulkAlbums } from './useAlbumsGrid';
import { FilterRail } from './FilterRail';
import { ListToolbar, type SortOption } from '../../ui/primitives/ListToolbar';
import { PHONE_QUERY, useMediaQuery } from '../../lib/hooks/useMediaQuery';
import { useLongPress } from '../../lib/hooks/useLongPress';
import { BulkTagEditor } from './BulkTagEditor';
import { useMergeAlbums } from './useCompilations';
import {
  activeFilterCount,
  albumsQueryOf,
  chipText,
  cycleMultiChip,
  hasCurationFilters,
  setMultiTriState,
  withoutCurationFilters,
  type AlbumsSearch,
  type FilterTriState,
} from './albumsSearch';
import {
  albumsSelectionKey, clearAlbumSelection, getAlbumListMemory, leaveMessage, rangeIds, selectionSize,
  setAlbumListMemory, toggled, useAlbumListMemory, withIds,
} from './albumSelection';
import { TagSheet } from './TagSheet';
import { useAlbumDrawer } from './detail/AlbumMenu';
import { useMaintenance } from '../../lib/prefs/maintenance';
import { plural } from './qualityFlags';
import { useEntry, useScrollPlace } from '../../lib/format/listPlace';
import { AlbumGridCard, OfflineTag, formatLabel } from './AlbumGridCard';
import styles from './AlbumsPage.module.css';

// a phone's filters: a sheet, loaded the first time it opens
const AlbumsFilterSheet = lazy(() => import('./AlbumsFilterSheet'));

type AlbumsSort = NonNullable<AlbumsSearch['sort']>;
const SORT_OPTIONS: SortOption<AlbumsSort>[] = [
  { value: 'artist', label: 'Artist A–Z' },
  { value: 'title', label: 'Title A–Z' },
  { value: 'year', label: 'Year, newest' },
  { value: 'added_date', label: 'Recently added' },
  { value: 'rating', label: 'Your rating' },
  { value: 'listened', label: 'Last listened' },
];

const MIN_CARD = 200;
const GRID_GAP = 24;
/** Card chrome around the square cover: padding, gap, title (2 lines), artist, stats. */
const CARD_CHROME = 106;
const CARD_PAD = 16;
/** A phone's grid: tighter cards and gaps (no hover card to make room for), the same text. */
const GRID_GAP_NARROW = 4;
const CARD_CHROME_NARROW = 96;
const CARD_PAD_NARROW = 8;
const LIST_ROW = 46;
/** The API caps one bulk call at 1000 ids. */
const BULK_ID_CHUNK = 1000;

const STATE_LABEL: Record<string, string> = {
  matched: 'Matched', needs_review: 'Needs review', unidentified: 'Unidentified', pending: 'Pending', as_is: 'Kept as-is', ignored: 'Ignored',
};
const BULK_LABEL: Record<BulkAlbumAction, string> = {
  identify: 'Re-identify', fetch_art: 'Fetch art', as_is: 'Keep as-is', ignore: 'Ignore', unignore: 'Un-ignore', prefer: 'Mark preferred',
};


export function AlbumsPage() {
  // quality badges and match kinds on covers are curation detail: Maintenance only
  const [maintenance] = useMaintenance();
  // selecting albums is for bulk library care: a listener just opens them
  const canCare = useCan('library.edit');
  const navigate = useNavigate();
  const router = useRouter();
  const search = useSearch({ strict: false }) as AlbumsSearch;
  const { libraryId } = useCurrentLibrary();
  const query = albumsQueryOf(search);
  const sort = search.sort ?? 'artist';
  const view = search.view ?? 'grid';
  const activeCount = activeFilterCount(search);
  // the phone: filters in a sheet over the list; wider: a rail beside it
  const phone = useMediaQuery(PHONE_QUERY);

  type SearchPatch = { [K in keyof AlbumsSearch]?: AlbumsSearch[K] | undefined };
  /**
   * Every change of this list's filters, search or sort comes through here. A
   * different list starts a new selection, so with albums selected it asks
   * first; Stay keeps the list as it was.
   * Clearing before navigating lets AlbumSelectionGuard pass it without asking again.
   */
  const goToList = useCallback(async (next: AlbumsSearch) => {
    const m = getAlbumListMemory();
    const count = selectionSize(m);
    if (count > 0 && m.queryKey === albumsSelectionKey(search) && albumsSelectionKey(next) !== m.queryKey) {
      const ok = await confirmDialog({
        title: leaveMessage(count),
        message: 'The albums themselves are not changed.',
        confirmLabel: 'Change and clear',
        cancelLabel: 'Stay',
      });
      if (!ok) return;
      clearAlbumSelection();
    }
    void navigate({ to: '/albums', search: next as never });
  }, [navigate, search]);
  const setSearch = useCallback((patch: SearchPatch) => {
    const next: Record<string, unknown> = { ...search, ...patch };
    for (const k of Object.keys(next)) {
      const v = next[k];
      if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) delete next[k];
    }
    void goToList(next as AlbumsSearch);
  }, [goToList, search]);

  // Maintenance off: curation filters (state, issues, match kind) are not
  // offered, so one left over from upkeep is dropped instead of lingering.
  useEffect(() => {
    // (never while albums are selected: that would silently start a new selection)
    if (maintenance || !hasCurationFilters(search) || selectionSize(getAlbumListMemory()) > 0) return;
    void navigate({ to: '/albums', search: withoutCurationFilters(search) as never, replace: true });
  }, [maintenance, search, navigate]);

  const { data, isLoading, error, fetchNextPage, hasNextPage, isFetchingNextPage, refetch } = useAlbumsInfinite(libraryId, query, sort);
  const { data: facets } = useAlbumFilterCounts(libraryId, query);
  const { data: savedViews } = useSavedViews(libraryId);
  const createView = useCreateSavedView(libraryId);
  const patchView = usePatchSavedView(libraryId);
  const deleteView = useDeleteSavedView(libraryId);
  const queueQuery = useQueueAlbumsQuery(libraryId);
  const queueSavedView = useQueueSavedView();
  const canPlay = usePlaybackAvailable();
  const playerSettings = usePlayerSettings(libraryId);
  const nspSyncEnabled = playerSettings.data?.nspSync?.enabled === true;
  const bulk = useBulkAlbums(libraryId);
  const [railOpen, setRailOpen] = useState(false);
  const [activeViewName, setActiveViewName] = useState<string | null>(null);
  const [queuingMode, setQueuingMode] = useState<'order' | 'shuffle' | null>(null);
  // the sheet stays mounted once opened, so it can slide away when closed
  const [sheetUsed, setSheetUsed] = useState(false);
  const filterKey = useRef<HTMLButtonElement>(null);

  // the owner's one delete item on each card and row, in Maintenance only; an album waiting out its Undo is left out
  const del = useDeleteAction(libraryId);
  const hiddenDel = useHiddenDeletions();
  const allItems = useMemo(() => data?.pages.flatMap((p) => p.items) ?? [], [data]);
  const items = useMemo(() => allItems.filter((a) => !hiddenDel.album(a.id)), [allItems, hiddenDel]);
  // each card's and row's ⋯: Like or Unlike; the owner's Delete in Maintenance
  const likesOn = useLikesOn();
  const likes = useLikeSets();
  const toggleLike = useToggleLike();
  const albumMore = (album: AlbumSummary) => {
    const liked = likes.albums.has(album.id);
    const items: MenuItem[] = [
      ...(likesOn ? [{ key: 'like', label: liked ? 'Unlike' : 'Like', onSelect: () => toggleLike.mutate({ kind: 'album', id: album.id, like: !liked }) }] : []),
      ...(del && maintenance ? [{ key: 'delete', label: del.label, tone: 'danger' as const, separated: likesOn, onSelect: () => del.album(album.id, album.title) }] : []),
    ];
    return items.length > 0 && (
      <span className={styles.more} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        <Menu label={`More for ${album.title}`} items={items} triggerClassName={embossClassName('page')} icon={<KebabIcon />} />
      </span>
    );
  };
  // an album waiting out its Undo leaves the count at once too
  const total = Math.max(0, (facets?.total ?? allItems.length) - (allItems.length - items.length));

  /* ---- selection (§14.2: checkbox, ⌘-click, shift-range, select-all-matching) ----
     Lives in a store outside the page (albumSelection.ts) so it survives a trip
     into an album and back; AlbumSelectionGuard asks before anything else drops it. */
  const memory = useAlbumListMemory();
  const queryKey = albumsSelectionKey(search);
  const [bulkResult, setBulkResult] = useState<BulkAlbumsResult | null>(null);
  const [rangeNote, setRangeNote] = useState<string | null>(null);
  const shiftClick = useRef(false);
  // Another list (a filter changed, or we came from elsewhere): a fresh selection.
  const current = memory.queryKey === queryKey;
  const searchJson = JSON.stringify(search);
  useEffect(() => {
    setAlbumListMemory((prev) => (prev.queryKey === queryKey
      ? (JSON.stringify(prev.search) === searchJson ? prev : { ...prev, search })
      : { queryKey, search, ids: [], allMatching: false, total: 0, anchorId: null, scrollTop: 0 }));
    setRangeNote(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, searchJson]);
  useEffect(() => {
    if (facets) setAlbumListMemory((prev) => (prev.queryKey === queryKey && prev.total !== facets.total ? { ...prev, total: facets.total } : prev));
  }, [facets, queryKey]);

  const allMatching = current && memory.allMatching;
  const selectedIds = useMemo(() => (current ? memory.ids : []), [current, memory.ids]);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectionCount = allMatching ? total : selected.size;
  /** Toggling one album out of "all matching" starts from every loaded album. */
  const baseIds = () => (allMatching ? items.map((it) => it.id) : selectedIds);
  const toggleOne = (id: string) => {
    setRangeNote(null);
    setAlbumListMemory((prev) => ({ ...prev, queryKey, ids: toggled(baseIds(), id), allMatching: false, anchorId: id }));
  };
  const selectRange = (index: number) => {
    const { ids, anchorFound } = rangeIds(items, current ? memory.anchorId : null, index);
    if (ids.length === 0) return;
    setRangeNote(anchorFound ? null : 'The start of that range is no longer loaded, so only this album was added.');
    setAlbumListMemory((prev) => ({
      ...prev, queryKey, ids: withIds(baseIds(), ids), allMatching: false,
      anchorId: anchorFound && prev.anchorId ? prev.anchorId : ids[ids.length - 1] ?? null,
    }));
  };
  const setAllMatching = (on: boolean) => setAlbumListMemory((prev) => ({ ...prev, queryKey, allMatching: on }));
  const clearSelection = () => { setRangeNote(null); clearAlbumSelection(); };
  /** Checkbox or Space: toggle; with Shift: extend the range from the last one. */
  const pick = (id: string, index: number, shift: boolean) => {
    if (shift) selectRange(index); else toggleOne(id);
  };
  // a finger: hold an album to select it; while any are selected, a tap toggles
  const press = useLongPress();

  /* ---- compilations: set album values for the selection, or treat it as one album ---- */
  const [editingIds, setEditingIds] = useState<string[] | null>(null);
  const [mergeNote, setMergeNote] = useState<string | null>(null);
  const merge = useMergeAlbums(libraryId);
  const mergeSelected = async () => {
    const ids = [...selected];
    if (ids.length < 2) return;
    if (!(await confirmDialog({ title: `Treat these ${ids.length} albums as one?`, message: 'Nothing on disk moves.', confirmLabel: 'Treat as one album' }))) return;
    setMergeNote(null);
    try {
      const r = await merge.mutateAsync({ albumIds: ids });
      clearSelection();
      void navigate({ to: '/albums/$albumId', params: { albumId: r.albumId } });
    } catch (e) {
      setMergeNote((e as { detail?: string })?.detail ?? 'The albums could not be merged.');
    }
  };

  const runBulk = async (action: BulkAlbumAction) => {
    const count = selectionCount;
    if (count === 0) return;
    const changesState = action === 'ignore' || action === 'as_is' || action === 'unignore' || action === 'prefer';
    if ((changesState || count > 200) && !(await confirmDialog({ title: `${BULK_LABEL[action]}: ${count.toLocaleString()} album${count === 1 ? '' : 's'}?`, confirmLabel: BULK_LABEL[action] }))) return;
    setBulkResult(null);
    if (allMatching) {
      const res = await bulk.mutateAsync({ action, allMatching: true, query });
      setBulkResult(res);
    } else {
      const ids = [...selected];
      const totals: BulkAlbumsResult = { action, matched: 0, updated: 0, queued: 0, skippedAlreadyQueued: 0, capped: false };
      for (let i = 0; i < ids.length; i += BULK_ID_CHUNK) {
        const res = await bulk.mutateAsync({ action, albumIds: ids.slice(i, i + BULK_ID_CHUNK) });
        totals.matched += res.matched; totals.updated += res.updated; totals.queued += res.queued;
        totals.skippedAlreadyQueued += res.skippedAlreadyQueued ?? 0;
        totals.capped = totals.capped || res.capped;
      }
      setBulkResult(totals);
    }
    clearSelection();
  };

  /* ---- virtualization ---- */
  // A callback ref, not an effect: the scroll container mounts only after the
  // library resolves, and an effect keyed on `view` would never see it.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    scrollRef.current = el;
    setScroller(el);
    if (!el) return;
    const measure = () => setGridWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    observerRef.current = ro;
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  const narrow = gridWidth > 0 && gridWidth < 600;
  const minCard = narrow ? 140 : MIN_CARD;
  const gap = narrow ? GRID_GAP_NARROW : GRID_GAP;
  const cardPad = narrow ? CARD_PAD_NARROW : CARD_PAD;
  const cols = Math.max(1, Math.floor((gridWidth + gap) / (minCard + gap))) || 1;
  const cardWidth = cols > 0 && gridWidth > 0 ? Math.floor((gridWidth - (cols - 1) * gap) / cols) : MIN_CARD;
  const rowHeight = view === 'list' ? LIST_ROW : cardWidth + (narrow ? CARD_CHROME_NARROW : CARD_CHROME) + gap;
  const rowCount = view === 'list' ? items.length : Math.ceil(items.length / cols);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: view === 'list' ? 12 : 4,
  });
  const virtualRows = virtualizer.getVirtualItems();

  // Pull the next page while the tail is still off-screen.
  useEffect(() => {
    const last = virtualRows[virtualRows.length - 1];
    if (!last || !hasNextPage || isFetchingNextPage) return;
    if (last.index >= rowCount - 3) void fetchNextPage();
  }, [virtualRows, hasNextPage, isFetchingNextPage, rowCount, fetchNextPage]);

  useEffect(() => { virtualizer.measure(); }, [rowHeight, virtualizer]);

  /* ---- scroll: back where the list was left, per history entry (utils/listPlace.ts) ---- */
  // (another filter or sort is a new entry: it starts at the top)
  useScrollPlace(scroller, 'albums', useEntry(router.history, '/albums'), { resetOnEnter: true });

  const [planIds, setPlanIds] = useState<string[] | null>(null);
  const tagDrawer = useAlbumDrawer();
  const labelsFor = (ids: string[]) => {
    const want = new Set(ids);
    return Object.fromEntries(items.filter((it) => want.has(it.id)).map((it) => [it.id, `${it.artistCredit} – ${it.title}`]));
  };

  if (!libraryId) return <PageShell fill title="Albums">Loading library…</PageShell>;

  const open = (albumId: string) => navigate({ to: `/albums/${albumId}` });
  const clearAll = () => {
    setActiveViewName(null);
    void goToList({ ...(search.sort && { sort: search.sort }), ...(search.view && { view: search.view }) });
  };
  const applyView = (v: SavedView) => {
    setActiveViewName(v.name);
    void goToList(v.query as AlbumsSearch);
  };
  const saveView = () => {
    const name = window.prompt('Name this view', '');
    if (!name?.trim()) return;
    createView.mutate({ name: name.trim(), query: albumsQueryOf(search) });
  };

  const playCurrentQuery = async (mode: 'order' | 'shuffle') => {
    if (!libraryId) return;
    setQueuingMode(mode);
    try {
      const res = await queueQuery.mutateAsync({ query: albumsQueryOf(search), mode, maxTracks: 150 });
      if (res.tracks.length === 0) {
        showToast({ message: 'No playable tracks match the current filters.' });
        return;
      }
      playResolvedTracks(res.tracks, {
        kind: 'view',
        id: 'focus',
        name: activeViewName ?? 'Filtered albums',
      });
      if (res.truncated) {
        showToast({ message: `Queued ${res.tracks.length} tracks from ${res.totalMatchingAlbums.toLocaleString()} matching albums.` });
      }
    } catch (err) {
      const detail = (err as { detail?: string; message?: string })?.detail || (err as Error)?.message || 'Could not start playback.';
      showToast({ message: detail, tone: 'danger' });
    } finally {
      setQueuingMode(null);
    }
  };

  const playSavedView = async (v: SavedView, mode: 'order' | 'shuffle') => {
    try {
      const res = await queueSavedView.mutateAsync({ viewId: v.id, body: { mode, maxTracks: 150 } });
      if (res.tracks.length === 0) {
        showToast({ message: `No playable tracks in "${v.name}".` });
        return;
      }
      playResolvedTracks(res.tracks, { kind: 'view', id: v.id, name: v.name });
      if (res.truncated) {
        showToast({ message: `Queued ${res.tracks.length} tracks from "${v.name}".` });
      }
    } catch (err) {
      const detail = (err as { detail?: string; message?: string })?.detail || (err as Error)?.message || 'Could not play saved view.';
      showToast({ message: detail, tone: 'danger' });
    }
  };

  const playSavedViewNext = async (v: SavedView) => {
    try {
      const res = await queueSavedView.mutateAsync({ viewId: v.id, body: { mode: 'order', maxTracks: 150 } });
      if (res.tracks.length === 0) {
        showToast({ message: `No playable tracks in "${v.name}".` });
        return;
      }
      const added = enqueueResolvedTracks(res.tracks, 'next');
      showToast({ message: `Added ${added} tracks from "${v.name}" to play next.` });
    } catch (err) {
      const detail = (err as { detail?: string; message?: string })?.detail || (err as Error)?.message || 'Could not enqueue saved view.';
      showToast({ message: detail, tone: 'danger' });
    }
  };

  const downloadViewNsp = async (v: SavedView) => {
    try {
      const { filename, warnings } = await downloadSavedViewNsp(v.id);
      if (warnings.length > 0) {
        showToast({
          message: `Downloaded ${filename}. Omitted tagave-only filters: ${warnings.join(' ')}`,
          tone: 'warning',
        });
      } else {
        showToast({ message: `Downloaded ${filename}.` });
      }
    } catch (err) {
      showToast({ message: (err as Error)?.message || 'Could not download .nsp file.', tone: 'danger' });
    }
  };

  const toggleViewNspSync = (v: SavedView, enabled: boolean) => {
    patchView.mutate(
      { viewId: v.id, body: { nspSync: enabled } },
      {
        onSuccess: () => showToast({ message: enabled ? `Syncing "${v.name}" as .nsp.` : `Stopped .nsp sync for "${v.name}".` }),
        onError: (err) => {
          const detail = (err as { detail?: string; message?: string })?.detail || (err as Error)?.message || 'Could not update .nsp sync.';
          showToast({ message: detail, tone: 'danger' });
        },
      },
    );
  };
  const onCardActivate = (e: React.MouseEvent, album: AlbumSummary, index: number) => {
    if (press.consumeClick()) return;
    if (canCare && selectionCount > 0 && press.wasTouch()) { toggleOne(album.id); return; }
    if (canCare && (e.metaKey || e.ctrlKey)) { toggleOne(album.id); return; }
    if (canCare && e.shiftKey) { selectRange(index); return; }
    open(album.id);
  };
  const isSelected = (id: string) => allMatching || selected.has(id);
  /** Enter opens; Space toggles the focused album, Shift+Space extends the range to it. */
  const onItemKey = (e: React.KeyboardEvent, album: AlbumSummary, index: number) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter') { open(album.id); return; }
    if (e.key === ' ' && canCare) { e.preventDefault(); pick(album.id, index, e.shiftKey); }
  };
  /* The checkbox: a click toggles, a shift-click selects the range up to it.
     React fires onClick before onChange for the same click, so the label (which
     every click on the box bubbles through) notes Shift and keeps the click off
     the card, and onChange acts on it. */
  const onCheckClick = (e: React.MouseEvent) => { e.stopPropagation(); shiftClick.current = e.shiftKey; };
  const onCheckChange = (album: AlbumSummary, index: number) => {
    pick(album.id, index, shiftClick.current);
    shiftClick.current = false;
  };

  const chips = (Object.entries(query) as Array<[keyof typeof query, unknown]>)
    .filter(([k, v]) => v !== undefined && v !== '' && k !== 'sort' && k !== 'view' && k !== 'root' && k !== 'versions')
    .flatMap(([k, v]) => {
      if (Array.isArray(v)) {
        const excluded = isExcludeFilterKey(k);
        return v.map((item) => {
          const displayVal = k === 'genre' || k === 'not_genre'
            ? facets?.genres.find((g) => g.value === String(item).toLowerCase())?.label ?? String(item)
            : item as string | number;
          const text = chipText(k, displayVal);
          return {
            key: `${k}:${item}`,
            text,
            excluded,
            label: excluded ? `Remove ${text}` : `${text}, click to exclude`,
            onClick: () => {
              setActiveViewName(null);
              setSearch(cycleMultiChip(search, k as MultiFilterKey, item as string | number) as SearchPatch);
            },
          };
        });
      }
      // the scan root only narrows a folder filter: it goes with it, unseen
      const text = chipText(k, String(v));
      return [{
        key: String(k),
        text,
        excluded: false,
        label: `Remove ${text}`,
        onClick: () => {
          setActiveViewName(null);
          setSearch((k === 'folder' ? { folder: undefined, root: undefined } : { [k]: undefined }) as SearchPatch);
        },
      }];
    });
  const railProps = {
    query,
    facets,
    savedViews,
    activeCount,
    onTriState: (key: IncludeMultiFilterKey, value: string | number, next: FilterTriState) => {
      setActiveViewName(null);
      setSearch(setMultiTriState(search, key, value, next) as SearchPatch);
    },
    onSet: (key: 'decided' | 'review' | 'owned' | 'liked' | 'played', value: string | undefined) => {
      setActiveViewName(null);
      setSearch({ [key]: value } as SearchPatch);
    },
    onYearRange: (from: number | undefined, to: number | undefined) => {
      setActiveViewName(null);
      setSearch({ year_from: from, year_to: to } as SearchPatch);
    },
    onClear: clearAll,
    onApplyView: applyView,
    onSaveView: saveView,
    canPlay,
    onPlayView: (v: SavedView, mode: 'order' | 'shuffle') => void playSavedView(v, mode),
    onPlayViewNext: (v: SavedView) => void playSavedViewNext(v),
    onDownloadViewNsp: (v: SavedView) => void downloadViewNsp(v),
    nspSyncEnabled,
    onToggleViewNspSync: toggleViewNspSync,
    curation: maintenance,
    onDeleteView: async (id: string) => { if (await confirmDialog({ title: 'Delete this saved view?', message: 'The albums are not affected.', confirmLabel: 'Delete', tone: 'danger' })) deleteView.mutate(id); },
  };

  const showEmpty = !isLoading && !error && items.length === 0;
  const showPlayableActions = canPlay && (activeCount > 0 || activeViewName !== null) && total > 0;
  const groupEditions = search.versions === 'preferred';

  return (
    <PageShell fill title="Albums">
      <div className={styles.header}>
        <ListToolbar
          count={facets ? plural(total, 'album') : ''}
          actions={(
            <>
              <Chip
                active={groupEditions}
                aria-label="Group editions (preferred only)"
                title="Group editions (preferred only)"
                onClick={() => setSearch({ versions: groupEditions ? undefined : 'preferred' })}
              >
                Group editions
              </Chip>
              {showPlayableActions && (
                <>
                  <Button variant="secondary" size="sm" loading={queuingMode === 'order'} disabled={queuingMode !== null} onClick={() => void playCurrentQuery('order')}>
                    Play
                  </Button>
                  <Button variant="secondary" size="sm" loading={queuingMode === 'shuffle'} disabled={queuingMode !== null} onClick={() => void playCurrentQuery('shuffle')}>
                    Shuffle
                  </Button>
                </>
              )}
            </>
          )}
          sort={{ value: sort, options: SORT_OPTIONS, noun: 'albums', onChange: (next) => setSearch({ sort: next }) }}
          filter={{ active: activeCount, open: railOpen, onToggle: () => { setSheetUsed(true); setRailOpen((o) => !o); }, ref: filterKey }}
          view={{ value: view, onChange: (next) => setSearch({ view: next === 'grid' ? undefined : 'list' }) }}
        />

        {/* only while something narrows the list: one row, scrolling sideways on a phone */}
        {chips.length > 0 && (
          <div className={styles.chips}>
            {chips.map((c) => (
              <Chip
                key={c.key}
                active={!c.excluded}
                dot={c.excluded ? 'danger' : undefined}
                aria-pressed={undefined}
                onClick={c.onClick}
                aria-label={c.label}
                className={c.excluded ? styles.chipExcluded : styles.chip}
              >
                {c.text} <span aria-hidden="true">✕</span>
              </Chip>
            ))}
            <Button variant="quiet" size="sm" className={styles.clearChips} onClick={clearAll}>Clear</Button>
          </div>
        )}

        {selectionCount > 0 && (
          <div className={styles.bulkBar}>
            <strong>{selectionCount.toLocaleString()} selected</strong>
            {!allMatching && items.length > 0 && total > selected.size && (
              <Button variant="quiet" size="sm" onClick={() => setAllMatching(true)}>
                Select all {total.toLocaleString()} matching
              </Button>
            )}
            <Button variant="quiet" size="sm" onClick={clearSelection}>Clear selection</Button>
            {rangeNote && <span className={styles.muted} role="status">{rangeNote}</span>}
            <span className={styles.bulkActions}>
              {(['identify', 'fetch_art', 'as_is', 'ignore', 'unignore', 'prefer'] as BulkAlbumAction[]).map((a) => (
                <Button key={a} variant="secondary" size="sm" disabled={bulk.isPending} onClick={() => void runBulk(a)}>
                  {BULK_LABEL[a]}
                </Button>
              ))}
              <Button
                variant="secondary"
                size="sm"
                disabled={allMatching || selected.size < 2 || selected.size > 200 || merge.isPending}
                title={selected.size < 2 ? 'Select two or more albums' : 'Make the selected albums one album without moving files (for a compilation split across folders)'}
                onClick={() => void mergeSelected()}
              >
                {merge.isPending ? 'Merging…' : 'Treat as one album'}
              </Button>
              <Button
                size="sm"
                disabled={allMatching || selected.size === 0 || selected.size > BULK_ID_CHUNK}
                title={allMatching ? 'Pick albums one by one to edit their tags together' : 'Set album artist, title, year, compilation or genre for every file in the selection; you preview before anything is written'}
                onClick={() => setEditingIds([...selected])}
              >
                Set album values…
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={allMatching || selected.size === 0 || selected.size > BULK_ID_CHUNK}
                title={allMatching ? 'Pick albums one by one to add them to a plan' : 'Add the selected albums to a tag plan; you preview every change before anything is written'}
                onClick={() => setPlanIds([...selected])}
              >
                Add to plan…
              </Button>
            </span>
            {bulk.isPending && <span className={styles.muted}>working…</span>}
            {mergeNote && <span className={styles.muted} role="status">{mergeNote}</span>}
          </div>
        )}
        {editingIds && libraryId && (
          <BulkTagEditor
            libraryId={libraryId}
            scopes={[{ key: 'selection', label: `${editingIds.length} selected album${editingIds.length === 1 ? '' : 's'}`, scope: { type: 'albumIds', albumIds: editingIds } }]}
            title={`Set album values · ${editingIds.length} album${editingIds.length === 1 ? '' : 's'}`}
            onClose={() => setEditingIds(null)}
          />
        )}
        {/* Once the selection is in the plan it is dropped, so moving on to the plan page does not ask. */}
        {planIds && libraryId && (
          <TagSheet
            open
            onOpenChange={(open) => { if (!open) setPlanIds(null); }}
            libraryId={libraryId}
            albums={{ ids: planIds, labels: labelsFor(planIds) }}
            side={tagDrawer ? 'bottom' : 'right'}
            onDone={clearSelection}
          />
        )}
        {bulkResult && !bulk.isPending && (
          <div className={styles.bulkResult}>
            {BULK_LABEL[bulkResult.action]}: {bulkResult.updated ? `${bulkResult.updated.toLocaleString()} updated` : ''}
            {bulkResult.queued ? `${bulkResult.queued.toLocaleString()} queued` : ''}
            {bulkResult.skippedAlreadyQueued ? `${bulkResult.queued ? ', ' : ''}${bulkResult.skippedAlreadyQueued.toLocaleString()} already queued (moved ahead of the sweep)` : ''}
            {!bulkResult.updated && !bulkResult.queued && !bulkResult.skippedAlreadyQueued ? 'nothing to do' : ''}
            {bulkResult.capped ? ' (capped: run again for the rest)' : ''}
            <Button variant="quiet" size="sm" onClick={() => setBulkResult(null)}>Dismiss</Button>
          </div>
        )}
      </div>

      <div className={styles.body}>
        {railOpen && !phone && <FilterRail {...railProps} />}
        {phone && sheetUsed && (
          <Suspense fallback={null}>
            <AlbumsFilterSheet {...railProps} open={railOpen} onOpenChange={setRailOpen} returnFocus={filterKey} />
          </Suspense>
        )}

        <div className={styles.main}>
          {error && <div className={styles.error} role="alert">Couldn’t load albums. <Button variant="secondary" size="sm" onClick={() => void refetch()}>Try again</Button></div>}
          {isLoading && <div className={styles.loading}>Loading…</div>}

          {showEmpty && (
            <div className={styles.emptyState}>
              <h2>{activeCount > 0 ? 'No matching albums' : 'No albums yet'}</h2>
              {activeCount > 0 && <p><Button variant="secondary" onClick={clearAll}>Clear filters</Button></p>}
            </div>
          )}

          <div className={styles.gridContainer} ref={attachScroller} data-selecting={selectionCount > 0 ? '' : undefined}>
            {items.length > 0 && (gridWidth > 0 || view === 'list') && (
              <div className={styles.virtualCanvas} style={{ height: virtualizer.getTotalSize() }}>
                {virtualRows.map((row) => {
                  const style: React.CSSProperties = {
                    position: 'absolute', top: 0, left: 0, width: '100%',
                    transform: `translateY(${row.start}px)`, height: rowHeight,
                  };
                  if (view === 'list') {
                    const album = items[row.index];
                    if (!album) return null;
                    const selectedRow = isSelected(album.id);
                    return (
                      <div
                        key={album.id}
                        className={selectedRow ? styles.listRowSelected : styles.listRow}
                        style={style}
                        onClick={(e) => onCardActivate(e, album, row.index)}
                        role="button"
                        tabIndex={0}
                        aria-label={album.title}
                        onKeyDown={(e) => onItemKey(e, album, row.index)}
                        {...(canCare ? press.bind(() => toggleOne(album.id)) : {})}
                      >
                        {canCare && <label className={styles.rowCheck} onClick={onCheckClick}>
                          <input
                            type="checkbox"
                            className={styles.rowCheckbox}
                            checked={selectedRow}
                            onChange={() => onCheckChange(album, row.index)}
                            aria-label={`Select ${album.title}`}
                          />
                        </label>}
                        <span className={styles.thumb}><CoverArt src={album.coverUrl} title={album.title} compact /></span>
                        <span className={styles.listTitle} dir="auto">{album.title}</span>
                        {groupEditions && album.versionCount && album.versionCount > 1 && (
                          <span className={styles.editionsTag}>{album.versionCount} editions</span>
                        )}
                        {/* for everyone, at every width (not in listBadges, which a narrow list hides) */}
                        <OfflineTag filesOffline={album.filesOffline} className={styles.listOffline} />
                        <span className={styles.listArtist} dir="auto">{album.artistCredit}</span>
                        <span className={styles.listYear}>{album.year ?? '–'}</span>
                        <span className={styles.listTracks}>
                          {maintenance && album.canonicalTrackCount != null && album.trackCount < album.canonicalTrackCount
                            ? <span className={styles.incomplete}>{album.trackCount}/{album.canonicalTrackCount}</span>
                            : album.trackCount}
                        </span>
                        <span className={album.isLossless ? styles.formatLossless : album.isMixed ? styles.formatMixed : styles.formatTag}
                          title={album.isLossless ? `Lossless${album.formats.length === 1 ? ` · ${album.formats[0]!.toUpperCase()}` : ''}` : formatLabel(album)}>
                          {album.isLossless ? (album.formats.length === 1 ? album.formats[0]!.toUpperCase() : 'LL') : formatLabel(album)}
                        </span>
                        <span className={styles.listState}>{maintenance || album.state === 'needs_review' ? STATE_LABEL[album.state] ?? album.state : ''}</span>
                        <span className={styles.listBadges}>
                          {(maintenance ? album.needsAttention : album.state === 'needs_review') && <span className={styles.inlineDot} title={maintenance ? 'Needs attention' : 'Needs your review'} />}
                          {album.ownRating != null && <span title="Your rating">★ {album.ownRating}</span>}
                          {album.hasReview && <span title="Reviewed">✎</span>}
                        </span>
                        {albumMore(album)}
                      </div>
                    );
                  }
                  const rowItems = items.slice(row.index * cols, row.index * cols + cols);
                  return (
                    <div key={row.key} className={styles.gridRow} style={{ ...style, gap }}>
                      {rowItems.map((album, i) => {
                        const index = row.index * cols + i;
                        const selectedCard = isSelected(album.id);
                        return (
                          <AlbumGridCard
                            key={album.id}
                            album={album}
                            width={cardWidth}
                            pad={cardPad}
                            narrow={narrow}
                            selected={selectedCard}
                            maintenance={maintenance}
                            groupedEditions={groupEditions}
                            attention={canCare && !!(maintenance ? album.needsAttention : album.state === 'needs_review')}
                            check={canCare ? { onClick: onCheckClick, onChange: () => onCheckChange(album, index) } : null}
                            more={albumMore(album)}
                            moreRoom={!!(del || likesOn)}
                            rootProps={{
                              onClick: (e) => onCardActivate(e, album, index),
                              onKeyDown: (e) => onItemKey(e, album, index),
                              ...(canCare ? press.bind(() => toggleOne(album.id)) : {}),
                            }}
                          />
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
            {isFetchingNextPage && <div className={styles.loadingMore}>Loading more…</div>}
          </div>
        </div>
      </div>
    </PageShell>
  );
}
