/**
 * Maintenance section panels for `AlbumDetailPage`: Editions, About, and Activity.
 * Shown in place of the tracklist when a non-Tracks section is active.
 */
import { lazy, Suspense, type ReactNode } from 'react';
import type { IdentifyRequestView } from '@tagave/shared';
import { Link } from '@tanstack/react-router';
import type { EditionsData } from '../../../lib/hooks/useLibrary';
import { Button, Chip } from '../../../ui/primitives';
import { GAP_KIND_LABEL } from '../../care/gapTasks';
import { requestSummary } from '../../care/IdentifyRequestPanel';
import { ProvenanceLine, provenanceOf } from '../../reviews/ProvenanceLine';
import { trackDiscrepancies, type AlbumTab } from '../albumAttention';
import { STATE_LABEL } from '../albumFormat';
import type { AlbumDetail, Gap } from './albumDetailTypes';
import { AlbumEditionsPanel } from './AlbumEditionsPanel';
import { AlbumFacts } from './AlbumFacts';
import { CandidateTable, TrackComparison } from './AlbumMatchTable';
import attentionStyles from './AlbumAttentionBody.module.css';
import styles from './AlbumDetailPage.module.css';
import editionStyles from './AlbumEditionsPanel.module.css';

// Reviews render markdown (react-markdown + micromark, ~100 KB) and show on
// the About tab only: their own chunk, fetched when that tab opens.
export const ReviewsSection = lazy(() => import('../../reviews/ReviewsSection').then((m) => ({ default: m.ReviewsSection })));

export const SECTION_LABEL: Record<AlbumTab, string> = {
  tracks: 'Tracks',
  editions: 'Editions',
  about: 'About',
  activity: 'Activity',
};

/** The section shown in place of the tracks. */
export const SECTION_PANEL_ID = 'album-section-panel';

export interface AlbumSectionsProps {
  tab: AlbumTab;
  album: AlbumDetail;
  libraryId: string | undefined;
  editions: EditionsData | undefined;
  maintenance: boolean;
  showExcluded: boolean;
  onToggleExcluded: () => void;
  onAcceptCandidate: (id: string) => void;
  onExcludeCandidate: (id: string) => void;
  candidateBusy: boolean;
  onRefreshEditions: () => void;
  refreshEditionsPending: boolean;
  switchEdition: {
    switchTo: (mbid: string) => void;
    busy: boolean;
    busyMbid: string | null;
    error: string | null;
    errorMbid: string | null;
  };
  onToggleAnyEdition: () => void;
  anyEditionPending: boolean;
  anyEditionError: string | null;
  facts: Array<[string, ReactNode]>;
  usesDiscogs: boolean;
  request: IdentifyRequestView | null;
  requestLive: boolean;
  openGaps: Gap[];
  excludedCount: number;
}

