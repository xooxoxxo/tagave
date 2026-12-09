import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Outlet, Link, useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import { useMe, useLogout } from '../../lib/auth/useAuth';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useJobEvents } from '../../features/care/useIdentify';
import { useGapCounts } from '../../features/care/useGaps';
import { useCan, useRole } from '../../lib/auth/usePermissions';
import type { SearchScope } from './SearchModal';
import { pageSearchScope } from '../../lib/format/pageSearch';
import { IconButton } from '../../ui/primitives';
import { AccountFooter } from './AccountFooter';
import { DrilldownRailContext, effectiveDrilldownKind, isCarePath, isSettingsPath, type DrilldownKind, type DrilldownReturn } from './DrilldownRail';
import { FloatingSearchTrigger, shouldShowFloatingSearch } from './FloatingSearchTrigger';
import {
  DESKTOP_SHELL_QUERY,
  identityDot,
  isSidebarToggleShortcut,
  sidebarNav,
  sidebarToggleLabel,
} from './navModel';
import { NavIcon, SidebarToggleIcon } from './navIcons';
import { useMaintenance, isMaintenanceShortcut } from '../../lib/prefs/maintenance';
import { useDisplayPrefs } from '../../lib/prefs/displayPrefs';
import { MaintenancePill } from '../../features/care/MaintenanceToggle';
import { PageBackActionContext, PageBackContext } from '../../ui/primitives/PageShell';
import { backAction, parentLabel, parentPath } from '../../lib/format/backNav';
import { trackPlaces, useEntry, useScrollPlace } from '../../lib/format/listPlace';
import { useAppBarTitle, useSubpage } from '../../lib/format/appBarTitle';
import { pageTitle } from '../../lib/format/pageTitles';
import { BrandMark } from '../../ui/primitives/BrandMark';
import { useUpdateAvailable } from '../../features/settings/useUpdates';
import { AlbumSelectionGuard } from '../../features/albums/AlbumSelectionGuard';
import { useAlbumsReturnSearch } from '../../features/albums/albumSelection';
import { PlayerBar } from '../../features/player/PlayerBar';
import { MenuPlaylists } from '../../features/playlists/MenuPlaylists';
import { usePlaylistsOn } from '../../features/playlists/usePlaylists';
import { useBooksOn } from '../../features/books/useBooks';
import { useLikesOn } from '../../features/player/useLikes';
import { AdaptiveColour } from './AdaptiveColour';
import { ThemeColours } from '../../ui/themes/ThemeColours';
import { AppDownHost, PocketDownLine } from '../../features/settings/update/UpdateDownScreen';
import { DiskSpaceNotice, diskNoticeLine, useDiskSpace } from './DiskSpaceNotice';
import { MusicFolderNotice } from './MusicFolderNotice';
import { stop as stopPlayback } from '../../features/player/engine';
import { useMediaQuery } from '../../lib/hooks/useMediaQuery';
import { isOverlayOpen } from '../../lib/format/overlay';
import styles from './Layout.module.css';


const SearchModal = lazy(() => import('./SearchModal').then((m) => ({ default: m.SearchModal })));

