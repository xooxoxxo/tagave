/**
 * Album grid filter rail (spec BRW-1 + Track 4 Focus 2.0): one section per
 * dimension with facet counts over the current result set. Multi-value
 * dimensions support three-state Include (+) / Exclude (NOT) / Off rows.
 * Every choice is written to the URL by the page.
 */
import { useEffect, useState } from 'react';
import {
  EXCLUDE_KEY_FOR,
  type AlbumFilterCounts,
  type AlbumsQuery,
  type IncludeMultiFilterKey,
  type SavedView,
} from '@tagave/shared';
import { multiTriState, type FilterTriState } from './albumsSearch';
import { plural } from './qualityFlags';
import { Button, KebabIcon, Menu, type MenuItem } from '../../ui/primitives';
import styles from './FilterRail.module.css';

export interface FilterRailProps {
  query: AlbumsQuery;
  facets: AlbumFilterCounts | undefined;
  savedViews: SavedView[] | undefined;
  activeCount: number;
  /** Set one value of a multi-select dimension to include, exclude, or off. */
  onTriState: (key: IncludeMultiFilterKey, value: string | number, next: FilterTriState) => void;
  /** Replace a single-select dimension (undefined clears it). */
  onSet: (key: 'decided' | 'review' | 'owned' | 'liked' | 'played', value: string | undefined) => void;
  /** Update numeric year bounds (undefined clears the bound). */
  onYearRange: (from: number | undefined, to: number | undefined) => void;
  onClear: () => void;
  onApplyView: (view: SavedView) => void;
  onSaveView: () => void;
  onDeleteView: (id: string) => void;
  /** Playback actions on Saved Views (shown when a player server answers). */
  canPlay?: boolean;
  onPlayView?: (view: SavedView, mode: 'order' | 'shuffle') => void;
  onPlayViewNext?: (view: SavedView) => void;
  /** Navidrome .nsp export and opt-in disk sync actions on Saved Views. */
  onDownloadViewNsp?: (view: SavedView) => void;
  nspSyncEnabled?: boolean;
  onToggleViewNspSync?: (view: SavedView, enabled: boolean) => void;
  /** Maintenance: offer the curation filters (identification, needs attention, match kind) */
  curation?: boolean;
  /** beside the list (a desktop), or the body of the phone's filter sheet */
  variant?: 'rail' | 'sheet';
}

const STATE_LABEL: Record<string, string> = {
  matched: 'Matched', needs_review: 'Needs review', unidentified: 'Unidentified', pending: 'Pending', as_is: 'Kept as-is', ignored: 'Ignored',
};
const FORMAT_LABEL: Record<string, string> = { lossless: 'Lossless', lossy: 'Lossy', mixed: 'Mixed' };
const RESOLUTION_LABEL: Record<string, string> = { hi_res: 'Hi-Res', dsd: 'DSD', cd: 'CD quality', lossy: 'Lossy' };
const PLAYED_LABEL: Record<string, string> = {
  unplayed: 'Unplayed',
  played: 'Played',
  played_90d: 'Played in 90 days',
  stale_1y: 'Not played in 1 year',
};
const REVIEW_LABEL: Record<string, string> = { reviewed: 'Reviewed', unreviewed: 'Unreviewed', rated: 'Rated', listened: 'Listened' };
const GAP_LABEL: Record<string, string> = { incomplete_album: 'Incomplete', duplicate: 'Duplicate', quality: 'Quality flags', none: 'No open issues' };
const OWNED_LABEL: Record<string, string> = { both: 'Also on physical', digital: 'Digital only' };
const LIKED_LABEL: Record<string, string> = { yes: 'Liked' };
const DECIDED_LABEL: Record<string, string> = {
  auto_strong: 'Auto (strong)', chip_rule: 'Auto (chip rule)', first_candidate: 'Auto (first candidate)', by_me: 'Accepted by me', manual_mbid: 'Manual MBID', model: 'Auto (model)',
};

type FacetItem = { value: string; label?: string | undefined; count: number };

const regionNames = typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
  ? new Intl.DisplayNames(['en'], { type: 'region' })
  : null;

