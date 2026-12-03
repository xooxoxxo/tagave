/**
 * Artist page (spec BRW-3; approved prototype "artist-directions", 0.7.6).
 *
 * Two layouts, chosen in Your settings › Appearance › Artist page: Name first
 * (ArtistNameFirst, the default) and Like albums (ArtistLikeAlbums). Both
 * draw the album page's header — back and Maintenance keys that dock into a
 * strip with the artist's name once the name scrolls under them — and both
 * list what the library holds of the artist (identified albums, albums known
 * by their tags, the shelf) and what a followed artist is missing.
 *
 * The details (kind, country, years, aliases, biography) come from
 * MusicBrainz and Wikipedia in the background; while they are on their way
 * the page says so, and it stops waiting after a minute instead of spinning.
 */
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { CreditRoleGroupView } from '@tagave/shared';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCan } from '../../lib/auth/usePermissions';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useArtist, useEnrichArtist, useFollowArtist, useReopenGap, useFollowRules, usePatchArtistFollowRules, useResetArtistFollowRules, usePersonCredits } from './useArtists';
import { PageShell, Button, CloseIcon, IconButton, showToast } from '../../ui/primitives';
import { PageBackActionContext } from '../../ui/primitives/PageShell';
import { isNotFound, NotFoundPage } from '../../app/shell/NotFound';
import { artistLabel } from '@tagave/shared';
import { useMaintenance } from '../../lib/prefs/maintenance';
import { useDisplayPrefs } from '../../lib/prefs/displayPrefs';
import { AlbumFlowHeader } from '../albums/detail/AlbumFlowHeader';
import { ArtistNameFirst, ArtistNameFirstSkeleton } from './ArtistNameFirst';
import { ArtistLikeAlbums, ArtistLikeAlbumsSkeleton } from './ArtistLikeAlbums';
import { detailsState, kindLine, pageSections, shelves as shelvesOf } from './artistPageView';
import { useArtistFlow } from './useArtistFlow';
import { MissingListenLinks, MissingPrimary } from '../reviews/ListenControl';
import { useArtistListenLinks } from '../player/useListenLinks';
import { MissingLidarr } from '../care/LidarrControls';
import { useArtistLidarr } from '../care/useLidarr';
import { useHiddenDeletions } from '../albums/deleteAction';
import { fetchArtistMix, useArtistSimilar, useFollowSimilar } from './useSimilarArtists';
import { usePlaybackAvailable } from '../player/usePlayer';
import { playTracks } from '../player/engine';
import { showsSimilar, similarCount, type SimilarArtistsViewProps } from './SimilarArtists';
import { PersonCreditsView } from './PersonCreditsTab';
import styles from './ArtistPage.module.css';

const NO_GLIDE = { x: 0, y: 0 };

