/**
 * The engine with fake <audio> elements: the Media Session it sets up, the
 * next track started from `ended` (and loaded into the element that just
 * played when the browser will not start the waiting one without a tap, as
 * iOS does with the screen locked), and the place written at once when the
 * page is hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueTrack } from '@tagave/shared';

class FakeAudio extends EventTarget {
  src = '';
  preload = '';
  volume = 1;
  paused = true;
  ended = false;
  seeking = false;
  currentTime = 0;
  duration = Number.NaN;
  readyState = 0;
  get currentSrc() { return this.src; }
  playResult: () => Promise<void> = async () => { this.paused = false; };
  play() { return this.playResult(); }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
  load() { /* nothing to fetch */ }
  canPlayType() { return 'probably'; }
  getAttribute(name: string) { return name === 'src' && this.src ? this.src : null; }
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
}

type Handler = ((details: { seekTime?: number; seekOffset?: number }) => void) | null;

function fakeSession() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    metadata: null as unknown,
    playbackState: 'none',
    setActionHandler: (action: string, handler: Handler) => { handlers.set(action, handler); },
    setPositionState: vi.fn(),
  };
}

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

function track(id: string, coverUrl: string | null = `/api/v1/images/album/al-${id}`): QueueTrack {
  return {
    localTrackId: id, discNo: 1, trackNo: 1, title: `Song ${id}`, artist: 'Artist', album: 'Album', albumArtist: 'Artist', durationMs: 100_000,
    container: 'flac', codec: 'flac', lossless: true, mime: 'audio/flac', available: true, reason: null,
    albumId: `al-${id}`, coverUrl, artists: [], year: null,
  };
}

let session: ReturnType<typeof fakeSession>;
const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ revision: 1, updatedAt: 'now' }), { status: 200, headers: { 'content-type': 'application/json' } }));
let visibility: DocumentVisibilityState = 'visible';

let booted: typeof import('./engine') | null = null;

async function boot(userAgent = ANDROID) {
  vi.resetModules();
  session = fakeSession();
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('navigator', { userAgent, platform: 'Linux', maxTouchPoints: 5, mediaSession: session });
  vi.stubGlobal('MediaMetadata', class { constructor(init: unknown) { Object.assign(this, init); } });
  vi.stubGlobal('location', { href: 'https://tagave.test/albums/x', origin: 'https://tagave.test' });
  vi.stubGlobal('document', { get visibilityState() { return visibility; } });
  vi.stubGlobal('fetch', fetchMock);
  const engine = await import('./engine');
  booted = engine;
  return engine;
}

/** Plays track 0 of `ids` to near its end, so the next one is preloaded. */
async function playToNearEnd(engine: Awaited<ReturnType<typeof boot>>, ids: string[]) {
  engine.usePlayerStore.setState({ queue: { context: null, tracks: ids.map((id, i) => ({ ...track(id), origin: 'context' as const, uid: `u${i}` })), scanRequested: false }, index: -1, queueId: 'q1' });
  engine.playAt(0);
  const [a, b] = engine.mediaElements() as unknown as [FakeAudio, FakeAudio];
  a.dispatchEvent(new Event('playing'));
  a.duration = 100;
  a.currentTime = 90;
  a.dispatchEvent(new Event('timeupdate'));
  return { a, b };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => { visibility = 'visible'; fetchMock.mockClear(); });
afterEach(async () => {
  // a save it still waits to send would be counted in a later test
  booted?.stop();
  booted = null;
  await flush();
  vi.unstubAllGlobals();
});

