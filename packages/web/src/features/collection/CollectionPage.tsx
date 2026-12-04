/**
 * Physical collection (spec COL-1, GAP-3): the records and CDs in the owner's
 * Discogs collection next to the albums on disk.
 *
 * One list of every record, plus Unmapped (records tagave cannot place yet:
 * a work queue) and Duplicates while any Discogs release is in the
 * collection twice. Each row is cover, artist – title (year), a marker per
 * medium (2×CD), a drive when the album is also on disk, and one primary
 * action; the rest sit in its "⋯" menu. The copies of one release are one
 * row ("2 copies"). Removing a record hides it with a few seconds of Undo,
 * then it is gone (collectionRemoval); there is no Removed list.
 * An unmapped record offers the albums it likely is ("This is Yellow & Green
 * by Baroness (2012, 18 tracks) — Link"), "Not in my library", and linking by
 * a pasted URL as the fallback.
 *
 * A collection a linked app relays (Discogs via Music ID) is listed with the
 * rest, once: the server leaves out a record tagave's own Discogs source
 * already holds. Its rows name where they come from and are changed in that
 * app, so they offer no removal. While Music Connections is off the server
 * sends none.
 *
 * Record Store Mode (Track 4 Bet #4): a record can be kept in tagave alone,
 * no Discogs needed (PhysicalCopyDrawer), and every copy carries its shelf,
 * purchase, matrix / runout and barcode ("Edit details" in its menu). Shelf
 * without files lists the records with no album on disk; the owner can Get
 * an album through Lidarr from there, one or up to 25 selected at once.
 *
 * Offline (or the server out of reach) with a pocket index on this device:
 * the offline status line and a plain list of the stored records, narrowed
 * by the search box above it; nothing to edit. Without one, the page's own
 * loading and error states stay.
 */
import { forwardRef, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import type { BarcodeLookupView, CollectionLidarrView, CollectorFieldsView } from '@tagave/shared';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCollectionSources, useCollection, useSyncCollection, useRemapCollection, useMapCollectionItem, useUnmapCollectionItem, useCollectionOptions, useAddCollectionItem, useCommitCollectionRemoval, useInvalidatePhysical, useRetryPush, useKeepBothCopies, useCollectionSuggestions, useLinkCollectionItem, isAlreadyOwned } from '../../lib/hooks/useLibrary';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useCan } from '../../lib/auth/usePermissions';
import {
  Badge, Button, Collapse, CoverArt, EmptyState, IconButton, LinkButton, Menu, OnDiskIcon, PageShell, ScanIcon, Tabs, confirmDialog, showToast, type MenuItem,
} from '../../ui/primitives';
import { WantlistSection } from './WantlistSection';
import { useLidarrGet } from '../care/useLidarr';
import { useMediaQuery } from '../../lib/hooks/useMediaQuery';
import { shortDate } from '../../lib/format/time';
import { groupCopies, mediaOf, type CopyGroup } from './collectionGroups';
import { scheduleRemoval, undoRemoval, useHiddenRemovals, UNDO_MS } from './collectionRemoval';
import { openPocket, type PocketRow } from '../../lib/offline/pocketDb';
import { usePocketReaderId, usePocketStatus } from '../../lib/offline/pocketSync';
import { PocketStatusLine } from '../../lib/offline/PocketStatusLine';
import { answerWithPocket, filterPocketRows, pocketHasRows, pocketLibraryFor, pocketOwnerFor, pocketRecordLine, rankPocketRows } from '../../lib/offline/pocketAnswer';
import { useAppDown } from '../../lib/api/appDown';
import { collectionQuery, librariesQuery } from '../../lib/hooks/useLibrary';
import { musicLibraryId } from '../../lib/hooks/useCurrentLibrary';
import styles from './CollectionPage.module.css';

export { pocketRecordLine };

// loaded the first time a copy's details open
const PhysicalCopyDrawer = lazy(() => import('./PhysicalCopyDrawer').then((m) => ({ default: m.PhysicalCopyDrawer })));
/** The header's phone layout (PageShell.module.css): Scan is an icon there, so the actions keep one row. */
export const HEADER_PHONE_QUERY = '(max-width: 640px)';

/** Scan: its word on a desktop, the barcode icon on a phone. */
export const ScanButton = forwardRef<HTMLButtonElement, { narrow: boolean; onClick: () => void }>(({ narrow, onClick }, ref) => (
  narrow
    ? <IconButton ref={ref} label="Scan a barcode" title="Scan a barcode" onClick={onClick}><ScanIcon /></IconButton>
    : <Button ref={ref} variant="secondary" onClick={onClick}>Scan</Button>
));
ScanButton.displayName = 'ScanButton';

/**
 * The page and its two sheets, the sheets always at the same place in the
 * tree: the pocket list and the full page swap as the network comes and goes,
 * and an open scanner or a half-typed record must not be mounted again.
 */
export function withSheets(page: ReactNode, drawer: ReactNode, scanner: ReactNode) {
  return <>{page}{drawer}{scanner}</>;
}

/** The header's actions: a tighter gap on a phone, so Add a record, Scan, Sync now and more share one row at 390px. */
export function CollectionActions({ children }: { children: ReactNode }) {
  return <div className={styles.headerActions}>{children}</div>;
}

// loaded the first time Scan is pressed (the camera and the barcode reader with it)
const BarcodeScannerSheet = lazy(() => import('./BarcodeScannerSheet').then((m) => ({ default: m.BarcodeScannerSheet })));

export type View = 'active' | 'physical_only' | 'unmapped' | 'duplicates';

