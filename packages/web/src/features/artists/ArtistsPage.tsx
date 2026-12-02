/**
 * Artists browser: a grid of artist cards (cover mosaic or initials) or a
 * compact list, with search as you type, three sorts, an A–Z jump bar, and a
 * virtualized, infinitely paged body that stays fast over tens of thousands
 * of artists. Ordering and grouping come from the server (see api
 * lib/artistList.ts); names are shown through artistLabel so junk tags never
 * render as an empty box.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ARTIST_GROUP_ORDER, artistGroupLabel, artistLabel, cleanArtistName } from '@tagave/shared';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useArtistsInfinite, type ArtistListItem, type ArtistSort } from './useArtists';
import { useLikesOn } from '../player/useLikes';
import { Button, Chip, EmptyState, PageShell } from '../../ui/primitives';
import { ListToolbar } from '../../ui/primitives/ListToolbar';
import { ArtistArtwork, IdentityMark } from './ArtistArtwork';
import {
  ARTIST_SORT_OPTIONS, artistMeta, readArtistsView, writeArtistsView, yearsLabel, type ArtistsSearch, type ArtistsView,
} from './artistsView';
import { useEntry, useScrollPlace } from '../../lib/format/listPlace';
import styles from './ArtistsPage.module.css';

const MIN_CARD = 150;
const MIN_CARD_NARROW = 132;
const GRID_GAP = 18;
const GRID_GAP_NARROW = 12;
/** name + meta lines under the picture */
const CARD_INFO = 54;
const LIST_ROW = 52;
/** matches .scroller padding in ArtistsPage.module.css */
const SCROLL_PAD = 4;

const jumpLabel = (key: string) => (key === 'other' ? 'Other' : key === '0-9' ? '0–9' : key);

function ArtistLink({ artist, className, children }: { artist: ArtistListItem; className?: string | undefined; children: React.ReactNode }) {
  const label = artistLabel(artist.name);
  const raw = cleanArtistName(artist.name);
  // the full name as tagged when the label had to replace it
  const title = raw && raw !== label ? raw : undefined;
  return artist.id !== null && artist.resolved
    ? <Link className={className} to="/artists/$artistId" params={{ artistId: artist.id }} title={title}>{children}</Link>
    : <Link className={className} to="/albums" search={{ artist: artist.name } as never} title={title}>{children}</Link>;
}