function countryLabel(code: string): string {
  const upper = code.toUpperCase();
  if (upper === 'XW') return 'Worldwide';
  if (upper === 'XE') return 'Europe';
  try {
    const name = regionNames?.of(upper);
    return name && name !== upper ? `${name} (${upper})` : upper;
  } catch {
    return upper;
  }
}

/**
 * Show the full label as a native tooltip only when the row cuts it off. A
 * label that fits needs no tooltip; one that repeats it just covers the next row.
 */
function titleIfTruncated(event: React.PointerEvent<HTMLElement>) {
  const row = event.currentTarget;
  const label = row.querySelector<HTMLElement>('[data-option-label]');
  if (!label) return;
  if (label.scrollWidth > label.clientWidth) row.title = label.textContent ?? '';
  else row.removeAttribute('title');
}

function Section({ title, count, children, defaultOpen = true }: {
  title: string; count?: number; children: React.ReactNode; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={styles.section}>
      <button type="button" className={styles.sectionHead} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span>{title}{count ? <span className={styles.badge}>{count}</span> : null}</span>
        <span className={styles.chevron}>{open ? '▾' : '▸'}</span>
      </button>
      {open && <div className={styles.options}>{children}</div>}
    </section>
  );
}

/** Three-state Focus 2.0 list: click row to Include / Clear, inline minus button to Exclude (NOT). */
function TriStateOptions({ items, labels, stateOf, onChange, hideZero = true }: {
  items: FacetItem[] | undefined;
  labels?: Record<string, string>;
  stateOf: (value: string) => FilterTriState;
  onChange: (value: string, next: FilterTriState) => void;
  hideZero?: boolean;
}) {
  if (!items) return <div className={styles.muted}>…</div>;
  const visible = items.filter((i) => !hideZero || i.count > 0 || stateOf(i.value) !== 'off');
  if (visible.length === 0) return <div className={styles.muted}>none</div>;
  return (
    <>
      {visible.map((i) => {
        const state = stateOf(i.value);
        const rawLabel = i.label ?? labels?.[i.value] ?? i.value;
        const shownLabel = state === 'exclude' ? `Not ${rawLabel}` : rawLabel;
        const rowClass = state === 'include'
          ? styles.triRowIncluded
          : state === 'exclude'
            ? styles.triRowExcluded
            : styles.triRow;
        return (
          <div key={i.value} className={rowClass} onPointerEnter={titleIfTruncated}>
            <button
              type="button"
              className={styles.triMain}
              aria-pressed={state !== 'off'}
              onClick={() => onChange(i.value, state === 'off' ? 'include' : 'off')}
            >
              {state === 'exclude'
                ? <span className={styles.excludeDot} aria-hidden="true" />
                : <span className={state === 'include' ? styles.includeBoxOn : styles.includeBox} aria-hidden="true">{state === 'include' ? '+' : ''}</span>}
              <span className={styles.optionLabel} data-option-label>{shownLabel}</span>
              <span className={styles.count}>{i.count.toLocaleString()}</span>
            </button>
            <button
              type="button"
              className={state === 'exclude' ? styles.excludeKeyActive : styles.excludeKey}
              aria-label={state === 'exclude' ? `Clear Not ${rawLabel}` : `Exclude ${rawLabel}`}
              aria-pressed={state === 'exclude'}
              title={state === 'exclude' ? `Clear Not ${rawLabel}` : `Exclude ${rawLabel}`}
              onClick={() => onChange(i.value, state === 'exclude' ? 'off' : 'exclude')}
            >
              −
            </button>
          </div>
        );
      })}
    </>
  );
}

