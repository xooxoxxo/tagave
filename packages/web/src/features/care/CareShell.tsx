/**
 * Library Care drilldown workspace shell (§5):
 * - Desktop (>=901px): portals the dedicated 236px CareRail into Layout's
 *   sidebar slot (replacing the main sidebar while keeping AccountFooter &
 *   PlayerBar intact), paired with a flush main header (Urbanist 300 28px
 *   view title + muted item count + right Maintenance switch / actions).
 * - Tablet & Phone (<=900px): Care rail collapses into a top view-switcher
 *   trigger ("Resolve gaps (12) ▾") opening a grouped bottom Sheet of all
 *   Care views.
 *
 * Also exports pure `CareShell` for Storybook stories (reproducing the 236px
 * rail + footer + flush header + stage cleanly without Layout/router).
 */
import { lazy, Suspense, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useCan } from '../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useGapCounts } from './useGaps';
import { useIdentifyStats } from './useIdentify';
import { useInbox } from '../settings/naming/useNaming';
import { useFacets } from '../../lib/hooks/useFacets';
import { api } from '../../lib/api/api';
import { identifyTodoCount } from './identifyCounts';
import { careNavGroups, careViewTitle, workModules, type CareNavGroup, type CareNavItem, type CareViewId, type WorkTabsInput } from './workTabs';
import { DrilldownRailPortal, useDrilldownRailContext, type DrilldownReturn } from '../../app/shell/DrilldownRail';
import { MaintenanceControl } from './MaintenanceControl';
import { CareRail } from './CareRail';
import styles from './CareShell.module.css';

const LazySheet = lazy(() => import('../../ui/primitives/Sheet').then((m) => ({ default: m.Sheet })));

interface QueueCountResponse {
  items: unknown[];
  total?: number;
}

export interface CareBreadcrumb {
  label: string;
  to: string;
}

/** Shared hook computing live Care navigation groups & counts for /work and /plans. */
export function useCareNavData(enabled = true) {
  const { libraryId } = useCurrentLibrary();
  const activeLib = enabled ? libraryId : undefined;
  const owner = useCan('system.manage');
  const editor = useCan('library.edit');
  const facets = useFacets();
  const modules = workModules(facets.data?.modules, facets.isError);
  const lidarrOn = modules['lidarr'] ?? null;
  const autotaggerOn = modules['autotagger'] ?? null;

  const { data: queueData } = useQuery({
    queryKey: ['queue', libraryId],
    queryFn: () => api.get<QueueCountResponse>(`/libraries/${libraryId}/queue?limit=1`),
    enabled: !!activeLib,
  });
  const { data: stats } = useIdentifyStats(activeLib);
  const { data: gapsData } = useGapCounts(activeLib);
  const { data: inboxData } = useInbox(owner ? activeLib : undefined);

  const counts = useMemo(() => {
    const c = gapsData?.counts;
    const attention = c
      ? (c['incomplete_album'] ?? 0) + (c['duplicate'] ?? 0) + (c['missing_album'] ?? 0) + (c['one_file_album'] ?? 0) + (c['quality'] ?? 0)
      : 0;
    return {
      queue: queueData?.total ?? 0,
      identify: identifyTodoCount(stats) ?? 0,
      attention,
      tasks: gapsData?.tasks?.todo ?? 0,
      inbox: inboxData?.items.filter((i) => i.state === 'inbox').length ?? 0,
    };
  }, [queueData, stats, gapsData, inboxData]);

  const input: WorkTabsInput = useMemo(
    () => ({ owner, editor, lidarrOn, autotaggerOn, counts }),
    [owner, editor, lidarrOn, autotaggerOn, counts],
  );
  const groups = useMemo(() => careNavGroups(input), [input]);

  return { owner, editor, modules, lidarrOn, autotaggerOn, counts, input, groups };
}

export interface CareViewSwitcherProps {
  groups: readonly CareNavGroup[];
  current: CareViewId;
  activeLabel: string;
  activeCount?: number | null | undefined;
  onSelect?: ((item: CareNavItem) => void) | undefined;
  preventNavigation?: boolean;
}

/** Mobile/tablet (<=900px) Care view-switcher trigger + grouped bottom sheet. */
export function CareViewSwitcher({
  groups,
  current,
  activeLabel,
  activeCount,
  onSelect,
  preventNavigation = false,
}: CareViewSwitcherProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={styles.switcherTrigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <span className={styles.switcherLabel}>{activeLabel}</span>
        {activeCount !== undefined && activeCount !== null && activeCount > 0 && (
          <span className={styles.switcherCount}>({activeCount.toLocaleString()})</span>
        )}
        <svg className={styles.switcherCaret} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      {open && (
        <Suspense fallback={null}>
          <LazySheet open={open} onOpenChange={setOpen} side="bottom" title="Library care views" returnFocus={triggerRef}>
            <CareRail
              variant="sheet"
              groups={groups}
              current={current}
              preventNavigation={preventNavigation}
              onSelect={(item) => {
                setOpen(false);
                onSelect?.(item);
              }}
            />
          </LazySheet>
        </Suspense>
      )}
    </>
  );
}

export interface CareWorkspaceProps {
  active: CareViewId;
  /** Optional custom heading text (defaults to careViewTitle(active)). */
  title?: string;
  /** Optional custom heading node (e.g., PlanPage inline rename + status badge). */
  titleNode?: ReactNode;
  /** Optional muted item count beside the title (e.g., "12 items"). */
  itemCount?: string | number | null;
  /** Optional parent breadcrumb above/beside the title (e.g., Tag changes /). */
  breadcrumb?: CareBreadcrumb | null;
  /** Header right-aligned actions (defaults to MaintenanceControl). Pass null to omit. */
  actions?: ReactNode;
  /** 'split' fills full viewport height for 2-pane workbenches; 'scroll' pads a scrollable stage. */
  layout?: 'split' | 'scroll';
  /** Optional pre-computed groups (WorkPage already calls useCareNavData). */
  groups?: readonly CareNavGroup[];
  children: ReactNode;
}

