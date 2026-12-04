/**
 * The Listening ledger (`/listening`, PR 5B, ledger direction B "Cover
 * shelf", revised): one person's own listening for a window.
 *
 * - The header: Listening, the window (This month · This year · All time,
 *   and a year select from the years with listening) under the title (clear
 *   of the floating search at the top), and a "Timeline · N
 *   days" pill that opens the timeline in a sheet (right side on a desktop,
 *   from the bottom on a phone; ?view=timeline keeps it linkable).
 * - Six headline numbers on hairlines, no tiles (3 × 2 on a phone).
 * - Top albums as a cover shelf (6 across, 3 on a phone), each to its album.
 * - Top artists and Top labels: two ranked tables side by side, stacked full
 *   width on a phone.
 * - Release years: a slim strip of monochrome bars, one per year.
 *
 * An empty window still shows its zeros and None. ListeningLedgerPageView is
 * the page alone, driven by props (stories, tests); ListeningLedgerPage
 * connects it to the address and the API.
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Link, useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import type { ListeningLedgerSummary, ListeningLedgerTimelineItem, ListeningLedgerTopArtist, ListeningLedgerTopLabel, ListeningLedgerView, ListeningLedgerYearBucket } from '@tagave/shared';
import { Banner, Button, CoverArt, PageShell, SegmentedControl, Select, Table, Td, Th, type SegmentedOption } from '../../ui/primitives';
import { Sheet } from '../../ui/primitives/Sheet';
import { PHONE_QUERY, useMediaQuery } from '../../lib/hooks/useMediaQuery';
import type { ApiError } from '../../lib/api/api';
import { mergeLedgerPages, useListeningLedger } from './useListeningLedger';
import { searchForWindow, timelineNavigation, windowChoice, type LedgerSegment, type ListeningSearch } from './listeningSearch';
import styles from './ListeningLedgerPage.module.css';

const SEGMENTS: SegmentedOption<LedgerSegment>[] = [
  { value: 'month', label: 'This month' },
  { value: 'year', label: 'This year' },
  { value: 'all', label: 'All time' },
];

const count = (n: number) => n.toLocaleString('en');

/** Minutes as hours: one decimal under 100 hours, whole hours above. */
export function formatHours(minutes: number): string {
  if (minutes <= 0) return '0';
  const hours = minutes / 60;
  if (hours >= 100) return count(Math.round(hours));
  return String(Math.round(hours * 10) / 10);
}

/** The six headline numbers, in order. */
export function summaryItems(s: ListeningLedgerSummary): Array<{ value: string; label: string }> {
  return [
    { value: count(s.totalPlays), label: 'plays' },
    { value: formatHours(s.totalMinutes), label: 'hours' },
    { value: count(s.uniqueAlbums), label: 'albums' },
    { value: count(s.uniqueArtists), label: 'artists' },
    { value: count(s.firstTimeAlbums), label: 'first time' },
    { value: count(s.rediscoveredAlbums), label: 'rediscovered' },
  ];
}

/**
 * The pill: the days in the window's timeline once all of it is loaded;
 * plain "Timeline" while more pages wait (the loaded days are not the total).
 */
export const timelinePillLabel = (days: number, complete = true) => (complete ? `Timeline · ${days} ${days === 1 ? 'day' : 'days'}` : 'Timeline');

/** The years a picker offers: those with listening, and a bookmarked year without any (?window=2020), newest first. */
export function pickerYears(available: readonly number[], window: string): number[] {
  const asked = windowChoice(window).year;
  const years = new Set(available);
  if (asked) years.add(Number(asked));
  return [...years].sort((a, b) => b - a);
}

/** One slot per year from the first to the last bucket; a year without plays is an empty slot. */
export function yearSlots(buckets: readonly ListeningLedgerYearBucket[]): ListeningLedgerYearBucket[] {
  if (buckets.length === 0) return [];
  const byYear = new Map(buckets.map((b) => [b.year, b.count]));
  const first = Math.min(...buckets.map((b) => b.year));
  const last = Math.max(...buckets.map((b) => b.year));
  const slots: ListeningLedgerYearBucket[] = [];
  for (let year = first; year <= last; year++) slots.push({ year, count: byYear.get(year) ?? 0 });
  return slots;
}

