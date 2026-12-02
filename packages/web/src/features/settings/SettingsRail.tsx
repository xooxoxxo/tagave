/**
 * Dedicated Settings drilldown rail (240px desktop sidebar) and Settings
 * index list (<=900px phone/tablet).
 *
 * Desktop rail layout:
 *   ← Back to tagave
 *   [ Search settings          / ]
 *   PERSONAL
 *     Account & security
 *     Appearance
 *     ...
 *   SERVER (omitted completely for Listeners)
 *     Library
 *     ...
 *     Updates  •
 *     Status
 *
 * When a query is entered, shows cross-scope matches across Personal, Server,
 * Module sub-pages, and the quiet Autotagger Library care cross-link.
 */
import { useLayoutEffect, useRef } from 'react';
import { Link } from '@tanstack/react-router';
import type { DrilldownReturn } from '../../app/shell/DrilldownRail';
import type { SearchHit } from './settingsIndex';
import { ChevronRightIcon } from '../../ui/primitives';
import { SettingsSearch } from './SettingsSearch';
import styles from './SettingsRail.module.css';

export interface SettingsRailProps {
  /** 'rail' (desktop 240px sidebar) or 'list' (<=900px Settings index page). */
  variant?: 'rail' | 'list';
  /** Destination for "← Back to tagave" in desktop rail mode. */
  returnTo?: DrilldownReturn;
  /** Optional click handler for Back (stories). */
  onBack?: () => void;
  query: string;
  onQueryChange: (query: string) => void;
  /** Filtered results from searchSettings(). */
  hits: readonly SearchHit[];
  /** Currently active section slug (null on <=900px list view). */
  current: string | null;
  /** Owner-only update dot on Updates. */
  updateAvailable?: boolean;
  /** Called when a search hit is picked so the page can scroll/highlight its matching row. */
  onPickMatch?: (hit: SearchHit) => void;
  /** Optional static-story navigation interceptor. */
  onNavigate?: (hit: SearchHit) => void;
}

export function SettingsRail({
  variant = 'rail',
  returnTo = { pathname: '/' },
  onBack,
  query,
  onQueryChange,
  hits,
  current,
  updateAvailable = false,
  onPickMatch,
  onNavigate,
}: SettingsRailProps) {
  const scrollRef = useActiveInView<HTMLDivElement>(current);
  const searching = query.trim().length > 0;
  const isList = variant === 'list';

  const personalHits = hits.filter((h) => h.scope === 'personal');
  const serverHits = hits.filter((h) => h.scope === 'server');

  const handleClick = (hit: SearchHit, e: React.MouseEvent) => {
    if (onNavigate) {
      e.preventDefault();
      onNavigate(hit);
    }
    if (searching) onPickMatch?.(hit);
  };

  const renderSectionLink = (hit: SearchHit) => {
    const active = !isList && hit.section === current;
    const hasDot = hit.section === 'updates' && updateAvailable;
    return (
      <Link
        key={hit.id}
        to={hit.to as never}
        {...(hit.search ? { search: hit.search as never } : {})}
        className={active ? styles.itemActive : styles.item}
        aria-current={active ? 'page' : undefined}
        onClick={(e) => handleClick(hit, e)}
      >
        <span className={styles.itemLabel}>{hit.label}</span>
        {isList ? (
          <span className={styles.itemRight}>
            {hasDot && <span className={styles.updateDot} aria-label="Update available" />}
            <span className={styles.chevron} aria-hidden="true"><ChevronRightIcon /></span>
          </span>
        ) : (
          hasDot && <span className={styles.updateDot} aria-label="Update available" />
        )}
      </Link>
    );
  };

  const renderSearchHit = (hit: SearchHit) => {
    const active = !isList && hit.scope !== 'care' && hit.id === current;
    const hasDot = hit.section === 'updates' && updateAvailable;
    const detail = formatDetail(hit);
    return (
      <Link
        key={hit.id}
        to={hit.to as never}
        {...(hit.search ? { search: hit.search as never } : {})}
        className={active ? styles.resultItemActive : styles.resultItem}
        aria-current={active ? 'page' : undefined}
        onClick={(e) => handleClick(hit, e)}
      >
        <span className={styles.resultRow}>
          <span className={styles.resultTitle}>{hit.label}</span>
          {hasDot && <span className={styles.updateDot} aria-label="Update available" />}
        </span>
        {detail && <span className={styles.resultDetail}>{detail}</span>}
      </Link>
    );
  };

  return (
    <div className={isList ? styles.list : styles.rail}>
      {!isList && (
        onBack ? (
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
        )
      )}

      <SettingsSearch
        className={styles.search}
        value={query}
        onChange={onQueryChange}
        slashShortcut={!isList}
      />

      <div ref={scrollRef} className={styles.scroll}>
        <nav aria-label="Settings sections">
          {searching ? (
            hits.length === 0 ? (
              <p className={styles.empty}>No match</p>
            ) : (
              <div className={styles.results}>
                {hits.map(renderSearchHit)}
              </div>
            )
          ) : (
            <>
              {personalHits.length > 0 && (
                <div className={styles.group}>
                  <p className={styles.groupLabel}>Personal</p>
                  {personalHits.map(renderSectionLink)}
                </div>
              )}
              {serverHits.length > 0 && (
                <div className={styles.group}>
                  <p className={styles.groupLabel}>Server</p>
                  {serverHits.map(renderSectionLink)}
                </div>
              )}
            </>
          )}
        </nav>
      </div>
    </div>
  );
}

function formatDetail(hit: SearchHit): string | null {
  if (hit.hint && hit.matches.length > 0) return `${hit.hint} · ${hit.matches.join(', ')}`;
  if (hit.hint) return hit.hint;
  if (hit.matches.length > 0) return hit.matches.join(', ');
  return null;
}

function BackArrow() {
  return (
    <svg className={styles.backIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19 12H5" />
      <path d="m11 18-6-6 6-6" />
    </svg>
  );
}

/** Keeps the active section link visible when the rail scrolls on its own. */
function useActiveInView<T extends HTMLElement>(key: string | null) {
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
