/**
 * Unified Settings drilldown workspace (§4):
 * Merges Personal (/settings/account, appearance, listening, dj,
 * listen-elsewhere, connections) and role-gated Server (/settings/library,
 * tag-writing, follow-rules, people, modules, backups, updates, status) into
 * one calm destination.
 *
 * - Desktop (>=901px): portals a dedicated 240px SettingsRail into Layout's
 *   sidebar slot (replacing main nav while keeping AccountFooter & PlayerBar
 *   intact), and renders a single Level-1 section <h1> directly on --canvas
 *   with crisp inline breadcrumbs on module/custom-theme sub-pages.
 * - Tablet & Phone (<=900px): /settings renders ONLY the Settings index list
 *   (no hidden-DOM mounting of section components); tapping a section opens
 *   it with a back button in the 56px top bar.
 */
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation } from '@tanstack/react-router';
import { can } from '@tagave/shared';
import { useCurrentLibrary } from '../hooks';
import { useUpdateAvailable } from '../hooks/useUpdates';
import { useRole } from '../hooks/usePermissions';
import { useFacets } from '../hooks/useFacets';
import { useYouModules } from '../hooks/useYouModules';
import { useModules } from '../hooks/useModules';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { DESKTOP_SHELL_QUERY } from '../components/navModel';
import { DrilldownRailPortal, useDrilldownRailContext, type DrilldownReturn } from '../components/DrilldownRail';
import { usePhoneSubpage } from '../components/appBarTitle';
import { SettingsRail } from '../components/settings/SettingsRail';
import { ChevronRightIcon } from '../components/ui';
import { findSettingElement, highlightSettingElement } from '../components/settings/highlightSetting';
import { NotAvailable } from '../components/access/NotAvailable';
import { SettingsLibraryTabs } from './SettingsLibraryPage';
import { DEV_APP_PAGES, MODULE_PAGES } from './moduleSettings';
import { findSettingsSection, settingsNav, YOU_SECTIONS, youNav } from './settingsSections';
import { youGate } from './youSections';
import { searchSettings, type SearchHit } from './settingsIndex';
import { moduleRowOf, moduleStates, redirectFor } from '../routing/redirects';
import styles from './SettingsPage.module.css';

// Lazy-load each Settings section so heavy dependencies (react-markdown, qrcode,
// SettingsModulesPage, etc.) stay out of /settings/account and the initial bundle.
const CustomThemeScreen = lazy(() => import('../themes/ThemeSetting').then((m) => ({ default: m.CustomThemeScreen })));
const SettingsAccountPage = lazy(() => import('./SettingsAccountPage').then((m) => ({ default: m.SettingsAccountPage })));
const SettingsSecurityPage = lazy(() => import('./SettingsSecurityPage').then((m) => ({ default: m.SettingsSecurityPage })));
const YouAppearance = lazy(() => import('./YouAppearance').then((m) => ({ default: m.YouAppearance })));
const SettingsListeningContent = lazy(() => import('./SettingsListeningPage').then((m) => ({ default: m.SettingsListeningContent })));
const SettingsDjContent = lazy(() => import('./SettingsDjPage').then((m) => ({ default: m.SettingsDjContent })));
const SettingsListenElsewhereContent = lazy(() => import('./SettingsListenElsewherePage').then((m) => ({ default: m.SettingsListenElsewhereContent })));
const SettingsConnectionsContent = lazy(() => import('./SettingsConnectionsPage').then((m) => ({ default: m.SettingsConnectionsContent })));
const SettingsScanRootsContent = lazy(() => import('./SettingsScanRootsPage').then((m) => ({ default: m.SettingsScanRootsContent })));
const NamingSettings = lazy(() => import('../components/naming/NamingSettings').then((m) => ({ default: m.NamingSettings })));
const DropPoolSettings = lazy(() => import('../components/naming/DropPoolSettings').then((m) => ({ default: m.DropPoolSettings })));
const SettingsDeletingContent = lazy(() => import('./SettingsDeletingPage').then((m) => ({ default: m.SettingsDeletingContent })));
const SettingsTagWritesContent = lazy(() => import('./SettingsTagWritesPage').then((m) => ({ default: m.SettingsTagWritesContent })));
const SettingsFollowRulesContent = lazy(() => import('./SettingsFollowRulesPage').then((m) => ({ default: m.SettingsFollowRulesContent })));
const SettingsProvidersPage = lazy(() => import('./SettingsProvidersPage').then((m) => ({ default: m.SettingsProvidersPage })));
const SettingsUpdatesPage = lazy(() => import('./SettingsUpdatesPage').then((m) => ({ default: m.SettingsUpdatesPage })));
const SettingsModulesContent = lazy(() => import('./SettingsModulesPage').then((m) => ({ default: m.SettingsModulesContent })));
const SettingsModuleContent = lazy(() => import('./SettingsModulesPage').then((m) => ({ default: m.SettingsModuleContent })));
const SettingsBackupsPage = lazy(() => import('./SettingsBackupsPage').then((m) => ({ default: m.SettingsBackupsPage })));
const SettingsStorageContent = lazy(() => import('./SettingsStoragePage').then((m) => ({ default: m.SettingsStorageContent })));
const SetupChecklistContent = lazy(() => import('./SetupChecklistContent').then((m) => ({ default: m.SetupChecklistContent })));
const SystemStatus = lazy(() => import('./Settings/SystemStatus').then((m) => ({ default: m.SystemStatus })));
const SettingsUsersPage = lazy(() => import('./SettingsUsersPage').then((m) => ({ default: m.SettingsUsersPage })));
const SignInService = lazy(() => import('../components/users/SignInService').then((m) => ({ default: m.SignInService })));