/** The window's name: This month, This year, All time, or the year. */
export function windowLabel(window: string): string {
  const segment = SEGMENTS.find((s) => s.value === window);
  return typeof segment?.label === 'string' ? segment.label : window;
}

export interface TimelineDay {
  /** the local calendar date, YYYY-MM-DD */
  key: string;
  items: ListeningLedgerTimelineItem[];
}

const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The items (newest first) as local calendar days, each keeping its order. */
export function groupTimelineByDay(items: readonly ListeningLedgerTimelineItem[]): TimelineDay[] {
  const days: TimelineDay[] = [];
  for (const item of items) {
    const key = localDay(new Date(item.occurredAt));
    const last = days[days.length - 1];
    if (last?.key === key) last.items.push(item);
    else {
      const earlier = days.find((d) => d.key === key);
      if (earlier) earlier.items.push(item);
      else days.push({ key, items: [item] });
    }
  }
  return days;
}

/** "Thu 3 Dec", with the year when it is not this year (`now`: the reference date, pinned in stories). */
function dayHeading(key: string, now: Date): string {
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  const date = new Date(y, m - 1, d);
  const sameYear = y === now.getFullYear();
  return date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }).replace(',', '');
}

const clock = (iso: string) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const KIND: Record<ListeningLedgerTimelineItem['kind'], string> = { play: 'Track', album_listen: 'Album', manual_listen: 'Logged' };

/** The row's last column: its format (Vinyl, Digital), or what kind of listen it was. */
function rowFormat(item: ListeningLedgerTimelineItem): string {
  const f = item.format?.trim();
  if (f) return f.charAt(0).toLocaleUpperCase() + f.slice(1);
  return KIND[item.kind];
}

const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;

// ---- the page alone ----

export interface ListeningLedgerPageViewProps {
  /** the merged view, or null before the first answer */
  data: ListeningLedgerView | null;
  window: string;
  onWindowChange: (window: string) => void;
  timelineOpen: boolean;
  onTimelineOpenChange: (open: boolean) => void;
  hasMore: boolean;
  loadingMore: boolean;
  onShowMore: () => void;
  /** the sheet's edge: right on a desktop, bottom on a phone */
  sheetSide?: 'right' | 'bottom';
  error?: string | null;
  /** the previous window's numbers still show while the new one loads */
  busy?: boolean;
  /** the last Show more failed */
  moreError?: boolean;
  /** today, for the day headings' year (stories pin it) */
  now?: Date | undefined;
}

