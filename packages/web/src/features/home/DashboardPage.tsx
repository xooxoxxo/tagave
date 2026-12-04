/**
 * Quiet Listener Home (Direction A — Uniform 6-Up Cover Shelves + 2-Column
 * Hairline New from Followed).
 *
 * DashboardView is the pure presentational component (stories + SSR tests);
 * DashboardPage wires live queries, display prefs, Lidarr Get, and Care data.
 */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import {
  LISTEN_PLATFORM_NAMES, listenSearchUrl,
  type HomeNewFromFollowedItem, type HomeView, type LidarrRequestState, type ListenLinkView, type ListenPlatform,
} from '@tagave/shared';
import { useScanRoots, useLibrarySettings, useUpdateLibrarySettings } from '../../lib/hooks/useLibrary';
import { useCan } from '../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useModuleOn } from '../../lib/hooks/useFacets';
import { useDisplayPrefs } from '../../lib/prefs/displayPrefs';
import { useGapCounts } from '../care/useGaps';
import { useIdentifyStats } from '../care/useIdentify';
import { identifyTodoCount } from '../care/identifyCounts';
import { useLidarrGet } from '../care/useLidarr';
import { useTagPlans } from '../plans/usePlanWizard';
import { useListenPrefs } from '../player/useListenLinks';
import { ListenControl } from '../reviews/ListenControl';
import { SetupChecklistContent } from '../onboarding/SetupChecklistContent';
import { showSetupChecklist } from '../onboarding/setupChecklist';
import { api } from '../../lib/api/api';
import { PageShell, Button, CoverArt, showToast } from '../../ui/primitives';
import { useHome } from './useHome';
import styles from './DashboardPage.module.css';

export interface HomeCareItem {
  label: string;
  tab: 'review' | 'identify' | 'attention';
  count: number | undefined;
}

export interface HomePlanSummary {
  id: string;
  name: string;
  status: string;
}

export interface DashboardViewProps {
  home: HomeView | undefined;
  loading?: boolean;
  error?: boolean;
  libraryId?: string | undefined;
  showVaultShelf?: boolean;
  canCare?: boolean;
  setup?: boolean;
  setupDismissPending?: boolean;
  careItems?: HomeCareItem[];
  careError?: boolean;
  plans?: HomePlanSummary[];
  plansLoading?: boolean;
  plansError?: boolean;
  listenPlatforms?: readonly ListenPlatform[];
  gettingRgId?: string | null;
  onGetFollowed?: (item: HomeNewFromFollowedItem) => void;
  onRetryHome?: () => void;
  onRetryCare?: () => void;
  onRetryPlans?: () => void;
  onDismissSetup?: () => void;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** Formats YYYY-MM-DD as "Nov 28" cleanly without timezone drift. */
export function formatReleaseMonthDay(isoDate: string): string {
  const parts = isoDate.slice(0, 10).split('-');
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(day) || day < 1) return isoDate;
  return `${MONTHS[month - 1]} ${day}`;
}

function buildListenLinks(platforms: readonly ListenPlatform[], artist: string, title: string): ListenLinkView[] {
  const query = `${artist} ${title}`.trim();
  if (!query || platforms.length === 0) return [];
  return platforms.map((platform) => ({
    platform,
    name: LISTEN_PLATFORM_NAMES[platform],
    url: listenSearchUrl(platform, query),
    kind: 'search',
  }));
}

function followedStatus(item: HomeNewFromFollowedItem): { label: string; tone: 'ok' | 'dew' | 'warn' } | null {
  if (item.localAlbumId || item.lidarrState === 'done') return { label: 'Owned', tone: 'ok' };
  const state: LidarrRequestState | null = item.lidarrState;
  if (state === 'downloading') {
    const pct = typeof item.lidarrProgress === 'number' ? ` ${item.lidarrProgress}%` : '';
    return { label: `Downloading${pct}`, tone: 'dew' };
  }
  if (state === 'wanted') return { label: 'Requested', tone: 'dew' };
  if (state === 'imported') return { label: 'Monitoring', tone: 'dew' };
  if (state === 'not_found') return { label: 'Not found', tone: 'warn' };
  return null;
}

/** Router-safe album link: renders TanStack Link in app/Storybook and plain <a> in bare SSR tests. */
function AlbumLink({ albumId, className, children }: { albumId: string; className?: string | undefined; children: ReactNode }) {
  const router = useRouter({ warn: false });
  if (!router) return <a href={`/albums/${encodeURIComponent(albumId)}`} className={className}>{children}</a>;
  return <Link to="/albums/$albumId" params={{ albumId }} className={className}>{children}</Link>;
}

function ArtistLink({ artistId, className, children }: { artistId: string; className?: string | undefined; children: ReactNode }) {
  const router = useRouter({ warn: false });
  if (!router) return <a href={`/artists/${encodeURIComponent(artistId)}`} className={className}>{children}</a>;
  return <Link to="/artists/$artistId" params={{ artistId }} className={className}>{children}</Link>;
}

