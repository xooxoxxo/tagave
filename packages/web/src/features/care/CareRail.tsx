/**
 * Dedicated 236px Library Care drilldown rail (§5.1) and <=900px grouped
 * view-switcher sheet.
 *
 * Desktop rail layout:
 *   ← Back to tagave
 *   Library care
 *   TRIAGE
 *     Review matches       42
 *     Resolve gaps         12
 *     Identify             98
 *     Tasks                 5
 *   AUTOMATION
 *     Autotagger
 *     Genre mapping
 *   FILES & JOBS
 *     Inbox                 3
 *     Organize / Moved / Deleting / Getting / Tag changes / Activity
 */
import { useLayoutEffect, useRef } from 'react';
import { Link } from '@tanstack/react-router';
import type { DrilldownReturn } from '../../app/shell/DrilldownRail';
import type { CareNavGroup, CareNavItem, CareViewId } from './workTabs';
import styles from './CareRail.module.css';

export interface CareRailProps {
  /** 'rail' (desktop 236px sidebar) or 'sheet' (<=900px view-switcher bottom sheet). */
  variant?: 'rail' | 'sheet';
  /** Destination for "← Back to tagave" in desktop rail mode. */
  returnTo?: DrilldownReturn;
  /** Optional click handler for Back (stories). */
  onBack?: () => void;
  groups: readonly CareNavGroup[];
  current: CareViewId;
  /** Called when an item is clicked (closes mobile sheet, or drives static stories). */
  onSelect?: (item: CareNavItem) => void;
  /** Intercepts Link navigation in static Storybook stories. */
  preventNavigation?: boolean;
}

export function CareRail({
  variant = 'rail',
  returnTo = { pathname: '/' },
  onBack,
  groups,
  current,
  onSelect,
  preventNavigation = false,
}: CareRailProps) {
  const scrollRef = useActiveInView<HTMLDivElement>(current);
  const isSheet = variant === 'sheet';

  const handleClick = (item: CareNavItem, e: React.MouseEvent) => {
    if (preventNavigation) e.preventDefault();
    onSelect?.(item);
  };

  return (
    <div className={isSheet ? styles.sheet : styles.rail}>
      {!isSheet && (
        <>
          {onBack ? (
            <button type="button" className={styles.backLink} onClick={onBack}>
              <BackArrow />
              <span>Back to tagave</span>
            </button>
          ) : (
            <Link
              to={returnTo.pathname as never}
              {...(returnTo.search ? { search: returnTo.search as never } : {})}
              className={styles.backLink}
            >
              <BackArrow />
              <span>Back to tagave</span>
            </Link>
          )}
          <p className={styles.railTitle}>Library care</p>
        </>
      )}

      <div ref={scrollRef} className={styles.scroll}>
        <nav aria-label="Library care views">
          {groups.map((group) => (
            <div key={group.id} className={styles.group}>
              <p className={styles.groupLabel}>{group.label}</p>
              {group.items.map((item) => {
                const active = item.id === current;
                return (
                  <Link
                    key={item.id}
                    to={item.to as never}
                    {...(item.search ? { search: item.search as never } : {})}
                    className={active ? styles.itemActive : styles.item}
                    aria-current={active ? 'page' : undefined}
                    onClick={(e) => handleClick(item, e)}
                  >
                    <span className={styles.itemLabel}>{item.label}</span>
                    {item.count !== undefined && item.count > 0 && (
                      <span className={styles.itemCount}>{item.count.toLocaleString()}</span>
                    )}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
      </div>
    </div>
  );
}

function BackArrow() {
  return (
    <svg className={styles.backIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19 12H5" />
      <path d="m11 18-6-6 6-6" />
    </svg>
  );
}

/** Keeps the active Care view link visible when the rail scrolls on its own. */
function useActiveInView<T extends HTMLElement>(key: CareViewId) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const scroller = ref.current;
    const active = scroller?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!scroller || !active || scroller.scrollHeight <= scroller.clientHeight) return;
    const top = active.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (bottom > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = bottom - scroller.clientHeight;
  }, [key]);
  return ref;
}