export function ListeningLedgerPageView(props: ListeningLedgerPageViewProps) {
  const { data, window, onWindowChange, timelineOpen, onTimelineOpenChange, hasMore, loadingMore, onShowMore, sheetSide = 'right', error = null, busy = false, moreError = false, now } = props;
  const pill = useRef<HTMLButtonElement>(null);
  const days = useMemo(() => groupTimelineByDay((data?.timeline ?? []).flatMap((d) => d.items)), [data]);
  const choice = windowChoice(window);
  const years = data ? pickerYears(data.availableYears, window) : [];
  const picker = (
    <div className={styles.picker}>
      <SegmentedControl<LedgerSegment> label="Window" options={SEGMENTS} value={choice.segment ?? ('' as LedgerSegment)} onChange={onWindowChange} />
      {years.length > 0 && (
        <Select dense aria-label="Year" className={styles.year} value={choice.year} onChange={(e) => { if (e.currentTarget.value) onWindowChange(e.currentTarget.value); }}>
          <option value="" disabled>Year</option>
          {years.map((y) => <option key={y} value={String(y)}>{y}</option>)}
        </Select>
      )}
      <Button ref={pill} variant="secondary" aria-haspopup="dialog" aria-expanded={timelineOpen} onClick={() => onTimelineOpenChange(true)} disabled={!data || busy}>
        <span className={styles.num}>{timelinePillLabel(days.length, !hasMore)}</span>
      </Button>
    </div>
  );
  return (
    <PageShell title="Listening" subtitle={picker}>
      <div className={busy ? `${styles.page} ${styles.busy}` : styles.page} data-listening-ledger="" aria-busy={busy || undefined}>
        {error && <Banner tone="danger">{error}</Banner>}
        {!data && !error && <p className={styles.muted}>Loading…</p>}
        {data && (
          <>
            <Summary summary={data.summary} />
            <TopAlbums albums={data.topAlbums} />
            <div className={styles.lists}>
              <RankTable title="Top artists" column="Artist" rows={data.topArtists} link={(r) => <Link to="/artists/$artistId" params={{ artistId: r.id }} className={styles.rowLink} dir="auto">{r.name}</Link>} />
              <RankTable title="Top labels" column="Label" rows={data.topLabels} link={(r) => <Link to="/labels/$labelId" params={{ labelId: r.id }} className={styles.rowLink} dir="auto">{r.name}</Link>} />
            </div>
            <ReleaseYears buckets={data.releaseYearHistogram} />
          </>
        )}
      </div>
      <Sheet open={timelineOpen && !!data} onOpenChange={onTimelineOpenChange} title="Timeline" labelledBy={TIMELINE_TITLE_ID} srClose={false} side={sheetSide} returnFocus={pill} className={styles.sheet}>
        <LedgerTimeline days={days} windowLabel={windowLabel(window)} hasMore={hasMore} loadingMore={loadingMore} moreError={moreError} loading={busy} now={now} onShowMore={onShowMore} onClose={() => onTimelineOpenChange(false)} />
      </Sheet>
    </PageShell>
  );
}