/** Connected Library Care workspace used by /work, /plans, and /plans/:id. */
export function CareWorkspace({
  active,
  title,
  titleNode,
  itemCount,
  breadcrumb,
  actions,
  layout = 'scroll',
  groups: providedGroups,
  children,
}: CareWorkspaceProps) {
  const nav = useCareNavData(!providedGroups);
  const groups = providedGroups ?? nav.groups;
  const railCtx = useDrilldownRailContext();
  const returnTo: DrilldownReturn = railCtx?.returnTo ?? { pathname: '/' };

  const activeItem = useMemo(
    () => groups.flatMap((g) => g.items).find((i) => i.id === active),
    [groups, active],
  );
  const heading = title ?? careViewTitle(active);
  const countText = typeof itemCount === 'number'
    ? `${itemCount.toLocaleString()} ${itemCount === 1 ? 'item' : 'items'}`
    : itemCount ?? null;
  const resolvedActions = actions === undefined ? <MaintenanceControl /> : actions;

  return (
    <>
      <DrilldownRailPortal kind="care">
        <CareRail variant="rail" returnTo={returnTo} groups={groups} current={active} />
      </DrilldownRailPortal>

      <div
        className={layout === 'split' ? styles.workspaceSplit : styles.workspaceScroll}
        data-care-shell=""
        data-care-split={layout === 'split' ? '' : undefined}
      >
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            <div className={styles.mobileSwitcher}>
              <CareViewSwitcher
                groups={groups}
                current={active}
                activeLabel={activeItem?.label ?? heading}
                activeCount={activeItem?.count}
              />
            </div>
            <div className={styles.titleBlock}>
              {breadcrumb && (
                <nav className={styles.breadcrumb} aria-label="Breadcrumb">
                  <Link to={breadcrumb.to as never} className={styles.breadcrumbLink}>{breadcrumb.label}</Link>
                  <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
                </nav>
              )}
              {titleNode ? (
                <div className={styles.titleCustom}>{titleNode}</div>
              ) : (
                <h1 className={styles.title}>{heading}</h1>
              )}
              {countText && <span className={styles.itemCount}>{countText}</span>}
            </div>
          </div>
          {resolvedActions && <div className={styles.headerActions}>{resolvedActions}</div>}
        </header>

        <div className={layout === 'split' ? styles.stageSplit : styles.stageScroll}>
          {children}
        </div>
      </div>
    </>
  );
}

export interface CareShellProps {
  groups: readonly CareNavGroup[];
  active: CareViewId;
  title?: string;
  titleNode?: ReactNode;
  itemCount?: string | number | null;
  breadcrumb?: CareBreadcrumb | null;
  /** Optional center header element (e.g., FloatingSearchTrigger preview in stories). */
  center?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  layout?: 'split' | 'scroll';
  onSelect?: (item: CareNavItem) => void;
  onBack?: () => void;
  children: ReactNode;
}

/**
 * Pure presentation frame for Storybook stories: renders the 236px Care rail
 * + docked footer + flush main header + split/scroll stage on desktop, and
 * collapses to the CareViewSwitcher top bar on <=900px.
 */
export function CareShell({
  groups,
  active,
  title,
  titleNode,
  itemCount,
  breadcrumb,
  center,
  actions,
  footer,
  layout = 'split',
  onSelect,
  onBack,
  children,
}: CareShellProps) {
  const activeItem = groups.flatMap((g) => g.items).find((i) => i.id === active);
  const heading = title ?? careViewTitle(active);
  const countText = typeof itemCount === 'number'
    ? `${itemCount.toLocaleString()} ${itemCount === 1 ? 'item' : 'items'}`
    : itemCount ?? null;

  return (
    <div className={styles.storyShell} data-care-shell="">
      <aside className={styles.storyRail}>
        <CareRail
          variant="rail"
          groups={groups}
          current={active}
          preventNavigation
          {...(onSelect ? { onSelect } : {})}
          {...(onBack ? { onBack } : {})}
        />
        {footer}
      </aside>

      <div className={layout === 'split' ? styles.storyMainSplit : styles.storyMainScroll}>
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            <div className={styles.mobileSwitcher}>
              <CareViewSwitcher
                groups={groups}
                current={active}
                activeLabel={activeItem?.label ?? heading}
                activeCount={activeItem?.count}
                preventNavigation
                {...(onSelect ? { onSelect } : {})}
              />
            </div>
            <div className={styles.titleBlock}>
              {breadcrumb && (
                <nav className={styles.breadcrumb} aria-label="Breadcrumb">
                  <Link to={breadcrumb.to as never} className={styles.breadcrumbLink}>{breadcrumb.label}</Link>
                  <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
                </nav>
              )}
              {titleNode ? (
                <div className={styles.titleCustom}>{titleNode}</div>
              ) : (
                <h1 className={styles.title}>{heading}</h1>
              )}
              {countText && <span className={styles.itemCount}>{countText}</span>}
            </div>
          </div>
          {center && <div className={styles.headerCenter}>{center}</div>}
          {actions && <div className={styles.headerActions}>{actions}</div>}
        </header>

        <div className={layout === 'split' ? styles.stageSplit : styles.stageScroll}>
          {children}
        </div>
      </div>
    </div>
  );
}
