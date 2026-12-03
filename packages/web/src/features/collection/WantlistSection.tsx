/**
 * The wantlist, with the suggestions linked apps make beside it (Music
 * Connections wantlist-suggestions). Accept tells the app that suggested it
 * and adds the album to the wantlist kept in tagave; Dismiss tells it too.
 * When the app refuses (403) or no longer has the suggestion (404), the
 * row says so and nothing changes.
 *
 * Track 4 Bet #1B: enriches each row with clickable local album & artist
 * links, a quiet 6px status dot (Owned, Downloading X%, Requested,
 * Monitoring, Not found), Listen elsewhere, owner-only Lidarr Get, and ghost
 * Remove for standalone tagave entries.
 *
 * Everything shown came from another app: it is set as text, never HTML.
 * WantlistPanel is the view (stories); WantlistSection wires it and hides
 * itself when Music Connections is off and the wantlist is empty.
 */
import { useState, type ReactNode } from 'react';
import { Link, useRouter } from '@tanstack/react-router';
import {
  LISTEN_PLATFORM_NAMES, listenSearchUrl,
  type LidarrGetRequest, type LidarrRequestState, type ListenLinkView, type ListenPlatform,
  type WantlistDecision, type WantlistEntryView, type WantlistSuggestionView, type WantlistView,
} from '@tagave/shared';
import { Button, showToast } from '../../ui/primitives';
import { useWantlist, useWantlistDecision, useWantlistRemove } from './useWantlist';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useModuleOn } from '../../lib/hooks/useFacets';
import { shortDate } from '../../lib/format/time';
import { useLidarrGet } from '../care/useLidarr';
import { useListenPrefs } from '../player/useListenLinks';
import { ListenControl } from '../reviews/ListenControl';
import styles from './WantlistSection.module.css';

export interface WantlistPanelProps {
  view: WantlistView;
  /** the suggestion whose decision is on its way */
  pending?: { id: string; decision: WantlistDecision } | null;
  /** per suggestion: why the last decision did not go through */
  errors?: Record<string, string>;
  onDecide: (s: WantlistSuggestionView, decision: WantlistDecision) => void;
  /** configured Listen elsewhere platforms for inline Listen actions */
  listenPlatforms?: readonly ListenPlatform[];
  /** id of entry currently being requested in Lidarr */
  gettingId?: string | null;
  /** id of entry currently being removed */
  removingId?: string | null;
  onGet?: (entry: WantlistEntryView) => void;
  onRemove?: (entry: WantlistEntryView) => void;
}

export interface WantlistStatusBadge {
  label: string;
  tone: 'ok' | 'dew' | 'warn';
}

/** Quiet 6px dot status label for a wantlist item or suggestion. */
export function wantlistStatusOf(item: {
  localAlbumId?: string | null;
  lidarrState?: LidarrRequestState | null;
  lidarrProgress?: number | null;
}): WantlistStatusBadge | null {
  if (item.localAlbumId || item.lidarrState === 'done') return { label: 'Owned', tone: 'ok' };
  if (item.lidarrState === 'downloading') {
    const pct = typeof item.lidarrProgress === 'number' ? ` ${item.lidarrProgress}%` : '';
    return { label: `Downloading${pct}`, tone: 'dew' };
  }
  if (item.lidarrState === 'wanted') return { label: 'Requested', tone: 'dew' };
  if (item.lidarrState === 'imported') return { label: 'Monitoring', tone: 'dew' };
  if (item.lidarrState === 'not_found') return { label: 'Not found', tone: 'warn' };
  return null;
}

/** Build Listen elsewhere search links for a wantlist album when platforms are configured. */
function buildListenLinks(platforms: readonly ListenPlatform[], artist: string | null, title: string | null): ListenLinkView[] {
  const query = [artist, title].filter(Boolean).join(' ').trim();
  if (!query || platforms.length === 0) return [];
  return platforms.map((platform) => ({
    platform,
    name: LISTEN_PLATFORM_NAMES[platform],
    url: listenSearchUrl(platform, query),
    kind: 'search',
  }));
}

/** Uses TanStack Link when inside a router, falling back to plain anchor in bare SSR unit tests. */
function AlbumTitleLink({ albumId, className, children }: { albumId: string; className: string; children: ReactNode }) {
  const router = useRouter({ warn: false });
  if (!router) return <a href={`/albums/${encodeURIComponent(albumId)}`} className={className}>{children}</a>;
  return <Link to="/albums/$albumId" params={{ albumId }} className={className}>{children}</Link>;
}

function ArtistNameLink({ artistId, className, children }: { artistId: string; className: string; children: ReactNode }) {
  const router = useRouter({ warn: false });
  if (!router) return <a href={`/artists/${encodeURIComponent(artistId)}`} className={className}>{children}</a>;
  return <Link to="/artists/$artistId" params={{ artistId }} className={className}>{children}</Link>;
}