export interface SettingsBreadcrumb {
  parentLabel: string;
  parentTo: string;
  currentLabel: string;
}

export function SettingsPage() {
  const role = useRole();
  const youMods = useYouModules();
  const owner = can(role, 'system.manage');
  const canCare = can(role, 'library.edit');
  const isDesktop = useMediaQuery(DESKTOP_SHELL_QUERY);
  const railCtx = useDrilldownRailContext();
  const location = useLocation();
  const parts = location.pathname.split('/');
  const rawSection = parts[2] || null;
  const personalList = youNav(youMods);
  const serverList = settingsNav(role);
  const resolved = rawSection ? findSettingsSection(rawSection) : undefined;
  // Default section on desktop /settings (or unknown slug) is Account & security
  const fallbackPersonal = personalList[0] ?? YOU_SECTIONS[0]!;
  const scope = resolved ? resolved.scope : 'personal';
  const current = resolved ? resolved.section : fallbackPersonal;
  const section = current.value;
  // On <=900px, /settings is the index list; on desktop it opens Account & security.
  const view: 'list' | 'section' = rawSection ? 'section' : 'list';
  const showPhoneList = !isDesktop && view === 'list';

  // Module sub-pages: /settings/modules/<slug>
  const moduleSlug = scope === 'server' && section === 'modules' ? parts[3] || null : null;
  const staticModuleName = moduleSlug
    ? [...MODULE_PAGES, ...DEV_APP_PAGES].find((m) => m.slug === moduleSlug)?.name ?? null
    : null;
  const catalogue = useModules(owner && moduleSlug !== null && staticModuleName === null);
  const moduleName = moduleSlug
    ? staticModuleName
      ?? catalogue.data?.modules.find((m) => m.id === moduleSlug)?.name
      ?? null
    : null;

  // Rail active highlight: custom-theme highlights Appearance; module sub-page highlights Modules.
  const railCurrent = section === 'custom-theme' ? 'appearance' : section;

  // Waiting for a legacy module-row redirect (/settings/modules/autotagger|dj|...) to resolve
  const waitingRedirect = moduleRowOf(location.pathname) !== null;
  const personalGate = scope === 'personal' ? youGate(section, youMods) : null;
  const waiting = waitingRedirect || personalGate === 'wait';

  const allowed = scope === 'personal' ? true : (resolved?.scope === 'server' && can(role, resolved.section.permission));

  // <=900px top bar title + back destination when inside a section or sub-page
  const phoneBackTo = moduleSlug && !waitingRedirect
    ? '/settings/modules'
    : section === 'custom-theme'
      ? '/settings/appearance'
      : '/settings';
  const phoneTitle = view === 'section'
    ? (waitingRedirect ? null : moduleSlug ? moduleName : current.label)
    : null;
  usePhoneSubpage(phoneTitle, phoneBackTo);

  const { libraryId } = useCurrentLibrary();
  const updateAvailable = useUpdateAvailable(owner ? libraryId : undefined);
  const facets = useFacets();
  const enabledMap = facets.data ? Object.fromEntries(facets.data.modules.map((m) => [m.id, m.enabled])) : facets.isError ? {} : null;
  const modules = moduleStates(enabledMap);
  const autotaggerOn = enabledMap ? enabledMap['autotagger'] === true : false;
  const booksOn = !!(facets.data?.devApps?.includes('books'));

  const [query, setQuery] = useState('');
  const hits = searchSettings(query, {
    personal: personalList,
    server: serverList,
    canCare,
    autotaggerOn,
    booksOn,
  });

  // Smooth scroll & 1.5s subtle highlight when picking a search match
  const canvasRef = useRef<HTMLDivElement>(null);
  const highlightCleanupRef = useRef<(() => void) | undefined>(undefined);
  const [pendingHighlight, setPendingHighlight] = useState<{ to: string; label: string } | null>(null);
  useEffect(() => () => {
    highlightCleanupRef.current?.();
    highlightCleanupRef.current = undefined;
  }, []);
  useEffect(() => {
    if (!pendingHighlight || showPhoneList || waiting || !allowed) return;
    if (location.pathname !== pendingHighlight.to) return;
    let cancelled = false;
    let attempts = 0;
    let retryTimer: number | undefined;
    const tryHighlight = () => {
      if (cancelled) return;
      const el = findSettingElement(canvasRef.current, pendingHighlight.label);
      if (el) {
        highlightCleanupRef.current?.();
        highlightCleanupRef.current = highlightSettingElement(el);
        setPendingHighlight(null);
        return;
      }
      if (attempts < 25) {
        attempts += 1;
        retryTimer = window.setTimeout(tryHighlight, 60);
      } else {
        setPendingHighlight(null);
      }
    };
    const raf = window.requestAnimationFrame(tryHighlight);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [pendingHighlight, location.pathname, showPhoneList, waiting, allowed]);

  const onPickMatch = (hit: SearchHit) => {
    if (hit.scope === 'care') return;
    const target = hit.matches[0] ?? hit.label;
    setPendingHighlight({ to: hit.to, label: target });
  };

  // Role/module redirects (replace: true, preserving query strings & hash)
  const moved = role && redirectFor(location.pathname, location.search as Record<string, unknown>, {
    owner,
    hasSettings: serverList.length > 0,
    editor: canCare,
    modules,
  });
  if (moved) return <Navigate to={moved.to as never} search={moved.search as never} hash={location.hash} replace />;

  // Personal module section that is off redirects to Account & security, preserving query strings
  if (personalGate === '/settings/account') {
    return <Navigate to="/settings/$section" params={{ section: 'account' }} search={location.search as never} hash={location.hash} replace />;
  }

  const returnTo: DrilldownReturn = railCtx?.returnTo ?? { pathname: '/' };
  const railProps = {
    returnTo,
    query,
    onQueryChange: setQuery,
    hits,
    current: showPhoneList ? null : railCurrent,
    updateAvailable: !!updateAvailable,
    onPickMatch,
  };

  // Heading & breadcrumb (shown only alongside an allowed, ready section)
  const ready = role !== null && !waiting && allowed;
  const heading = ready ? (moduleSlug ? moduleName : current.label) : null;
  const breadcrumb: SettingsBreadcrumb | null = ready
    ? moduleSlug && moduleName
      ? { parentLabel: 'Modules', parentTo: '/settings/modules', currentLabel: moduleName }
      : section === 'custom-theme'
        ? { parentLabel: 'Appearance', parentTo: '/settings/appearance', currentLabel: 'Custom theme' }
        : null
    : null;

  return (
    <>
      <DrilldownRailPortal kind="settings">
        <SettingsRail variant="rail" {...railProps} />
      </DrilldownRailPortal>

      {showPhoneList ? (
        <div className={styles.listWrap} data-view="list">
          <SettingsRail variant="list" {...railProps} />
        </div>
      ) : (
        <div ref={canvasRef} className={styles.canvas} data-view="section">
          {(breadcrumb || heading) && (
            <header className={styles.header}>
              {breadcrumb && (
                <nav className={styles.breadcrumb} aria-label="Breadcrumb">
                  <Link to={breadcrumb.parentTo as never} className={styles.breadcrumbLink}>{breadcrumb.parentLabel}</Link>
                  <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
                  <span className={styles.breadcrumbCurrent}>{breadcrumb.currentLabel}</span>
                </nav>
              )}
              {heading && <h1 className={styles.title}>{heading}</h1>}
            </header>
          )}
          <div className={styles.body}>
            {role === null || waiting ? null : !allowed ? <NotAvailable inline /> : (
              <Suspense fallback={null}>
                {section === 'account' && <><SettingsAccountPage /><SettingsSecurityPage /></>}
                {section === 'appearance' && <YouAppearance />}
                {section === 'custom-theme' && <CustomThemeScreen />}
                {section === 'listening' && <><SettingsListeningContent />{owner && <PlayerServerRow />}</>}
                {section === 'dj' && <SettingsDjContent />}
                {section === 'listen-elsewhere' && <SettingsListenElsewhereContent />}
                {section === 'connections' && <SettingsConnectionsContent />}
                {section === 'library' && <SettingsLibraryTabs folders={<SettingsScanRootsContent />} naming={<NamingSettings />} dropPool={<><DropPoolSettings /><SettingsDeletingContent /></>} />}
                {section === 'tag-writing' && <SettingsTagWritesContent />}
                {section === 'follow-rules' && <SettingsFollowRulesContent />}
                {section === 'people' && <><SettingsUsersPage /><SignInService /></>}
                {section === 'modules' && (moduleSlug ? <SettingsModuleContent slug={moduleSlug} /> : <><SettingsModulesContent /><SettingsProvidersPage /></>)}
                {section === 'backups' && <SettingsBackupsPage />}
                {section === 'updates' && <SettingsUpdatesPage />}
                {section === 'status' && <><SystemStatus /><SettingsStorageContent /></>}
                {section === 'setup-checklist' && <SetupChecklistContent />}
              </Suspense>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/** Quiet inline cross-link from Personal › Listening to Server › Modules › Player. */
export function PlayerServerRow() {
  return (
    <div className={styles.crossLink}>
      <span className={styles.crossLinkNote}>Server connection, scan, and Last.fm app key</span>
      <Link to={'/settings/modules/player' as never} className={styles.crossLinkAction}>
        <span>Player server</span>
        <span className={styles.crossLinkChevron} aria-hidden="true"><ChevronRightIcon /></span>
      </Link>
    </div>
  );
}

/**
 * Pure presentation frame for Storybook stories (reproduces the 240px Settings
 * rail + optional docked footer + spacious --canvas content area, and collapses
 * cleanly to the Settings index list or section view on phone widths).
 */
export interface SettingsShellProps {
  /** 'list' on phone /settings index; 'section' everywhere else. */
  view: 'list' | 'section';
  rail: ReactNode;
  phoneList?: ReactNode;
  footer?: ReactNode;
  heading?: string | null;
  breadcrumb?: SettingsBreadcrumb | null;
  children?: ReactNode;
}

export function SettingsShell({ view, rail, phoneList, footer, heading, breadcrumb, children }: SettingsShellProps) {
  if (view === 'list') {
    return (
      <div className={styles.listWrap} data-view="list">
        {phoneList ?? rail}
      </div>
    );
  }
  return (
    <div className={styles.storyShell}>
      <aside className={styles.storyRail}>
        {rail}
        {footer}
      </aside>
      <div className={styles.storyStage}>
        <div className={styles.canvas} data-view="section">
          {(breadcrumb || heading) && (
            <header className={styles.header}>
              {breadcrumb && (
                <nav className={styles.breadcrumb} aria-label="Breadcrumb">
                  <Link to={breadcrumb.parentTo as never} className={styles.breadcrumbLink}>{breadcrumb.parentLabel}</Link>
                  <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
                  <span className={styles.breadcrumbCurrent}>{breadcrumb.currentLabel}</span>
                </nav>
              )}
              {heading && <h1 className={styles.title}>{heading}</h1>}
            </header>
          )}
          <div className={styles.body}>{children}</div>
        </div>
      </div>
    </div>
  );
}
