/**
 * The app's frame for stories: Layout's own classes, the collapsible 236px <-> 60px
 * left rail with crisp NavIcons, the bottom circular AccountFooter with rightward
 * popover (inline inside the <=900px drawer), the whisper-faint top-center
 * FloatingSearchTrigger, and the full-width PlayerBar row underneath.
 * Static: no router state, no queries.
 */
import { useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { Role } from '@tagave/shared';
import { useMediaQuery } from '../lib/hooks/useMediaQuery';
import { BrandMark } from '../ui/primitives/BrandMark';
import { AccountFooter, type AccountDiskNotice } from '../app/shell/AccountFooter';
import { FloatingSearchTrigger, shouldShowFloatingSearch } from '../app/shell/FloatingSearchTrigger';
import { NavIcon, SidebarToggleIcon } from '../app/shell/navIcons';
import { DESKTOP_SHELL_QUERY, identityDot, sidebarNav, sidebarToggleLabel } from '../app/shell/navModel';
import type { SidebarMode } from '../lib/prefs/displayPrefs';
import { barOnlyTitles } from '../lib/format/pageTitles';
import layout from '../app/shell/Layout.module.css';
import bar from '../features/player/PlayerBar.module.css';

const noop = () => undefined;

/** Who is signed in, and what the sidebar shows them. */
export interface FramePerson {
  name: string;
  email: string;
  role: Role;
  /** library.edit: the Care group */
  canCare: boolean;
  /** a Settings section is theirs (settingsNav): the menu's Settings item */
  hasSettings: boolean;
  /** system.manage: the update / disk status dot is theirs */
  owner: boolean;
  updateAvailable?: boolean;
  diskNotice?: AccountDiskNotice | null;
  taskCount?: number;
}

export const OWNER: FramePerson = {
  name: 'Robin',
  email: 'robin@example.com',
  role: 'owner',
  canCare: true,
  hasSettings: true,
  owner: true,
};

export function DesktopFrame({
  children,
  dock,
  empty = false,
  sidebarMode: initialMode = 'expanded',
  showSearchBar = true,
  searchHovered = false,
  person = OWNER,
  pathname = '/albums',
  sheetOpen = false,
  aboveMain,
}: {
  children: ReactNode;
  /** what Layout puts above <main> (the disk notice, the offline line) */
  aboveMain?: ReactNode;
  dock: ReactNode;
  empty?: boolean;
  sidebarMode?: SidebarMode;
  showSearchBar?: boolean;
  /** Forces hover glow on the floating search pill (for reference stories). */
  searchHovered?: boolean;
  person?: FramePerson;
  /** the page shown, for the current link */
  pathname?: string;
  /** <=900px: the slide-over drawer open to begin with */
  sheetOpen?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<SidebarMode>(initialMode);
  const [menuOpen, setMenuOpen] = useState(sheetOpen);
  const isDesktop = useMediaQuery(DESKTOP_SHELL_QUERY);
  const isRail = isDesktop && mode === 'rail';

  useLayoutEffect(() => {
    const root = document.documentElement;
    const node = ref.current;
    if (!node) return;
    root.dataset['playerBar'] = '';
    const write = () => root.style.setProperty('--player-bar-h', `${node.getBoundingClientRect().height}px`);
    write();
    const ro = new ResizeObserver(write);
    ro.observe(node);
    return () => {
      ro.disconnect();
      delete root.dataset['playerBar'];
      root.style.removeProperty('--player-bar-h');
    };
  }, []);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!menuOpen || !nav) return;
    nav.style.setProperty('--nav-bar-h', `${nav.getBoundingClientRect().bottom}px`);
  }, [menuOpen]);

  const { browse, care } = sidebarNav({
    pathname,
    canCare: person.canCare,
    taskCount: person.taskCount ?? 0,
    modules: { playlists: true, likes: true, books: false },
  });
  const diskStatus = person.diskNotice ? (person.diskNotice.tone === 'danger' ? 'error' : 'warn') : null;
  const dot = identityDot({ owner: person.owner, updateAvailable: !!person.updateAvailable, diskStatus });
  const stay = (e: MouseEvent) => e.preventDefault();
  const collapseLabel = sidebarToggleLabel(isRail, true);
  const showFloating = shouldShowFloatingSearch(pathname, showSearchBar);

  return (
    <div className={layout.container} data-sidebar={isDesktop ? mode : undefined}>
      <aside ref={navRef} className={`${layout.nav} ${menuOpen ? layout.navOpen : ''}`}>
        <button
          type="button"
          className={layout.menuButton}
          aria-expanded={menuOpen}
          aria-controls="frame-navigation"
          aria-label={menuOpen ? 'Close menu' : dot ? `Open menu (${dot.label})` : 'Open menu'}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            {menuOpen ? <path d="M6 6l12 12M18 6 6 18" /> : <path d="M4 7h16M4 12h16M4 17h16" />}
          </svg>
          {dot && !menuOpen && (
            <span
              className={[
                layout.menuDot,
                dot.tone === 'danger' ? layout.menuDotDanger : dot.tone === 'warning' ? layout.menuDotWarning : undefined,
              ].filter(Boolean).join(' ')}
              aria-hidden="true"
            />
          )}
        </button>
        <span className={layout.pageTitle} aria-hidden="true">{pathname === '/' ? 'Home' : barOnlyTitles[pathname] ?? 'Albums'}</span>
        <button type="button" className={layout.barSearch} aria-label="Search your library">
          <svg className={layout.searchIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
        </button>

        {menuOpen && <div className={layout.drawerScrim} aria-hidden="true" onClick={() => setMenuOpen(false)} />}

        <div id="frame-navigation" className={layout.navSheet}>
          <div className={layout.sidebarHeader}>
            <a href="#" className={layout.sidebarBrand} aria-label="tagave" title={isRail ? 'tagave' : undefined} onClick={stay}>
              <BrandMark className={layout.brandMark} />
              <span className={layout.wordmark}>tagave</span>
            </a>
            <button
              type="button"
              className={layout.collapseButton}
              aria-label={collapseLabel}
              title={collapseLabel}
              aria-pressed={isRail}
              onClick={() => setMode((m) => (m === 'rail' ? 'expanded' : 'rail'))}
            >
              <SidebarToggleIcon />
            </button>
          </div>

          <div className={layout.navScroll}>
            <nav className={layout.navLinks} aria-label="Main navigation">
              {browse.map((item) => (
                <a
                  key={item.key}
                  href="#"
                  onClick={stay}
                  className={item.current ? layout.navLinkActive : layout.navLink}
                  title={isRail ? item.label : undefined}
                >
                  <NavIcon name={item.key} className={layout.navIcon ?? ''} />
                  <span className={layout.navLabel}>{item.label}</span>
                </a>
              ))}
            </nav>

            {care.length > 0 && (
              <nav className={layout.navGroup} aria-labelledby="frame-care">
                <h2 id="frame-care" className={layout.navGroupLabel}>Care</h2>
                {care.map((item) => (
                  <a
                    key={item.key}
                    href="#"
                    onClick={stay}
                    className={item.current ? layout.navLinkActive : layout.navLink}
                    title={isRail ? (item.count ? `${item.label} (${item.count})` : item.label) : undefined}
                  >
                    <NavIcon name={item.key} className={layout.navIcon ?? ''} />
                    <span className={layout.navLabel}>{item.label}</span>
                    {!!item.count && (
                      <>
                        <span className={layout.navCount}>
                          <span className={layout.srOnly}>, </span>{item.count}<span className={layout.srOnly}> {item.countLabel}</span>
                        </span>
                        <span className={layout.navActivityDot} aria-hidden="true" />
                      </>
                    )}
                  </a>
                ))}
              </nav>
            )}
          </div>

          <AccountFooter
            name={person.name}
            email={person.email}
            role={person.role}
            dot={dot}
            diskNotice={person.owner ? (person.diskNotice ?? null) : null}
            updateAvailable={person.owner && !!person.updateAvailable}
            collapsed={isRail}
            onNavigate={noop}
            onSignOut={noop}
          />
        </div>
      </aside>
      <div className={layout.contentArea}>
        {aboveMain}
        <main id="main-content" tabIndex={-1} className={layout.main} data-search-row={showFloating ? '' : undefined}>
          {showFloating && <FloatingSearchTrigger onOpen={noop} hovered={searchHovered} />}
          <div className={layout.page}>{children}</div>
        </main>
      </div>
      <div className={layout.playerRow}>
        <div ref={ref} className={bar.dock} data-player-bar="" data-empty={empty ? '' : undefined}>{dock}</div>
      </div>
    </div>
  );
}