/** Radio-style list: picking a value replaces the previous one, clicking it again clears. */
function SingleOptions({ items, labels, current, onPick, hideZero = true }: {
  items: FacetItem[] | undefined;
  labels?: Record<string, string>;
  current: string | undefined;
  onPick: (value: string | undefined) => void;
  hideZero?: boolean;
}) {
  if (!items) return <div className={styles.muted}>…</div>;
  const visible = items.filter((i) => !hideZero || i.count > 0 || current === i.value);
  if (visible.length === 0) return <div className={styles.muted}>none</div>;
  return (
    <>
      {visible.map((i) => {
        const active = current === i.value;
        const label = i.label ?? labels?.[i.value] ?? i.value;
        return (
          <button
            type="button"
            key={i.value}
            className={active ? styles.optionActive : styles.option}
            aria-pressed={active}
            onClick={() => onPick(active ? undefined : i.value)}
            onPointerEnter={titleIfTruncated}
          >
            <span className={styles.optionLabel} data-option-label>{label}</span>
            <span className={styles.count}>{i.count.toLocaleString()}</span>
          </button>
        );
      })}
    </>
  );
}

function YearRangeInputs({
  yearFrom,
  yearTo,
  bounds,
  onChange,
}: {
  yearFrom: number | undefined;
  yearTo: number | undefined;
  bounds: { min: number | null; max: number | null } | undefined;
  onChange: (from: number | undefined, to: number | undefined) => void;
}) {
  const [fromText, setFromText] = useState(yearFrom != null ? String(yearFrom) : '');
  const [toText, setToText] = useState(yearTo != null ? String(yearTo) : '');
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => { setFromText(yearFrom != null ? String(yearFrom) : ''); }, [yearFrom]);
  useEffect(() => { setToText(yearTo != null ? String(yearTo) : ''); }, [yearTo]);

  const parseYear = (raw: string): number | undefined | 'invalid' => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1900 || n > 2100) return 'invalid';
    return n;
  };

  const commit = (nextFromRaw: string, nextToRaw: string) => {
    const f = parseYear(nextFromRaw);
    const t = parseYear(nextToRaw);
    if (f === 'invalid' || t === 'invalid') {
      setErr('Use years between 1900 and 2100.');
      return;
    }
    if (f !== undefined && t !== undefined && f > t) {
      setErr('From year must be before To year.');
      return;
    }
    setErr(null);
    if (f !== yearFrom || t !== yearTo) onChange(f, t);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit(fromText, toText);
    }
  };

  return (
    <div className={styles.yearRangeWrap}>
      <div className={styles.yearRange}>
        <label className={styles.yearField}>
          <span className={styles.srOnly}>From year</span>
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={4}
            className={styles.yearInput}
            placeholder={bounds?.min ? `From ${bounds.min}` : 'From'}
            aria-label="From year"
            value={fromText}
            onChange={(e) => setFromText(e.currentTarget.value.replace(/[^0-9]/g, ''))}
            onBlur={() => commit(fromText, toText)}
            onKeyDown={onKeyDown}
          />
        </label>
        <span className={styles.yearSep} aria-hidden="true">to</span>
        <label className={styles.yearField}>
          <span className={styles.srOnly}>To year</span>
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={4}
            className={styles.yearInput}
            placeholder={bounds?.max ? `To ${bounds.max}` : 'To'}
            aria-label="To year"
            value={toText}
            onChange={(e) => setToText(e.currentTarget.value.replace(/[^0-9]/g, ''))}
            onBlur={() => commit(fromText, toText)}
            onKeyDown={onKeyDown}
          />
        </label>
      </div>
      {err && <div className={styles.yearError} role="alert">{err}</div>}
    </div>
  );
}

