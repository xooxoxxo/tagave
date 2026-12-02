/**
 * The player bar: what is playing, previous / play-pause / next, a seek bar
 * and (on a desktop) the volume, along the foot of the window. It is
 * mounted once in Layout, so moving between pages never stops the music; it
 * takes its own full-width row under the sidebar and the page (the page
 * scrolls above it, nothing is covered). On a desktop with a player it is always there, as in Spotify,
 * Qobuz or Tidal: before anything was played (or once the queue was cleared)
 * its keys, seek bar and queue key are there but disabled and the track slot
 * is empty, so the window's foot keeps one height whatever plays. The
 * queue key opens Now Playing (player/NowPlaying.tsx) over the page; on a
 * phone the mini bar stands in for the bar, only while there is a queue.
 * PlayerBarView is the bar alone, driven by props (stories, tests);
 * PlayerBar connects it to the engine (player/engine.ts).
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import type { PlayHistoryEntry } from '@tagave/shared';
import { CoverArt, DjIcon, EmbossIconButton, IconButton, Button, PlayIcon, PauseIcon, PreviousIcon, NextIcon, VolumeIcon, QueueIcon, showToast } from './ui';
import { clock, nextPlayable, offlineSkipText, spaceTogglesPlayback } from '../player/logic';
import { useCapabilities } from '../hooks/usePlayer';
import {
  clearOfflineSkips, clearQueue, enqueue, moveInQueue, next, persistOnHide, persistOnLeave, playAt, previous, removeFromQueue, restoreQueue, retry, seek, setVolume, stop, syncQueue, toggle,
  usePlayerStore, type PlayerState, type PlayerStatus,
} from '../player/engine';
import { useMediaQuery, PHONE_QUERY } from '../hooks/useMediaQuery';
import { playHistoryKey, useCreatePlaylist, usePlayHistory, usePlaylistsOn } from '../hooks/usePlaylists';
import { MiniPlayer, MiniProgress, NowPlayingScreen, NowPlayingSeek, NowPlayingView } from './player/NowPlaying';
import { TrackActions } from './player/TrackActions';
import { LikeKey } from './LikeKey';
import { BarGlow } from './BarGlow';
import { MixChip } from './player/MixChip';
import { useDjBridge, useDjViewAvailability } from '../hooks/useDj';
import { CastKey } from './player/CastKey';
import { DeviceStrip, DevicesKey, useDevicesShown } from './player/DevicesKey';
import { remoteDevice, startDevices, useDevicesStore } from '../player/devices';
import { castLine as castLineOf, isCasting, startCastWatch, stopCastWatch, useCastStore } from '../player/cast';
import { useDisplayPrefs } from '../displayPrefs';
import { AlbumLink, ArtistLinks, linkedArtists, lineReset, type CreditedArtist } from './NowPlayingLinks';
import styles from './PlayerBar.module.css';

export interface PlayerBarViewProps {
  title: string;
  artist: string;
  album: string;
  /** the artists `artist` stands for, with ids: each becomes a link to their page */
  artists?: readonly CreditedArtist[] | null | undefined;
  /** the album's id: its name becomes a link to its page */
  albumId?: string | null | undefined;
  coverUrl: string | null;
  status: PlayerStatus;
  /** the plain sentence of the error state */
  message?: string | null;
  /** seconds */
  position: number;
  duration: number | null;
  /** 0 to 1 */
  volume: number;
  canPrevious: boolean;
  canNext: boolean;
  onToggle: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSeek: (sec: number) => void;
  onVolume: (volume: number) => void;
  onRetry: () => void;
  /** nothing to play yet (or the queue was cleared): the keys, the seek bar and the queue key disabled, the track slot empty */
  empty?: boolean;
  /** the queue panel is open (the queue key shows pressed) */
  queueOpen?: boolean;
  /** opens and closes the queue; without it there is no queue key */
  onQueue?: () => void;
  /** the equalizer glow, behind the bar's content (BarGlow) */
  glow?: ReactNode;
  /** the cast key (CastKey), beside the queue key, when a device is there */
  cast?: ReactNode;
  /** "Casting to …" while casting, beside the cast key (wide windows) */
  castLine?: string | null | undefined;
  /** the playing song's heart (LikeKey), beside its names */
  like?: ReactNode;
  /** the DJ module's Mix chip while one track fades into the next (MixChip) */
  mix?: ReactNode;
  /** Optional isolated seek leaf (used by connected PlayerBar so position ticks don't re-render the bar). */
  seekSlot?: ReactNode;
}