export function ArtistPage() {
  const [maintenance, setMaintenance] = useMaintenance();
  const canCare = useCan('library.edit');
  const [{ artistLayout }] = useDisplayPrefs();
  const { libraryId } = useCurrentLibrary();
  const { artistId } = useParams({ from: '/layout/artists/$artistId' });
  const artistSearch = useSearch({ strict: false }) as { tab?: 'credits' };
  const navigate = useNavigate();
  const [creditRole, setCreditRole] = useState<CreditRoleGroupView | null>(null);
  const { data: artist, isLoading, error, waiting, restartPolling } = useArtist(libraryId, artistId);
  const allCreditsQuery = usePersonCredits(libraryId, artistId, null);
  const filteredCreditsQuery = usePersonCredits(libraryId, artistId, creditRole);
  const totalCredits = allCreditsQuery.data?.total ?? 0;
  const activeTab: 'discography' | 'credits' = artistSearch.tab === 'credits' && totalCredits > 0 ? 'credits' : 'discography';
  const setArtistTab = (next: 'discography' | 'credits') => {
    void navigate({
      to: '/artists/$artistId',
      params: { artistId },
      search: next === 'credits' ? { tab: 'credits' } : {},
      replace: true,
      resetScroll: false,
    });
  };
  useEffect(() => { setCreditRole(null); }, [artistId]);
  const followMutation = useFollowArtist(libraryId, artistId);
  const enrichMutation = useEnrichArtist(libraryId, artistId, restartPolling);
  const reopenMutation = useReopenGap(libraryId, artistId);
  const backAct = useContext(PageBackActionContext);

  const rootRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLHeadingElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // an album deleted from its page waits out its Undo off this page too (one step up lands here)
  const hiddenDel = useHiddenDeletions();
  const shelves = useMemo(
    () => shelvesOf((artist?.albums ?? []).filter((a) => !a.localAlbumId || !hiddenDel.album(a.localAlbumId))),
    [artist?.albums, hiddenDel],
  );
  const nameFirst = artistLayout !== 'albums';
  // Similar artists (the similar-artists module): below the albums, above About
  const similarQuery = useArtistSimilar(libraryId, artist ? artistId : undefined);
  const similarView = similarQuery.data && showsSimilar(similarQuery.data) ? similarQuery.data : null;
  const followSimilar = useFollowSimilar(libraryId);
  const playable = usePlaybackAvailable();
  const [mixLoading, setMixLoading] = useState<string | null>(null);
  const similar = useMemo<SimilarArtistsViewProps | null>(() => (similarView ? {
    view: similarView,
    onFollow: canCare ? (a) => followSimilar.mutate({ artistId: a.artistId, mbid: a.mbid, name: a.name }) : undefined,
    following: followSimilar.isPending ? followSimilar.variables?.name ?? null : null,
    onPlay: playable && libraryId ? async (a) => {
      setMixLoading(a.artistId);
      try {
        const mix = await fetchArtistMix(libraryId, a.artistId);
        if (mix.trackIds.length) await playTracks(mix.trackIds, { kind: 'artist', id: a.artistId, name: mix.name });
      } catch {
        showToast({ message: 'Couldn’t load the songs. Try again.' });
      } finally {
        setMixLoading(null);
      }
    } : undefined,
    loading: mixLoading,
  } : null), [similarView, canCare, followSimilar, playable, libraryId, mixLoading]);
  const sections = useMemo(
    () => (artist && nameFirst ? pageSections(artist, shelves, maintenance, detailsState(artist, waiting), similarView ? { count: similarCount(similarView) } : null) : []),
    [artist, nameFirst, shelves, maintenance, waiting, similarView],
  );
  const flow = useArtistFlow(rootRef, nameRef, sections.map((s) => s.id), endRef, !!artist);
  const [showReleaseTypes, setShowReleaseTypes] = useState(false);
  // Listen elsewhere: links for the albums a followed artist is missing
  const listen = useArtistListenLinks(libraryId, artistId, shelves.missing.length > 0);
  // Lidarr: each missing album's request and Get (the lidarr module)
  const lidarr = useArtistLidarr(libraryId, artistId, shelves.missing.length > 0);
  const lidarrValue = useMemo(() => (lidarr.data?.available ? { view: lidarr.data, libraryId, artistId } : null), [lidarr.data, libraryId, artistId]);

  if (error && isNotFound(error)) return <NotFoundPage title="Artist not found" to="/artists" label="Back to artists" />;
  if (error) {
    return <PageShell back title="Couldn’t load this artist" barTitle={null}>{null}</PageShell>;
  }

  const details = artist ? detailsState(artist, waiting) : 'fetching';
  const name = artist ? artistLabel(artist.name) : '';
  const headerLine = !artist || details === 'fetching' ? 'Artist' : kindLine(artist) || 'Artist';

  return (
    <PageShell bare>
      <div ref={rootRef} className={styles.page} data-artist-flow="" data-artist-layout={nameFirst ? 'name' : 'albums'}>
        <AlbumFlowHeader
          docked={flow.docked}
          artist={headerLine}
          title={name}
          glide={NO_GLIDE}
          backLabel={backAct?.label ?? null}
          onBack={() => backAct?.go()}
          onTop={flow.toTop}
          topLabel="Back to the top of the artist page"
          maintenance={maintenance}
          onToggleMaintenance={canCare ? () => setMaintenance(!maintenance) : undefined}
        />
        {isLoading || !artist
          ? (nameFirst ? <ArtistNameFirstSkeleton /> : <ArtistLikeAlbumsSkeleton />)
          : (() => {
            const creditsTab = totalCredits > 0 && filteredCreditsQuery.data ? {
              total: totalCredits,
              active: activeTab,
              onSelectTab: setArtistTab,
              content: (
                <PersonCreditsView
                  data={filteredCreditsQuery.data}
                  activeRole={creditRole}
                  onSelectRole={setCreditRole}
                  loading={filteredCreditsQuery.isFetching}
                />
              ),
            } : null;
            const props = {
              artist, shelves, details, maintenance, nameRef, endRef,
              follow: { pending: followMutation.isPending, toggle: () => followMutation.mutate(!artist.followed) },
              enrich: { pending: enrichMutation.isPending, run: () => enrichMutation.mutate() },
              onReleaseTypes: () => setShowReleaseTypes(true),
              onReopen: canCare ? (gapId: string) => reopenMutation.mutate(gapId) : undefined,
              reopening: reopenMutation.isPending,
              canFollow: canCare,
              similar,
              creditsTab,
            };
            return <MissingLidarr.Provider value={lidarrValue}><MissingPrimary.Provider value={listen.data?.available ? listen.data.primary ?? null : null}><MissingListenLinks.Provider value={listen.data?.available ? listen.data.albums : null}>
              {nameFirst
                ? <ArtistNameFirst {...props} sections={sections} active={flow.active} goTo={flow.goTo} />
                : <ArtistLikeAlbums {...props} />}
            </MissingListenLinks.Provider></MissingPrimary.Provider></MissingLidarr.Provider>;
          })()}
        {maintenance && showReleaseTypes && artist?.followed && (
          <ReleaseTypes libraryId={libraryId} artistId={artistId} onClose={() => setShowReleaseTypes(false)} />
        )}
      </div>
    </PageShell>
  );
}

