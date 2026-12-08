/**
 * Public facade for the web player engine.
 *
 * Composes:
 *   - `store.ts`: Zustand store, public types, shared runtime state
 *   - `transport.ts`: dual-<audio> elements, gapless preload & handoff, error recovery
 *   - `djMix.ts`: DJ Simple mode equal-power crossfades & tempo ramps
 *   - `castSink.ts`: AirPlay / Remote Playback cast links & Google Cast RemoteSink
 *   - `queueSync.ts`: server queue persistence (`PUT /me/player/queue`) & sync
 *   - `remoteControl.ts`: multi-device mirroring, handoff & takeover
 *   - `decksBridge.ts`: DJ Advanced mode two-deck takeover
 *   - `mediaSession.ts`: Media Session metadata & hardware transport keys
 *   - `events.ts`: play-event reporting, stream probing & offline skip tracking
 *   - `actions.ts`: user-facing playback & queue commands
 */
import { next, pause, play, previous, seek, stop } from './actions';
import { initDjSubscriptions } from './djMix';
import { registerMediaSessionActions } from './transport';

registerMediaSessionActions({ play, pause, previous, next, stop, seek });
initDjSubscriptions(pause);

export { deviceId } from '../deviceIdentity';

export {
  usePlayerStore,
  currentTrack,
  type PlayerStatus,
  type QueueEntry,
  type PlayerQueue,
  type PlayerState,
  type AlbumRef,
  type QueueSource,
  type RemoteSink,
  type RemoteControl,
  type RemoteState,
  type DeckEventType,
  type DeckSession,
  type DeckOwner,
  type DeckStart,
} from './store';

export {
  setElementRoute,
  armCastLinks,
  disarmCastLinks,
  attachSink,
  detachSink,
  sinkTime,
  sinkState,
  sinkEnded,
  sinkFailed,
  sinkVolume,
} from './castSink';

export {
  mediaElements,
  watchElements,
  ensurePlayerElements,
  activeElement,
} from './transport';

export { clearOfflineSkips } from './events';
export { artworkFor } from './mediaSession';

export {
  playAlbum,
  fetchQueueTracks,
  playTracks,
  playResolvedTracks,
  enqueueResolvedTracks,
  enqueue,
  playEntry,
  shuffleAlbum,
  play,
  pause,
  toggle,
  next,
  previous,
  seek,
  setVolume,
  retry,
  playAt,
  moveInQueue,
  removeFromQueue,
  clearQueue,
  stop,
} from './actions';

export {
  persistOnHide,
  persistOnLeave,
  queueSaved,
  restoreQueue,
  subscribeQueueSaved,
  syncQueue,
} from './queueSync';

export {
  setRemoteControl,
  isRemote,
  playsHere,
  queueRevision,
  mirrorRemote,
  restAt,
  asCommand,
  takeOver,
  playsStarted,
  handOff,
  playHere,
} from './remoteControl';

export {
  enterDecks,
  leaveDecks,
  showDeck,
  deckEvent,
  deckClaim,
  decksOpen,
} from './decksBridge';