function RouteLink({ to, search, className, children }: { to: string; search?: Record<string, string>; className?: string | undefined; children: ReactNode }) {
  const router = useRouter({ warn: false });
  if (!router) {
    const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
    return <a href={`${to}${qs}`} className={className}>{children}</a>;
  }
  return <Link to={to as '/'} search={search as never} className={className}>{children}</Link>;
}

function CoverTile({
  id,
  title,
  artistCredit,
  coverUrl,
  caption,
}: {
  id: string;
  title: string;
  artistCredit: string | null;
  coverUrl: string | null;
  caption?: string | null;
}) {
  return (
    <AlbumLink albumId={id} className={styles.albumCard}>
      <CoverArt src={coverUrl} title={title} className={styles.sleeve} interactive />
      {/* dir="auto": a title in a right-to-left script keeps its own direction */}
      <h3 dir="auto" title={title}>{title}</h3><p dir="auto">{artistCredit ?? 'Unknown artist'}</p>
      {caption && <span className={styles.caption}>{caption}</span>}
    </AlbumLink>
  );
}

export function DashboardView({
  home,
  loading = false,
  error = false,
  libraryId,
  showVaultShelf = true,
  canCare = false,
  setup = false,
  setupDismissPending = false,
  careItems = [],
  careError = false,
  plans = [],
  plansLoading = false,
  plansError = false,
  listenPlatforms = [],
  gettingRgId = null,
  onGetFollowed,
  onRetryHome,
  onRetryCare,
  onRetryPlans,
  onDismissSetup,
}: DashboardViewProps) {
  const jumpBackIn = home?.jumpBackIn ?? [];
  const newFromFollowed = home?.newFromFollowed ?? [];
  const recentlyAdded = home?.recentlyAdded ?? [];
  const fromTheVault = showVaultShelf ? (home?.fromTheVault ?? []) : [];
  const hasCareContent = canCare && (careItems.length > 0 || plans.length > 0 || plansLoading || careError || plansError);

  return (
    <PageShell bare>
      <div className={styles.canvas} data-quiet-home="">
        <h1 className={styles.srOnly}>Home</h1>

        {setup && (
          <section className={styles.shelf} aria-labelledby="setup-heading">
            <div className={styles.shelfHead}>
              <h2 id="setup-heading" className={styles.shelfTitle}>Setup</h2>
              {onDismissSetup && (
                <Button variant="quiet" size="sm" disabled={setupDismissPending} onClick={onDismissSetup}>Dismiss</Button>
              )}
            </div>
            <SetupChecklistContent />
          </section>
        )}

        {/* Listening history but nothing left to jump back in to: the ledger still has a way in, with no empty shelf */}
        {!loading && !error && jumpBackIn.length === 0 && home?.hasListening && (
          <nav className={styles.quietLinks} aria-label="Listening">
            <RouteLink to="/listening" className={styles.shelfLink}>Listening →</RouteLink>
          </nav>
        )}

        {/* Shelf 1: Jump back in (hidden when user has no play history) */}
        {!loading && !error && jumpBackIn.length > 0 && (
          <section className={styles.shelf} aria-labelledby="jump-heading">
            <div className={styles.shelfHead}>
              <h2 id="jump-heading" className={styles.shelfTitle}>Jump back in</h2>
              {/* everyone with listening history: plays, album listens and logged records, player or not */}
              <RouteLink to="/listening" className={styles.shelfLink}>Listening ledger →</RouteLink>
            </div>
            <div className={styles.coverGrid}>
              {jumpBackIn.map((album) => (
                <CoverTile
                  key={album.id}
                  id={album.id}
                  title={album.title}
                  artistCredit={album.artistCredit}
                  coverUrl={album.coverUrl}
                />
              ))}
            </div>
          </section>
        )}

        {/* Shelf 2: New from followed artists (2-column hairline compact feed, hidden if empty) */}
        {!loading && !error && newFromFollowed.length > 0 && (
          <section className={styles.shelf} aria-labelledby="followed-heading">
            <div className={styles.shelfHead}>
              <h2 id="followed-heading" className={styles.shelfTitle}>New from followed artists</h2>
            </div>
            <ul className={styles.followedGrid} aria-label="New from followed artists">
              {newFromFollowed.map((item) => {
                const status = followedStatus(item);
                const listenLinks = buildListenLinks(listenPlatforms, item.artistName, item.title);
                const showGet = !!onGetFollowed && item.canGetViaLidarr && !item.localAlbumId;
                const busy = gettingRgId === item.releaseGroupId;
                return (
                  <li key={item.releaseGroupId} className={styles.followedRow}>
                    <CoverArt src={item.coverUrl} title={item.title} compact className={styles.followedThumb} />
                    <div className={styles.followedMeta}>
                      <h3 className={styles.followedTitle} dir="auto" title={item.title}>
                        {item.localAlbumId
                          ? <AlbumLink albumId={item.localAlbumId} className={styles.followedTitleLink}>{item.title}</AlbumLink>
                          : item.title}
                      </h3>
                      <p className={styles.followedSub} title={`${item.artistName} · ${formatReleaseMonthDay(item.firstReleaseDate)}`}>
                        <ArtistLink artistId={item.artistId} className={styles.followedArtistLink}>{item.artistName}</ArtistLink>
                        {' · '}
                        {formatReleaseMonthDay(item.firstReleaseDate)}
                      </p>
                    </div>
                    <div className={styles.followedActions}>
                      {showGet ? (
                        <button
                          type="button"
                          className={styles.getBtn}
                          disabled={busy}
                          onClick={() => onGetFollowed(item)}
                          aria-label={`Get ${item.title} from Lidarr`}
                        >
                          {busy ? '…' : 'Get'}
                        </button>
                      ) : status ? (
                        <span className={styles.statusBadge}>
                          <span
                            className={`${styles.statusDot} ${status.tone === 'ok' ? styles.dotOk : status.tone === 'warn' ? styles.dotWarn : styles.dotDew}`}
                            aria-hidden="true"
                          />
                          {status.label}
                        </span>
                      ) : null}
                      {listenLinks.length > 0 && <ListenControl links={listenLinks} beside />}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {/* Shelf 3: Recently added */}
        <section className={styles.shelf} aria-labelledby="recent-heading">
          <div className={styles.shelfHead}>
            <h2 id="recent-heading" className={styles.shelfTitle}>Recently added</h2>
            <RouteLink to="/albums" search={{ sort: 'added_date' }} className={styles.shelfLink}>View all →</RouteLink>
          </div>
          {loading ? (
            <div className={styles.coverGrid} aria-label="Loading recent albums" aria-busy="true">
              {Array.from({ length: 6 }, (_, i) => <div key={i} className={styles.skeleton} />)}
            </div>
          ) : !libraryId ? (
            <div className={styles.empty}>
              <h3>No library yet</h3>
              <RouteLink to="/onboarding">Set up →</RouteLink>
            </div>
          ) : error ? (
            <div className={styles.empty} role="alert">
              <h3>Couldn’t load home shelves</h3>
              {onRetryHome && <Button variant="secondary" size="sm" onClick={onRetryHome}>Try again</Button>}
            </div>
          ) : recentlyAdded.length === 0 ? (
            <div className={styles.empty}>
              <h3>No albums yet</h3>
              {canCare && <RouteLink to="/settings/library">Add a music folder →</RouteLink>}
            </div>
          ) : (
            <div className={styles.coverGrid}>
              {recentlyAdded.map((album) => (
                <CoverTile
                  key={album.id}
                  id={album.id}
                  title={album.title}
                  artistCredit={album.artistCredit}
                  coverUrl={album.coverUrl}
                />
              ))}
            </div>
          )}
        </section>

        {/* Shelf 4: From the vault (optional via Settings › Appearance, hidden when off or empty) */}
        {!loading && !error && fromTheVault.length > 0 && (
          <section className={styles.shelf} aria-labelledby="vault-heading">
            <div className={styles.shelfHead}>
              <h2 id="vault-heading" className={styles.shelfTitle}>From the vault</h2>
            </div>
            <div className={styles.coverGrid}>
              {fromTheVault.map((album) => (
                <CoverTile
                  key={album.id}
                  id={album.id}
                  title={album.title}
                  artistCredit={album.artistCredit}
                  coverUrl={album.coverUrl}
                  caption={album.caption}
                />
              ))}
            </div>
          </section>
        )}

        {/* Care section cleanly below for library.edit users */}
        {hasCareContent && (
          <div className={styles.lowerGrid}>
            <section className={styles.shelf} aria-labelledby="care-heading">
              <div className={styles.shelfHead}>
                <h2 id="care-heading" className={styles.shelfTitle}>To do</h2>
              </div>
              <div className={styles.needsList}>
                {careItems.map((item) => (
                  <RouteLink key={item.tab} to="/work" search={{ tab: item.tab }} className={styles.needsItem}>
                    <div><h3>{item.label}</h3></div>
                    <span className={styles.needsCount}>{item.count ?? '…'}</span>
                    <span aria-hidden="true">→</span>
                  </RouteLink>
                ))}
              </div>
              {careError && (
                <p className={styles.status} role="status">
                  Counts unavailable {onRetryCare && <Button variant="quiet" size="sm" onClick={onRetryCare}>Retry</Button>}
                </p>
              )}
            </section>
            <section className={styles.shelf} aria-labelledby="changes-heading">
              <div className={styles.shelfHead}>
                <h2 id="changes-heading" className={styles.shelfTitle}>Recent tag changes</h2>
                <RouteLink to="/plans" className={styles.shelfLink}>View all →</RouteLink>
              </div>
              {plansLoading ? (
                <p className={styles.status}>Loading tag changes…</p>
              ) : plansError ? (
                <p className={styles.status} role="alert">
                  Couldn’t load tag changes. {onRetryPlans && <Button variant="quiet" size="sm" onClick={onRetryPlans}>Retry</Button>}
                </p>
              ) : plans.length > 0 ? (
                <div className={styles.plansList}>
                  {plans.map((plan) => (
                    <RouteLink key={plan.id} to={`/plans/${encodeURIComponent(plan.id)}`} className={styles.planItem}>
                      <span className={styles.planName} dir="auto">{plan.name}</span>
                      <span className={styles.planState}>{plan.status.replace(/_/g, ' ')}</span>
                    </RouteLink>
                  ))}
                </div>
              ) : (
                <div className={styles.quietEmpty}><h3>No tag changes yet</h3></div>
              )}
            </section>
          </div>
        )}
      </div>
    </PageShell>
  );
}

const lidarrProblem = (err: unknown, fallback: string) => {
  const e = err as { detail?: string; title?: string } | null;
  return e?.detail || e?.title || fallback;
};

export function DashboardPage() {
  const { libraryId, isLoading: libraryLoading } = useCurrentLibrary();
  const home = useHome(libraryId);
  const [prefs] = useDisplayPrefs();
  const canCare = useCan('library.edit');
  const careLibrary = canCare ? libraryId : undefined;
  const stats = useIdentifyStats(careLibrary);
  const plans = useTagPlans(careLibrary, { limit: 5 });
  const queue = useQuery({
    queryKey: ['queue', libraryId],
    queryFn: () => api.get<{ total?: number; items: unknown[] }>(`/libraries/${libraryId}/queue?limit=1`),
    enabled: !!careLibrary,
  });
  const gaps = useGapCounts(careLibrary);
  const owner = useCan('system.manage');
  const setupSettings = useLibrarySettings(owner ? libraryId : undefined);
  const setupRoots = useScanRoots(owner ? libraryId : undefined);
  const dismissSetup = useUpdateLibrarySettings(libraryId);
  const setup = showSetupChecklist(owner, setupSettings.data, setupRoots.data);

  const lidarrGet = useLidarrGet(libraryId);
  const listenOn = useModuleOn('listen-links');
  const listenPrefs = useListenPrefs(listenOn === true);
  const [gettingRgId, setGettingRgId] = useState<string | null>(null);

  const attentionCount = gaps.data
    ? ['duplicate', 'incomplete_album', 'missing_album', 'one_file_album'].reduce((n, key) => n + (gaps.data.counts[key] ?? 0), 0)
    : undefined;
  const careItems: HomeCareItem[] = [
    { label: 'Review matches', tab: 'review', count: queue.data?.total },
    { label: 'Identify albums', tab: 'identify', count: identifyTodoCount(stats.data) },
    { label: 'Resolve gaps', tab: 'attention', count: attentionCount },
  ];

  const onGetFollowed = (item: HomeNewFromFollowedItem) => {
    setGettingRgId(item.releaseGroupId);
    showToast({ message: `Requested ${item.title} in Lidarr`, durationMs: 3000 });
    lidarrGet.mutate({ releaseGroupId: item.releaseGroupId }, {
      onError: (err) => showToast({ message: lidarrProblem(err, 'Not sent to Lidarr'), tone: 'danger' }),
      onSettled: () => setGettingRgId(null),
    });
  };

  const listenPlatforms = listenOn === true && listenPrefs.data?.available ? listenPrefs.data.platforms : [];

  return (
    <DashboardView
      home={home.data}
      loading={libraryLoading || home.isLoading}
      error={home.isError}
      libraryId={libraryId}
      showVaultShelf={prefs.homeVaultShelf}
      canCare={canCare}
      setup={setup}
      setupDismissPending={dismissSetup.isPending}
      careItems={careItems}
      careError={queue.isError || stats.isError || gaps.isError}
      plans={plans.data?.items ?? []}
      plansLoading={plans.isLoading}
      plansError={plans.isError}
      listenPlatforms={listenPlatforms}
      gettingRgId={gettingRgId}
      onGetFollowed={onGetFollowed}
      onRetryHome={() => void home.refetch()}
      onRetryCare={() => { void queue.refetch(); void stats.refetch(); void gaps.refetch(); }}
      onRetryPlans={() => void plans.refetch()}
      onDismissSetup={() => dismissSetup.mutate({ setupChecklistDismissedAt: new Date().toISOString() })}
    />
  );
}