const PRIMARY = ['Album', 'EP', 'Single'];
const SECONDARY = ['Compilation', 'Live', 'Remix', 'DJ-mix', 'Mixtape/Street', 'Demo', 'Soundtrack'];

/** Which release types count as missing for this followed artist (per-artist follow rules, XO-347). */
function ReleaseTypes({ libraryId, artistId, onClose }: { libraryId: string | undefined; artistId: string; onClose: () => void }) {
  const { data: libraryRules } = useFollowRules(libraryId);
  const patch = usePatchArtistFollowRules(libraryId, artistId);
  const reset = useResetArtistFollowRules(libraryId, artistId);
  const [include, setInclude] = useState<string[]>([]);
  const [exclude, setExclude] = useState<string[]>([]);
  // the library's rules until the artist detail carries its own
  useEffect(() => {
    if (!libraryRules) return;
    setInclude(libraryRules.includePrimary);
    setExclude(libraryRules.excludeSecondary);
  }, [libraryRules]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (!libraryRules) return null;
  const toggle = (list: string[], set: (v: string[]) => void, t: string, on: boolean) => set(on ? [...list, t] : list.filter((x) => x !== t));
  return (
    <div className={styles.typesScrim} role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={styles.typesDialog} role="dialog" aria-modal="true" aria-labelledby="release-types-title">
        <div className={styles.typesHeader}>
          <h3 id="release-types-title" className={styles.typesTitle}>Release types</h3>
          <IconButton variant="quiet" size="sm" label="Close" onClick={onClose}><CloseIcon /></IconButton>
        </div>
        <fieldset className={styles.typesGroup}>
          <legend className={styles.label}>Count as missing</legend>
          {PRIMARY.map((t) => <label key={t} className={styles.check}>
            <input type="checkbox" checked={include.includes(t)} onChange={(e) => toggle(include, setInclude, t, e.target.checked)} />{t}
          </label>)}
        </fieldset>
        <fieldset className={styles.typesGroup}>
          <legend className={styles.label}>Leave out</legend>
          {SECONDARY.map((t) => <label key={t} className={styles.check}>
            <input type="checkbox" checked={exclude.includes(t)} onChange={(e) => toggle(exclude, setExclude, t, e.target.checked)} />{t}
          </label>)}
        </fieldset>
        <div className={styles.typesActions}>
          <Button variant="secondary" size="sm" disabled={reset.isPending} onClick={() => {
            reset.mutate();
            setInclude(libraryRules.includePrimary);
            setExclude(libraryRules.excludeSecondary);
          }}>Use library defaults</Button>
          <Button variant="primary" size="sm" disabled={patch.isPending} onClick={() => {
            patch.mutate({ includePrimary: include, excludeSecondary: exclude });
            onClose();
          }}>Save</Button>
        </div>
      </div>
    </div>
  );
}