/** Leaf seek bar so 4-10x/sec audio timeupdate ticks stay isolated from the rest of PlayerBar. */
export function SeekBar({
  position,
  duration,
  empty = false,
  onSeek,
}: {
  position: number;
  duration: number | null;
  empty?: boolean;
  onSeek: (sec: number) => void;
}) {
  // while the thumb is dragged, the bar shows where it is, not the audio
  const [scrub, setScrub] = useState<number | null>(null);
  const total = duration && Number.isFinite(duration) && duration > 0 ? duration : null;
  const shown = Math.min(scrub ?? position, total ?? Number.POSITIVE_INFINITY);
  const fill = total ? Math.min(100, Math.max(0, (shown / total) * 100)) : 0;
  const commit = () => {
    if (scrub != null) onSeek(scrub);
    setScrub(null);
  };
  return (
    <div className={styles.seek}>
      <span className={styles.time} aria-hidden="true">{empty ? '-:--' : clock(shown)}</span>
      <span className={styles.track} style={{ '--fill': `${fill}%` } as CSSProperties}>
        <input
          type="range"
          className={styles.range}
          min={0}
          max={total ?? 0}
          step={1}
          value={Math.floor(total ? shown : 0)}
          disabled={empty || !total}
          aria-label="Seek"
          aria-valuetext={`${clock(shown)} of ${clock(total)}`}
          onChange={(e) => setScrub(Number(e.currentTarget.value))}
          onPointerUp={commit}
          onKeyUp={commit}
          onBlur={() => setScrub(null)}
        />
      </span>
      <span className={styles.time} aria-hidden="true">{empty ? '-:--' : clock(total)}</span>
    </div>
  );
}

function ConnectedSeekBar({ empty = false, onSeek }: { empty?: boolean; onSeek: (sec: number) => void }) {
  const { position, duration } = usePlayerStore(
    useShallow((p) => ({ position: p.position, duration: p.duration })),
  );
  return <SeekBar position={position} duration={duration} empty={empty} onSeek={onSeek} />;
}

function ConnectedMiniProgress() {
  const { position, duration } = usePlayerStore(
    useShallow((p) => ({ position: p.position, duration: p.duration })),
  );
  return <MiniProgress position={position} duration={duration} />;
}

function ConnectedNowPlayingSeek({ onSeek }: { onSeek: (sec: number) => void }) {
  const { position, duration } = usePlayerStore(
    useShallow((p) => ({ position: p.position, duration: p.duration })),
  );
  return <NowPlayingSeek position={position} duration={duration} onSeek={onSeek} />;
}

/** The bar alone. */
export function PlayerBarView({ title, artist, album, artists, albumId, coverUrl, status, message, position, duration, volume, canPrevious, canNext, onToggle, onPrevious, onNext, onSeek, onVolume, onRetry, empty = false, queueOpen = false, onQueue, glow, cast, castLine, like, mix, seekSlot }: PlayerBarViewProps) {
  const busy = status === 'loading' || status === 'buffering';
  const playing = status === 'playing' || busy;
  const subtitle = artist && album ? `${artist} · ${album}` : artist || album;

  return (
    <section className={styles.bar} aria-label="Player" data-status={status} data-empty={empty ? '' : undefined}>
      {status === 'error' ? null : glow}
      {empty ? <div className={styles.now} /> : <div className={styles.now}>
        <CoverArt src={coverUrl} title={album || title} compact className={styles.cover} />
        <div className={styles.names}>
          <span className={styles.title} title={title} dir="auto">{title}</span>
          {subtitle && (
            <span className={styles.artist} title={subtitle} dir="auto" {...lineReset}>
              {artists && artists.length > 0 ? <ArtistLinks artists={artists} /> : artist}
              {artist && album && ' · '}
              {album && (albumId ? <AlbumLink albumId={albumId}>{album}</AlbumLink> : album)}
            </span>
          )}
        </div>
        {like && <span className={styles.like}>{like}</span>}
      </div>}

      <div className={styles.keys}>
        <IconButton label="Previous track" variant="quiet" size="sm" className={styles.key} onClick={onPrevious} disabled={empty || !canPrevious}>
          <PreviousIcon />
        </IconButton>
        <IconButton
          label={playing ? 'Pause' : 'Play'}
          variant="secondary"
          className={styles.playKey}
          onClick={onToggle}
          disabled={empty}
        >
          {busy ? <span className={styles.spinner} aria-hidden="true" /> : playing ? <PauseIcon /> : <PlayIcon />}
        </IconButton>
        <IconButton label="Next track" variant="quiet" size="sm" className={styles.key} onClick={onNext} disabled={empty || !canNext}>
          <NextIcon />
        </IconButton>
      </div>

      {status === 'error' ? (
        <div className={styles.problem} role="status">
          <p className={styles.message}>{message || 'This track could not be played.'}</p>
          <Button variant="secondary" size="sm" onClick={onRetry}>Retry</Button>
        </div>
      ) : (
        seekSlot ?? <SeekBar position={position} duration={duration} empty={empty} onSeek={onSeek} />
      )}

      <div className={styles.volume}>
        <span className={styles.volumeIcon} aria-hidden="true"><VolumeIcon /></span>
        <input
          type="range"
          className={styles.range}
          style={{ '--fill': `${Math.round(volume * 100)}%` } as CSSProperties}
          min={0}
          max={100}
          step={1}
          value={Math.round(volume * 100)}
          aria-label="Volume"
          aria-valuetext={`${Math.round(volume * 100)}%`}
          onChange={(e) => onVolume(Number(e.currentTarget.value) / 100)}
        />
      </div>

      <div className={styles.ends}>
        {mix}
        {castLine &&<span className={styles.castTo} role="status" title={castLine}>{castLine}</span>}
        {cast}
        {onQueue && (
          <IconButton label="Queue" variant="quiet" size="sm" className={styles.key} aria-pressed={queueOpen} aria-expanded={queueOpen} data-queue-key="" onClick={onQueue} disabled={empty}>
            <QueueIcon />
          </IconButton>
        )}
      </div>

      <span className={styles.srOnly} role="status" aria-live="polite">{busy ? 'Loading' : ''}</span>
    </section>
  );
}

