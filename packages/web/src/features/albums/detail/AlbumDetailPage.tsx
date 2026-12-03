/**
 * Album page (spec BRW-2), laid out as the album page flow (vault spec
 * "tagave - Album Page Flow"; changes 2026-10-16 evening: the conventions of
 * a music app's album page): the album first (cover, "Rock · 2012", title,
 * artist, "tracks · length · format", a two-line excerpt with More, then
 * the action row Shuffle | Play, raised icons) followed by one TRACKLIST label (it sticks
 * under the docked header) and the tracks. Back and ⋮ are embossed
 * icons that never move; the header docks around them (AlbumFlowHeader,
 * useAlbumFlow). ⋮ opens the album's drawer (a dropdown on a desktop) with
 * every album action, Album info, and the Maintenance switch; Play never
 * docks into the header. Upkeep stays out of
 * sight unless something needs a decision (see albums/albumAttention.ts);
 * Maintenance (maintenance.ts) reveals the state, provider links, every
 * library issue, the Manage menu and per-track marks.
 *
 * Maintenance is the inspector (MaintenanceInspector, owner 2026-11-05):
 * a full-height sidebar beside the album on a desktop (≥ 1024px), one
 * "To fix · 3" row that opens the same groups in a sheet below that. The
 * sections (Tracks, Editions, About, Activity, kept in ?tab) are picked
 * there and show in the main column in place of the tracks; without
 * Maintenance the page is the album and its tracks. A ?tab link to another
 * section turns Maintenance on, as the old "Library health" links
 * (?tab=care, ?issues) do, opening their row in the inspector.
 */