describe('Media Session', () => {
  it('handles play, pause, previous, next, stop and seeks on Android and desktops', async () => {
    const engine = await boot(ANDROID);
    engine.play();
    for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'stop', 'seekto', 'seekbackward', 'seekforward']) {
      expect(session.handlers.get(action), action).toBeTypeOf('function');
    }
  });

  it('on iPhone leaves the ±10 s seeks out, so the lock screen and a car show previous/next track', async () => {
    const engine = await boot(IPHONE);
    engine.play();
    expect(session.handlers.get('nexttrack')).toBeTypeOf('function');
    expect(session.handlers.get('previoustrack')).toBeTypeOf('function');
    expect(session.handlers.get('seekto')).toBeTypeOf('function');
    expect(session.handlers.get('seekbackward')).toBeNull();
    expect(session.handlers.get('seekforward')).toBeNull();
  });

  it('shows the cover at its real size, or the app icon for a track without one', async () => {
    const { artworkFor } = await boot();
    expect(artworkFor('/api/v1/images/album/a1', 'https://tagave.test/x')).toEqual([{ src: 'https://tagave.test/api/v1/images/album/a1', sizes: '300x300' }]);
    expect(artworkFor(null, 'https://tagave.test/x')).toEqual([
      { src: 'https://tagave.test/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: 'https://tagave.test/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ]);
  });

  it('sets the track\'s metadata with artwork and the position as it plays', async () => {
    const engine = await boot();
    await playToNearEnd(engine, ['a', 'b']);
    expect(session.metadata).toMatchObject({ title: 'Song a', artist: 'Artist', album: 'Album', artwork: [{ src: 'https://tagave.test/api/v1/images/album/al-a', sizes: '300x300' }] });
    expect(session.setPositionState).toHaveBeenCalledWith({ duration: 100, playbackRate: 1, position: 90 });
    expect(session.playbackState).toBe('playing');
  });
});

describe('the next track, with the page hidden', () => {
  it('starts from `ended` in the preloaded element', async () => {
    const engine = await boot();
    visibility = 'hidden';
    const { a, b } = await playToNearEnd(engine, ['a', 'b']);
    expect(b.src).toContain('/stream/b');
    a.ended = true;
    a.dispatchEvent(new Event('ended'));
    await flush();
    expect(engine.usePlayerStore.getState().index).toBe(1);
    expect(b.paused).toBe(false);
    expect(a.src).toBe('');
    expect(session.metadata).toMatchObject({ title: 'Song b' });
  });

  it('loads into the element that just played when the waiting one may not start without a tap', async () => {
    const engine = await boot(IPHONE);
    visibility = 'hidden';
    const { a, b } = await playToNearEnd(engine, ['a', 'b', 'c']);
    b.playResult = () => Promise.reject(Object.assign(new Error('needs a tap'), { name: 'NotAllowedError' }));
    a.ended = true;
    a.dispatchEvent(new Event('ended'));
    await flush();
    const s = engine.usePlayerStore.getState();
    expect(s.index).toBe(1);
    expect(s.status).not.toBe('paused');
    expect(a.src).toContain('/stream/b');
    expect(a.paused).toBe(false);
    expect(b.src).toBe('');
    // and the one after that still follows
    a.dispatchEvent(new Event('playing'));
    a.ended = false;
    a.currentTime = 95;
    a.dispatchEvent(new Event('timeupdate'));
    expect(b.src).toContain('/stream/c');
  });

  it('a refused start with no fallback (the very first Play) still waits for a tap', async () => {
    const engine = await boot();
    engine.usePlayerStore.setState({ queue: { context: null, tracks: [{ ...track('a'), origin: 'context', uid: 'u0' }], scanRequested: false }, index: -1, queueId: 'q1' });
    engine.play(); // creates the elements
    const [a] = engine.mediaElements() as unknown as [FakeAudio];
    a.playResult = () => Promise.reject(Object.assign(new Error('needs a tap'), { name: 'NotAllowedError' }));
    engine.playAt(0);
    await flush();
    expect(engine.usePlayerStore.getState().status).toBe('paused');
  });

  it('writes the place at once when paused with the page hidden (a lock screen or a car)', async () => {
    const engine = await boot();
    const { a } = await playToNearEnd(engine, ['a', 'b']);
    await flush();
    fetchMock.mockClear();
    visibility = 'hidden';
    a.paused = false;
    a.pause();
    const puts = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/me/player/queue'));
    expect(puts).toHaveLength(1);
  });

  it('persistOnHide writes the place of a device that plays', async () => {
    const engine = await boot();
    await playToNearEnd(engine, ['a', 'b']);
    await flush();
    fetchMock.mockClear();
    engine.persistOnHide();
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/me/player/queue'))).toHaveLength(1);
  });
});

describe('songs whose files are offline', () => {
  const ok = fetchMock.getMockImplementation()!;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': status === 200 ? 'application/json' : 'application/problem+json' } });
  /** the streams of `offline` answer 409 files_offline; the album's queue is `view`; the rest as usual */
  const serve = (offline: string[], view?: unknown) => fetchMock.mockImplementation(async (url, init) => {
    const u = String(url);
    if (offline.some((id) => u.includes(`/stream/${id}?`))) return json({ type: 'files_offline', title: 'Files offline', status: 409 }, 409);
    if (view && u.includes('/player/albums/') && u.endsWith('/queue')) return json(view);
    return ok(url, init);
  });
  afterEach(() => { fetchMock.mockImplementation(ok); });

  /** the active element gives up on its stream, and the probe answers */
  const fail = async (a: FakeAudio) => { a.dispatchEvent(new Event('error')); for (let i = 0; i < 4; i++) await flush(); };
  /** the element now loading song `id` starts to sound */
  const sounds = (engine: Awaited<ReturnType<typeof boot>>, id: string) => {
    const el = (engine.mediaElements() as unknown as FakeAudio[]).find((x) => x.src.includes(`/stream/${id}?`));
    expect(el, `an element loads ${id}`).toBeDefined();
    el!.dispatchEvent(new Event('playing'));
  };

  it('skips each one, then says so once, with the count, when a song plays', async () => {
    const engine = await boot();
    serve(['a', 'b']);
    engine.usePlayerStore.setState({ queue: { context: null, tracks: ['a', 'b', 'c'].map((id, i) => ({ ...track(id), origin: 'context' as const, uid: `u${i}` })), scanRequested: false }, index: -1, queueId: 'q1' });
    engine.playAt(0);
    const [a] = engine.mediaElements() as unknown as [FakeAudio];
    await fail(a);
    await fail(a);
    const s = engine.usePlayerStore.getState();
    expect(s.index).toBe(2);
    expect(s.queue!.tracks.slice(0, 2).map((t) => [t.available, t.reason])).toEqual([[false, 'offline'], [false, 'offline']]);
    // the run of skips has not ended yet: no word
    expect(s.offlineSkips).toBeNull();
    a.dispatchEvent(new Event('playing'));
    expect(engine.usePlayerStore.getState().offlineSkips).toMatchObject({ count: 2 });
    const first = engine.usePlayerStore.getState().offlineSkips!.id;
    // more sound is not a second word
    a.dispatchEvent(new Event('playing'));
    expect(engine.usePlayerStore.getState().offlineSkips!.id).toBe(first);
  });

  it('adds the songs the album\'s queue left out to the same count, once', async () => {
    const engine = await boot();
    const t = (id: string, n: number) => ({ ...track(id), trackNo: n });
    serve(['a'], { albumId: 'al', album: 'Album', albumArtist: 'Artist', coverUrl: null, tracks: [t('a', 1), t('b', 2)], scanRequested: false, skippedOffline: 2 });
    const play = engine.playAlbum({ albumId: 'al', title: 'Album', artist: 'Artist', coverUrl: null });
    await play;
    const [a] = engine.mediaElements() as unknown as [FakeAudio];
    await fail(a);
    a.dispatchEvent(new Event('playing'));
    expect(engine.usePlayerStore.getState().offlineSkips).toMatchObject({ count: 3 });
  });

  it('nothing left to play: the bar says why, and there is no skip toast', async () => {
    const engine = await boot();
    serve(['a', 'b']);
    engine.usePlayerStore.setState({ queue: { context: null, tracks: ['a', 'b'].map((id, i) => ({ ...track(id), origin: 'context' as const, uid: `u${i}` })), scanRequested: false }, index: -1, queueId: 'q1' });
    engine.playAt(0);
    const [a] = engine.mediaElements() as unknown as [FakeAudio];
    await fail(a);
    await fail(a);
    expect(engine.usePlayerStore.getState()).toMatchObject({ status: 'error', message: 'Can\'t play: the files are offline.', offlineSkips: null });
    // and the count is gone: a later song that plays says nothing of it
    engine.usePlayerStore.setState({ queue: { context: null, tracks: [{ ...track('c'), origin: 'context' as const, uid: 'u9' }], scanRequested: false }, index: -1 });
    engine.playAt(0);
    sounds(engine, 'c');
    expect(engine.usePlayerStore.getState().offlineSkips).toBeNull();
  });

  for (const [name, leave] of [
    ['stop', (e: Awaited<ReturnType<typeof boot>>) => e.stop()],
    ['clearing the queue', (e: Awaited<ReturnType<typeof boot>>) => e.clearQueue()],
  ] as const) {
    it(`a skip run cut short by ${name} never toasts later`, async () => {
      const engine = await boot();
      serve(['a']);
      engine.usePlayerStore.setState({ queue: { context: null, tracks: ['a', 'b'].map((id, i) => ({ ...track(id), origin: 'context' as const, uid: `u${i}` })), scanRequested: false }, index: -1, queueId: 'q1' });
      engine.playAt(0);
      const [a] = engine.mediaElements() as unknown as [FakeAudio];
      await fail(a);
      leave(engine);
      engine.usePlayerStore.setState({ queue: { context: null, tracks: [{ ...track('c'), origin: 'context' as const, uid: 'u9' }], scanRequested: false }, index: -1, queueId: 'q2' });
      engine.playAt(0);
      sounds(engine, 'c');
      expect(engine.usePlayerStore.getState().offlineSkips).toBeNull();
    });
  }

  it('an album whose queue fails to load drops the count from before', async () => {
    const engine = await boot();
    serve(['a']);
    engine.usePlayerStore.setState({ queue: { context: null, tracks: ['a', 'b'].map((id, i) => ({ ...track(id), origin: 'context' as const, uid: `u${i}` })), scanRequested: false }, index: -1, queueId: 'q1' });
    engine.playAt(0);
    const [a] = engine.mediaElements() as unknown as [FakeAudio];
    await fail(a);
    fetchMock.mockImplementation(async (url, init) => (String(url).includes('/player/albums/') ? json({ title: 'Boom', status: 500 }, 500) : ok(url, init)));
    await engine.playAlbum({ albumId: 'al', title: 'Album', artist: 'Artist', coverUrl: null });
    expect(engine.usePlayerStore.getState()).toMatchObject({ status: 'error', offlineSkips: null });
  });

  it('the bar clears the run once it has toasted it', async () => {
    const engine = await boot();
    engine.usePlayerStore.setState({ offlineSkips: { id: 7, count: 2 } });
    engine.clearOfflineSkips();
    expect(engine.usePlayerStore.getState().offlineSkips).toBeNull();
  });
});

describe('another device plays (play in one place)', () => {
  const queue = (ids: string[]) => ({ context: null, tracks: ids.map((id, i) => ({ ...track(id), origin: 'context' as const, uid: `u${i}` })), scanRequested: false });

  it('sends the keys to the device that plays and shows its state, its own audio silent', async () => {
    const engine = await boot();
    engine.usePlayerStore.setState({ queue: queue(['a', 'b', 'c']), index: 0, queueId: 'q1', status: 'paused', volume: 0.4 });
    const sent: Array<[string, unknown]> = [];
    engine.setRemoteControl({ send: (action, opts) => sent.push([action, opts]) }, 'phone-tab-1');
    expect(engine.usePlayerStore.getState().remoteDeviceId).toBe('phone-tab-1');
    engine.play();
    engine.pause();
    engine.next();
    engine.previous();
    engine.seek(42);
    engine.setVolume(0.8);
    engine.playAt(2);
    expect(sent).toEqual([['play', undefined], ['pause', undefined], ['next', undefined], ['previous', undefined], ['seek', { value: 42 }], ['volume', { value: 0.8 }], ['index', { index: 2 }]]);
    expect(engine.mediaElements().every((a) => (a as unknown as FakeAudio).paused)).toBe(true);
    expect(engine.playsHere()).toBe(false);
  });

  it('mirrors the other device: its entry, play state, place and volume; a key pressed here holds for a moment', async () => {
    const engine = await boot();
    engine.usePlayerStore.setState({ queue: queue(['a', 'b', 'c']), index: 0, queueId: 'q1', status: 'paused' });
    engine.setRemoteControl({ send: () => undefined }, 'phone-tab-1');
    expect(engine.mirrorRemote({ index: 1, trackId: 'b', position: 12, playing: true, volume: 0.5, durationMs: 100_000 })).toBe(true);
    expect(engine.usePlayerStore.getState()).toMatchObject({ index: 1, status: 'playing', position: 12, volume: 0.5, duration: 100 });
    // a track this queue does not have: the caller follows the queue
    expect(engine.mirrorRemote({ index: 1, trackId: 'zz', position: 1, playing: true, volume: 0.5, durationMs: null })).toBe(false);
    engine.pause();
    engine.mirrorRemote({ index: 1, trackId: 'b', position: 13, playing: true, volume: 0.5, durationMs: 100_000 });
    expect(engine.usePlayerStore.getState().status).toBe('paused');
  });

  it('on its own again it gets its own volume back; resting where the other one went away, Play plays here from there', async () => {
    const engine = await boot();
    engine.usePlayerStore.setState({ queue: queue(['a', 'b']), index: 0, queueId: 'q1', status: 'paused', volume: 0.3 });
    engine.setRemoteControl({ send: () => undefined }, 'phone-tab-1');
    engine.mirrorRemote({ index: 0, trackId: 'a', position: 5, playing: true, volume: 0.9, durationMs: 100_000 });
    engine.restAt({ index: 1, trackId: 'b', position: 33, playing: false, volume: 0.9, durationMs: 100_000 });
    expect(engine.isRemote()).toBe(false);
    expect(engine.usePlayerStore.getState()).toMatchObject({ remoteDeviceId: null, volume: 0.3, index: 1, position: 33, status: 'paused' });
    engine.play();
    const [a] = engine.mediaElements() as unknown as [FakeAudio];
    expect(a.paused).toBe(false);
    expect(engine.playsHere()).toBe(true);
  });

  it('"This device" plays here and claims the queue; the other device is left', async () => {
    const engine = await boot();
    engine.usePlayerStore.setState({ queue: queue(['a', 'b']), index: 0, queueId: 'q1', status: 'paused' });
    const sent: string[] = [];
    engine.setRemoteControl({ send: (action) => sent.push(action) }, 'phone-tab-1');
    engine.playHere();
    expect(engine.isRemote()).toBe(false);
    expect(sent).toEqual([]);
    await flush();
    const claim = fetchMock.mock.calls.map(([, init]) => (init?.body ? JSON.parse(String(init.body)) : null)).find((b) => b?.mode === 'play');
    expect(claim).toMatchObject({ index: 0, deviceId: engine.deviceId() });
  });

  it('handed playback in the background, it loads paused and waits for a tap', async () => {
    const engine = await boot();
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({
      items: [{ ...track('a'), origin: 'context' }, { ...track('b'), origin: 'context' }], context: null, index: 1, positionMs: 20_000, deviceId: 'mac-tab-1', revision: 7, updatedAt: 'now',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    await engine.takeOver(1, 20, { autoplay: false });
    expect(engine.usePlayerStore.getState()).toMatchObject({ index: 1, status: 'paused', needsTap: true });
    const [a] = engine.mediaElements() as unknown as [FakeAudio];
    expect(a.paused).toBe(true);
    engine.play();
    expect(a.paused).toBe(false);
  });

  describe('a handoff with its revision', () => {
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const view = (patch: Record<string, unknown>) => ({
      items: [{ ...track('a'), origin: 'context' }, { ...track('b'), origin: 'context' }], context: null, index: 1, positionMs: 20_000, updatedAt: 'now', ...patch,
    });
    const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>);

    it('plays where it says, and saves on that revision instead of claiming', async () => {
      const engine = await boot();
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: engine.deviceId(), revision: 7 })));
      await engine.takeOver(1, 20, { revision: 7 });
      await flush();
      expect(engine.usePlayerStore.getState().index).toBe(1);
      expect(engine.playsHere()).toBe(true);
      expect(writes()).toEqual([expect.objectContaining({ mode: 'save', revision: 7, index: 1 })]);
    });

    it('another device played since: nothing loads, nothing is written', async () => {
      const engine = await boot();
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: 'mac-tab-00001', revision: 8 })));
      await engine.takeOver(1, 20, { revision: 7 });
      await flush();
      expect(engine.playsHere()).toBe(false);
      expect(writes()).toEqual([]);
    });

    it('another device plays between the read and the save: refused, this one goes quiet', async () => {
      const engine = await boot();
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: engine.deviceId(), revision: 7 })));
      fetchMock.mockImplementationOnce(async () => answer({ status: 409, title: 'Conflict' }, 409));
      fetchMock.mockImplementationOnce(async () => answer({ deviceId: 'mac-tab-00001', revision: 8, updatedAt: 'now' }));
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: 'mac-tab-00001', revision: 8 })));
      await engine.takeOver(1, 20, { revision: 7 });
      for (let i = 0; i < 10; i++) await flush();
      expect(engine.playsHere()).toBe(false);
      expect(writes().map((w) => w['mode'])).toEqual(['save']);
    });

    it('the queue was edited since, still on this device: the place as it is now', async () => {
      const engine = await boot();
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: engine.deviceId(), revision: 8, index: 0, positionMs: 5000 })));
      await engine.takeOver(1, 20, { revision: 7 });
      expect(engine.usePlayerStore.getState().index).toBe(0);
    });

    it('this device pressed play since: it plays on', async () => {
      const engine = await boot();
      engine.usePlayerStore.setState({ queue: queue(['c', 'd']), index: 0, queueId: 'q1', status: 'paused' });
      fetchMock.mockImplementationOnce(async () => answer({ revision: 8, updatedAt: 'now' }));
      engine.playHere();
      const src = (engine.mediaElements() as unknown as FakeAudio[])[0]!.src;
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: engine.deviceId(), revision: 8 })));
      await engine.takeOver(1, 20, { revision: 7 });
      expect(engine.usePlayerStore.getState().queue?.tracks.map((t) => t.localTrackId)).toEqual(['c', 'd']);
      expect((engine.mediaElements() as unknown as FakeAudio[])[0]!.src).toBe(src);
    });

    it('a track left the library since: the place the server resolves now, not the command\'s', async () => {
      const engine = await boot();
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: engine.deviceId(), revision: 7, index: 0, positionMs: 20_000 })));
      await engine.takeOver(1, 20, { revision: 7 });
      expect(engine.usePlayerStore.getState()).toMatchObject({ index: 0, position: 20 });
    });

    it('a play pressed here while the queue is read wins; a command from another device does not', async () => {
      const engine = await boot();
      const ids = () => engine.usePlayerStore.getState().queue?.tracks.map((t) => t.localTrackId);
      const during = async (act: () => void) => {
        engine.usePlayerStore.setState({ queue: queue(['c', 'd', 'e']), index: 0, queueId: 'q1', status: 'paused' });
        let reply = (_: Response) => {};
        fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => { reply = r; }));
        const over = engine.takeOver(1, 20, { revision: 7 });
        act();
        reply(answer(view({ deviceId: engine.deviceId(), revision: 7 })));
        await over;
      };
      for (const act of [() => engine.playAt(2), () => engine.play(), () => engine.next(), () => engine.playHere()]) {
        await during(act);
        expect(ids()).toEqual(['c', 'd', 'e']);
      }
      await flush();
      await during(() => {
        fetchMock.mockImplementationOnce(async () => answer({ status: 500 }, 500));
        void engine.playAlbum({ albumId: 'al', title: 'Al', coverUrl: null } as never);
      });
      expect(ids()).toEqual(['c', 'd', 'e']);
      await flush();
      await during(() => engine.asCommand(() => engine.next()));
      expect(ids()).toEqual(['a', 'b']);
    });

    it('a key that plays nothing here leaves the handoff standing', async () => {
      const engine = await boot();
      const ids = () => engine.usePlayerStore.getState().queue?.tracks.map((t) => t.localTrackId);
      const during = async (state: object, act: () => void) => {
        engine.usePlayerStore.setState({ queue: queue(['c', 'd', 'e']), index: 2, queueId: 'q1', status: 'paused', position: 0, retry: null, ...state });
        let reply = (_: Response) => {};
        fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => { reply = r; }));
        const over = engine.takeOver(1, 20, { revision: 7 });
        act();
        reply(answer(view({ deviceId: engine.deviceId(), revision: 7 })));
        await over;
        const got = ids();
        await flush();
        engine.stop();
        return got;
      };
      // Next on the last track
      expect(await during({}, () => engine.next())).toEqual(['a', 'b']);
      // nothing to play, to go back to or to try again
      for (const act of [() => engine.play(), () => engine.next(), () => engine.previous(), () => engine.retry()]) {
        expect(await during({ queue: null, index: -1 }, act)).toEqual(['a', 'b']);
      }
      expect(await during({ index: -1 }, () => engine.play())).toEqual(['a', 'b']);
      // the DJ decks: a key they have nothing for, and a queue row (it only waits on the free deck)
      const owner = (plays: boolean) => ({
        event() {}, play: () => plays, pause() {}, next: () => plays, previous: () => plays, seek() {}, playAt() {},
        load() {}, queueChanged() {}, trouble() {}, leave() { engine.leaveDecks(this as never, { deck: 0, session: null, rampSec: 8 }); },
      });
      for (const key of ['play', 'next', 'previous'] as const) {
        expect(await during({}, () => { engine.enterDecks(owner(false) as never); engine[key](); })).toEqual(['a', 'b']);
        expect(await during({}, () => { engine.enterDecks(owner(true) as never); engine[key](); })).toEqual(['c', 'd', 'e']);
      }
      expect(await during({}, () => { engine.enterDecks(owner(true) as never); engine.playAt(0); })).toEqual(['a', 'b']);
    });

    /** Two-track queues read with the answers held back: `reads[n](view)` answers the nth read. */
    async function heldReads() {
      const engine = await boot();
      const { execute } = await import('./devices');
      const reads: Array<(body: unknown) => void> = [];
      fetchMock.mockImplementation(async (url, init) => {
        if ((init?.method ?? 'GET') !== 'GET' || !String(url).endsWith('/me/player/queue')) return answer({ revision: 1, updatedAt: 'now' });
        return new Promise<Response>((r) => { reads.push((body) => r(answer(body))); });
      });
      const to = (action: string, opts: object = {}) => execute({ to: engine.deviceId(), from: null, action, value: null, index: null, ...opts } as never);
      const handed = (revision: number, ids: string[], patch: object = {}) =>
        view({ items: ids.map((id) => ({ ...track(id), origin: 'context' })), deviceId: engine.deviceId(), revision, index: 0, ...patch });
      const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };
      const state = () => engine.usePlayerStore.getState();
      const playing = () => state().queue?.tracks[state().index]?.localTrackId;
      return { engine, reads, to, handed, settle, state, playing };
    }
    const original = fetchMock.getMockImplementation()!;
    afterEach(() => { fetchMock.mockImplementation(original); });

    it('two handoffs whose reads finish in reverse: the newer one plays on', async () => {
      const { engine, reads, to, handed, settle, playing } = await heldReads();
      to('transfer', { index: 0, value: 20, revision: 7 });
      to('transfer', { index: 0, value: 20, revision: 8 });
      await settle();
      reads[1]!(handed(8, ['c', 'd']));
      await settle();
      expect(playing()).toBe('c');
      const { src } = (engine.mediaElements() as unknown as FakeAudio[])[0]!;
      reads[0]!(handed(7, ['a', 'b']));
      await settle();
      expect(playing()).toBe('c');
      expect((engine.mediaElements() as unknown as FakeAudio[])[0]!.src).toBe(src);
      expect(engine.queueRevision()).toBe(8);
    });

    it('commands that arrive while the queue is read are applied once it is loaded, in order', async () => {
      const { engine, reads, to, handed, settle, state, playing } = await heldReads();
      // it shows the device that played until then
      const sent: string[] = [];
      engine.setRemoteControl({ send: (action) => sent.push(action) }, 'phone-tab-1');
      to('transfer', { index: 0, value: 20, revision: 7 });
      to('next');
      to('next');
      to('previous');
      to('pause');
      await settle();
      expect(playing()).toBeUndefined();
      reads[0]!(handed(7, ['a', 'b', 'c']));
      await settle();
      expect(playing()).toBe('b');
      expect(state().status).toBe('paused');
      expect(sent).toEqual([]);
      const [a] = engine.mediaElements() as unknown as [FakeAudio];
      expect(a.paused).toBe(true);
      // the next command is not held
      to('next');
      expect(playing()).toBe('c');
    });

    it('a Next or Seek applied right after the load is not undone by the place handed over', async () => {
      const { engine, reads, to, handed, settle, playing } = await heldReads();
      const started = () => {
        const [a] = engine.mediaElements() as unknown as [FakeAudio];
        a.dispatchEvent(new Event('loadedmetadata'));
        return a.currentTime;
      };
      to('transfer', { index: 0, value: 20, revision: 7 });
      await settle();
      reads[0]!(handed(7, ['a', 'b']));
      await settle();
      expect(started()).toBe(20);
      to('transfer', { index: 0, value: 20, revision: 8 });
      to('seek', { value: 50 });
      await settle();
      reads[1]!(handed(8, ['a', 'b']));
      await settle();
      expect(started()).toBe(50);
      // an element keeps a second set before its metadata for the next file
      to('transfer', { index: 0, value: 20, revision: 9 });
      to('seek', { value: 50 });
      to('next');
      await settle();
      reads[2]!(handed(9, ['a', 'b']));
      await settle();
      expect(playing()).toBe('b');
      expect(started()).toBe(0);
      // the DJ view opened before the metadata is in: the decks take the track, still from its place
      to('transfer', { index: 0, value: 20, revision: 10 });
      await settle();
      reads[3]!(handed(10, ['a', 'b']));
      await settle();
      engine.enterDecks({ event() {}, leave() { engine.leaveDecks(this as never, { deck: 0, session: null, rampSec: 8 }); } } as never);
      expect(started()).toBe(20);
    });

    it('a newer handoff drops the keys meant for the older one; one that loads nothing drops them too', async () => {
      const { engine, reads, to, handed, settle, playing } = await heldReads();
      to('transfer', { index: 0, value: 20, revision: 7 });
      to('next');
      to('transfer', { index: 0, value: 20, revision: 8 });
      await settle();
      reads[0]!(handed(7, ['a', 'b']));
      await settle();
      expect(playing()).toBeUndefined();
      reads[1]!(handed(8, ['c', 'd']));
      await settle();
      expect(playing()).toBe('c');
      // another device plays by the time it is read: not for the old queue here, resting or playing
      for (const [n, rests] of [[2, true], [3, false]] as const) {
        engine.stop();
        engine.usePlayerStore.setState({ queue: queue(['x', 'y']), index: 0, queueId: 'q1', status: 'paused' });
        if (!rests) engine.play();
        to('transfer', { index: 0, value: 20, revision: 9 });
        to('next');
        await settle();
        reads[n]!(handed(10, ['a', 'b'], { deviceId: 'mac-tab-00001' }));
        await settle();
        expect(playing()).toBe('x');
      }
    });

    it('a play pressed here while the queue is read: the keys before it are dropped, the ones after it are for it', async () => {
      const { engine, reads, to, handed, settle, state, playing } = await heldReads();
      const { a } = await playToNearEnd(engine, ['x', 'y', 'z']);
      to('transfer', { index: 0, value: 20, revision: 7 });
      to('next');
      to('pause');
      expect(a.paused).toBe(true);
      engine.play();
      expect(playing()).toBe('x');
      to('next');
      expect(playing()).toBe('y');
      await settle();
      reads[0]!(handed(7, ['a', 'b']));
      await settle();
      expect(playing()).toBe('y');
      expect(state().status).not.toBe('paused');
    });

    it('a play pressed here that the queue read already shows: the keys before it are dropped too', async () => {
      const { engine, reads, to, handed, settle, playing } = await heldReads();
      engine.usePlayerStore.setState({ queue: queue(['x', 'y']), index: 0, queueId: 'q1', status: 'paused' });
      to('transfer', { index: 0, value: 20, revision: 7 });
      to('next');
      await settle();
      fetchMock.mockImplementationOnce(async () => answer({ revision: 8, updatedAt: 'now' }));
      engine.playHere();
      await settle();
      expect(engine.queueRevision()).toBe(8);
      reads[0]!(handed(8, ['x', 'y']));
      await settle();
      expect(playing()).toBe('x');
    });

    it('the volume is the device\'s: it does not wait for the queue', async () => {
      const { reads, to, handed, settle, state } = await heldReads();
      to('transfer', { index: 0, value: 20, revision: 7 });
      to('volume', { value: 0.4 });
      expect(state().volume).toBe(0.4);
      await settle();
      reads[0]!(handed(7, ['a', 'b']));
      await settle();
      expect(state().volume).toBe(0.4);
    });

    it('Pause stops what still plays here at once, and the queue handed over once it is loaded', async () => {
      const { engine, reads, to, handed, settle, state, playing } = await heldReads();
      const { a } = await playToNearEnd(engine, ['x', 'y']);
      to('transfer', { index: 0, value: 20, revision: 7 });
      to('pause');
      expect(a.paused).toBe(true);
      await settle();
      reads[0]!(handed(7, ['a', 'b']));
      await settle();
      expect(playing()).toBe('a');
      expect(state().status).toBe('paused');
      expect(a.paused).toBe(true);
    });

    it('over AirPlay links (a transcode): a Pause before the link is there keeps it quiet, a Seek does not', async () => {
      for (const [keys, quiet] of [[['pause'], true], [['seek', 'pause'], true], [['seek'], false], [[], false]] as const) {
        const { engine, reads, to, handed, settle, state } = await heldReads();
        const { setPlayerQuality } = await import('./quality');
        setPlayerQuality({ format: 'opus' });
        const held = fetchMock.getMockImplementation()!;
        let link = () => {};
        fetchMock.mockImplementation((url, init) => (String(url).endsWith('/player/cast-url')
          ? new Promise<Response>((r) => { link = () => r(answer({ url: 'https://tagave.test/cast/x', coverUrl: null, expiresAt: new Date(Date.now() + 3600_000).toISOString() })); })
          : held(url, init)));
        const [a] = engine.ensurePlayerElements() as unknown as [FakeAudio];
        engine.setElementRoute(true);
        to('transfer', { index: 0, value: 20, revision: 7 });
        for (const key of keys) to(key, key === 'seek' ? { value: 50 } : {});
        await settle();
        reads[0]!(handed(7, ['a', 'b']));
        await settle();
        // the track that played before reports its pause late
        a.dispatchEvent(new Event('pause'));
        expect(a.src, keys.join()).toBe('');
        link();
        await settle();
        expect(a.src, keys.join()).toContain('/cast/x');
        expect(a.paused, keys.join()).toBe(quiet);
        expect(state().status === 'paused', keys.join()).toBe(quiet);
        setPlayerQuality({ format: 'auto' });
        engine.stop();
        await settle();
      }
    });

    it('without a revision (an older tab sent it) it claims, as before', async () => {
      const engine = await boot();
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(async () => answer(view({ deviceId: 'mac-tab-00001', revision: 7 })));
      await engine.takeOver(1, 20);
      await flush();
      expect(writes().map((w) => w['mode'])).toEqual(['play']);
    });
  });

  it('a refused autoplay shows "Tap to play here"', async () => {
    const engine = await boot();
    engine.usePlayerStore.setState({ queue: queue(['a', 'b']), index: -1, queueId: 'q1' });
    const els = engine.ensurePlayerElements() as unknown as FakeAudio[];
    for (const el of els) el.playResult = async () => { throw Object.assign(new Error('no gesture'), { name: 'NotAllowedError' }); };
    engine.playAt(0);
    await flush();
    expect(engine.usePlayerStore.getState()).toMatchObject({ status: 'paused', needsTap: true });
  });

  it('hands off: writes its place first, then goes quiet', async () => {
    const engine = await boot();
    const { a } = await playToNearEnd(engine, ['a', 'b']);
    fetchMock.mockClear();
    const at = await engine.handOff();
    expect(at).toEqual({ index: 0, position: 90 });
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).includes('/me/player/queue') && init?.method === 'PUT')).toBe(true);
    expect(a.paused).toBe(true);
    expect(engine.playsHere()).toBe(false);
  });
});