/** The words of the bar's toast for a run of songs skipped because their files are offline; null for none, or with the player module off. */
export function offlineSkipToast(run: PlayerState['offlineSkips'], installed: boolean): string | null {
  return installed && run && run.count > 0 ? offlineSkipText(run.count) : null;
}

/**
 * Takes the engine's last run of offline skips: its toast's words (null
 * with the player module off), and the run is cleared either way, so a
 * remount of the bar or the player coming back never says it again.
 */
export function takeOfflineSkipToast(installed: boolean): string | null {
  const text = offlineSkipToast(usePlayerStore.getState().offlineSkips, installed);
  clearOfflineSkips();
  return text;
}

/**
 * The connected player. On a desktop with a player the bar, always (empty
 * until something is queued), whose queue key opens Now Playing over the
 * page; on a phone the mini bar while a queue exists, which opens the full
 * Now Playing screen. Space toggles play
 * and pause (outside fields and buttons), and it tells the page how tall it
 * is (--player-bar-h on <html>) so toasts and the floating Maintenance pill
 * sit above it. It brings back the person's queue from the server when
 * tagave opens, follows changes made on the person's other devices, and
 * stops when another device starts playing: it then shows that device
 * ("Playing on …" along its top) and its keys control it (player/devices.ts).
 */