function StatusDot({ status }: { status: WantlistStatusBadge }) {
  const dotClass = status.tone === 'ok' ? styles.dotOk : status.tone === 'warn' ? styles.dotWarn : styles.dotDew;
  return (
    <span className={styles.statusBadge}>
      <span className={`${styles.statusDot} ${dotClass}`} aria-hidden="true" />
      {status.label}
    </span>
  );
}

function canRequestEntry(entry: WantlistEntryView, canGetViaLidarr: boolean): boolean {
  if (!canGetViaLidarr) return false;
  if (entry.localAlbumId) return false;
  if (!entry.releaseGroupId && !entry.releaseGroupMbid) return false;
  return entry.lidarrState === null || entry.lidarrState === undefined || entry.lidarrState === 'not_found';
}

function Entry({
  e,
  canGetViaLidarr,
  listenPlatforms,
  getting,
  removing,
  onGet,
  onRemove,
}: {
  e: WantlistEntryView;
  canGetViaLidarr: boolean;
  listenPlatforms: readonly ListenPlatform[];
  getting: boolean;
  removing: boolean;
  onGet?: ((entry: WantlistEntryView) => void) | undefined;
  onRemove?: ((entry: WantlistEntryView) => void) | undefined;
}) {
  const titleText = e.title ?? (e.discogsReleaseId ? `Discogs release ${e.discogsReleaseId}` : 'Untitled');
  const status = wantlistStatusOf(e);
  const listenLinks = buildListenLinks(listenPlatforms, e.artist, e.title);
  const showGet = !!onGet && canRequestEntry(e, canGetViaLidarr);
  const showRemove = !!onRemove && e.removable === true;
  const hasActions = listenLinks.length > 0 || showGet || showRemove;

  return (
    <li className={styles.entryRow}>
      <div className={styles.entryMain}>
        <div className={styles.itemHead}>
          <h4 className={styles.albumTitle} dir="auto">
            {e.localAlbumId
              ? <AlbumTitleLink albumId={e.localAlbumId} className={styles.titleLink ?? ''}>{titleText}</AlbumTitleLink>
              : titleText}
          </h4>
          {e.artist && (
            e.artistId
              ? <ArtistNameLink artistId={e.artistId} className={styles.artistLink ?? ''}>{e.artist}</ArtistNameLink>
              : <span className={styles.artist} dir="auto">{e.artist}</span>
          )}
        </div>
        {(status || e.dateAdded) && (
          <div className={styles.metaRow}>
            {status && <StatusDot status={status} />}
            {e.dateAdded && <p className={styles.meta}>{shortDate(e.dateAdded, { time: false })}</p>}
          </div>
        )}
      </div>
      {hasActions && (
        <div className={styles.entryActions}>
          {listenLinks.length > 0 && <ListenControl links={listenLinks} beside />}
          {showGet && (
            <Button
              size="sm"
              variant="secondary"
              loading={getting}
              disabled={getting || removing}
              onClick={() => onGet(e)}
              aria-label={`Get ${titleText} from Lidarr`}
            >
              Get
            </Button>
          )}
          {showRemove && (
            <Button
              size="sm"
              variant="quiet"
              loading={removing}
              disabled={getting || removing}
              onClick={() => onRemove(e)}
              aria-label={`Remove ${titleText} from wantlist`}
            >
              Remove
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

export function WantlistPanel({
  view,
  pending = null,
  errors = {},
  onDecide,
  listenPlatforms = [],
  gettingId = null,
  removingId = null,
  onGet,
  onRemove,
}: WantlistPanelProps) {
  const open = view.suggestions.filter((s) => s.decision === null);
  const canGet = view.canGetViaLidarr === true;
  return (
    <section className={styles.section} aria-labelledby="wantlist-title">
      <div className={styles.head}>
        <h2 id="wantlist-title" className={styles.title}>Wantlist</h2>
      </div>
      {view.wantlist.length > 0
        ? (
          <ul className={styles.list} aria-label="Your wantlist">
            {view.wantlist.map((e) => (
              <Entry
                key={e.id}
                e={e}
                canGetViaLidarr={canGet}
                listenPlatforms={listenPlatforms}
                getting={gettingId === e.id}
                removing={removingId === e.id}
                onGet={onGet}
                onRemove={onRemove}
              />
            ))}
          </ul>
        )
        : <p className={styles.empty}>Nothing yet</p>}

      {view.available && (
        <>
          <h3 className={styles.subTitle}>Suggestions</h3>
          {open.length === 0 ? (
            <p className={styles.empty}>No suggestions</p>
          ) : (
            <ul className={styles.list} aria-label="Suggestions">
              {open.map((s) => {
                const busy = pending?.id === s.id;
                const error = errors[s.id];
                const status = wantlistStatusOf(s);
                return (
                  <li key={s.id} className={styles.item}>
                    <div className={styles.itemHead}>
                      <h4 className={styles.albumTitle} dir="auto">
                        {s.localAlbumId
                          ? <AlbumTitleLink albumId={s.localAlbumId} className={styles.titleLink ?? ''}>{s.title}</AlbumTitleLink>
                          : s.title}
                      </h4>
                      {s.artistId
                        ? <ArtistNameLink artistId={s.artistId} className={styles.artistLink ?? ''}>{s.artist}</ArtistNameLink>
                        : <span className={styles.artist} dir="auto">{s.artist}</span>}
                    </div>
                    <p className={styles.reason}>{s.reason}</p>
                    <div className={styles.metaRow}>
                      {status && <StatusDot status={status} />}
                      <p className={styles.meta}>From {s.service}{s.score !== null ? ` · score ${s.score.toFixed(1)} of 10` : ''}</p>
                    </div>
                    <div className={styles.actions}>
                      <Button size="sm" onClick={() => onDecide(s, 'accepted')} loading={busy && pending?.decision === 'accepted'} disabled={busy}
                        aria-label={`Accept ${s.title} by ${s.artist}`}>Accept</Button>
                      <Button size="sm" variant="secondary" onClick={() => onDecide(s, 'dismissed')} loading={busy && pending?.decision === 'dismissed'} disabled={busy}
                        aria-label={`Dismiss ${s.title} by ${s.artist}`}>Dismiss</Button>
                    </div>
                    {error && <p className={styles.error} role="alert">{error}</p>}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

/** What the row says when a decision did not go through: the server's words (a 403 or 404 from the app included). */
export function decisionError(err: unknown): string {
  const e = err as { detail?: string; title?: string } | null;
  return e?.detail || e?.title || 'The decision did not go through. Try again.';
}

const lidarrProblem = (err: unknown, fallback: string) => {
  const e = err as { detail?: string; title?: string } | null;
  return e?.detail || e?.title || fallback;
};

export function WantlistSection() {
  const { libraryId } = useCurrentLibrary();
  const wantlist = useWantlist(libraryId);
  const decide = useWantlistDecision(libraryId);
  const remove = useWantlistRemove();
  const lidarrGet = useLidarrGet(libraryId);
  const listenOn = useModuleOn('listen-links');
  const listenPrefs = useListenPrefs(listenOn === true);
  const [pending, setPending] = useState<{ id: string; decision: WantlistDecision } | null>(null);
  const [gettingId, setGettingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const view = wantlist.data;
  if (!view || (!view.available && view.wantlist.length === 0)) return null;

  const onDecide = (s: WantlistSuggestionView, decision: WantlistDecision) => {
    setPending({ id: s.id, decision });
    setErrors(({ [s.id]: _drop, ...rest }) => rest);
    decide.mutate({ id: s.id, decision }, {
      onError: (err) => setErrors((prev) => ({ ...prev, [s.id]: decisionError(err) })),
      onSettled: () => setPending(null),
    });
  };

  const onGet = (entry: WantlistEntryView) => {
    const payload: LidarrGetRequest | null = entry.releaseGroupId
      ? { releaseGroupId: entry.releaseGroupId }
      : entry.releaseGroupMbid
        ? {
          releaseGroupMbid: entry.releaseGroupMbid,
          ...(entry.title ? { title: entry.title } : {}),
          ...(entry.artist ? { artist: entry.artist } : {}),
        }
        : null;
    if (!payload) return;
    const label = entry.title ?? 'Album';
    setGettingId(entry.id);
    showToast({ message: `Requested ${label} in Lidarr`, durationMs: 3000 });
    lidarrGet.mutate(payload, {
      onError: (err) => showToast({ message: lidarrProblem(err, 'Not sent to Lidarr'), tone: 'danger' }),
      onSettled: () => setGettingId(null),
    });
  };

  const onRemove = (entry: WantlistEntryView) => {
    const label = entry.title ?? 'Entry';
    setRemovingId(entry.id);
    remove.mutate(entry.id, {
      onSuccess: () => showToast({ message: `Removed ${label} from wantlist`, durationMs: 3000 }),
      onError: (err) => showToast({ message: lidarrProblem(err, 'Could not remove entry'), tone: 'danger' }),
      onSettled: () => setRemovingId(null),
    });
  };

  const listenPlatforms = listenOn === true && listenPrefs.data?.available ? listenPrefs.data.platforms : [];

  return (
    <WantlistPanel
      view={view}
      pending={pending}
      errors={errors}
      onDecide={onDecide}
      listenPlatforms={listenPlatforms}
      gettingId={gettingId}
      removingId={removingId}
      onGet={onGet}
      onRemove={onRemove}
    />
  );
}