export function FilterRail({
  query,
  facets,
  savedViews,
  activeCount,
  onTriState,
  onSet,
  onYearRange,
  onClear,
  onApplyView,
  onSaveView,
  onDeleteView,
  canPlay = false,
  onPlayView,
  onPlayViewNext,
  onDownloadViewNsp,
  nspSyncEnabled = false,
  onToggleViewNspSync,
  curation = true,
  variant = 'rail',
}: FilterRailProps) {
  const [genreQuery, setGenreQuery] = useState('');
  const [labelQuery, setLabelQuery] = useState('');
  const [countryQuery, setCountryQuery] = useState('');

  const genres = facets?.genres.filter((g) => !genreQuery || g.value.toLowerCase().includes(genreQuery.toLowerCase()) || (g.label ?? '').toLowerCase().includes(genreQuery.toLowerCase()));
  const labels = facets?.labels.filter((l) => !labelQuery || l.value.toLowerCase().includes(labelQuery.toLowerCase()));
  const countries = facets?.countries
    ?.map((c) => ({ ...c, label: countryLabel(c.value) }))
    .filter((c) => !countryQuery || c.value.toLowerCase().includes(countryQuery.toLowerCase()) || c.label.toLowerCase().includes(countryQuery.toLowerCase()));

  const stateOf = (key: IncludeMultiFilterKey) => (value: string) =>
    multiTriState(query, key, key === 'decade' ? Number(value) : value);
  const setTri = (key: IncludeMultiFilterKey) => (value: string, next: FilterTriState) =>
    onTriState(key, key === 'decade' ? Number(value) : value, next);
  const dimCount = (key: IncludeMultiFilterKey) =>
    (query[key]?.length ?? 0) + (query[EXCLUDE_KEY_FOR[key]]?.length ?? 0);

  const decadeYearCount = dimCount('decade') + (query.year_from !== undefined ? 1 : 0) + (query.year_to !== undefined ? 1 : 0);

  const viewMenuItems = (v: SavedView): MenuItem[] => {
    const items: MenuItem[] = [];
    if (canPlay && onPlayView) {
      items.push({ key: 'play', label: 'Play', onSelect: () => onPlayView(v, 'order') });
      items.push({ key: 'shuffle', label: 'Shuffle', onSelect: () => onPlayView(v, 'shuffle') });
    }
    if (canPlay && onPlayViewNext) {
      items.push({ key: 'next', label: 'Play next', onSelect: () => onPlayViewNext(v) });
    }
    if (onDownloadViewNsp) {
      items.push({
        key: 'download-nsp',
        label: 'Download .nsp',
        separated: items.length > 0,
        onSelect: () => onDownloadViewNsp(v),
      });
    }
    if (nspSyncEnabled && onToggleViewNspSync) {
      items.push({
        key: 'sync-nsp',
        label: v.nspSync ? 'Stop .nsp sync' : 'Sync .nsp',
        checked: v.nspSync,
        onSelect: () => onToggleViewNspSync(v, !v.nspSync),
      });
    }
    items.push({
      key: 'delete',
      label: 'Delete view',
      tone: 'danger',
      separated: items.length > 0,
      onSelect: () => onDeleteView(v.id),
    });
    return items;
  };

  return (
    <aside className={variant === 'sheet' ? styles.railSheet : styles.rail}>
      {(variant === 'sheet' || activeCount > 0) && (
        <div className={styles.railHead}>
          {variant === 'sheet' && <span className={styles.total}>{facets ? plural(facets.total, 'album') : '…'}</span>}
          {activeCount > 0 && <Button variant="quiet" size="sm" onClick={onClear}>Clear {activeCount}</Button>}
        </div>
      )}

      <Section title="Saved views">
        {savedViews && savedViews.length > 0 ? savedViews.map((v) => (
          <div key={v.id} className={styles.viewRow}>
            <button type="button" className={styles.option} onClick={() => onApplyView(v)} onPointerEnter={titleIfTruncated}>
              <span className={styles.optionLabel} data-option-label>{v.name}</span>
              {v.nspSync && (
                <span
                  className={v.nspError ? styles.syncDotError : styles.syncDot}
                  title={v.nspError ? `Sync error: ${v.nspError}` : v.nspSyncedAt ? 'Synced as .nsp' : 'Sync queued'}
                  aria-label={v.nspError ? 'Sync error' : 'Synced as .nsp'}
                />
              )}
            </button>
            <Menu
              label={`Actions for ${v.name}`}
              items={viewMenuItems(v)}
              icon={<KebabIcon />}
            />
          </div>
        )) : <div className={styles.muted}>No saved views yet</div>}
        <Button variant="secondary" size="sm" className={styles.saveView} onClick={onSaveView} disabled={activeCount === 0 && !query.sort}>
          Save current view…
        </Button>
      </Section>

      {facets?.liked && (
        <Section title="Likes">
          <SingleOptions items={facets.liked} labels={LIKED_LABEL} current={query.liked} onPick={(v) => onSet('liked', v)} hideZero={false} />
        </Section>
      )}
      {curation && (
        <Section title="Identification" count={dimCount('state')}>
          <TriStateOptions items={facets?.states} labels={STATE_LABEL} stateOf={stateOf('state')} onChange={setTri('state')} />
        </Section>
      )}
      <Section title="Resolution" count={dimCount('resolution')}>
        <TriStateOptions items={facets?.resolutions} labels={RESOLUTION_LABEL} stateOf={stateOf('resolution')} onChange={setTri('resolution')} />
      </Section>
      <Section title="Format" count={dimCount('format')}>
        <TriStateOptions items={facets?.formats} labels={FORMAT_LABEL} stateOf={stateOf('format')} onChange={setTri('format')} />
        <div className={styles.subhead}>containers</div>
        <TriStateOptions
          items={facets?.containers?.map((c) => ({ ...c, label: c.value.toUpperCase() }))}
          stateOf={stateOf('format')}
          onChange={setTri('format')}
        />
      </Section>
      <Section title="Release type" count={dimCount('release_type')}>
        <TriStateOptions items={facets?.releaseTypes} stateOf={stateOf('release_type')} onChange={setTri('release_type')} />
      </Section>
      <Section title="Decade / Year" count={decadeYearCount}>
        <YearRangeInputs
          yearFrom={query.year_from}
          yearTo={query.year_to}
          bounds={facets?.yearBounds}
          onChange={onYearRange}
        />
        <TriStateOptions items={facets?.decades} stateOf={stateOf('decade')} onChange={setTri('decade')} />
      </Section>
      <Section title="Played" count={query.played ? 1 : 0}>
        <SingleOptions items={facets?.played} labels={PLAYED_LABEL} current={query.played} onPick={(v) => onSet('played', v)} hideZero={false} />
      </Section>
      <Section title="Genre & style" count={dimCount('genre')}>
        {facets && facets.genres.length > 8 && (
          <input className={styles.filterInput} placeholder="Filter genres…" value={genreQuery} onChange={(e) => setGenreQuery(e.target.value)} />
        )}
        <TriStateOptions items={genres} stateOf={stateOf('genre')} onChange={setTri('genre')} />
      </Section>
      <Section title="Label" count={dimCount('label')} defaultOpen={false}>
        {facets && facets.labels.length > 8 && (
          <input className={styles.filterInput} placeholder="Filter labels…" value={labelQuery} onChange={(e) => setLabelQuery(e.target.value)} />
        )}
        <TriStateOptions items={labels} stateOf={stateOf('label')} onChange={setTri('label')} />
      </Section>
      <Section title="Country" count={dimCount('country')} defaultOpen={false}>
        {facets?.countries && facets.countries.length > 8 && (
          <input className={styles.filterInput} placeholder="Filter countries…" value={countryQuery} onChange={(e) => setCountryQuery(e.target.value)} />
        )}
        <TriStateOptions items={countries} stateOf={stateOf('country')} onChange={setTri('country')} />
      </Section>
      {curation && (
        <Section title="Needs attention" count={dimCount('gap')}>
          <TriStateOptions items={facets?.gaps} labels={GAP_LABEL} stateOf={stateOf('gap')} onChange={setTri('gap')} hideZero={false} />
        </Section>
      )}
      <Section title="Collection">
        <SingleOptions items={facets?.owned} labels={OWNED_LABEL} current={query.owned} onPick={(v) => onSet('owned', v)} hideZero={false} />
      </Section>
      <Section title="Reviews & listens">
        <SingleOptions items={facets?.review} labels={REVIEW_LABEL} current={query.review} onPick={(v) => onSet('review', v)} hideZero={false} />
      </Section>
      {curation && (
        <Section title="Match kind" defaultOpen={false}>
          <SingleOptions items={facets?.decided} labels={DECIDED_LABEL} current={query.decided} onPick={(v) => onSet('decided', v)} />
        </Section>
      )}
    </aside>
  );
}