export function ArtistsPage() {
  const { libraryId } = useCurrentLibrary();
  const [view, setViewState] = useState<ArtistsView>(readArtistsView);
  // the words the header's search narrowed the list to ("In artists"), the
  // sort and the letter: all in the URL, so Back from an artist returns to them
  const params = useSearch({ strict: false }) as ArtistsSearch;
  const search = params.q ?? '';
  const sort: ArtistSort = params.sort ?? 'name';
  const group = params.letter ?? null;
  const liked = params.liked === 'yes';
  const likesOn = useLikesOn();
  const navigate = useNavigate();
  const router = useRouter();
  const setParams = (patch: Partial<Record<keyof ArtistsSearch, string | undefined>>) => void navigate({
    to: '/artists',
    search: ((prev: ArtistsSearch) => {
      const next: Record<string, unknown> = { ...prev, ...patch };
      for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
      return next;
    }) as never,
    // the letter and the sort are this list's own state: no history step each
    replace: true,
  });
  const clearSearch = () => setParams({ q: undefined });
  const setSort = (next: ArtistSort) => setParams({ sort: next === 'name' ? undefined : next });
  const setGroup = (next: string | null) => setParams({ letter: next ?? undefined });

  const setView = (next: ArtistsView) => { setViewState(next); writeArtistsView(next); };

  const { data, isLoading, isFetching, error, refetch, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useArtistsInfinite(libraryId, { search, sort, group, liked });
  const items = data?.pages.flatMap((p) => p.items) ?? [];
  const first = data?.pages[0];
  const total = first?.total ?? items.length;
  const groupCounts = new Map((first?.groups ?? []).map((g) => [g.key, g.count]));
  const allCount = [...groupCounts.values()].reduce((a, b) => a + b, 0);

  /* ---- virtualization (same shape as the albums grid) ---- */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const [width, setWidth] = useState(0);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    scrollRef.current = el;
    setScroller(el);
    if (!el) return;
    // the scroller pads its content so focus rings are not clipped
    const measure = () => setWidth(Math.max(0, el.clientWidth - 2 * SCROLL_PAD));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    observerRef.current = ro;
  }, []);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  const narrow = width > 0 && width < 600;
  const gap = narrow ? GRID_GAP_NARROW : GRID_GAP;
  const minCard = narrow ? MIN_CARD_NARROW : MIN_CARD;
  const cols = Math.max(1, Math.floor((width + gap) / (minCard + gap))) || 1;
  const cardWidth = width > 0 ? Math.floor((width - (cols - 1) * gap) / cols) : MIN_CARD;
  const rowHeight = view === 'list' ? LIST_ROW : cardWidth + CARD_INFO + gap;
  const rowCount = view === 'list' ? items.length : Math.ceil(items.length / cols);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: view === 'list' ? 12 : 3,
  });
  const virtualRows = virtualizer.getVirtualItems();
  useEffect(() => { virtualizer.measure(); }, [rowHeight, virtualizer]);

  useEffect(() => {
    const last = virtualRows[virtualRows.length - 1];
    if (!last || !hasNextPage || isFetchingNextPage) return;
    if (last.index >= rowCount - 3) void fetchNextPage();
  }, [virtualRows, hasNextPage, isFetchingNextPage, rowCount, fetchNextPage]);

  // Back from an artist: where the list was left (utils/listPlace.ts)
  useScrollPlace(scroller, 'artists', useEntry(router.history, '/artists'));
  // a new search, sort or letter starts at the top (not the first render: that is the place's)
  const listKey = `${search}|${sort}|${group}|${view}|${liked}`;
  const shownKey = useRef(listKey);
  useEffect(() => {
    if (shownKey.current === listKey) return;
    shownKey.current = listKey;
    scrollRef.current?.scrollTo({ top: 0 });
  }, [listKey]);

  const onJumpKey = (e: React.KeyboardEvent<HTMLElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
      : Math.min(buttons.length - 1, Math.max(0, at + (e.key === 'ArrowRight' ? 1 : -1)));
    e.preventDefault();
    buttons[next]?.focus();
  };

  const countText =!first ? '' : `${total.toLocaleString()} ${total === 1 ? 'artist' : 'artists'}`;
  const showEmpty = !!first && items.length === 0;

  return (
    <PageShell fill title="Artists">
      <div className={styles.header}>
        <ListToolbar
          count={<>{countText}{isFetching && !isFetchingNextPage && first ? <span className={styles.updating}> · updating</span> : null}</>}
          sort={{ value: sort, options: ARTIST_SORT_OPTIONS, noun: 'artists', onChange: setSort }}
          view={{ value: view, onChange: setView }}
        />
        {(search || likesOn) && (
          <div className={styles.chips}>
            {likesOn && <Chip active={liked} onClick={() => setParams({ liked: liked ? undefined : 'yes' })}>Liked</Chip>}
            {search && <Chip active aria-pressed={undefined} onClick={clearSearch} aria-label={`Remove “${search}”`}>“{search}” <span aria-hidden="true">✕</span></Chip>}
          </div>
        )}
        {/* One tab stop: arrow keys, Home and End move between letters. */}
        <nav className={styles.jumpBar} aria-label="Filter by first letter" onKeyDown={onJumpKey}>
          <button type="button" className={styles.jump} aria-pressed={group === null} tabIndex={group === null ? 0 : -1} onClick={() => setGroup(null)}
            title={first ? `All ${allCount.toLocaleString()} artists` : 'All artists'}>All</button>
          {ARTIST_GROUP_ORDER.map((key) => {
            const count = groupCounts.get(key) ?? 0;
            const active = group === key;
            return <button
              key={key}
              type="button"
              className={styles.jump}
              aria-pressed={active}
              tabIndex={active ? 0 : -1}
              aria-label={`${artistGroupLabel(key)}, ${count.toLocaleString()} ${count === 1 ? 'artist' : 'artists'}`}
              title={`${artistGroupLabel(key)}: ${count.toLocaleString()}`}
              disabled={!!first && count === 0 && !active}
              onClick={() => setGroup(active ? null : key)}
            >{jumpLabel(key)}</button>;
          })}
        </nav>
      </div>

      {isLoading && <div className={styles.status} role="status">Loading…</div>}
      {error && <div className={styles.error} role="alert">Couldn’t load artists. <Button variant="secondary" size="sm" onClick={() => void refetch()}>Try again</Button></div>}
      {showEmpty && <EmptyState
        title={search || group || liked ? 'No matching artists' : 'No artists yet'}
      />}
      {showEmpty && (search || group || liked) && <p className={styles.clear}>
        <Button variant="secondary" size="sm" onClick={() => setParams({ q: undefined, letter: undefined, liked: undefined })}>Show all</Button>
      </p>}

      {view === 'list' && items.length > 0 && <div className={styles.listHead} aria-hidden="true">
        <span />
        <span>Name</span>
        <span className={styles.num}>Albums</span>
        <span className={styles.num}>Tracks</span>
        <span>Years</span>
      </div>}

      <div className={view === 'list' ? styles.scrollerList : styles.scroller} ref={attachScroller}
        role={items.length ? 'list' : undefined} aria-label={items.length ? 'Artists' : undefined}>
        {items.length > 0 && width > 0 && (
          <div className={styles.canvas} style={{ height: virtualizer.getTotalSize() }}>
            {virtualRows.map((row) => {
              const style: React.CSSProperties = {
                position: 'absolute', top: 0, left: 0, width: '100%',
                transform: `translateY(${row.start}px)`, height: rowHeight,
              };
              if (view === 'list') {
                const artist = items[row.index];
                if (!artist) return null;
                const years = yearsLabel(artist.yearFrom, artist.yearTo);
                return <div key={`${artist.id ?? artist.name}`} role="listitem" style={style}>
                  <ArtistLink artist={artist} className={styles.row}>
                    <ArtistArtwork name={artist.name} coverAlbumIds={artist.coverAlbumIds} compact />
                    <span className={styles.rowName}>
                      <span className={styles.nameText}>{artistLabel(artist.name)}</span>
                      <IdentityMark resolved={artist.resolved} />
                    </span>
                    <span className={styles.num}>{artist.albumCount.toLocaleString()}</span>
                    <span className={`${styles.num} ${styles.secondary}`}>{artist.trackCount.toLocaleString()}</span>
                    <span className={styles.secondary}>{years ?? '–'}</span>
                  </ArtistLink>
                </div>;
              }
              const rowItems = items.slice(row.index * cols, row.index * cols + cols);
              return <div key={row.key} className={styles.gridRow} style={{ ...style, gap }}>
                {rowItems.map((artist) => (
                  <div key={`${artist.id ?? artist.name}`} role="listitem" style={{ width: cardWidth }}>
                    <ArtistLink artist={artist} className={styles.card}>
                      <ArtistArtwork name={artist.name} coverAlbumIds={artist.coverAlbumIds} />
                      <span className={styles.cardName}>
                        <span className={styles.nameText}>{artistLabel(artist.name)}</span>
                        <IdentityMark resolved={artist.resolved} />
                      </span>
                      <span className={styles.cardMeta}>{artistMeta(artist)}</span>
                    </ArtistLink>
                  </div>
                ))}
              </div>;
            })}
          </div>
        )}
        {isFetchingNextPage && <div className={styles.more} role="status">Loading more…</div>}
      </div>
    </PageShell>
  );
}