function Summary({ summary }: { summary: ListeningLedgerSummary }) {
  return (
    <dl className={styles.summary} aria-label="Summary">
      {summaryItems(summary).map((s) => (
        <div key={s.label} className={styles.stat}>
          <dt className={styles.statLabel}>{s.label}</dt><dd className={styles.statValue}>{s.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SectionHead({ id, title, meta }: { id: string; title: string; meta?: string | null }) {
  return (
    <div className={styles.sectionHead}>
      <h2 id={id} className={styles.sectionTitle}>{title}</h2>
      {meta && <span className={styles.sectionMeta}>{meta}</span>}
    </div>
  );
}

function TopAlbums({ albums }: { albums: ListeningLedgerView['topAlbums'] }) {
  const shown = albums.slice(0, 12);
  return (
    <section aria-labelledby="ledger-albums">
      <SectionHead id="ledger-albums" title="Top albums" meta={shown.length > 0 ? count(shown.length) : null} />
      {shown.length === 0 ? <p className={styles.none}>None</p> : (
        <ol className={styles.shelf}>
          {shown.map((a, i) => (
            <li key={a.id} className={styles.shelfItem}>
              <Link to="/albums/$albumId" params={{ albumId: a.id }} className={styles.shelfLink}>
                <span className={styles.coverBox}>
                  <CoverArt src={a.coverUrl} title={a.title} interactive />
                  <span className={styles.rank} aria-hidden="true">{i + 1}</span>
                </span>
                <span className={styles.shelfTitle} dir="auto">{a.title}</span>
                <span className={styles.shelfArtist} dir="auto">{a.artistCredit ?? 'Unknown artist'}</span>
                <span className={styles.shelfMeta}>{plural(a.plays, 'play', 'plays')}<span className={styles.shelfMinutes}> · {count(a.minutes)} min</span></span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

type Ranked = ListeningLedgerTopArtist | ListeningLedgerTopLabel;

function RankTable<T extends Ranked>({ title, column, rows, link }: { title: string; column: string; rows: readonly T[]; link: (row: T) => ReactNode }) {
  const id = `ledger-${column.toLowerCase()}s`;
  return (
    <section aria-labelledby={id} className={styles.rankSection}>
      <SectionHead id={id} title={title} />
      {rows.length === 0 ? <p className={styles.none}>None</p> : (
        <Table className={styles.rankTable}>
          {/* the widths live on the columns: the header row is screen-reader only on a desktop */}
          <colgroup>
            <col className={styles.colRank} />
            <col />
            <col className={styles.colNum} />
            <col className={styles.colMinutes} />
          </colgroup>
          <thead className={styles.rankHead}>
            <tr>
              <Th className={styles.rankCol}><span className={styles.srOnly}>Rank</span></Th>
              <Th>{column}</Th>
              <Th className={styles.numCol}>Plays</Th>
              <Th className={`${styles.numCol} ${styles.minutesCol}`}>Minutes</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.id}>
                <Td className={styles.rankCol}>{pad(i + 1)}</Td>
                <Td className={styles.nameCol}>{link(r)}</Td>
                <Td className={styles.numCol}>{count(r.plays)}</Td>
                <Td className={`${styles.numCol} ${styles.minutesCol}`}>{count(r.minutes)} min</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}

function ReleaseYears({ buckets }: { buckets: readonly ListeningLedgerYearBucket[] }) {
  const slots = yearSlots(buckets);
  const heard = slots.filter((b) => b.count > 0);
  const total = heard.reduce((n, b) => n + b.count, 0);
  const max = Math.max(1, ...slots.map((b) => b.count));
  const first = slots[0];
  const last = slots[slots.length - 1];
  return (
    <section aria-labelledby="ledger-years">
      <SectionHead id="ledger-years" title="Release years" meta={total > 0 ? plural(total, 'play', 'plays') : null} />
      {!first || !last ? <p className={styles.none}>None</p> : (
        <>
          <div className={styles.strip} aria-hidden="true">
            <span className={styles.stripEnd}>{first.year}</span>
            <div className={styles.bars} data-year-bars="">
              {slots.map((b) => (
                <i
                  key={b.year}
                  className={b.count === 0 ? `${styles.bar} ${styles.barEmpty}` : b.count / max >= 0.75 ? `${styles.bar} ${styles.barHigh}` : styles.bar}
                  style={b.count === 0 ? undefined : { height: `${Math.max(4, Math.round((b.count / max) * 100))}%` }}
                  title={`${b.year}: ${plural(b.count, 'play', 'plays')}`}
                />
              ))}
            </div>
            <span className={styles.stripEnd}>{last.year}</span>
          </div>
          <ul className={styles.srOnly} aria-label={`Release years, ${first.year} to ${last.year}`}>
            {heard.map((b) => <li key={b.year}>{b.year}: {plural(b.count, 'play', 'plays')}</li>)}
          </ul>
        </>
      )}
    </section>
  );
}

// ---- the timeline (in the sheet) ----

export interface LedgerTimelineProps {
  days: readonly TimelineDay[];
  windowLabel: string;
  hasMore: boolean;
  loadingMore: boolean;
  /** the last Show more failed: Not loaded, and the button reads Try again */
  moreError?: boolean;
  /** the rows belong to the previous window while the new one loads */
  loading?: boolean;
  now?: Date | undefined;
  onShowMore: () => void;
  onClose: () => void;
}

/** The timeline's visible heading, which also names the sheet. */
export const TIMELINE_TITLE_ID = 'ledger-timeline-title';

export function LedgerTimeline({ days, windowLabel: label, hasMore, loadingMore, moreError = false, loading = false, now = new Date(), onShowMore, onClose }: LedgerTimelineProps) {
  return (
    <div className={styles.timeline}>
      <div className={styles.timelineHead}>
        <div className={styles.timelineTitleBlock}>
          <h2 id={TIMELINE_TITLE_ID} className={styles.sectionTitle}>Timeline</h2>
          <span className={styles.sectionMeta}>{loading || hasMore ? label : `${label} · ${plural(days.length, 'day', 'days')}`}</span>
        </div>
        <Button variant="secondary" size="sm" onClick={onClose}>Close</Button>
      </div>
      {loading ? <p className={styles.loading}>Loading…</p> : days.length === 0 ? <p className={styles.none}>None</p> : days.map((day) => (
        <section key={day.key} aria-labelledby={`ledger-day-${day.key}`} className={styles.day}>
          <h3 id={`ledger-day-${day.key}`} className={styles.dayHead}>
            <span>{dayHeading(day.key, now)}</span>
            <span className={styles.dayCount}>{plural(day.items.length, 'entry', 'entries')}</span>
          </h3>
          <ul className={styles.rows}>
            {day.items.map((item) => (
              <li key={item.id}>
                {item.localAlbumId
                  ? <Link to="/albums/$albumId" params={{ albumId: item.localAlbumId }} className={`${styles.row} ${styles.rowLinked}`}><TimelineRow item={item} /></Link>
                  : <div className={styles.row}><TimelineRow item={item} /></div>}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {hasMore && !loading && (
        <div className={styles.more}>
          {moreError && <span className={styles.moreError} role="alert">Not loaded</span>}
          <Button variant="secondary" loading={loadingMore} onClick={onShowMore}>{moreError ? 'Try again' : 'Show more'}</Button>
        </div>
      )}
    </div>
  );
}

/** One timeline row's cells: time, cover, title and artist, format. */
function TimelineRow({ item }: { item: ListeningLedgerTimelineItem }) {
  return (
    <>
      <span className={styles.time}>{clock(item.occurredAt)}</span>
      <span className={styles.thumb}><CoverArt src={item.coverUrl} title={item.album ?? item.title} compact fill /></span>
      <span className={styles.rowText}>
        <span className={styles.rowTitle} dir="auto">{item.title}</span>
        <span className={styles.rowArtist} dir="auto">{item.artist ?? 'Unknown artist'}</span>
      </span>
      <span className={styles.format}>{rowFormat(item)}</span>
    </>
  );
}

// ---- connected ----

const problem = (err: unknown) => {
  const e = err as Partial<ApiError> | null;
  return `Couldn’t load your listening.${e?.detail ? ` ${e.detail}` : ''}`;
};

export function ListeningLedgerPage() {
  const search = useSearch({ strict: false }) as ListeningSearch;
  const navigate = useNavigate();
  const router = useRouter();
  const window = search.window ?? 'month';
  const open = search.view === 'timeline';
  // the window the sheet was opened in from this page (its history entry is ours to take back), else null
  const openedHere = useRef<string | null>(null);
  useEffect(() => { if (!open) openedHere.current = null; }, [open]);
  const phone = useMediaQuery(PHONE_QUERY);
  const ledger = useListeningLedger(window);
  const data = useMemo(() => mergeLedgerPages(ledger.data?.pages), [ledger.data]);
  const go = (next: ListeningSearch, replace: boolean) => void navigate({ to: '/listening', search: next as never, replace, resetScroll: false });
  return (
    <ListeningLedgerPageView
      data={data}
      window={window}
      onWindowChange={(w) => go(searchForWindow(w, search.view), true)}
      timelineOpen={open}
      onTimelineOpenChange={(next) => {
        // a window switched while the sheet was open replaced that entry: back would undo the switch
        const nav = timelineNavigation(window, next, openedHere.current === window);
        if (nav.action === 'push') { openedHere.current = window; go(nav.search, false); }
        else if (nav.action === 'back') router.history.back();
        else go(nav.search, true);
      }}
      hasMore={!!ledger.hasNextPage}
      loadingMore={ledger.isFetchingNextPage}
      onShowMore={() => void ledger.fetchNextPage()}
      sheetSide={phone ? 'bottom' : 'right'}
      error={ledger.isError && !data ? problem(ledger.error) : null}
      busy={ledger.isPlaceholderData}
      moreError={ledger.isFetchNextPageError}
    />
  );
}
