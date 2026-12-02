import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useAlbums, useScanRoots } from '../../lib/hooks/useLibrary';
import { useCan } from '../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useGapCounts } from '../care/useGaps';
import { useIdentifyStats } from '../care/useIdentify';
import { useTagPlans } from '../plans/usePlanWizard';
import { useLibrarySettings, useUpdateLibrarySettings } from '../../lib/hooks/useLibrary';
import { usePlaybackAvailable } from '../player/usePlayer';
import { playAlbum } from '../player/engine';
import { api } from '../../lib/api/api';
import { PageShell, Card, Button, LinkButton, CoverArt } from '../../ui/primitives';
import { SetupChecklistContent } from '../onboarding/SetupChecklistContent';
import { showSetupChecklist } from '../onboarding/setupChecklist';
import { identifyTodoCount } from '../care/identifyCounts';
import styles from './DashboardPage.module.css';

export function DashboardPage() {
  const { libraryId, isLoading: libraryLoading } = useCurrentLibrary();
  const recent = useAlbums(libraryId, { limit: 6, sort: 'added_date' });
  // Library care is an editor's and owner's: a listener's Home is the music
  // and the player, and none of the care counts are asked for.
  const canCare = useCan('library.edit');
  const careLibrary = canCare ? libraryId : undefined;
  const canPlay = usePlaybackAvailable();
  const stats = useIdentifyStats(careLibrary);
  const plans = useTagPlans(careLibrary, { limit: 5 });
  const queue = useQuery({
    queryKey: ['queue', libraryId],
    queryFn: () => api.get<{ total?: number; items: unknown[] }>(`/libraries/${libraryId}/queue?limit=1`),
    enabled: !!careLibrary,
  });
  // the same cached query the nav badge uses: one request, not two
  const gaps = useGapCounts(careLibrary);
  // First run: the owner's setup checklist, until it is done or dismissed
  const owner = useCan('system.manage');
  const setupSettings = useLibrarySettings(owner ? libraryId : undefined);
  const setupRoots = useScanRoots(owner ? libraryId : undefined);
  const dismissSetup = useUpdateLibrarySettings(libraryId);
  const setup = showSetupChecklist(owner, setupSettings.data, setupRoots.data);
  const playable = recent.data?.items ?? [];
  const playRecent = () => {
    const album = playable[Math.floor(Math.random() * playable.length)];
    if (album) void playAlbum({ albumId: album.id, title: album.title, artist: album.artistCredit ?? 'Unknown artist', coverUrl: album.coverUrl ?? null });
  };
  const attentionCount = gaps.data ? ['duplicate', 'incomplete_album', 'missing_album', 'one_file_album'].reduce((n, key) => n + (gaps.data.counts[key] ?? 0), 0) : undefined;
  const careItems = [
    { label: 'Review matches', tab: 'review' as const, count: queue.data?.total },
    { label: 'Identify albums', tab: 'identify' as const, count: identifyTodoCount(stats.data) },
    { label: 'Resolve gaps', tab: 'attention' as const, count: attentionCount },
  ];

  return (
    <PageShell
      title="Home"
      actions={<>
        {!canCare && canPlay && playable.length > 0 && <Button onClick={playRecent}>Play recent</Button>}
        <LinkButton to="/albums" variant={!canCare && canPlay && playable.length > 0 ? 'secondary' : 'primary'}>All albums</LinkButton>
      </>}
    >
      {/* A kiosk view on a desktop: the page is exactly the height of the
          window and the recently added row sizes its covers to the room left
          (DashboardPage.module.css); on a phone it scrolls naturally. */}
      <div className={styles.content} data-kiosk-page={setup ? undefined : true}>
        {setup && <section aria-labelledby="setup-heading">
          <div className={styles.sectionHeading}><div><h2 id="setup-heading">Setup</h2></div><Button variant="quiet" size="sm" disabled={dismissSetup.isPending} onClick={() => dismissSetup.mutate({ setupChecklistDismissedAt: new Date().toISOString() })}>Dismiss</Button></div>
          <SetupChecklistContent />
        </section>}
        <section aria-labelledby="recent-heading" className={styles.recent}>
          <div className={styles.sectionHeading}><div><h2 id="recent-heading">Recently added</h2></div><Link to="/albums" search={{ sort: 'added_date' }}>View all →</Link></div>
          {libraryLoading || recent.isLoading ? <div className={styles.albumGrid} aria-label="Loading recent albums" aria-busy="true">{Array.from({ length: 6 }, (_, i) => <div key={i} className={styles.skeleton} />)}</div>
            : !libraryId ? <div className={styles.empty}><h3>No library yet</h3><Link to="/onboarding">Set up →</Link></div>
            : recent.isError ? <div className={styles.empty} role="alert"><h3>Couldn’t load albums</h3><Button variant="secondary" onClick={() => void recent.refetch()}>Try again</Button></div>
            : !recent.data?.items.length ? <div className={styles.empty}><h3>No albums yet</h3>{canCare && <Link to="/settings/library">Add a music folder →</Link>}</div>
            : <div className={styles.stage}><div className={styles.albumGrid}>{recent.data.items.map(album => <Link key={album.id} to="/albums/$albumId" params={{ albumId: album.id }} className={styles.album}>
              <CoverArt src={album.coverUrl} title={album.title} className={styles.artwork} interactive />
              {/* dir="auto": a title in a right-to-left script (or mis-decoded
                  tags that came out as one) keeps its own direction instead of
                  being reordered around the Latin text */}
              <h3 dir="auto" title={album.title}>{album.title}</h3><p dir="auto">{album.artistCredit}</p><span className={styles.year}>{album.year ?? 'Year unknown'}</span>
            </Link>)}</div></div>}
        </section>
        {canCare && <div className={styles.lowerGrid}>
          <section aria-labelledby="care-heading"><div className={styles.sectionHeading}><div><h2 id="care-heading">To do</h2></div></div>
            <Card padded={false}><div className={styles.needsList}>{careItems.map(item => <Link key={item.tab} to="/work" search={{ tab: item.tab }} className={styles.needsItem}><div><h3>{item.label}</h3></div><span className={styles.needsCount}>{item.count ?? '…'}</span><span aria-hidden="true">→</span></Link>)}</div></Card>
            {(queue.isError || stats.isError || gaps.isError) && <p className={styles.status} role="status">Counts unavailable <Button variant="quiet" size="sm" onClick={() => { void queue.refetch(); void stats.refetch(); void gaps.refetch(); }}>Retry</Button></p>}
          </section>
          <section aria-labelledby="changes-heading"><div className={styles.sectionHeading}><div><h2 id="changes-heading">Recent tag changes</h2></div><Link to="/plans">View all →</Link></div>
            {plans.isLoading ? <p className={styles.status}>Loading tag changes…</p> : plans.isError ? <p className={styles.status} role="alert">Couldn’t load tag changes. <Button variant="quiet" size="sm" onClick={() => void plans.refetch()}>Retry</Button></p> : plans.data?.items.length ? <Card padded={false}><div className={styles.plansList}>{plans.data.items.map(plan => <Link key={plan.id} to="/plans/$planId" params={{ planId: plan.id }} className={styles.planItem}><span className={styles.planName} dir="auto">{plan.name}</span><span className={styles.planState}>{plan.status.replace(/_/g, ' ')}</span></Link>)}</div></Card> : <div className={styles.quietEmpty}><h3>No tag changes yet</h3></div>}
          </section>
        </div>}
      </div>
    </PageShell>
  );
}