import { Suspense, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { IdentifyRequestView, SidecarBooklet } from '@tagave/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { isNotFound, NotFoundPage } from '../../../app/shell/NotFound';
import { useCan } from '../../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../../lib/hooks/useCurrentLibrary';
import { useLeaveDeleted } from '../../../lib/hooks/useLeaveDeleted';
import { useMediaQuery } from '../../../lib/hooks/useMediaQuery';
import { ALBUM_WIDGETS, type AlbumWidgetId } from '../../../lib/prefs/albumWidgets';
import { useDisplayPrefs } from '../../../lib/prefs/displayPrefs';
import { useMaintenance } from '../../../lib/prefs/maintenance';
import { Button, CloseIcon, PageShell, showToast } from '../../../ui/primitives';
import { PageBackActionContext } from '../../../ui/primitives/PageShell';
import { MaintenanceInspector, type InspectorSelection, type InspectorStateModel, type InspectorTool, type MaintenanceInspectorProps } from '../../care/MaintenanceInspector';
import { MaintenanceTaskStatus } from '../../care/MaintenanceTaskStatus';
import { qualityFlagOf } from '../../care/gapTasks';
import { EMPTY_TICKS, inspectorRows, reconcileTicks } from '../../care/maintenanceInspectorModel';
import { currentTrack, playAlbum, shuffleAlbum, toggle as togglePlayback, usePlayerStore } from '../../player/engine';
import { LikeKey } from '../../player/LikeKey';
import { TrackActions, enqueueWithToast } from '../../player/TrackActions';
import { useLikesOn } from '../../player/useLikes';
import { useAlbumListenLinks } from '../../player/useListenLinks';
import { albumAvailabilityKey, playbackAvailable, useAlbumPlayability, useCapabilities } from '../../player/usePlayer';
import { usePlaylistsOn } from '../../playlists/usePlaylists';
import { ProvenanceLine, provenanceOf } from '../../reviews/ProvenanceLine';
import { useReviews } from '../../reviews/useReviews';
import { attentionItems, issuesTargetRow, requestKeyOf, type AlbumSearch, type AlbumTab, type AttentionItem } from '../albumAttention';
import { STATE_LABEL, dur, totalLength } from '../albumFormat';
import { uniqueGenres } from '../albumPresentation';
import type { EditScopeOption } from '../BulkTagEditor';
import { useDeleteAction, useHiddenDeletions } from '../deleteAction';
import { useEditionSwitch } from '../useEditionSwitch';
import { albumActionContext, albumMenu, type AlbumMenuAction, type AlbumPlayState } from './albumActions';
import { AlbumAttentionBody, ManualMatchForm, ManualMatchPanel, PANEL_MATCH_INPUT, ROW_MATCH_INPUT } from './AlbumAttentionBody';
import { AlbumDetailModals, type AlbumSheetKind } from './AlbumDetailModals';
import { AlbumFacts, showsDiscogsData } from './AlbumFacts';
import { AlbumFiller } from './AlbumFiller';
import { aboutExcerpt, albumLines, caretPath, countryName, formatLine, formatReleased, releaseYear, shortFormat, wantsFiller } from './albumFlow';
import { AlbumFlowHeader } from './AlbumFlowHeader';
import { AlbumFolders } from './AlbumFolders';
import { AlbumHero } from './AlbumHero';
import { AlbumLinerNotes, buildSleeveSlides, hasLinerNotesContent, type SleeveSlide } from './AlbumLinerNotes';
import { AlbumMoreButton, useAlbumDrawer, type AlbumInfoTab, type AlbumSummary } from './AlbumMenu';
import { albumPlayWait, offlineLine, rescanHint } from './albumOffline';
import { AlbumSections, ReviewsSection } from './AlbumSections';
import { AlbumTracks } from './AlbumTracks';
import { AlbumVersionsMenu } from './AlbumVersionsMenu';
import { useInspectorIntegrity } from '../../care/integrity/inspectorIntegrity';
import { BookletViewerModal } from './BookletViewerModal';
import { SleeveGallery } from './SleeveGallery';
import { useAlbumFlow } from './useAlbumFlow';
import { useAlbumCredits, useAlbumSidecars, usePreferAlbum, useResolveLabelId } from './useLivingLiner';
import { errorDetail, readAcked, useAlbumMutations, writeAcked } from './useAlbumMutations';
import styles from './AlbumDetailPage.module.css';

/** The inspector is a sidebar from this width; below it, a row and a sheet. */
export const INSPECTOR_SIDEBAR_QUERY = '(min-width: 1024px)';

export function AlbumDetailPage() {
  const { albumId } = useParams({ strict: false }) as { albumId: string };
  const search = useSearch({ strict: false }) as AlbumSearch;
  const navigate = useNavigate();
  const artistOrigin = useLocation({
    select: (location) => (location.state as { albumArtistOrigin?: { id: string; name: string } }).albumArtistOrigin,
  });
  const { libraryId } = useCurrentLibrary();
  const queryClient = useQueryClient();
  const [maintenance, setMaintenance] = useMaintenance();
  // a listener's album page is the music: no Manage menu, decisions or Maintenance key
  const canCare = useCan('library.edit');
  const canSplit = useCan('system.manage');
  const mayPlay = useCan('player.use');

  const [splitOpen, setSplitOpen] = useState(false);
  // Maintenance, the owner: songs picked to move to another album or delete
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [moveOpen, setMoveOpen] = useState(false);
  /** the songs the Move sheet moves: the picked ones, or every song from Tools › Move songs… */
  const [moveIds, setMoveIds] = useState<string[]>([]);
  // the inspector: a sidebar on a desktop, a row and a sheet below 1024px
  const wide = useMediaQuery(INSPECTOR_SIDEBAR_QUERY);
  const sidebar = maintenance && wide;
  const [fixOpen, setFixOpen] = useState(false);
  const fixOpener = useRef<HTMLElement | null>(null);
  const [fixWanted, setFixWanted] = useState(false);
  if (fixOpen && !fixWanted) setFixWanted(true);
  /** a row a deep link opened, brought into view in the inspector */
  const [reveal, setReveal] = useState<string | null>(null);
  const [ticks, setTicks] = useState(EMPTY_TICKS);

  const [{ shortAlbumArt, shortAlbumWaves, albumWidgets, showAlbumLinerNotes }, setDisplayPrefs] = useDisplayPrefs();
  const player = useCapabilities().data?.player;
  const likesOn = useLikesOn();
  const canPlay = playbackAvailable(player);
  const playerInstalled = !!player?.installed;
  const playability = useAlbumPlayability(albumId, canPlay);
  const playingHere = usePlayerStore((s) => currentTrack(s)?.albumId === albumId);
  const playingLocally = usePlayerStore((s) => s.status === 'playing' && !s.remoteDeviceId && currentTrack(s)?.albumId === albumId);
  const playlistsOn = usePlaylistsOn();
  const del = useDeleteAction(libraryId);
  const hiddenDel = useHiddenDeletions();
  const leaveDeleted = useLeaveDeleted();
  const playStatus = usePlayerStore((s) => s.status);
  const playError = usePlayerStore((s) => s.status === 'error' && currentTrack(s)?.albumId === albumId ? s.message : null);
  const playingTrackId = usePlayerStore((s) => (currentTrack(s)?.albumId === albumId ? currentTrack(s)?.localTrackId ?? null : null));
  const queueLoading = usePlayerStore((s) => s.loadingAlbumId === albumId);

  // the sections switcher is a Maintenance tool: without it, the page is the tracks
  const sections = maintenance;
  const tab: AlbumTab = sections ? search.tab ?? 'tracks' : 'tracks';
  const setTab = (next: AlbumTab) =>
    void navigate({ to: '/albums/$albumId', params: { albumId }, search: next === 'tracks' ? {} : { tab: next }, replace: true, resetScroll: false });

  const [showExcluded, setShowExcluded] = useState(false);
  const [editingTags, setEditingTags] = useState(false);
  const [openRows, setOpenRows] = useState<Set<string>>(new Set());
  const [acked, setAcked] = useState<Set<string>>(readAcked);
  const [dismissedRequest, setDismissedRequest] = useState<string | null>(null);

  useEffect(() => { setPicked(new Set()); setTicks(EMPTY_TICKS); setFixOpen(false); }, [albumId, maintenance]);
  useEffect(() => { if (wide) setFixOpen(false); }, [wide]);

  const togglePick = (id: string) => setPicked((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleRow = (id: string) => setOpenRows((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const m = useAlbumMutations({ libraryId, albumId, tab, maintenance, canSplit });
  const { data: album, isLoading, isError, error: albumError, refetch, dataUpdatedAt } = m.albumQuery;
  const creditsQuery = useAlbumCredits(libraryId, album?.id);
  const sidecarsQuery = useAlbumSidecars(libraryId, album?.id);
  const preferAlbum = usePreferAlbum(libraryId, albumId);
  const integrity = useInspectorIntegrity({
    libraryId, albumId, enabled: maintenance, canEdit: canCare,
    title: album ? album.release?.title ?? album.title ?? 'Untitled' : 'Untitled',
  });
  const primaryLabel = album?.release?.labels?.[0] ?? null;
  const primaryLabelId = useResolveLabelId(libraryId, primaryLabel?.name).data ?? null;
  const [activeBooklet, setActiveBooklet] = useState<SidecarBooklet | null>(null);
  const [sleeveGallery, setSleeveGallery] = useState<{ slides: SleeveSlide[]; index: number } | null>(null);

  // ?issues links (tasks, the attention list, old "Library health" links):
  // Maintenance on, the strip open at the row the link is about.
  const [pendingIssues, setPendingIssues] = useState<true | string | undefined>(search.issues);
  useEffect(() => {
    if (!search.issues) return;
    setMaintenance(true);
    setPendingIssues(search.issues);
    void navigate({ to: '/albums/$albumId', params: { albumId }, search: search.tab ? { tab: search.tab } : {}, replace: true, resetScroll: false });
  }, [search.issues]); // eslint-disable-line react-hooks/exhaustive-deps

  const title = album ? album.release?.title ?? album.title ?? 'Untitled' : null;
  const backAct = useContext(PageBackActionContext);
  const flowRefs = useMemo(() => ({
    root: { current: null as HTMLElement | null },
    hero: { current: null as HTMLElement | null },
    cover: { current: null as HTMLElement | null },
    names: { current: null as HTMLElement | null },
    nameA: { current: null as HTMLElement | null },
    nameB: { current: null as HTMLElement | null },
    tl: { current: null as HTMLElement | null },
    caret: { current: null as SVGPathElement | null },
    tracks: { current: null as HTMLElement | null },
  }), []);
  const footRef = useRef<HTMLDivElement>(null);
  const flow = useAlbumFlow(flowRefs, !!album);

  const drawer = useAlbumDrawer();
  const [sheet, setSheet] = useState<AlbumSheetKind>(null);
  const [infoTab, setInfoTab] = useState<string>('about');
  const [sheetsWanted, setSheetsWanted] = useState(false);
  if (sheet && !sheetsWanted) setSheetsWanted(true);
  const opener = useRef<HTMLElement | null>(null);
  const reviews = useReviews(libraryId, album?.releaseGroupId ?? null);
  const listenLinks = useAlbumListenLinks(libraryId, album?.releaseGroupId ?? null);

  const openSection = (next: AlbumTab) => {
    if (next !== 'tracks' && !maintenance) setMaintenance(true);
    setTab(next);
    setFixOpen(false);
    requestAnimationFrame(() => flow.revealTracklist());
  };
  useEffect(() => {
    if (search.tab && search.tab !== 'tracks' && !maintenance) setMaintenance(true);
  }, [search.tab]); // eslint-disable-line react-hooks/exhaustive-deps
  const sectionShown = useRef(false);
  useEffect(() => {
    if (!album || sectionShown.current) return;
    sectionShown.current = true;
    if (search.tab && search.tab !== 'tracks') requestAnimationFrame(() => flow.revealTracklist());
  }, [album]); // eslint-disable-line react-hooks/exhaustive-deps

  const playFailedHere = usePlayerStore((s) => s.status === 'error' && s.queue?.context?.kind === 'album' && s.queue.context.id === albumId);
  useEffect(() => {
    if (playFailedHere) void queryClient.invalidateQueries({ queryKey: albumAvailabilityKey(albumId) });
  }, [playFailedHere, albumId, queryClient]);

  const pending = album?.pendingIdentify ?? null;
  const request: IdentifyRequestView | null = album?.identifyRequest !== undefined
    ? album.identifyRequest ?? null
    : pending
      ? {
          status: pending.state === 'active' ? 'running' : pending.state === 'retry' ? 'retrying' : 'queued',
          jobId: pending.id, kind: pending.kind, pinned: pending.pinned, createdAt: pending.createdAt,
          startedAt: pending.startedAt, jobsAhead: pending.jobsAhead, outcome: null,
        }
      : null;
  const requestLive = !!request && request.status !== 'done';
  const switchEdition = useEditionSwitch(libraryId, albumId, {
    live: requestLive,
    kind: request?.kind ?? null,
    pinned: request?.pinned ?? null,
  });

  const allItems = useMemo(() => (album ? attentionItems({
    state: album.state,
    merged: album.merged,
    mixed: album.mixed,
    mergeCandidates: album.mergeCandidates,
    candidates: album.candidates,
    gaps: album.gaps,
    missingTracks: album.missingTracks,
    duplicates: album.duplicates,
    tracks: album.tracks,
    hasRelease: !!album.release,
    match: album.match,
  }, { request, dismissedRequestKey: dismissedRequest, ackedTaskIds: acked, canSplit }) : []), [album, request, dismissedRequest, acked, canSplit]);
  const items = !canCare ? [] : maintenance ? allItems : allItems.filter((i) => i.interrupts);

  useEffect(() => {
    if (!pendingIssues || !album) return;
    const target = issuesTargetRow(allItems, pendingIssues);
    if (target) {
      setOpenRows((cur) => new Set(cur).add(target.id));
      setReveal(target.id);
      if (!globalThis.matchMedia?.(INSPECTOR_SIDEBAR_QUERY).matches) setFixOpen(true);
    }
    setPendingIssues(undefined);
  }, [pendingIssues, album, allItems]);

  useEffect(() => {
    setTicks((t) => reconcileTicks(t, maintenance && canCare ? allItems : [], dataUpdatedAt));
  }, [allItems, dataUpdatedAt, maintenance, canCare]);

  if (isError && isNotFound(albumError)) return <NotFoundPage title="Album not found" to="/albums" label="Back to albums" />;
  if (isError) return <PageShell back title="Couldn’t load this album" barTitle={null}><div className={styles.container} role="alert"><p>Try again, or return to your library.</p><Button onClick={() => void refetch()}>Try again</Button><Link to="/albums">Back to albums</Link></div></PageShell>;
  if (isLoading || !album) return <PageShell back title={<span className={styles.muted}>Loading album…</span>} barTitle={null}>{null}</PageShell>;

  const openGaps = album.gaps.filter((g) => g.state === 'open');
  const excludedCount = album.candidates.filter((c) => c.excluded).length;
  const openFlags: Record<string, unknown> = {};
  for (const g of openGaps) {
    const f = g.kind === 'quality' ? qualityFlagOf(g) : null;
    if (f) openFlags[f.key] = f.value;
  }
  const gapById = new Map(album.gaps.map((g) => [g.id, g]));
  const genreLabels = uniqueGenres(album.genres?.effective, album.genres?.styles, album.release?.genres, album.release?.styles);
  const firstArtistId = album.artists?.find((a) => a.id)?.id;
  const deletedFallback = firstArtistId ? `/artists/${firstArtistId}` : '/albums';
  const releaseCredit = Array.isArray(album.release?.artistCredit) ? album.release.artistCredit.join(', ') : album.release?.artistCredit;
  const sameCredit = !!album.artistCredit && album.artistCredit.toLowerCase() === releaseCredit?.toLowerCase();
  const origin = artistOrigin && artistOrigin.name.toLowerCase() === album.artistCredit?.toLowerCase() ? artistOrigin : null;
  const originMatches = !!origin && (sameCredit || !releaseCredit);
  const dockArtistId = album.artists?.length === 1 ? firstArtistId : !album.artists?.length && originMatches ? origin?.id : null;
  const albumArtist = album.artists?.length
    ? album.artists.map((a) => a.name).join(', ')
    : originMatches ? origin.name : sameCredit ? album.artistCredit : releaseCredit ?? album.artistCredit;
  const trackCountText = album.trackCount == null ? null : album.isCueImage
    ? `${album.trackCount} audio ${album.trackCount === 1 ? 'file' : 'files'} (CUE image)`
    : `${album.trackCount} ${album.trackCount === 1 ? 'track' : 'tracks'}`;
  const ownsPhysical = (album.discogsCollectionItems?.length ?? 0) > 0;
  const physicalFormats = [...new Set((album.discogsCollectionItems ?? []).map((i) => i.format).filter(Boolean))].join(' and ');
  const physicalPending = (album.discogsCollectionItems ?? []).some((i) => i.pushState === 'pending');
  const canOwnPhysical = !!(album.release?.discogsReleaseId || album.releaseGroupId);

  const parentOf = (d: string) => (d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '');
  const editScopes: EditScopeOption[] = [
    { key: 'album', label: `This album (${album.trackCount ?? 0} track${album.trackCount === 1 ? '' : 's'})`, scope: { type: 'albumIds', albumIds: [album.id] } },
    ...(album.dirPaths?.length === 1 && album.dirPaths[0]
      ? [{ key: 'folder', label: `Every file in ${album.dirPaths[0]} (whichever album it is in)`, scope: { type: 'folder' as const, dirPath: album.dirPaths[0] } }]
      : []),
    ...(album.dirPaths?.length === 1 && parentOf(album.dirPaths[0] ?? '')
      ? [{ key: 'parent', label: `Every file in ${parentOf(album.dirPaths[0]!)} and its subfolders`, scope: { type: 'folder' as const, dirPath: parentOf(album.dirPaths[0]!) } }]
      : []),
  ];

  const matchRowOpen = items.some((i) => (i.kind === 'review' || i.kind === 'unmatched') && openRows.has(i.id));
  const openManual = () => {
    if (matchRowOpen) {
      requestAnimationFrame(() => document.getElementById(ROW_MATCH_INPUT)?.focus());
      return;
    }
    m.setManualOpen(true);
    if (!sidebar) setFixOpen(true);
    const focus = (tries: number) => {
      const el = document.getElementById(PANEL_MATCH_INPUT);
      if (el) el.focus({ preventScroll: !sidebar });
      else if (tries > 0) setTimeout(() => focus(tries - 1), 60);
    };
    requestAnimationFrame(() => focus(8));
  };

  const openTag = () => {
    if (fixOpen) opener.current = fixOpener.current;
    else if (!drawer || sheet !== 'actions') opener.current = document.activeElement as HTMLElement | null;
    setFixOpen(false);
    setSheet('tag');
  };

  const onAction = (item: AttentionItem) => {
    const a = item.action;
    if (!a) return;
    switch (a.do) {
      case 'merge': void m.onMerge(); break;
      case 'unmerge': void m.onUnmerge(); break;
      case 'cancel-request': m.cancelRequest.mutate(); break;
      case 'dismiss-request': setDismissedRequest(requestKeyOf(request)); break;
      case 'ack-tasks': {
        const next = new Set(acked);
        for (const id of item.gapIds ?? []) next.add(id);
        writeAcked(next);
        setAcked(next);
        break;
      }
      case 'editions': openSection('editions'); break;
      case 'split-image': setFixOpen(false); setSplitOpen(true); break;
      case 'art': m.fetchArt.mutate(); break;
      case 'tags': openTag(); break;
      case 'split': if (item.id) setOpenRows((cur) => new Set(cur).add(item.id)); break;
      case 'expand': toggleRow(item.id); break;
    }
  };

  const busy = (item: AttentionItem) =>
    (item.action?.do === 'merge' && m.merge.isPending)
    || (item.action?.do === 'unmerge' && m.unmerge.isPending)
    || (item.action?.do === 'cancel-request' && m.cancelRequest.isPending)
    || (item.action?.do === 'art' && m.fetchArt.isPending);

  const manualMatchForm = (inputId: string) => (
    <ManualMatchForm
      inputId={inputId}
      value={m.mbidInput}
      onChange={m.setMbidInput}
      onSubmit={() => m.matchMbid.mutate()}
      onClose={() => m.setManualOpen(false)}
      requestLive={requestLive}
      isPending={m.matchMbid.isPending}
      error={m.matchMbid.isError ? (errorDetail(m.matchMbid) ?? 'Failed') : null}
    />
  );

  const duplicates = album.duplicates.filter((d) => !hiddenDel.album(d.id));
  const rowBody = (item: AttentionItem): ReactNode => (
    <AlbumAttentionBody
      item={item}
      album={album}
      request={request}
      requestLive={requestLive}
      gapById={gapById}
      openFlags={openFlags}
      duplicates={duplicates}
      maintenance={maintenance}
      canSplit={canSplit}
      showExcluded={showExcluded}
      onToggleExcluded={() => setShowExcluded((s) => !s)}
      onAcceptCandidate={(id) => m.acceptCandidate.mutate(id)}
      onExcludeCandidate={(id) => m.excludeCandidate.mutate(id)}
      candidateBusy={m.acceptCandidate.isPending || m.excludeCandidate.isPending}
      onCancelRequest={() => m.cancelRequest.mutate()}
      cancellingRequest={m.cancelRequest.isPending}
      cancelRequestError={m.cancelRequest.isError ? (errorDetail(m.cancelRequest) ?? 'Cancel failed') : null}
      onDismissRequest={setDismissedRequest}
      onSwitchEdition={(mbid) => switchEdition.switchTo(mbid)}
      switchingMbid={switchEdition.isPending ? switchEdition.busyMbid : null}
      switchError={switchEdition.error}
      onEditTags={() => setEditingTags(true)}
      onOpenSection={openSection}
      onOpenTag={openTag}
      onReidentify={() => m.reidentify.mutate()}
      reidentifyPending={m.reidentify.isPending}
      onFetchArt={() => m.fetchArt.mutate()}
      fetchArtPending={m.fetchArt.isPending}
      onRefresh={() => m.refresh()}
      embedReady={!m.embed.view.data?.task || m.embed.view.data.task.state === 'done'}
      embedPending={m.embed.start.isPending}
      embedError={m.embed.start.isError ? (errorDetail(m.embed.start) ?? 'Couldn’t queue cover embedding.') : null}
      onEmbedCover={() => m.embed.start.mutate()}
      onSplitFormat={(keep) => void m.folder.split(keep)}
      folderBusy={m.folder.busy}
      deleteAction={del}
      manualMatchForm={manualMatchForm(ROW_MATCH_INPUT)}
    />
  );

  // ---- Maintenance tools (in ⋮ while Maintenance is on) ----
  const upgradeTask = m.upgrade.view.data?.task;
  const tool = (a: Omit<AlbumMenuAction, 'icon'>): AlbumMenuAction => ({ ...a, icon: 'tool' });
  const tools: AlbumMenuAction[] = [
    tool({ key: 'reidentify', label: m.reidentify.isPending ? 'Queuing…' : 'Re-identify', hint: requestLive ? 'A request is already queued' : 'Look this album up again', disabled: requestLive || m.reidentify.isPending, onSelect: () => m.reidentify.mutate() }),
    tool({ key: 'manual', label: 'Match to a release…', hint: 'Paste a MusicBrainz or Discogs link', disabled: requestLive, onSelect: openManual }),
    ...(album.state !== 'matched' ? [tool({ key: 'fp', label: 'Fingerprint', hint: 'Identify by sound (AcoustID)', disabled: m.fingerprint.isPending, onSelect: () => m.fingerprint.mutate(albumId, { onSuccess: () => { m.setNote('Fingerprinting queued.'); m.refresh(3000); } }) })] : []),
    tool({ key: 'art', label: album.coverUrl ? 'Refetch cover art' : 'Fetch cover art', disabled: m.fetchArt.isPending, onSelect: () => m.fetchArt.mutate() }),
    tool({ key: 'values', label: 'Set album values…', hint: 'Artist, title, year, genre for every track', onSelect: () => setEditingTags(true) }),
    ...(album.match ? [tool({ key: 'any', label: album.match.releaseGroupOnly ? 'Pin one edition again' : 'Accept any edition', hint: 'Keep the release group without one edition', onSelect: () => (album.match?.releaseGroupOnly ? m.clearAnyEdition.mutate(albumId) : m.matchAnyEdition.mutate(albumId)) })] : []),
    tool({ key: 'rescan', label: 'Rescan folder', hint: rescanHint(album.filesOffline), separated: true, disabled: !m.folder.canRescan || m.folder.busy, onSelect: () => void m.folder.rescan() }),
    ...(m.folder.canSplit ? [
      tool({ key: 'split-lossy', label: 'Split off lossy copies', hint: 'Lossless stays here', disabled: m.folder.busy, onSelect: () => void m.folder.split('lossless') }),
      tool({ key: 'split-lossless', label: 'Split off lossless copies', hint: 'Lossy stays here', disabled: m.folder.busy, onSelect: () => void m.folder.split('lossy') }),
    ] : []),
    ...(m.folder.canMergeBack ? [tool({ key: 'merge-back', label: 'Merge back', hint: 'Return these files to the album they came from', disabled: m.folder.busy, onSelect: () => void m.folder.mergeBack() })] : []),
    ...(ownsPhysical && canOwnPhysical ? [tool({ key: 'own-more', label: 'Add another physical copy', hint: 'Only if you own two', disabled: m.addPhysical.isPending, onSelect: () => void m.ownPhysical(true) })] : []),
    ...(album.state !== 'as_is' ? [tool({ key: 'asis', label: 'Keep as-is', hint: 'Keep your tags; stop identifying', separated: true, disabled: m.keepAsIs.isPending, onSelect: () => m.keepAsIs.mutate() })] : []),
    ...(album.state !== 'ignored' ? [tool({ key: 'ignore', label: 'Ignore', hint: 'Leave out of the queue and gap counts', separated: album.state === 'as_is', disabled: m.ignore.isPending, onSelect: () => m.ignore.mutate() })] : []),
  ];

  const artState = album.artFetch?.state;
  const coverTask = album.artFetch?.task;
  const artLive = artState === 'queued' || artState === 'running';
  const retryCover = coverTask?.actions.includes('retry') ? (
    <Button variant="quiet" size="sm" disabled={m.coverAction.isPending} onClick={() => m.coverAction.mutate({ id: coverTask.id, action: 'retry' })}>Retry</Button>
  ) : null;
  const artNote: { text: string; live: boolean; action?: ReactNode } | null =
    (m.artAsked || maintenance) && artState === 'unavailable' ? { text: 'Cover art is waiting for the file worker.', live: false }
      : artLive && (m.artAsked || maintenance) ? { text: artState === 'running' ? 'Looking for cover art…' : 'Cover art lookup queued…', live: true }
        : (m.artAsked || (maintenance && !!coverTask)) && !album.coverUrl && artState === 'done'
          ? { text: 'No cover art found.', live: false }
          : (m.artAsked || maintenance) && (artState === 'failed' || artState === 'interrupted')
            ? { text: m.coverAction.isError ? 'Couldn’t retry the cover art lookup.' : artState === 'interrupted' ? 'The cover art lookup stopped.' : 'The cover art lookup failed.', live: false, action: retryCover }
            : null;
  const plainNote = m.note ?? m.folder.note ?? (m.fingerprint.isError ? errorDetail(m.fingerprint) : null)
    ?? (m.reidentify.isError ? errorDetail(m.reidentify) : null) ?? (m.fetchArt.isError ? errorDetail(m.fetchArt) : null);
  const statusNote: { text: string; live: boolean } | null = artNote ?? (plainNote ? { text: plainNote, live: false } : null);
  const dismissNote = () => { m.setNote(null); m.setArtAsked(false); };

  const creditsData = creditsQuery.data;
  const sidecarsData = sidecarsQuery.data;
  const hasLinerNotes = hasLinerNotesContent(creditsData, sidecarsData);
  const primaryLabelCatno = primaryLabel?.catalogNumber ?? primaryLabel?.catno ?? null;

  const renderLabelNode = (labelObj: { name: string; catno?: string; catalogNumber?: string | null }, resolvedId: string | null) => {
    const catno = labelObj.catalogNumber ?? labelObj.catno;
    const link = resolvedId ? (
      <Link to="/labels/$labelId" params={{ labelId: resolvedId }} className={styles.labelLink}>
        {labelObj.name}
      </Link>
    ) : (
      <Link to="/albums" search={{ label: [labelObj.name] } as never} className={styles.labelLink}>
        {labelObj.name}
      </Link>
    );
    return (
      <>
        {link}
        {catno && <> · <span className={styles.catno}>{catno}</span></>}
      </>
    );
  };

  const facts: Array<[string, ReactNode]> = [
    ['Released', formatReleased(album.release?.date, album.year)],
    ['Label', album.release?.labels?.length ? (
      <>
        {album.release.labels.map((l, idx) => (
          <span key={`${l.name}:${idx}`}>
            {idx > 0 && ', '}
            {renderLabelNode(l, idx === 0 ? primaryLabelId : null)}
          </span>
        ))}
      </>
    ) : null],
    ...(creditsData?.highlights ?? []).map<[string, ReactNode]>((h) => [
      h.label,
      h.artistId ? (
        <Link to="/artists/$artistId" params={{ artistId: h.artistId }} search={{ tab: 'credits' } as never} className={styles.labelLink}>
          {h.name}
        </Link>
      ) : h.name,
    ]),
    ['Country', countryName(album.release?.country)],
    ['Tracks', [trackCountText, album.discCount && album.discCount > 1 ? `${album.discCount} discs` : null, dur(album.totalDurationMs)].filter(Boolean).join(' · ')],
    ['Format', formatLine(album.tracks, album.formats) || album.formats?.join(', ') || null],
    ['Genres & styles', genreLabels.join(', ') || null],
    ['Physical copy', ownsPhysical ? album.discogsCollectionItems!.map((i) => [i.format, i.folder, i.mediaCondition && `media ${i.mediaCondition}`, i.sleeveCondition && `sleeve ${i.sleeveCondition}`, i.pushState === 'pending' ? 'adding to Discogs…' : i.pushState === 'failed' ? `failed: ${i.pushError}` : null].filter(Boolean).join(' · ')).join('; ') : null],
    ['Local folder', album.dirPaths?.length ? <AlbumFolders folders={album.folders ?? album.dirPaths.map((path) => ({ path, scanRootId: null, link: null }))} /> : null],
    ...(maintenance ? [
      ['Identification', album.match
        ? provenanceOf(album.match)
          ? <ProvenanceLine match={album.match} />
          : `${album.match.decidedBy === 'system' ? 'Automatic match' : 'Matched by you'}${album.match.decidedAt ? ` on ${new Date(album.match.decidedAt).toLocaleDateString()}` : ''}`
        : 'No release matched'] as [string, ReactNode],
      ['Artwork source', album.coverOrigin ?? null] as [string, ReactNode],
    ] : []),
    ['CUE sheet', album.isCueImage ? album.cueRelPath || 'CUE image album' : null],
  ];

  const lines = albumLines({
    date: album.release?.date,
    year: album.year,
    genres: genreLabels,
    totalDurationMs: album.totalDurationMs,
    trackCount: album.trackCount,
    discCount: album.discCount,
    isCueImage: album.isCueImage,
    formats: album.formats,
    tracks: album.tracks,
  });
  const artistLine = albumArtist ?? 'Unknown artist';
  const albumRef = { albumId, title: title ?? 'Untitled', artist: artistLine, coverUrl: album.coverUrl };
  const excerpt = aboutExcerpt(reviews.data?.external ?? []);
  const { note: playNote, disabled: playDisabled } = albumPlayWait({
    playerInstalled, canPlay, availability: playability.availability, scan: playability.scan, filesOffline: album.filesOffline,
  });
  const offline = offlineLine(album);
  const playState: AlbumPlayState | null = !playerInstalled || !mayPlay ? null : {
    mode: playingHere && (playStatus === 'playing' || playStatus === 'buffering' || playStatus === 'loading') ? 'pause'
      : playingHere && playStatus === 'paused' ? 'resume' : 'play',
    loading: queueLoading,
    disabled: playDisabled,
    note: playError ?? playNote,
    onPlay: () => void playAlbum(albumRef),
    onToggle: togglePlayback,
    onShuffle: () => void shuffleAlbum(albumRef),
  };
  const actionContext = albumActionContext({ canPlay: mayPlay, playerInstalled });

  const openInfo = (tabName: string) => { setInfoTab(tabName); setSheet('info'); };
  const menuModel = albumMenu({
    canCare,
    maintenance,
    shuffle: playState && !playState.disabled && playState.onShuffle ? playState.onShuffle : null,
    artists: (album.artists?.length ? album.artists : originMatches ? [origin] : [])
      .map((a) => ({ id: a.id, name: a.name, go: () => void navigate({ to: '/artists/$artistId', params: { artistId: a.id } }) })),
    ownPhysical: !ownsPhysical && canOwnPhysical ? { pending: m.addPhysical.isPending, onSelect: () => void m.ownPhysical() } : null,
    onInfo: () => { if (!drawer) opener.current = document.activeElement as HTMLElement | null; openInfo('about'); },
    tools,
    upgrade: m.upgrade.view.data?.eligible
      ? tool({ key: 'flac-upgrade', label: 'Upgrade to FLAC', disabled: m.upgrade.request.isPending, onSelect: () => void m.startUpgrade() })
      : null,
    artwork: wantsFiller(album.tracks.length) ? {
      key: 'album-waves', icon: 'disc',
      label: shortAlbumArt && shortAlbumWaves ? 'Use still artwork' : 'Animate album artwork',
      onSelect: () => setDisplayPrefs({ shortAlbumArt: true, shortAlbumWaves: !shortAlbumArt || !shortAlbumWaves }),
    } : null,
    customize: () => void navigate({ to: '/settings/$section', params: { section: 'appearance' }, hash: 'album-widgets' }),
    onToggleMaintenance: () => setMaintenance(!maintenance),
    listen: listenLinks.data?.available ? listenLinks.data.links : [],
    queue: playState && !playState.disabled ? {
      next: () => void enqueueWithToast({ albumId }, 'next'),
      end: () => void enqueueWithToast({ albumId }, 'end'),
    } : null,
    tag: canCare && libraryId ? openTag : null,
    addToPlaylist: playlistsOn ? () => { if (!drawer) opener.current = document.activeElement as HTMLElement | null; setSheet('playlist'); } : null,
    remove: del ? { label: del.label, onSelect: () => { del.album(albumId, title ?? 'Untitled'); leaveDeleted(deletedFallback); } } : null,
  });
  const openActions = (button: HTMLElement) => { opener.current = button; setSheet('actions'); };
  const moreButton = <AlbumMoreButton place="header" model={menuModel} drawer={drawer} open={sheet === 'actions'} onOpen={openActions} />;
  const sheetSummary: AlbumSummary = {
    coverUrl: album.coverUrl,
    title: title ?? 'Untitled',
    artist: artistLine,
    kicker: lines.kicker,
    format: shortFormat(album.tracks, album.formats),
  };
  const aboutFacts = facts.filter(([k, v]) => v !== null && v !== '' && v !== undefined && (canCare || (k !== 'Local folder' && k !== 'CUE sheet' && k !== 'Physical copy')));
  const showOwnChip = ownsPhysical && canCare;
  const usesDiscogs = showsDiscogsData(album.release);
  const infoTabs: AlbumInfoTab[] = [
    {
      value: 'about',
      label: 'About',
      content: <AlbumFacts facts={aboutFacts} source={{ discogs: usesDiscogs, mbid: album.release?.mbid }} />,
    },
    ...(hasLinerNotes ? [{
      value: 'liner',
      label: 'Liner notes',
      content: (
        <AlbumLinerNotes
          credits={creditsData}
          sidecars={sidecarsData}
          coverUrl={album.coverUrl}
          albumTitle={title ?? 'Untitled'}
          totalTracks={album.trackCount}
          onOpenBooklet={(b) => { setSheet(null); setActiveBooklet(b); }}
          onOpenSleeve={(slides, idx) => { setSheet(null); setSleeveGallery({ slides, index: idx }); }}
          embedded
        />
      ),
    }] : []),
    ...(album.releaseGroupId ? [{
      value: 'reviews',
      label: 'Reviews',
      content: (
        <Suspense fallback={null}>
          <ReviewsSection libraryId={libraryId} releaseGroupId={album.releaseGroupId} editions={m.editions?.editions} />
        </Suspense>
      ),
    }] : []),
  ];

  const showTwoColLiner = showAlbumLinerNotes && hasLinerNotes && tab === 'tracks';
  const showFiller = shortAlbumArt && wantsFiller(album.tracks.length) && !showTwoColLiner;
  const tracksPanel = tab === 'tracks';
  const trackCount = album.trackCount == null ? null : album.isCueImage
    ? `${album.trackCount} audio ${album.trackCount === 1 ? 'file' : 'files'}`
    : `${album.trackCount} ${album.trackCount === 1 ? 'track' : 'tracks'}`;
  const headerValues: Record<Exclude<AlbumWidgetId, 'ownership'>, (string | null | undefined)[]> = {
    genre: [genreLabels[0]],
    year: [releaseYear(album.release?.date, album.year)],
    tracks: [trackCount, (album.discCount ?? 1) > 1 ? `${album.discCount} discs` : null],
    duration: [totalLength(album.totalDurationMs)],
    format: [shortFormat(album.tracks, album.formats)],
  };
  const headerLine = (placement: 'above' | 'below') => ALBUM_WIDGETS
    .flatMap(({ id }) => (id !== 'ownership' && albumWidgets[id] === placement ? headerValues[id] : []))
    .filter((v): v is string => !!v);
  const kickerParts = headerLine('above');
  const heroFactNodes: ReactNode[] = [
    ...headerLine('below'),
    ...(primaryLabel ? [renderLabelNode({ name: primaryLabel.name, catalogNumber: primaryLabelCatno }, primaryLabelId)] : []),
  ];
  const versionsControl = album.versions && album.versions.totalCount >= 2 ? (
    <AlbumVersionsMenu
      versions={album.versions}
      canEdit={canCare}
      preferringId={preferAlbum.isPending ? (preferAlbum.variables ?? null) : null}
      onPrefer={(targetId) => {
        preferAlbum.mutate(targetId, {
          onSuccess: () => showToast({ message: 'Preferred edition updated.' }),
          onError: (err) => showToast({ message: (err as { detail?: string })?.detail ?? 'Could not update preferred edition.', tone: 'danger' }),
        });
      }}
    />
  ) : null;

  const firstBooklet = sidecarsData?.booklets?.[0] ?? null;
  const sleeveSlides = buildSleeveSlides(sidecarsData?.scans ?? [], album.coverUrl);
  const mediaPills = (firstBooklet || (!showAlbumLinerNotes && sleeveSlides.length > 0)) ? (
    <>
      {firstBooklet && (
        <button
          type="button"
          className={styles.bookletPill}
          onClick={() => setActiveBooklet(firstBooklet)}
        >
          Booklet (PDF)
        </button>
      )}
      {!showAlbumLinerNotes && sleeveSlides.length > 0 && (
        <button
          type="button"
          className={styles.bookletPill}
          onClick={() => setSleeveGallery({ slides: sleeveSlides, index: 0 })}
        >
          Scans · {sleeveSlides.length}
        </button>
      )}
    </>
  ) : null;
  const ownChip = showOwnChip && albumWidgets.ownership !== 'hidden' ? (
    <Link to="/collection" title="In your physical collection" className={styles.ownChip}>
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="10" cy="10" r="7" /><circle cx="10" cy="10" r="2" /></svg>
      {`Your ${physicalFormats || 'copy'}`}{physicalPending ? ' (adding to Discogs…)' : ''}
    </Link>
  ) : null;

  const visibleTracks = album.tracks.filter((t) => !hiddenDel.track(t.id));
  const pickedIds = visibleTracks.filter((t) => picked.has(t.id)).map((t) => t.id);
  const allPicked = visibleTracks.length > 0 && pickedIds.length === visibleTracks.length;
  const pickedTitle = pickedIds.length === 1 ? visibleTracks.find((t) => t.id === pickedIds[0])?.title ?? 'Untitled' : `${pickedIds.length} songs`;
  const deletePicked = () => {
    if (!del || pickedIds.length === 0) return;
    if (allPicked) { del.album(albumId, title ?? 'Untitled'); leaveDeleted(deletedFallback); return; }
    del.tracks(pickedIds, pickedTitle);
    setPicked(new Set());
  };
  const moveSongs = (ids: string[]) => {
    if (ids.length === 0) return;
    setMoveIds(ids);
    setFixOpen(false);
    setMoveOpen(true);
  };
  const selection: InspectorSelection | null = maintenance && canSplit && visibleTracks.length > 0 ? {
    count: pickedIds.length,
    all: allPicked,
    onAll: () => setPicked(new Set(visibleTracks.map((t) => t.id))),
    onMove: () => moveSongs(pickedIds),
    deleteLabel: del?.label ?? null,
    onDelete: () => { setFixOpen(false); deletePicked(); },
    onClear: () => setPicked(new Set()),
  } : null;

  // ---- the inspector (Maintenance): the same groups in the sidebar and the phone's sheet ----
  const inspectorState: InspectorStateModel = {
    state: album.state,
    label: STATE_LABEL[album.state] ?? album.state,
    onClearAnyEdition: album.match?.releaseGroupOnly ? () => m.clearAnyEdition.mutate(albumId) : null,
    discogsOnly: album.release?.sourceOfTruth === 'discogs' && !album.release?.mbid,
    links: [
      ...(album.release?.mbid ? [{ label: 'MusicBrainz', href: `https://musicbrainz.org/release/${album.release.mbid}` }] : []),
      ...(album.release?.discogsReleaseId ? [{ label: 'Discogs', href: `https://www.discogs.com/release/${album.release.discogsReleaseId}` }] : []),
      ...(album.release?.discogsMasterId ? [{ label: 'Master', href: `https://www.discogs.com/master/${album.release.discogsMasterId}` }] : []),
    ],
  };
  const inspectorTools: InspectorTool[] = [
    ...(m.upgrade.view.data?.eligible ? [{ key: 'flac-upgrade', label: 'Upgrade to FLAC', disabled: m.upgrade.request.isPending, onSelect: () => void m.startUpgrade() }] : []),
    ...(canCare && libraryId ? [{ key: 'tag', label: 'Tag…', onSelect: openTag }] : []),
    ...(canSplit && visibleTracks.length > 0 ? [{ key: 'move', label: 'Move songs…', onSelect: () => moveSongs(pickedIds.length > 0 ? pickedIds : visibleTracks.map((t) => t.id)) }] : []),
    { key: 'manual', label: 'Match to a release', disabled: requestLive, onSelect: openManual },
    ...(m.folder.canRescan ? [{ key: 'rescan', label: 'Rescan folder', disabled: m.folder.busy, onSelect: () => void m.folder.rescan() }] : []),
    ...(m.folder.canSplit ? [{ key: 'split', label: 'Split by format', disabled: m.folder.busy, onSelect: () => { setFixOpen(false); void m.folder.split('lossless'); } }] : []),
    ...(m.folder.canMergeBack ? [{ key: 'merge-back', label: 'Merge back', disabled: m.folder.busy, onSelect: () => { setFixOpen(false); void m.folder.mergeBack(); } }] : []),
  ];
  const fix = inspectorRows(items, ticks);
  const inspectorAction = (item: AttentionItem) => {
    const d = item.action?.do;
    if (d === 'tags' || d === 'split-image' || d === 'editions') setFixOpen(false);
    onAction(item);
  };
  const inspectorProps: Omit<MaintenanceInspectorProps, 'variant'> = {
    state: inspectorState,
    rows: fix.rows,
    meter: fix.meter,
    openRows,
    onToggle: toggleRow,
    onAction: inspectorAction,
    body: rowBody,
    busy,
    note: statusNote ? { ...statusNote, onDismiss: dismissNote } : null,
    manual: m.manualOpen && !matchRowOpen ? (
      <ManualMatchPanel variant="inspector" onClose={() => m.setManualOpen(false)} form={manualMatchForm(PANEL_MATCH_INPUT)} />
    ) : null,
    selection,
    tools: inspectorTools,
    upgrade: upgradeTask && libraryId ? <MaintenanceTaskStatus task={upgradeTask} libraryId={libraryId} /> : null,
    embedCover: m.embed.view.data?.task && libraryId ? <MaintenanceTaskStatus task={m.embed.view.data.task} libraryId={libraryId} /> : null,
    integrity,
    sections: { value: tab, onChange: (next) => openSection(next), live: requestLive },
    reveal,
  };
  const statusSlot = (
    <div className={styles.statusSlot} role="status" aria-live="polite">
      {!maintenance && upgradeTask && libraryId && <MaintenanceTaskStatus task={upgradeTask} libraryId={libraryId} />}
      {statusNote && (
        <p className={styles.statusNote}>
          {statusNote.live && <span className={styles.statusSpinner} aria-hidden="true" />}
          <span>{statusNote.text}</span>
          {!statusNote.live && (
            <button type="button" className={styles.statusDismiss} onClick={dismissNote} aria-label="Dismiss"><CloseIcon /></button>
          )}
        </p>
      )}
    </div>
  );

  return (
    <PageShell bare>
      <InspectorLayout on={sidebar}>
        <div ref={(el) => { flowRefs.root.current = el; }} className={styles.flow} data-album-flow="" data-album-tab={tab} data-sections={sections ? '' : undefined}>
          <AlbumFlowHeader
            docked={flow.docked}
            artist={artistLine}
            artistId={dockArtistId}
            title={title ?? 'Untitled'}
            glide={flow.glide}
            backLabel={backAct?.label ?? null}
            onBack={() => backAct?.go()}
            onTop={flow.toTop}
            end={moreButton}
          />

          <AlbumHero
            album={album}
            title={title ?? 'Untitled'}
            artistLine={artistLine}
            origin={origin}
            originMatches={originMatches}
            flowRefs={flowRefs}
            kickerParts={kickerParts}
            factParts={heroFactNodes}
            albumWidgets={albumWidgets}
            ownChip={ownChip}
            versionsControl={versionsControl}
            creditHighlights={creditsData?.highlights ?? []}
            mediaPills={mediaPills}
            offline={offline}
            excerpt={excerpt}
            onOpenReviewsInfo={(trigger) => { opener.current = trigger; openInfo('reviews'); }}
            actionContext={actionContext}
            playState={playState}
            likeControl={likesOn ? <LikeKey kind="album" id={albumId} /> : null}
            maintenance={maintenance}
            sidebar={sidebar}
            hasStatusNote={!!statusNote}
            hasUpgradeTask={!!upgradeTask}
            manualOpen={m.manualOpen}
            matchRowOpen={matchRowOpen}
            onCloseManual={() => m.setManualOpen(false)}
            manualMatchForm={manualMatchForm(PANEL_MATCH_INPUT)}
            statusSlot={statusSlot}
            fixMeter={fix.meter}
            fixOpen={fixOpen}
            onOpenFixSheet={(b) => { fixOpener.current = b; setFixOpen(true); }}
            items={items}
            openRows={openRows}
            onToggleRow={toggleRow}
            onAction={onAction}
            rowBody={rowBody}
            busy={busy}
          />

          <button ref={(el) => { flowRefs.tl.current = el; }} type="button" className={styles.tl} onClick={() => { if (!tracksPanel) setTab('tracks'); flow.toTracklist(); }} aria-label="Go to the tracklist">
            <span className={styles.tlLabel}>Tracklist</span>
            <svg className={styles.caret} viewBox="0 0 346 16" preserveAspectRatio="none" aria-hidden="true">
              <path ref={(el) => { flowRefs.caret.current = el; }} d={caretPath(0)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </svg>
          </button>

          <div
            ref={(el) => { flowRefs.tracks.current = el; }}
            className={styles.tracksArea}
            data-two-col={showTwoColLiner ? '' : undefined}
          >
            <div className={styles.tracksColumn}>
              {showTwoColLiner && <h2 className={styles.tracklistHeading}>Tracklist</h2>}
              <AlbumTracks
                tracks={visibleTracks}
                missingTracks={album.missingTracks}
                discCount={album.discCount}
                albumArtists={[album.artistCredit, albumArtist, Array.isArray(album.release?.artistCredit) ? album.release.artistCredit.join(', ') : album.release?.artistCredit]}
                artistNames={album.artists?.map((a) => a.name) ?? []}
                maintenance={maintenance}
                pick={canSplit ? { selected: picked, onToggle: togglePick } : null}
                player={canPlay && !playDisabled ? { currentTrackId: playingTrackId, onPlay: (trackId) => void playAlbum(albumRef, trackId) } : null}
                trackLike={likesOn ? (t) => <LikeKey kind="song" id={t.id} /> : null}
                trackMenu={(canPlay && !playDisabled) || playlistsOn || likesOn ? (t) => (
                  <TrackActions
                    label={`More for ${t.title ?? 'this track'}`}
                    summary={{ title: t.title ?? 'Untitled', subtitle: [t.artist || artistLine, title].filter(Boolean).join(' · '), coverUrl: album.coverUrl }}
                    source={{ trackIds: [t.id] }}
                    artist={album.artists?.[0] ? { id: album.artists[0].id, name: album.artists[0].name } : null}
                  />
                ) : null}
              />
            </div>

            {showTwoColLiner && (
              <AlbumLinerNotes
                credits={creditsData}
                sidecars={sidecarsData}
                coverUrl={album.coverUrl}
                albumTitle={title ?? 'Untitled'}
                totalTracks={album.trackCount}
                onOpenBooklet={(b) => setActiveBooklet(b)}
                onOpenSleeve={(slides, idx) => setSleeveGallery({ slides, index: idx })}
              />
            )}
          </div>

          {showFiller && (
            <AlbumFiller title={title ?? 'Untitled'} waves={shortAlbumWaves} coverUrl={album.coverUrl} playing={playingLocally} />
          )}

          <div ref={footRef} className={styles.foot}>
            {sections && !tracksPanel && (
              <AlbumSections
                tab={tab}
                album={album}
                libraryId={libraryId}
                editions={m.editions}
                maintenance={maintenance}
                showExcluded={showExcluded}
                onToggleExcluded={() => setShowExcluded((s) => !s)}
                onAcceptCandidate={(id) => m.acceptCandidate.mutate(id)}
                onExcludeCandidate={(id) => m.excludeCandidate.mutate(id)}
                candidateBusy={m.acceptCandidate.isPending || m.excludeCandidate.isPending}
                onRefreshEditions={() => m.refreshEditions.mutate(albumId)}
                refreshEditionsPending={m.refreshEditions.isPending}
                switchEdition={switchEdition}
                onToggleAnyEdition={() => (album.match?.releaseGroupOnly ? m.clearAnyEdition.mutate(albumId) : m.matchAnyEdition.mutate(albumId))}
                anyEditionPending={m.matchAnyEdition.isPending || m.clearAnyEdition.isPending}
                anyEditionError={m.matchAnyEdition.isError || m.clearAnyEdition.isError ? errorDetail(m.matchAnyEdition.isError ? m.matchAnyEdition : m.clearAnyEdition) : null}
                facts={facts}
                usesDiscogs={usesDiscogs}
                request={request}
                requestLive={requestLive}
                openGaps={openGaps}
                excludedCount={excludedCount}
              />
            )}
          </div>

          <AlbumDetailModals
            albumId={albumId}
            libraryId={libraryId}
            title={title}
            artistLine={artistLine}
            coverUrl={album.coverUrl}
            drawer={drawer}
            canCare={canCare}
            canSplit={canSplit}
            playlistsOn={playlistsOn}
            maintenance={maintenance}
            sidebar={sidebar}
            selection={selection}
            editingTags={editingTags}
            onCloseEditingTags={() => setEditingTags(false)}
            editScopes={editScopes}
            splitOpen={splitOpen}
            onSplitOpenChange={setSplitOpen}
            moveOpen={moveOpen}
            onMoveOpenChange={setMoveOpen}
            moveIds={moveIds}
            onMoved={(view) => m.handleMoved(view, visibleTracks.map((t) => t.id), moveIds, () => setPicked(new Set()))}
            sheetsWanted={sheetsWanted}
            sheet={sheet}
            onSheetChange={setSheet}
            opener={opener}
            sheetSummary={sheetSummary}
            menuModel={menuModel}
            infoTabs={infoTabs}
            infoTab={infoTab}
            fixWanted={fixWanted}
            fixOpen={fixOpen}
            onFixOpenChange={setFixOpen}
            fixOpener={fixOpener}
            inspectorProps={inspectorProps}
          />
          <BookletViewerModal
            booklet={activeBooklet}
            onClose={() => setActiveBooklet(null)}
          />
          {sleeveGallery && (
            <SleeveGallery
              slides={sleeveGallery.slides}
              index={sleeveGallery.index}
              albumTitle={title ?? 'Untitled'}
              onIndexChange={(nextIndex) => setSleeveGallery((prev) => (prev ? { ...prev, index: nextIndex } : null))}
              onClose={() => setSleeveGallery(null)}
            />
          )}
        </div>
        {sidebar && (
          <aside className={styles.inspectorSide} aria-label="Maintenance">
            <MaintenanceInspector variant="side" {...inspectorProps} />
          </aside>
        )}
      </InspectorLayout>
    </PageShell>
  );
}

/**
 * The album and the inspector side by side (Maintenance on a desktop). The
 * sidebar sticks to the pane and scrolls on its own; --pane-h is the scroll
 * pane's visible height. Off, the box lays out nothing (display: contents).
 */
function InspectorLayout({ on, children }: { on: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = ref.current;
    const pane = box?.closest<HTMLElement>('main') ?? document.getElementById('main-content');
    if (!on || !box || !pane) return;
    const update = () => box.style.setProperty('--pane-h', `${pane.clientHeight}px`);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(pane);
    return () => ro.disconnect();
  }, [on]);
  return <div ref={ref} className={styles.inspectorLayout} data-inspector={on ? '' : undefined}>{children}</div>;
}