const VIEWS: Array<{ key: View; label: string; count?: 'unmapped' | 'duplicates' | 'physicalOnly' }> = [
  { key: 'active', label: 'All' },
  { key: 'physical_only', label: 'Shelf without files', count: 'physicalOnly' },
  { key: 'unmapped', label: 'Unmapped', count: 'unmapped' },
  { key: 'duplicates', label: 'Duplicates', count: 'duplicates' },
];

/** Get selected: at most this many albums asked of Lidarr at once. */
export const GET_SELECTED_MAX = 25;
const PAGE_SIZE = 50;
const PAGE_MAX = 500;

interface LocalAlbumRef {
  id: string;
  title: string | null;
  artist: string | null;
  year: number | null;
  trackCount: number | null;
  coverUrl: string | null;
}

export interface CollectionItem extends Partial<CollectorFieldsView> {
  id: string;
  discogsReleaseId: number | null;
  folderName: string | null;
  rating?: number | null;
  mediaCondition?: string | null;
  sleeveCondition?: string | null;
  notes?: string | null;
  format: string | null;
  thumbUrl: string | null;
  mappingState: string;
  mappingSource?: string | null;
  releaseGroupId?: string | null;
  basicInfo: { title?: string; artists?: string[]; year?: number } | null;
  localAlbums: LocalAlbumRef[];
  localAlbumId?: string | null;
  discogsUrl: string | null;
  pushState?: string | null;
  pushError?: string | null;
  copies: number;
  extraCopy?: boolean;
  duplicateOf: string | null;
  /** where the record comes from: Discogs, tagave alone (local), or a linked app (relayed) */
  source?: { label: string; relayed: boolean; local?: boolean };
  /** the album's Lidarr request (Shelf without files) */
  lidarr?: CollectionLidarrView | null;
  /** its album has a MusicBrainz id, which Lidarr asks by (a Discogs-only album has none) */
  lidarrGettable?: boolean;
}

/** Shelf without files: the quiet status of a record's album in Lidarr. */
export function lidarrStatusOf(l: CollectionLidarrView | null | undefined): { label: string; tone: 'ok' | 'dew' | 'warn' } | null {
  if (!l) return null;
  if (l.state === 'done') return { label: 'In library', tone: 'ok' };
  if (l.state === 'downloading') return { label: `Downloading${l.progress != null ? ` ${l.progress}%` : ''}`, tone: 'dew' };
  if (l.state === 'imported') return { label: 'Importing', tone: 'dew' };
  if (l.state === 'not_found') return { label: 'Not found', tone: 'warn' };
  return { label: 'Requested', tone: 'dew' };
}

/** Whether Get via Lidarr may ask Lidarr for this record's album now. */
export const canGetViaLidarrNow = (item: Pick<CollectionItem, 'releaseGroupId' | 'lidarr' | 'lidarrGettable'>) =>
  !!item.releaseGroupId && item.lidarrGettable !== false && (!item.lidarr || item.lidarr.state === 'not_found');

/** One per album: two pressings of one album are one Lidarr request. */
export function oneEachAlbum<T extends Pick<CollectionItem, 'releaseGroupId'>>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((i) => {
    if (!i.releaseGroupId || seen.has(i.releaseGroupId)) return false;
    seen.add(i.releaseGroupId);
    return true;
  });
}

/** A Lidarr request still moving (asked, downloading, importing): the list keeps refreshing until it lands. */
export const lidarrActive = (l: CollectionLidarrView | null | undefined) =>
  !!l && (l.state === 'wanted' || l.state === 'downloading' || l.state === 'imported');

/** collection_sources.provider of a collection a linked app relays */
const RELAYED = 'music-connections';
/** collection_sources.provider of the copies kept in tagave alone */
const LOCAL = 'tagave';

type SourceCounts = { total: number; mapped: number; unmapped: number; removed: number; physicalOnly?: number; both?: number; duplicates?: number };

/** Every source's counts together (the server counts a record held twice once). */
function sumCounts(all: Array<{ counts: SourceCounts }>): SourceCounts {
  const out: SourceCounts = { total: 0, mapped: 0, unmapped: 0, removed: 0, physicalOnly: 0, both: 0, duplicates: 0 };
  for (const { counts } of all) {
    for (const k of Object.keys(out) as Array<keyof SourceCounts>) out[k] = (out[k] ?? 0) + (counts[k] ?? 0);
  }
  return out;
}

interface SourcesResponse {
  sources: Array<{
    id: string;
    provider?: string;
    label?: string;
    username: string | null;
    status: string;
    lastSyncAt: string | null;
    counts: SourceCounts;
  }>;
}

interface CollectionOptions {
  folders: Array<{ id: number; name: string }>;
  conditionGrades: string[];
}

/** "Very Good Plus (VG+)" → "VG+": the grade's short form, as on Discogs. */
const grade = (g: string | null | undefined) => (g ? g.match(/\(([^)]+)\)\s*$/)?.[1] ?? g : null);

const EMPTY_FORM = { input: '', folderId: 1, mediaCondition: '', sleeveCondition: '', notes: '', rating: 0 };

const detailOf = (err: unknown, fallback: string) => (err as { detail?: string } | null)?.detail ?? fallback;
const artistOf = (item: CollectionItem) => (item.basicInfo?.artists ?? []).map((a) => a.replace(/\s*\(\d+\)$/, '')).join(', ') || 'Unknown artist';
const titleOf = (item: CollectionItem) => item.basicInfo?.title ?? (item.discogsReleaseId != null ? `Discogs release ${item.discogsReleaseId}` : 'Untitled record');