export function Layout() {
  const { data: user } = useMe();
  const { libraryId } = useCurrentLibrary();
  const location = useLocation();
  const { pathname } = location;
  const logout = useLogout();
  const [searchOpen, setSearchOpen] = useState(false);
  // Tablet & phone (<=900px): slide-over navigation drawer behind the 56px top bar.
  const [menuOpen, setMenuOpen] = useState(false);
  const [drilldownEl, setDrilldownEl] = useState<HTMLDivElement | null>(null);
  const pathDrilldown: DrilldownKind | null = isSettingsPath(pathname) ? 'settings' : isCarePath(pathname) ? 'care' : null;
  const [drilldownKind, setDrilldownKind] = useState<DrilldownKind | null>(null);
  useLayoutEffect(() => {
    if (pathDrilldown === null) setDrilldownKind(null);
  }, [pathDrilldown]);
  const clearDrilldownKind = useCallback((kind: DrilldownKind) => {
    setDrilldownKind((cur) => (cur === kind ? null : cur));
  }, []);
  const lastAppRouteRef = useRef<DrilldownReturn>({ pathname: '/' });
  if (!isSettingsPath(pathname) && !isCarePath(pathname)) {
    const searchObj = location.search as Record<string, unknown> | undefined;
    lastAppRouteRef.current = {
      pathname,
      ...(searchObj && Object.keys(searchObj).length > 0 ? { search: searchObj } : {}),
    };
  }
  const floatingSearchButton = useRef<HTMLButtonElement>(null);
  const barSearchButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const router = useRouter();
  const navigate = useNavigate();
  const [maintenance, setMaintenance] = useMaintenance();
  const [{ sidebarMode, showSearchBar }, setPrefs] = useDisplayPrefs();
  const isDesktop = useMediaQuery(DESKTOP_SHELL_QUERY);
  const drilldown: DrilldownKind | null = effectiveDrilldownKind(pathDrilldown, drilldownKind);
  const isRail = isDesktop && !drilldown && sidebarMode === 'rail';
  const toggleSidebar = useCallback(
    () => setPrefs({ sidebarMode: sidebarMode === 'rail' ? 'expanded' : 'rail' }),
    [setPrefs, sidebarMode],
  );
  const drilldownCtx = useMemo(
    () => ({
      portalTarget: drilldownEl,
      isDesktop,
      returnTo: lastAppRouteRef.current,
      setActive: setDrilldownKind,
      clearActive: clearDrilldownKind,
    }),
    // Re-read lastAppRouteRef when entering/leaving drilldown or pathname changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [drilldownEl, isDesktop, pathname, clearDrilldownKind],
  );
  const focusPage = useCallback(() => main.current?.focus({ preventScroll: true }), []);
  const barTitle = useAppBarTitle();
  // A page inside a page (a Settings section on <=900px): back to its list.
  const subpage = useSubpage();
  // Detail pages trade the menu button for a back button (<=900px); on desktop
  // the back button leads the page's title row and, once the title scrolls
  // away, a slim bar fades in over the page with both.
  const parent = parentPath(pathname);
  // What this person's role includes (Settings › People): a listener has no
  // library care, tag changes or install settings, so none of it is asked for.
  const role = useRole();
  const canCare = useCan('library.edit');
  const canSystem = useCan('system.manage');
  const playlistsOn = usePlaylistsOn();
  const booksOn = useBooksOn();
  const likesOn = useLikesOn();
  useJobEvents(user && libraryId && canCare ? libraryId : undefined);
  // open tasks (gaps the owner took on) show as a count on Library care
  const taskCount = useGapCounts(user && canCare ? libraryId : undefined).data?.tasks?.todo ?? 0;
  // a newer release (not skipped) or disk health warning shows as a quiet dot on the owner's avatar & mobile menu
  const updateAvailable = useUpdateAvailable(user && canSystem ? libraryId : undefined);
  const diskState = useDiskSpace(Boolean(user) && canSystem);
  const diskNotice = canSystem ? diskNoticeLine(diskState.disk, diskState.status) : null;
  const diskStatus = diskNotice ? (diskNotice.tone === 'danger' ? 'error' : 'warn') : null;
  const dot = identityDot({ owner: canSystem, updateAvailable, diskStatus });
  // While albums are selected, "Albums" leads back to that list, selection intact.
  const albumsReturnSearch = useAlbumsReturnSearch();

  // The page's scroll: back where it was on a Back (the entry's place,
  // utils/listPlace.ts), the top on a page opened afresh.
  const [mainEl, setMainEl] = useState<HTMLElement | null>(null);
  const attachMain = useCallback((el: HTMLElement | null) => { main.current = el; setMainEl(el); }, []);
  useScrollPlace(mainEl, 'main', useEntry(router.history, pathname), { resetOnEnter: true });
  // a new history entry forgets the places it overwrites
  useEffect(() => trackPlaces(router.history), [router]);
  // another page closes the <=900px drawer; focus left inside goes to the page
  const sheetOpen = useRef(menuOpen);
  sheetOpen.current = menuOpen;
  useEffect(() => {
    if (sheetOpen.current) {
      const active = document.activeElement;
      if (active && document.getElementById('main-navigation')?.contains(active)) focusPage();
      setMenuOpen(false);
    }
  }, [pathname, focusPage]);
  // the <=900px drawer opens under the 56px top bar, down to the player bar
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!menuOpen || !nav) return;
    const write = () => nav.style.setProperty('--nav-bar-h', `${nav.getBoundingClientRect().bottom}px`);
    write();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(write);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [menuOpen]);
  // the audio lives outside React: signed out (or the session ended), it stops
  useEffect(() => { if (!user) stopPlayback(); }, [user]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) { setMenuOpen(false); menuButton.current?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (canCare && isMaintenanceShortcut(e, e.target)) {
        e.preventDefault();
        setMaintenance(!maintenance);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setMenuOpen(false);
        setSearchOpen((open) => !open);
        return;
      }
      if (isDesktop && !e.defaultPrevented && !isOverlayOpen() && !drilldown && isSidebarToggleShortcut(e)) {
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [maintenance, setMaintenance, canCare, isDesktop, drilldown, toggleSidebar]);

  if (!user) return <Outlet />;
  const linkClass = (active: boolean) => active ? styles.navLinkActive : styles.navLink;
  // focus goes back to whichever search trigger is visible on screen
  const closeSearch = () => {
    setSearchOpen(false);
    [barSearchButton.current, floatingSearchButton.current].find((b) => b && b.offsetParent !== null)?.focus();
  };
  // a list page (Albums, Artists): the search narrows its list first
  const listScope = pageSearchScope(pathname);
  const searchScope: SearchScope | null = listScope && {
    label: listScope.label,
    kind: listScope.path === '/albums' ? 'album' : 'artist',
    onPick: (q) => void navigate({ to: listScope.path, search: ((prev: Record<string, unknown>) => ({ ...prev, q })) as never }),
  };
  const canGoBack = router.history.canGoBack();
  const back = backAction(pathname, canGoBack);
  const backLabel = back?.kind === 'navigate' && parent ? `Back to ${parentLabel(parent)}` : 'Back';
  const goBack = () => {
    if (!back) return;
    if (back.kind === 'history') router.history.back();
    else void navigate({ to: back.to, ...(back.to === '/albums' && albumsReturnSearch ? { search: albumsReturnSearch as never } : {}) });
  };
  const backChevron = <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>;
  const backButton = back && (
    <IconButton label={backLabel} variant="quiet" className={styles.backButton} onClick={goBack}>
      {backChevron}
    </IconButton>
  );
  const shownTitle = back && barTitle.title ? barTitle.title : null;
  const title = pageTitle(pathname);
  const upButton = !back && subpage && (
    <IconButton label={`Back to ${pageTitle(subpage.up) ?? 'the list'}`} variant="quiet" className={styles.backButton} onClick={() => void navigate({ to: subpage.up })}>
      {backChevron}
    </IconButton>
  );
  // Maintenance changes the album and artist pages, so its key lives in
  // their own header; elsewhere a pill says it is on.
  const onAlbumPage = /^\/(albums|artists)\/[^/]+/.test(pathname);
  const { browse, care } = sidebarNav({ pathname, canCare, taskCount, modules: { playlists: playlistsOn, likes: likesOn, books: booksOn } });
  const backAct = back ? { label: backLabel, go: goBack } : null;
  const renderInlineBack = () => back && (
    <IconButton label={backLabel} variant="quiet" className={styles.inlineBack} onClick={goBack}>
      {backChevron}
    </IconButton>
  );
  const collapseLabel = sidebarToggleLabel(isRail);
  const showFloating = shouldShowFloatingSearch(pathname, showSearchBar);

  const nav = (
    <aside ref={navRef} className={`${styles.nav} ${menuOpen ? styles.navOpen : ''} ${back || upButton ? styles.navDetail : ''}`}>
      {/* <=900px unified 56px top bar: [☰] or [←] + page title + Search icon */}
      {back || upButton ? (
        <div className={styles.mobileBackSlot}>
          {backButton ?? upButton}
        </div>
      ) : (
        <button
          ref={menuButton}
          type="button"
          className={styles.menuButton}
          aria-expanded={menuOpen}
          aria-controls="main-navigation"
          aria-label={menuOpen ? 'Close menu' : dot ? `Open menu (${dot.label})` : 'Open menu'}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            {menuOpen ? <path d="M6 6l12 12M18 6 6 18" /> : <path d="M4 7h16M4 12h16M4 17h16" />}
          </svg>
          {dot && !menuOpen && (
            <span
              className={[
                styles.menuDot,
                dot.tone === 'danger' ? styles.menuDotDanger : dot.tone === 'warning' ? styles.menuDotWarning : undefined,
              ].filter(Boolean).join(' ')}
              aria-hidden="true"
            />
          )}
        </button>
      )}
      {back ? (
        <span className={`${styles.mobileBarTitle} ${barTitle.shown ? styles.mobileBarTitleShown : ''}`} aria-hidden={!barTitle.shown}>{shownTitle}</span>
      ) : upButton ? (
        <span className={`${styles.mobileBarTitle} ${styles.mobileBarTitleShown}`} aria-hidden="true">{subpage.title}</span>
      ) : (
        title && <span className={styles.pageTitle} aria-hidden="true">{title}</span>
      )}
      <button
        ref={barSearchButton}
        type="button"
        className={styles.barSearch}
        onClick={() => { setMenuOpen(false); setSearchOpen(true); }}
        aria-haspopup="dialog"
        aria-label="Search your library"
      >
        <svg className={styles.searchIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      </button>

      {menuOpen && <div className={styles.drawerScrim} aria-hidden="true" onClick={() => setMenuOpen(false)} />}

      <div id="main-navigation" className={styles.navSheet}>
        {/* Desktop drilldown rail slot (Settings in PR 3, Library care in PR 5) */}
        <div ref={setDrilldownEl} className={styles.drilldownSlot} />

        {/* Top brand + collapse toggle row */}
        <div className={styles.sidebarHeader}>
          <Link to="/" className={styles.sidebarBrand} aria-label="tagave" title={isRail ? 'tagave' : undefined} onClick={() => setMenuOpen(false)}>
            <BrandMark className={styles.brandMark} />
            <span className={styles.wordmark}>tagave</span>
          </Link>
          <button
            type="button"
            className={styles.collapseButton}
            aria-label={collapseLabel}
            title={collapseLabel}
            aria-pressed={isRail}
            onClick={toggleSidebar}
          >
            <SidebarToggleIcon />
          </button>
        </div>

        <div className={styles.navScroll}>
          <nav className={styles.navLinks} aria-label="Main navigation">
            {browse.map((item) => (
              <Link
                key={item.key}
                to={item.to as never}
                {...(item.key === 'albums' && albumsReturnSearch ? { search: albumsReturnSearch as never } : {})}
                className={item.key === 'playlists' ? `${linkClass(item.current)} ${styles.wideOnly}` : linkClass(item.current)}
                title={isRail ? item.label : undefined}
                onClick={() => setMenuOpen(false)}
              >
                <NavIcon name={item.key} className={styles.navIcon ?? ''} />
                <span className={styles.navLabel}>{item.label}</span>
              </Link>
            ))}
          </nav>

          {care.length > 0 && (
            <nav className={styles.navGroup} aria-labelledby="nav-care">
              <h2 id="nav-care" className={styles.navGroupLabel}>Care</h2>
              {care.map((item) => (
                <Link
                  key={item.key}
                  to={item.to as never}
                  {...(item.search ? { search: item.search as never } : {})}
                  className={linkClass(item.current)}
                  title={isRail ? (item.count ? `${item.label} (${item.count})` : item.label) : undefined}
                  onClick={() => setMenuOpen(false)}
                >
                  <NavIcon name={item.key} className={styles.navIcon ?? ''} />
                  <span className={styles.navLabel}>{item.label}</span>
                  {!!item.count && (
                    <>
                      <span className={styles.navCount}>
                        <span className={styles.srOnly}>, </span>{item.count}<span className={styles.srOnly}> {item.countLabel}</span>
                      </span>
                      <span className={styles.navActivityDot} aria-hidden="true" />
                    </>
                  )}
                </Link>
              ))}
            </nav>
          )}

          {/* <=900px drawer: the person's playlists under the links */}
          <MenuPlaylists activeId={pathname.startsWith('/playlists/') ? pathname.split('/')[2] : null} />
        </div>

        {onAlbumPage ? null : <MaintenancePill className={styles.modePill} />}

        <AccountFooter
          name={user.displayName}
          email={user.email}
          role={role}
          dot={dot}
          diskNotice={diskNotice}
          updateAvailable={canSystem && updateAvailable}
          collapsed={isRail}
          onNavigate={(to) => { setMenuOpen(false); void navigate({ to: to as never }); }}
          signingOut={logout.isPending}
          signOutFailed={logout.isError}
          onSignOut={() => { stopPlayback(); logout.mutate(); }}
        />
      </div>
    </aside>
  );

  return (
    <DrilldownRailContext.Provider value={drilldownCtx}>
    <div
      className={styles.container}
      data-sidebar={isDesktop && !drilldown ? sidebarMode : undefined}
      data-drilldown={isDesktop && drilldown ? drilldown : undefined}
    >
      <a href="#main-content" className={styles.skipLink}>Skip to content</a>
      {nav}
      <div className={styles.contentArea}>
        {/* the owner only: quiet toast on warn (24h snooze), dismissible danger bar above <main> on error (>=95%) */}
        <DiskSpaceNotice />
        {/* the app is down and the pocket index answers: its line instead of the down screen */}
        <PocketDownLine />
        {/* the owner only, while a music folder's latest scan was aborted (unmounted share);
            above <main> so the Search row never covers it */}
        <MusicFolderNotice />
        <main id="main-content" ref={attachMain} tabIndex={-1} className={styles.main} data-search-row={showFloating ? '' : undefined}>
          {showFloating && (
            <FloatingSearchTrigger
              ref={floatingSearchButton}
              open={searchOpen}
              onOpen={() => setSearchOpen(true)}
            />
          )}
          {/* Detail pages: the back button leads the page's title row (the
              page shell renders it); once the title scrolls away this bar
              fades in over the page with the back button and the title. */}
          {back && (
            <div className={`${styles.appBar} ${barTitle.shown ? styles.appBarScrolled : ''}`} inert={!barTitle.shown} data-top-bar="">
              {backButton}
              <span className={`${styles.barTitle} ${barTitle.shown ? styles.barTitleShown : ''}`} aria-hidden={!barTitle.shown}>{shownTitle}</span>
            </div>
          )}
          <PageBackContext.Provider value={renderInlineBack}>
            <PageBackActionContext.Provider value={backAct}>
              <div className={styles.page}><Outlet /></div>
            </PageBackActionContext.Provider>
          </PageBackContext.Provider>
        </main>
        {/* the theme first: switching to Adaptive takes its tokens off before the cover's go on */}
        <ThemeColours />
        <AdaptiveColour />
      </div>
      {/* mounted once here, under the sidebar and the page, the window's
          full width: route changes never unmount the audio */}
      <div className={styles.playerRow}><PlayerBar /></div>
      {/* while the app is down for an update: a screen over the page, under the player */}
      <AppDownHost />
      {searchOpen && (
        <Suspense fallback={null}>
          <SearchModal onClose={closeSearch} scope={searchScope} />
        </Suspense>
      )}
      <AlbumSelectionGuard />
    </div>
    </DrilldownRailContext.Provider>
  );
}