export function AlbumSections({
  tab,
  album,
  libraryId,
  editions,
  maintenance,
  showExcluded,
  onToggleExcluded,
  onAcceptCandidate,
  onExcludeCandidate,
  candidateBusy,
  onRefreshEditions,
  refreshEditionsPending,
  switchEdition,
  onToggleAnyEdition,
  anyEditionPending,
  anyEditionError,
  facts,
  usesDiscogs,
  request,
  requestLive,
  openGaps,
  excludedCount,
}: AlbumSectionsProps) {
  const showCandidates = album.candidates.length > 0 && album.state !== 'matched';
  const discrepancies = trackDiscrepancies(album.tracks);
  const pending = album.pendingIdentify ?? null;

  return (
    <div id={SECTION_PANEL_ID} role="region" aria-label={SECTION_LABEL[tab]} className={styles.tabPanel}>
      {tab === 'editions' && (
        <>
          {showCandidates && (
            <section className={styles.plainSection}>
              <h2 className={styles.sectionTitle}>Possible releases</h2>
              <CandidateTable
                candidates={album.candidates}
                localTrackCount={album.trackCount}
                localTracks={album.tracks}
                showExcluded={showExcluded}
                onToggleExcluded={onToggleExcluded}
                onAccept={onAcceptCandidate}
                onExclude={onExcludeCandidate}
                busy={candidateBusy}
              />
            </section>
          )}
          {album.release && (
            <section className={styles.plainSection}>
              <h2 className={styles.sectionTitle}>Your files and this edition</h2>
              {discrepancies.lengths.length > 0 || discrepancies.titles.length > 0 ? (
                <>
                  <p className={styles.muted}>
                    {[
                      discrepancies.lengths.length > 0 && `${discrepancies.lengths.length === 1 ? '1 track is' : `${discrepancies.lengths.length} tracks are`} more than 3 seconds off`,
                      discrepancies.titles.length > 0 && `${discrepancies.titles.length === 1 ? '1 title differs' : `${discrepancies.titles.length} titles differ`}`,
                    ].filter(Boolean).join(' · ')}. If this is the wrong edition, pick yours below.
                  </p>
                  <TrackComparison tracks={album.tracks} />
                </>
              ) : (
                <p className={styles.muted}>Every track matches this edition within 3 seconds.</p>
              )}
            </section>
          )}
          <AlbumEditionsPanel
            hasReleaseGroup={!!album.releaseGroupId}
            editions={editions}
            onFetch={onRefreshEditions}
            fetchPending={refreshEditionsPending}
            tools={
              <>
                {album.match?.releaseGroupOnly && <span className={`${editionStyles.pill} ${editionStyles.pillMuted}`}>any edition</span>}
                {pending?.kind === 'mbid' && (
                  <span className={styles.muted}>
                    Switching edition: identification {pending.state === 'active' ? 'is running on the worker' : 'is queued'}; this page updates when it decides.
                  </span>
                )}
              </>
            }
            rowAction={(e) => (e.owned ? (
              <Chip dot="ok" className={editionStyles.yourCopyChip}>Your copy</Chip>
            ) : (
              <Button
                variant="quiet"
                size="sm"
                className={editionStyles.editionButton}
                onClick={() => switchEdition.switchTo(e.mbid)}
                loading={switchEdition.busyMbid === e.mbid}
                disabled={switchEdition.busy || !!pending}
                title={switchEdition.busyMbid === e.mbid
                  ? 'Switching to this edition. The page updates when identification decides'
                  : pending ? 'An identification request is already queued for this album. Cancel it first' : 'Re-match this album to this edition (queues a manual identification)'}
              >
                {switchEdition.busyMbid === e.mbid ? 'Switching…' : 'Use this edition'}
              </Button>
            ))}
            rowNote={(e) => (switchEdition.errorMbid === e.mbid && switchEdition.error ? (
              <span className={attentionStyles.mbidError} role="alert">Couldn’t switch to this edition: {switchEdition.error}</span>
            ) : null)}
            footer={album.match && maintenance && (
              <div className={editionStyles.sectionFoot}>
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={onToggleAnyEdition}
                  disabled={anyEditionPending}
                  title="Any edition: keep the release-group match without pinning one edition"
                >
                  {album.match.releaseGroupOnly ? 'Clear' : 'Mark'} any edition
                </Button>
                {anyEditionError && <span className={attentionStyles.mbidError}> {anyEditionError}</span>}
              </div>
            )}
          />
        </>
      )}

      {tab === 'about' && (
        <>
          <section className={styles.plainSection}>
            <h2 className={styles.sectionTitle}>About this album</h2>
            <AlbumFacts facts={facts.filter(([, v]) => v !== null && v !== '' && v !== undefined)} source={{ discogs: usesDiscogs, mbid: album.release?.mbid }} />
          </section>
          {album.releaseGroupId ? (
            <Suspense fallback={null}>
              <ReviewsSection libraryId={libraryId} releaseGroupId={album.releaseGroupId} editions={editions?.editions} />
            </Suspense>
          ) : (
            <section className={styles.plainSection}>
              <h2 className={styles.sectionTitle}>Reviews &amp; listening</h2>
              <p className={styles.muted}>Ratings, reviews and listens attach to a release group. Match this album first.</p>
            </section>
          )}
        </>
      )}

      {tab === 'activity' && (
        <section className={styles.plainSection}>
          <h2 className={styles.sectionTitle}>What is going on with this album</h2>
          <dl className={styles.activity}>
            {provenanceOf(album.match) && (
              <>
                <dt>Decided</dt>
                <dd><ProvenanceLine match={album.match} /></dd>
              </>
            )}
            <dt>Identification</dt>
            <dd>
              {requestLive && request
                ? requestSummary(request)
                : album.match
                  ? `${album.match.decidedBy === 'system' ? 'Auto-matched' : 'Matched by you'} at distance ${album.match.distance.toFixed(4)}${album.match.decidedAt ? ` on ${new Date(album.match.decidedAt).toLocaleString()}` : ''}${album.match.reason ? `: ${album.match.reason}` : ''}`
                  : `${STATE_LABEL[album.state] ?? album.state}; nothing queued.`}
            </dd>
            {request && !requestLive && (
              <>
                <dt>Last request</dt>
                <dd>{requestSummary(request)}</dd>
              </>
            )}
            <dt>Candidates</dt>
            <dd>{album.candidates.length} kept{excludedCount ? `, ${excludedCount} excluded` : ''}. Compare them under Editions.</dd>
            <dt>Cover art</dt>
            <dd>{album.coverUrl ? `present (${album.coverOrigin ?? 'unknown origin'})` : 'none yet: Fetch cover art in the ⋮ menu'}</dd>
            <dt>Editions</dt>
            <dd>{editions ? (editions.fetchedAt ? `fetched ${new Date(editions.fetchedAt).toLocaleString()}` : editions.fetching ? 'fetching now' : 'not fetched') : 'open the Editions tab to see or fetch them'}</dd>
            <dt>Reviews</dt>
            <dd>fetched only on request from About (one call per source: CritiqueBrainz, MusicBrainz, Wikipedia, Discogs)</dd>
            <dt>Open gaps</dt>
            <dd>{openGaps.length ? [...new Set(openGaps.map((g) => GAP_KIND_LABEL[g.kind] ?? g.kind))].join(', ') : 'none'}</dd>
            <dt>Folder</dt>
            <dd className={styles.dirPath}>{album.dirPaths?.join('\n')}</dd>
          </dl>
          <p className={styles.muted}>
            Library-wide progress: <Link to="/work" search={{ tab: 'activity' }}>Background activity</Link> · <Link to="/work" search={{ tab: 'identify' }}>Identify</Link>.
          </p>
        </section>
      )}
    </div>
  );
}