export function PlayerBar() {
  // Position and duration stay out of this selector: ConnectedSeekBar / ConnectedMiniProgress /
  // ConnectedNowPlayingSeek subscribe to them as leaf components so timeupdate never re-renders the bar.
  const s = usePlayerStore(
    useShallow((p) => ({
      queue: p.queue,
      index: p.index,
      status: p.status,
      message: p.message,
      volume: p.volume,
      remoteDeviceId: p.remoteDeviceId,
      offlineSkipsId: p.offlineSkips?.id ?? null,
      mix: p.mix,
    })),
  );
  const [prefs] = useDisplayPrefs();
  // the DJ module's switch and the person reach the engine
  useDjBridge();
  const djHere = useDjViewAvailability() === 'ok';
  const navigate = useNavigate();
  const player = useCapabilities().data?.player;
  const phone = useMediaQuery(PHONE_QUERY);
  const playlistsOn = usePlaylistsOn();
  const createPlaylist = useCreatePlaylist();
  const client = useQueryClient();
  // the module was removed (or the library has none): nothing to play through
  const uninstalled = !!player && !player.installed;
  useEffect(() => { if (uninstalled) { stop(); stopCastWatch(); } }, [uninstalled]);
  const installed = player?.installed === true;
  // one toast for a run of songs skipped because their music folder is offline (never with the module off)
  const offlineRun = s.offlineSkipsId;
  useEffect(() => {
    if (offlineRun == null) return;
    const text = takeOfflineSkipToast(installed);
    if (text) showToast({ message: text });
  }, [offlineRun, installed]);
  const hasQueue = !!s.queue && s.queue.tracks.length > 0 && !uninstalled;
  // cast devices are looked for once something is queued (the Cast SDK loads then, on a desktop Chrome only);
  // a cast that is going on outlives a cleared queue
  const lookForDevices = installed && hasQueue;
  useEffect(() => { if (lookForDevices) startCastWatch(); }, [lookForDevices]);
  useEffect(() => () => stopCastWatch(), []);
  const castState = useCastStore(
    useShallow((c) => ({
      kind: c.kind,
      available: c.available,
      state: c.state,
      device: c.device,
      reach: c.reach,
      host: c.host,
    })),
  );
  const casting = isCasting(castState);
  const castShown = !!castState.kind && (castState.available || casting);
  const devicesShown = useDevicesShown();
  const remoteName = useDevicesStore((d) => (s.remoteDeviceId ? remoteDevice(d)?.name ?? null : null));
  // another device plays: what this one says is where it plays, not what this browser casts to
  const castLine = s.remoteDeviceId ? (remoteName ? `Playing on ${remoteName}` : null) : castLineOf(castState);
  // a desktop with a player keeps the bar, empty, when nothing is queued
  const shown = hasQueue || (!phone && installed);
  const ref = useRef<HTMLDivElement>(null);
  const [nowOpen, setNowOpen] = useState(false);
  const [historyWanted, setHistoryWanted] = useState(false);
  const history = usePlayHistory(installed && nowOpen && historyWanted);
  useEffect(() => { if (!hasQueue) setNowOpen(false); }, [hasQueue]);
  // another page: Now Playing gives way to it
  const { pathname } = useLocation();
  useEffect(() => { setNowOpen(false); }, [pathname]);

  // the queue as the person left it (on this or another device), and the hand-over
  useEffect(() => {
    if (!installed) return;
    void restoreQueue();
    const leave = startDevices();
    const look = () => { if (document.visibilityState === 'visible') void syncQueue(); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') persistOnHide(); else look(); };
    const timer = setInterval(look, 10_000);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', look);
    window.addEventListener('pagehide', persistOnLeave);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', look);
      window.removeEventListener('pagehide', persistOnLeave);
      leave();
    };
  }, [installed]);

  useEffect(() => {
    if (!hasQueue) return;
    const onKey = (e: KeyboardEvent) => {
      if (!spaceTogglesPlayback(e, e.target as Element | null, true)) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hasQueue]);

  useEffect(() => {
    const root = globalThis.document?.documentElement;
    const node = ref.current;
    if (!root || !node || !shown) return;
    root.dataset['playerBar'] = '';
    // unrounded: what sits above the full-width bar (the phone's sheet,
    // toasts, the Maintenance pill) ends on its top edge to the sub-pixel
    const write = () => root.style.setProperty('--player-bar-h', `${node.getBoundingClientRect().height}px`);
    write();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(write) : null;
    ro?.observe(node);
    return () => {
      ro?.disconnect();
      delete root.dataset['playerBar'];
      root.style.removeProperty('--player-bar-h');
    };
  }, [shown, phone]);

  if (!shown) return null;
  if (!s.queue || !hasQueue) {
    return (
      <div ref={ref} className={styles.dock} data-player-bar="" data-empty="">
        <PlayerBarView
          title="" artist="" album="" coverUrl={null} status="idle" position={0} duration={null} volume={s.volume}
          canPrevious={false} canNext={false} empty
          onToggle={toggle} onPrevious={previous} onNext={next} onSeek={seek} onVolume={setVolume} onRetry={retry}
          onQueue={() => undefined}
        />
      </div>
    );
  }
  const tracks = s.queue.tracks;
  const track = tracks[s.index] ?? tracks[0]!;
  const close = () => {
    setNowOpen(false);
    (ref.current?.querySelector('[data-queue-key], [data-mini-open]') as HTMLElement | null)?.focus();
  };
  const canNext = s.index >= 0 && nextPlayable(tracks, s.index) >= 0;
  const queueProps = {
    tracks,
    index: s.index,
    context: s.queue.context,
    onPlay: playAt,
    onMove: moveInQueue,
    onRemove: removeFromQueue,
    onClear: clearQueue,
    menus: true,
    history: history.data ?? (historyWanted ? null : []),
    onHistoryOpen: () => { setHistoryWanted(true); void client.invalidateQueries({ queryKey: playHistoryKey }); },
    onPlayHistory: (h: PlayHistoryEntry) => {
      if (!h.localTrackId) return;
      void enqueue({ trackIds: [h.localTrackId] }, 'next').then((n) => { if (n > 0) next(); });
    },
    onSave: playlistsOn ? async (name: string) => {
      await createPlaylist.mutateAsync({ name, trackIds: tracks.map((t) => t.localTrackId) });
      showToast({ message: `Saved as ${name}` });
    } : undefined,
  };
  const actions = (
    <TrackActions
      label={`More for ${track.title}`}
      place="header"
      summary={{ title: track.title, subtitle: `${track.artist} · ${track.album}`, coverUrl: track.coverUrl }}
      source={{ trackIds: [track.localTrackId] }}
      albumId={track.albumId}
      artist={linkedArtists(track.artist, track.albumArtist, track.artists)?.[0] ?? null}
    />
  );
  const barArtist = track.artist || track.albumArtist;
  const like = (place: 'page' | 'header', size: 'md' | 'sm' = 'md') => <LikeKey kind="song" id={track.localTrackId} place={place} size={size} />;
  // the DJ view: only where it can run (the module on, this device mixes, nothing casting, no other device playing)
  const dj = (place: 'page' | 'header') => (djHere ? <EmbossIconButton label="DJ" place={place} data-dj-key="" onClick={() => { setNowOpen(false); void navigate({ to: '/dj' }); }}><DjIcon /></EmbossIconButton> : null);
  // one glow, over the bar (from its right side) or the phone's mini bar (across it); none while a track fails
  // casting, it is off: the music is not here
  // another device plays: nothing sounds here either
  const glow = prefs.eqGlow && s.status !== 'error' ? <BarGlow playing={s.status === 'playing' && !casting && !s.remoteDeviceId} anchor={phone ? 'centre' : 'right'} /> : null;
  // with another device to play on, the device key holds the cast picker too
  const cast = devicesShown ? <DevicesKey /> : castShown ? <CastKey /> : null;
  // a DJ fade here: never while casting or while another device plays (that one mixes by its own settings)
  const mix = s.mix && !casting && !s.remoteDeviceId ? <MixChip key={s.mix.at} lengthMs={s.mix.lengthMs} at={s.mix.at} /> : null;
  return (
    <div ref={ref} className={styles.dock} data-player-bar="">
      <DeviceStrip />
      {phone ? (
        <>
          <MiniPlayer
            track={track}
            status={s.status}
            message={s.message}
            position={0}
            duration={null}
            progressSlot={<ConnectedMiniProgress />}
            canNext={canNext}
            onOpen={() => setNowOpen(true)}
            onToggle={toggle}
            onNext={next}
            onRetry={retry}
            glow={glow}
            castLine={s.remoteDeviceId ? null : castLine}
            mix={mix}
          />
          {nowOpen && (
            <NowPlayingScreen
              {...queueProps}
              track={track}
              status={s.status}
              position={0}
              duration={null}
              seekSlot={<ConnectedNowPlayingSeek onSeek={seek} />}
              canPrevious={s.index >= 0}
              canNext={canNext}
              onToggle={toggle}
              onPrevious={previous}
              onNext={next}
              onSeek={seek}
              onClose={close}
              onNavigate={() => setNowOpen(false)}
              actions={actions}
              like={like('header')}
              cast={cast}
              castLine={castLine}
              dj={dj('page')}
            />
          )}
        </>
      ) : (
        <>
          {nowOpen && <NowPlayingView {...queueProps} track={track} onClose={close} onNavigate={() => setNowOpen(false)} actions={actions} like={like('header')} castLine={castLine} dj={dj('header')} />}
          <PlayerBarView
            title={track.title}
            artist={barArtist}
            album={track.album}
            artists={linkedArtists(barArtist, track.albumArtist, track.artists)}
            albumId={track.albumId}
            coverUrl={track.coverUrl}
            status={s.status}
            message={s.message}
            position={0}
            duration={null}
            seekSlot={<ConnectedSeekBar onSeek={seek} />}
            volume={s.volume}
            // Previous always has somewhere to go once a track is loaded: it restarts the first one
            canPrevious={s.index >= 0}
            canNext={canNext}
            onToggle={toggle}
            onPrevious={previous}
            onNext={next}
            onSeek={seek}
            onVolume={setVolume}
            onRetry={retry}
            queueOpen={nowOpen}
            onQueue={() => setNowOpen((o) => !o)}
            glow={glow}
            cast={cast}
            castLine={s.remoteDeviceId ? null : castLine}
            like={like('page', 'sm')}
            mix={mix}
          />
        </>
      )}
    </div>
  );
}