export function CollectionPage() {
  const { libraryId } = useCurrentLibrary();
  // keeping the collection is library care; a listener browses it
  const canCare = useCan('library.edit');
  // the scanner reads (catalog.read): a listener checks a record too; adding from it is care
  const canScan = useCan('catalog.read');
  const canConnect = useCan('system.manage');
  // the tab lives in the URL (?view=), so Back from a record's album lands on it
  const navigate = useNavigate();
  const view: View = (useSearch({ strict: false }) as { view?: View }).view ?? 'active';
  const setView = (next: View) => void navigate({ to: '/collection', search: (next === 'active' ? {} : { view: next }) as never, replace: true, resetScroll: false });
  const [showAddForm, setShowAddForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [addError, setAddError] = useState<string | null>(null);

  const [pushPolling, setPushPolling] = useState(false);
  const sources = useCollectionSources(libraryId, { polling: pushPolling });
  const sourcesData = (sources.data as SourcesResponse) ?? { sources: [] };
  // tagave's own Discogs source; the copies kept in tagave alone and a linked app's (relayed) ones are listed beside it
  const source = sourcesData.sources.find((s) => s.provider !== RELAYED && s.provider !== LOCAL);
  const localSource = sourcesData.sources.find((s) => s.provider === LOCAL);
  const relayedSources = sourcesData.sources.filter((s) => s.provider === RELAYED);
  const hasCollection = !!source || !!localSource || relayedSources.length > 0;
  // the copy drawer: a sheet from the bottom on a phone, from the right on a desktop
  const phone = useMediaQuery('(max-width: 720px), (pointer: coarse)');
  const [drawer, setDrawer] = useState<{ open: boolean; item: CollectionItem | null; barcode?: string; lookup?: BarcodeLookupView | null }>({ open: false, item: null });
  const [drawerWanted, setDrawerWanted] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const openDrawer = (item: CollectionItem | null) => { setDrawerWanted(true); setDrawer({ open: true, item }); };
  const [scanOpen, setScanOpen] = useState(false);
  const [scanWanted, setScanWanted] = useState(false);
  const scanButton = useRef<HTMLButtonElement>(null);
  const openScanner = () => { setScanWanted(true); setScanOpen(true); };
  // Add to shelf from the scanner: the add form starts with its barcode and its answer
  const addScanned = (code: string, view: BarcodeLookupView | null) => {
    setScanOpen(false);
    setDrawerWanted(true);
    setDrawer({ open: true, item: null, barcode: code, lookup: view });
  };
  const scanner = scanWanted && (
    <Suspense fallback={null}>
      <BarcodeScannerSheet libraryId={libraryId} canEdit={canCare} open={scanOpen} onOpenChange={setScanOpen} side={phone ? 'bottom' : 'right'}
        onAdd={addScanned} returnFocus={scanButton} />
    </Suspense>
  );
  const copyDrawer = drawerWanted && (
    <Suspense fallback={null}>
      <PhysicalCopyDrawer
        libraryId={libraryId}
        open={drawer.open}
        onOpenChange={(open) => setDrawer((d) => ({ ...d, open }))}
        side={phone ? 'bottom' : 'right'}
        item={drawer.item}
        returnFocus={drawer.item ? undefined : drawer.barcode ? scanButton : addButton}
        initialBarcode={drawer.barcode}
        initialLookup={drawer.lookup}
      />
    </Suspense>
  );
  const narrowHeader = useMediaQuery(HEADER_PHONE_QUERY);
  const scanAction = canScan && <ScanButton ref={scanButton} narrow={narrowHeader} onClick={openScanner} />;
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // Shelf without files refreshes while a Lidarr request moves, as the artist page does
  const [lidarrPolling, setLidarrPolling] = useState(false);
  // a page of 50; "Show more" grows it (the API answers up to 500 at once)
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  useEffect(() => { setPageSize(PAGE_SIZE); }, [view]);
  const collection = useCollection(libraryId, { view, limit: pageSize }, { polling: source?.status === 'syncing' || lidarrPolling });
  useEffect(() => {
    const items = (collection.data as { items?: CollectionItem[] } | undefined)?.items ?? [];
    setLidarrPolling(view === 'physical_only' && items.some((i) => lidarrActive(i.lidarr)));
  }, [collection.data, view]);
  const sync = useSyncCollection(libraryId);
  const remap = useRemapCollection(libraryId);
  // The options endpoint answers 400 until a Discogs source exists: ask only once one does.
  const options = useCollectionOptions(libraryId, !!source && showAddForm);
  const addItem = useAddCollectionItem(libraryId);
  const hidden = useHiddenRemovals();

  const collectionData = collection.data as { items?: CollectionItem[]; canGetViaLidarr?: boolean; nextCursor?: string | null } | undefined;
  const items = collectionData?.items ?? [];
  const canGetViaLidarr = collectionData?.canGetViaLidarr === true;
  const lidarrGet = useLidarrGet(libraryId);
  const invalidatePhysical = useInvalidatePhysical(libraryId);
  const optionsData = (options.data as CollectionOptions) ?? { folders: [], conditionGrades: [] };
  const counts = sumCounts(sourcesData.sources);
  const groups = groupCopies(items, hidden);
  const duplicates = counts.duplicates ?? 0;

  // Keep sources polling via TanStack Query refetchInterval while any item is pushing/removing
  // (pauses automatically in hidden background tabs).
  const busy = !!source && items.some((i) => i.pushState === 'pending' || i.pushState === 'removing');
  useEffect(() => {
    setPushPolling(busy);
  }, [busy]);

  // leave the Duplicates view once the last duplicate is gone
  useEffect(() => {
    if (view === 'duplicates' && sources.data && duplicates === 0) setView('active');
  }, [view, duplicates, sources.data]);
  // a selection belongs to the Shelf without files list it was made in
  useEffect(() => { setSelected(new Set()); }, [view]);

  // Get via Lidarr: ask Lidarr for each album once, one after another (the owner's Get, as on the wantlist)
  const getViaLidarr = async (targets: CollectionItem[]) => {
    const list = oneEachAlbum(targets.filter(canGetViaLidarrNow)).slice(0, GET_SELECTED_MAX);
    if (list.length === 0) return;
    let failed = 0;
    for (const item of list) {
      try {
        await lidarrGet.mutateAsync(item.releaseGroupId!);
      } catch {
        failed += 1;
      }
    }
    setSelected(new Set());
    if (failed < list.length) setLidarrPolling(true);
    invalidatePhysical();
    const sent = list.length - failed;
    if (failed === 0) showToast({ message: sent === 1 ? `Requested ${titleOf(list[0]!)} in Lidarr` : `Requested ${sent} albums in Lidarr` });
    else showToast({ message: sent ? `Requested ${sent} in Lidarr; ${failed} not sent` : 'Not sent to Lidarr', tone: 'danger' });
  };

  const addRecord = async (anotherCopy = false) => {
    setAddError(null);
    try {
      const res = await addItem.mutateAsync({
        input: form.input,
        folderId: form.folderId,
        ...(form.mediaCondition ? { mediaCondition: form.mediaCondition } : {}),
        ...(form.sleeveCondition ? { sleeveCondition: form.sleeveCondition } : {}),
        ...(form.notes ? { notes: form.notes } : {}),
        ...(form.rating ? { rating: form.rating } : {}),
        ...(anotherCopy ? { anotherCopy: true } : {}),
      });
      setShowAddForm(false);
      setForm(EMPTY_FORM);
      showToast({ message: res.linkedExisting ? 'It was already in your collection: tagave linked that copy' : 'Added to your physical collection' });
    } catch (err) {
      if (isAlreadyOwned(err)) {
        const formats = [...new Set(err.existing.map((e) => e.format).filter(Boolean))].join(' and ');
        if (await confirmDialog({
          title: `You already have this${formats ? ` on ${formats}` : ''}. Add another copy?`,
          message: 'Each copy is its own item in your Discogs collection.',
          confirmLabel: 'Add another copy',
        })) await addRecord(true);
        return;
      }
      setAddError(detailOf(err, 'The record could not be added.'));
    }
  };

  // offline (or the server out of reach): the records stored in the pocket index
  const pocketStatus = usePocketStatus();
  const readerId = usePocketReaderId();
  const pocketLib = pocketLibraryFor(pocketStatus, libraryId, readerId);
  const pocketOwner = pocketOwnerFor(pocketStatus, readerId);
  // With records in it, the server has 2 s (none offline or while the app is
  // down) to answer the list before the pocket does; a later server answer
  // then takes its place on the next render (answerWithPocket).
  const queryClient = useQueryClient();
  const { down } = useAppDown();
  const hasIndex = !!pocketLib && !!pocketOwner && pocketHasRows(pocketStatus) && (pocketStatus.counts?.physical ?? 0) > 0;
  const reachable = pocketStatus.online && !down;
  const pocketAnswer = useQuery({
    queryKey: ['pocket-collection', pocketLib, pocketOwner, view, pageSize, pocketStatus.snapshot, pocketStatus.syncedAt, reachable],
    networkMode: 'offlineFirst',
    queryFn: async ({ queryKey }) => (await answerWithPocket<PocketRow[] | 'network'>(
      async () => {
        // the same requests the page makes (shared while in flight): the libraries, then this list
        const lib = musicLibraryId(await queryClient.fetchQuery(librariesQuery()));
        if (lib && lib === pocketLib) await queryClient.fetchQuery(collectionQuery(lib, { view, limit: pageSize }));
        return 'network';
      },
      async () => {
        // only while the copy is still this owner's (pocketDb checks it with the rows)
        const rows = await (await openPocket()).list(pocketLib!, pocketOwner!, 'physical');
        return rows.length > 0 ? rows : null;
      },
      () => queryClient.setQueryData(queryKey, 'network'),
      { isOnline: () => reachable },
    )).value,
    enabled: hasIndex,
    retry: false,
    gcTime: 0,
  });
  const pocketRecords = Array.isArray(pocketAnswer.data) ? pocketAnswer.data : null;

  if (hasIndex && pocketRecords) {
    return withSheets(
      <PageShell title="Physical collection" alignActionsWithTitle actions={scanAction}>
        {/* while the app is down, the app-wide line says it (AppDownHost) */}
        {!down && <PocketStatusLine status={{ ...pocketStatus, online: false }} />}
        <PocketRecords records={pocketRecords} />
      </PageShell>,
      copyDrawer,
      scanner,
    );
  }

  const copyCount = Math.max(0, counts.total - counts.removed);
  const subtitle = hasCollection ? (
    <span className={styles.meta}>
      {copyCount} {copyCount === 1 ? 'copy' : 'copies'}
      {source?.lastSyncAt && <> · Synced {shortDate(source.lastSyncAt)}</>}
      {localSource && source && <span> · Some kept in tagave</span>}
      {relayedSources.map((s) => <span key={s.id}> · {s.label ?? 'Via a linked app'}</span>)}
    </span>
  ) : undefined;

  if (sources.isLoading) {
    return withSheets(<PageShell title="Physical collection" subtitle={subtitle}><p className={styles.loading}>Loading…</p></PageShell>, copyDrawer, scanner);
  }

  const visibleViews = VIEWS.filter((v) => v.key !== 'duplicates' || duplicates > 0 || view === 'duplicates');
  const current = VIEWS.find((v) => v.key === view)!;

  return withSheets(
    <PageShell
      title="Physical collection"
      subtitle={subtitle}
      alignActionsWithTitle
      // Scan is reading (catalog.read): a listener has it without the care actions around it
      actions={hasCollection && (canCare ? (
        <CollectionActions>
          {source?.status === 'syncing' && <span className={styles.statusChip} role="status">Syncing…</span>}
          {source
            ? <Button variant="secondary" onClick={() => setShowAddForm(!showAddForm)} aria-expanded={showAddForm}>Add a record</Button>
            : <Button ref={addButton} variant="secondary" onClick={() => openDrawer(null)}>Add a record</Button>}
          {scanAction}
          {source && <Button variant="secondary" onClick={() => sync.mutate()} disabled={sync.isPending || source.status === 'syncing'}>Sync now</Button>}
          {source && (
            <Menu label="More collection actions" items={[
              { key: 'remap', label: 'Re-run mapping', disabled: remap.isPending || source.status === 'syncing', onSelect: () => remap.mutate() },
            ]} />
          )}
        </CollectionActions>
      ) : scanAction)}
    >
      {!hasCollection ? (
        <EmptyState
          title="No records yet"
          action={(canCare || canScan || canConnect) ? (
            <div className={styles.emptyActions}>
              {canCare && <Button ref={addButton} onClick={() => openDrawer(null)}>Add a record</Button>}
              {canScan && <ScanButton ref={scanButton} narrow={false} onClick={openScanner} />}
              {canConnect && <LinkButton variant="secondary" to="/settings/$section" params={{ section: 'modules' }} hash="integrations">Connect Discogs</LinkButton>}
            </div>
          ) : undefined}
        />
      ) : (
        <>
          <div>
            <Collapse open={showAddForm}>
              <form className={styles.addForm} onSubmit={(e) => { e.preventDefault(); void addRecord(); }}>
                <h2 className={styles.formTitle}>Add a record</h2>

                <label className={styles.formGroup}>
                  <span>Discogs release URL or ID</span>
                  <input type="text" required placeholder="https://www.discogs.com/release/12345 or 12345" value={form.input}
                    onChange={(e) => setForm({ ...form, input: e.target.value })} className={styles.formInput} />
                </label>
                <div className={styles.formRow}>
                  <label className={styles.formGroup}>
                    <span>Folder</span>
                    <select value={form.folderId} onChange={(e) => setForm({ ...form, folderId: parseInt(e.target.value, 10) })} className={styles.formInput}>
                      {(optionsData.folders.length ? optionsData.folders : [{ id: 1, name: 'Uncategorized' }]).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                  </label>
                  <label className={styles.formGroup}>
                    <span>Media condition</span>
                    <select value={form.mediaCondition} onChange={(e) => setForm({ ...form, mediaCondition: e.target.value })} className={styles.formInput}>
                      <option value="">Not set</option>
                      {optionsData.conditionGrades.map((g) => <option key={g} value={g}>{g}</option>)}
                    </select>
                  </label>
                  <label className={styles.formGroup}>
                    <span>Sleeve condition</span>
                    <select value={form.sleeveCondition} onChange={(e) => setForm({ ...form, sleeveCondition: e.target.value })} className={styles.formInput}>
                      <option value="">Not set</option>
                      {optionsData.conditionGrades.map((g) => <option key={g} value={g}>{g}</option>)}
                    </select>
                  </label>
                </div>
                <label className={styles.formGroup}>
                  <span>Notes</span>
                  <textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={styles.formInput} />
                </label>
                {addError && <p className={styles.formError} role="alert">{addError}</p>}
                <div className={styles.formActions}>
                  <Button type="submit" loading={addItem.isPending} disabled={!form.input.trim()}>Add record</Button>
                  <Button variant="secondary" onClick={() => setShowAddForm(false)}>Cancel</Button>
                  <Button ref={addButton} variant="quiet" onClick={() => { setShowAddForm(false); openDrawer(null); }}>Not on Discogs? Keep it in tagave</Button>
                </div>
              </form>
            </Collapse>

            <div className={styles.viewHead}>
              <Tabs
                label="Collection views"
                value={view}
                onChange={(v) => setView(v as View)}
                panelId="collection-panel"
                items={visibleViews.map((v) => ({ value: v.key, label: v.label, ...(v.count && counts[v.count] ? { count: counts[v.count] } : {}) }))}
              />
            </div>
          </div>

          <div id="collection-panel" role="tabpanel" aria-label={current.label}>
            {view === 'physical_only' && canGetViaLidarr && groups.length > 0 && (
              <GetSelectedBar
                selected={groups.filter((g) => selected.has(g.lead.id)).map((g) => g.lead)}
                gettable={oneEachAlbum(groups.map((g) => g.lead).filter(canGetViaLidarrNow))}
                pending={lidarrGet.isPending}
                onSelectAll={(all) => setSelected(new Set(all ? oneEachAlbum(groups.map((g) => g.lead).filter(canGetViaLidarrNow)).slice(0, GET_SELECTED_MAX).map((i) => i.id) : []))}
                onGet={(list) => void getViaLidarr(list)}
              />
            )}
            {collection.isLoading && <p className={styles.loading}>Loading…</p>}
            {!collection.isLoading && groups.length === 0 && <p className={styles.empty}>{view === 'physical_only' ? 'Every record on the shelf has its album on disk.' : 'Nothing here.'}</p>}
            <ul className={styles.list}>
              {groups.map((group) => (
                <CollectionRow
                  key={group.lead.id} group={group} view={view} libraryId={libraryId}
                  onEdit={canCare ? (item) => openDrawer(item) : undefined}
                  {...(view === 'physical_only' ? {
                    lidarr: {
                      canGet: canGetViaLidarr,
                      selected: selected.has(group.lead.id),
                      selectable: canGetViaLidarr && canGetViaLidarrNow(group.lead) && (selected.has(group.lead.id) || selected.size < GET_SELECTED_MAX),
                      onSelect: (on: boolean) => setSelected((prev) => {
                        const next = new Set(prev);
                        if (on) next.add(group.lead.id); else next.delete(group.lead.id);
                        return next;
                      }),
                      pending: lidarrGet.isPending && lidarrGet.variables === group.lead.releaseGroupId,
                      onGet: () => void getViaLidarr([group.lead]),
                    },
                  } : {})}
                />
              ))}
            </ul>
            {collectionData?.nextCursor && pageSize < PAGE_MAX && (
              <div className={styles.more}>
                <Button size="sm" variant="secondary" loading={collection.isFetching}
                  onClick={() => setPageSize((n) => Math.min(n + PAGE_SIZE, PAGE_MAX))}>Show more</Button>
              </div>
            )}
          </div>

          <p className={styles.footer}>Data provided by <a href="https://www.discogs.com" target="_blank" rel="noopener noreferrer">Discogs</a>. tagave uses the Discogs API but is not affiliated with, sponsored or endorsed by Discogs. Discogs is a trademark of Zink Media, LLC.</p>
        </>
      )}
      <WantlistSection />
    </PageShell>,
    copyDrawer,
    scanner,
  );
}

/**
 * The offline list's page: every record narrowed (and ranked) by the words,
 * then the first `shown` of them, and whether there are more. The search
 * covers the whole index; only the rows rendered are cut.
 */
export function pocketPage(records: PocketRow[], words: string, shown: number): { rows: PocketRow[]; more: boolean } {
  const all = words.trim() ? rankPocketRows(filterPocketRows(records, words), words) : records;
  return { rows: all.slice(0, shown), more: all.length > shown };
}

/**
 * The records in the pocket index with the search box above them: 50 at a
 * time with Show more, as the online list pages; typing searches them all
 * and starts again from the first page.
 */
export function PocketRecords({ records }: { records: PocketRow[] }) {
  const [words, setWords] = useState('');
  const [shown, setShown] = useState(PAGE_SIZE);
  const page = pocketPage(records, words, shown);
  return (
    <>
      <input
        type="search"
        className={`${styles.formInput} ${styles.pocketSearch}`}
        aria-label="Search records"
        placeholder="Title or artist"
        value={words}
        onChange={(e) => { setWords(e.target.value); setShown(PAGE_SIZE); }}
      />
      {page.rows.length === 0 ? <p className={styles.empty}>Nothing here.</p> : <PocketCollectionList rows={page.rows} />}
      {page.more && (
        <div className={styles.more}>
          <Button size="sm" variant="secondary" onClick={() => setShown((n) => n + PAGE_SIZE)}>Show more</Button>
        </div>
      )}
    </>
  );
}

/** The offline list: the records stored in the pocket index, read only. */
export function PocketCollectionList({ rows }: { rows: PocketRow[] }) {
  return (
    <ul className={styles.list} data-pocket-records="">
      {rows.map((row) => {
        const line = pocketRecordLine(row);
        return (
          <li key={row.key} className={`${styles.row} ${styles.pocketRow}`}>
            <div className={styles.itemInfo}>
              <div className={styles.itemTitle}>{row.title ?? 'Untitled record'}</div>
              <div className={styles.details}>
                <span className={styles.itemArtist}>{row.artist ?? 'Unknown artist'}</span>
                {line && <span>{line}</span>}
                {row.hasLocal && <span className={styles.onDisk}><OnDiskIcon /> On disk</span>}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** Shelf without files: select records and Get them through Lidarr, at most 25 at once. */
export function GetSelectedBar({ selected, gettable, pending, onSelectAll, onGet }: {
  selected: CollectionItem[];
  gettable: CollectionItem[];
  pending: boolean;
  onSelectAll: (all: boolean) => void;
  onGet: (items: CollectionItem[]) => void;
}) {
  if (gettable.length === 0) return null;
  const all = selected.length > 0 && selected.length >= Math.min(gettable.length, GET_SELECTED_MAX);
  return (
    <div className={styles.getBar}>
      <label className={styles.selectAll}>
        <input type="checkbox" checked={all} onChange={(e) => onSelectAll(e.target.checked)} />
        <span>{selected.length ? `${selected.length} selected` : `Select${gettable.length > GET_SELECTED_MAX ? ` first ${GET_SELECTED_MAX}` : ' all'}`}</span>
      </label>
      {gettable.length > GET_SELECTED_MAX && <span className={styles.getCap}>Up to {GET_SELECTED_MAX} at once</span>}
      <Button size="sm" variant="secondary" disabled={selected.length === 0} loading={pending && selected.length > 0} onClick={() => onGet(selected)}>
        Get selected
      </Button>
    </div>
  );
}

/** A row's Lidarr part on Shelf without files (the page passes it there only). */
interface RowLidarr {
  canGet: boolean;
  selected: boolean;
  selectable: boolean;
  onSelect: (on: boolean) => void;
  pending: boolean;
  onGet: () => void;
}

/** One row of the list: the copies of one release (stories render it alone). */
export function CollectionRow({ group, view, libraryId, onEdit, lidarr }: {
  group: CopyGroup<CollectionItem>; view: View; libraryId: string | undefined;
  /** opens the copy's details (Record Store Mode) */
  onEdit?: ((item: CollectionItem) => void) | undefined;
  lidarr?: RowLidarr | undefined;
}) {
  const canCare = useCan('library.edit');
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkInput, setLinkInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { lead: item, copies, extras } = group;
  const unmapItem = useUnmapCollectionItem(libraryId);
  const mapItem = useMapCollectionItem(libraryId);
  const linkItem = useLinkCollectionItem(libraryId);
  const commitRemoval = useCommitCollectionRemoval(libraryId);
  const retryPush = useRetryPush(libraryId);
  const keepBoth = useKeepBothCopies(libraryId);
  const isUnmapped = view === 'unmapped';
  const suggestions = useCollectionSuggestions(item.id, isUnmapped);
  const title = titleOf(item);
  const artist = artistOf(item);
  const album = item.localAlbums[0];

  const link = async (body: { localAlbumId?: string; notInLibrary?: boolean }, done: string) => {
    setError(null);
    try {
      await linkItem.mutateAsync({ itemId: item.id, ...body });
      showToast({ message: done });
    } catch (err) {
      setError(detailOf(err, 'That did not work. Try again.'));
    }
  };
  const linkByInput = async () => {
    setError(null);
    try {
      await mapItem.mutateAsync({ itemId: item.id, input: linkInput });
      setLinkOpen(false);
      setLinkInput('');
      showToast({ message: `Linked ${title}` });
    } catch (err) {
      setError(detailOf(err, 'That address could not be linked.'));
    }
  };
  // Gone at once with a few seconds of Undo; only then is it removed (from
  // Discogs too). No confirmation: Undo is the way back.
  const remove = (target: CollectionItem, message: string) => {
    scheduleRemoval(
      target.id,
      (opts) => commitRemoval(target.id, opts),
      (err) => showToast({ message: `Could not remove ${title}: ${detailOf(err, 'the server did not answer')}`, tone: 'danger', durationMs: 10000 }),
    );
    showToast({ message, action: { label: 'Undo', onClick: () => void undoRemoval(target.id) }, durationMs: UNDO_MS });
  };

  const ownBoth = async () => {
    try {
      await keepBoth.mutateAsync(item.id);
      showToast({ message: `Kept both copies of ${title}` });
    } catch (err) {
      showToast({ message: `Could not keep both: ${detailOf(err, 'the server did not answer')}`, tone: 'danger', durationMs: 10000 });
    }
  };

  const relayed = item.source?.relayed === true;
  const discogsLink = item.discogsUrl ? <a className={styles.textLink} href={item.discogsUrl} target="_blank" rel="noopener noreferrer">Discogs ↗</a> : null;
  const openOnDiscogs: MenuItem[] = item.discogsUrl ? [{ key: 'discogs', label: 'Open on Discogs', href: item.discogsUrl }] : [];
  const failed = copies.find((c) => c.pushState === 'failed');

  // one primary action per row
  const local = item.source?.local === true;
  const lidarrStatus = lidarr ? lidarrStatusOf(item.lidarr) : null;
  let primary: React.ReactNode = null;
  if (lidarr?.canGet && canGetViaLidarrNow(item)) primary = <Button size="sm" variant="secondary" loading={lidarr.pending} onClick={lidarr.onGet} aria-label={`Get ${title} via Lidarr`}>Get via Lidarr</Button>;
  else if (!canCare) primary = album ? <LinkButton size="sm" variant="secondary" to="/albums/$albumId" params={{ albumId: album.id }}>Open album</LinkButton> : discogsLink;
  else if (failed && !relayed) primary = <Button size="sm" variant="secondary" loading={retryPush.isPending} onClick={() => retryPush.mutate(failed.id)}>Retry</Button>;
  else if (album) primary = <LinkButton size="sm" variant="secondary" to="/albums/$albumId" params={{ albumId: album.id }}>Open album</LinkButton>;
  else if (isUnmapped) primary = <Button size="sm" variant="secondary" loading={linkItem.isPending && !!linkItem.variables?.notInLibrary} onClick={() => void link({ notInLibrary: true }, `${title} stays unlinked`)}>Not in my library</Button>;
  else primary = discogsLink;

  // the newest copy goes first: an accidental extra, else the last one added
  const extra = extras[extras.length - 1];
  const newest = copies[copies.length - 1]!;
  const removal: MenuItem = extra
    ? { key: 'remove', label: 'Remove duplicate', tone: 'danger', separated: true, onSelect: () => remove(extra, 'Removed the duplicate') }
    : copies.length > 1
      ? { key: 'remove', label: 'Remove one copy', tone: 'danger', separated: true, onSelect: () => remove(newest, 'Removed a copy') }
      : { key: 'remove', label: local ? 'Remove from shelf' : 'Remove from collection', tone: 'danger', separated: true, onSelect: () => remove(item, `Removed ${title}`) };
  // a relayed record is changed in the app it comes from: no removal here
  const menu: MenuItem[] = !canCare ? openOnDiscogs : [
    // one entry per copy when the row holds several: each has its own shelf, purchase and grades
    ...(!onEdit ? [] : copies.length > 1
      ? copies.map((c, i) => ({
          key: `edit:${c.id}`, label: `Edit copy ${i + 1}…`,
          hint: [c.shelfLocation ? `Shelf ${c.shelfLocation}` : null, c.mediaCondition, c.purchaseShop].filter(Boolean).join(' · ') || 'Shelf, purchase and pressing',
          onSelect: () => onEdit(c),
        }))
      : [{ key: 'edit', label: 'Edit details…', hint: local ? 'Shelf, purchase, pressing and the record itself' : 'Shelf, purchase and pressing', onSelect: () => onEdit(item) }]),
    ...(extra && !relayed ? [{ key: 'keep-both', label: 'I own both', hint: 'Not a duplicate: keep every copy', disabled: keepBoth.isPending, onSelect: () => void ownBoth() }] : []),
    ...(isUnmapped ? [{ key: 'by-url', label: 'Link by URL or ID…', hint: 'Paste a MusicBrainz or Discogs address', onSelect: () => setLinkOpen(true) }] : []),
    ...openOnDiscogs,
    ...(item.mappingState !== 'unmapped'
      ? [{ key: 'unlink', label: 'Unlink from album', hint: 'Back to Unmapped', disabled: unmapItem.isPending, onSelect: () => unmapItem.mutate(item.id) }] : []),
    ...(relayed ? [] : [removal]),
  ];

  const facts = [
    item.shelfLocation ? `Shelf ${item.shelfLocation}` : null,
    item.folderName && item.folderName !== 'Uncategorized' ? item.folderName : null,
    item.mediaCondition || item.sleeveCondition ? [grade(item.mediaCondition), grade(item.sleeveCondition)].filter(Boolean).join('/') : null,
    item.rating ? '★'.repeat(item.rating) : null,
  ].filter(Boolean);
  const onDisk = album
    ? `${album.title ?? 'Album'}${item.localAlbums.length > 1 ? ` and ${item.localAlbums.length - 1} more` : ''}`
    : null;

  const list = suggestions.data?.suggestions ?? [];

  return (
    <li className={styles.row} data-collection-row="">
      <div className={styles.rowMain}>
        {lidarr?.canGet && (
          <span className={styles.selectCell}>
            {canGetViaLidarrNow(item) && (
              <input type="checkbox" className={styles.select} aria-label={`Select ${title}`} checked={lidarr.selected}
                disabled={!lidarr.selectable} onChange={(e) => lidarr.onSelect(e.target.checked)} />
            )}
          </span>
        )}
        <CoverArt src={item.thumbUrl} title={title} compact className={styles.thumb} />
        <div className={styles.itemInfo}>
          <div className={styles.itemTitle}>
            <span className={styles.itemArtist}>{artist}</span> – {title}{item.basicInfo?.year ? <span className={styles.itemYear}> ({item.basicInfo.year})</span> : null}
          </div>
          <div className={styles.details}>
            {mediaOf(item.format).map((m) => <Badge key={m} size="sm">{m}</Badge>)}
            {relayed && <span>{item.source!.label}</span>}
            {local && <span>Kept in tagave</span>}
            {onDisk && <span className={styles.onDisk} title={onDisk}><OnDiskIcon /> On disk</span>}
            {!onDisk && item.mappingState !== 'unmapped' && <span>Physical only</span>}
            {copies.length > 1 && <Badge size="sm" tone={extra ? 'warning' : 'neutral'}>{copies.length} copies</Badge>}
            {facts.length > 0 && <span>{facts.join(' · ')}</span>}
            {lidarrStatus && (
              <span className={styles.lidarrStatus} title={item.lidarr?.state === 'not_found' ? 'Lidarr found no release to download' : undefined}>
                <span className={`${styles.statusDot} ${lidarrStatus.tone === 'ok' ? styles.dotOk : lidarrStatus.tone === 'warn' ? styles.dotWarn : styles.dotDew}`} aria-hidden="true" />
                {lidarrStatus.label}
              </span>
            )}
            {copies.some((c) => c.pushState === 'pending') && <span className={styles.status}>adding to Discogs…</span>}
            {failed && <span title={failed.pushError ?? undefined}><Badge size="sm" tone="danger">{failed.pushError?.startsWith('Removing') ? 'Removing from Discogs failed' : 'Adding to Discogs failed'}</Badge></span>}
          </div>

          {isUnmapped && (
            <div className={styles.suggestions}>
              {suggestions.isLoading && <p className={styles.suggestHint}>Looking for this album in your library…</p>}
              {!suggestions.isLoading && list.length === 0 && <p className={styles.suggestHint}>No match in your library</p>}
              {list.map((s, idx) => (
                <div key={s.id} className={styles.suggestion}>
                  <CoverArt src={s.coverUrl} title={s.title ?? ''} compact className={styles.suggestThumb} />
                  <span className={styles.suggestText}>
                    This is <strong>{s.title}</strong>{s.artist ? <> by {s.artist}</> : null}
                    {(s.year || s.trackCount) ? <span className={styles.itemYear}> ({[s.year, s.trackCount ? `${s.trackCount} ${s.trackCount === 1 ? 'track' : 'tracks'}` : null].filter(Boolean).join(', ')})</span> : null}
                    {s.sameDiscogsRelease && <span className={styles.suggestWhy}> · same Discogs release</span>}
                  </span>
                  <Button size="sm" variant={idx === 0 ? 'primary' : 'secondary'} loading={linkItem.isPending && linkItem.variables?.localAlbumId === s.id}
                    disabled={linkItem.isPending} onClick={() => void link({ localAlbumId: s.id }, `Linked to ${s.title}`)}>Link</Button>
                </div>
              ))}
            </div>
          )}

          <Collapse open={linkOpen}>
            <form className={styles.linkForm} onSubmit={(e) => { e.preventDefault(); void linkByInput(); }}>
              <input type="text" aria-label="MusicBrainz or Discogs URL or ID" placeholder="Paste a MusicBrainz or Discogs URL / ID" value={linkInput}
                onChange={(e) => setLinkInput(e.target.value)} className={styles.formInput} />
              <Button size="sm" type="submit" loading={mapItem.isPending} disabled={!linkInput.trim()}>Link</Button>
              <Button size="sm" variant="quiet" onClick={() => { setLinkOpen(false); setLinkInput(''); }}>Cancel</Button>
            </form>
          </Collapse>
          {error && <p className={styles.formError} role="alert">{error}</p>}
        </div>
      </div>
      <div className={styles.rowActions}>
        {primary}
        {menu.length > 0 && <Menu label={`More for ${title}`} items={menu} />}
      </div>
    </li>
  );
}
