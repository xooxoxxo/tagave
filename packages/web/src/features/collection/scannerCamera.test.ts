/**
 * The scanner's camera: its tracks stop on close (and unmount), when the page
 * is hidden, and on lock; the lock keeps the last frame on the strip.
 */
import { describe, expect, it, vi } from 'vitest';
import { startScannerCamera, type ScannerCameraDeps } from './scannerCamera';

function harness(reads: Array<string | null> = [], opts: { refuse?: boolean } = {}) {
  const tracks: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
  const getUserMedia = vi.fn(async () => {
    if (opts.refuse) throw new DOMException('denied', 'NotAllowedError');
    const track = { stop: vi.fn(), getCapabilities: () => ({}) };
    tracks.push(track);
    return { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  });
  const video = { srcObject: null as unknown, poster: '', readyState: 4, play: vi.fn(async () => undefined), pause: vi.fn() };
  const queue = [...reads];
  const detect = vi.fn(async () => (queue.length ? queue.shift()! : null));
  const doc = new EventTarget();
  let shown = true;
  const timers: Array<() => void> = [];
  const deps: ScannerCameraDeps = {
    getUserMedia,
    createDetector: async () => ({ kind: 'native', detect }),
    video: () => video as unknown as HTMLVideoElement,
    doc,
    visible: () => shown,
    onLive: vi.fn(),
    onProblem: vi.fn(),
    onLock: vi.fn(),
    freeze: vi.fn((v: HTMLVideoElement) => { v.poster = 'frame'; }),
    schedule: (fn) => { timers.push(fn); return timers.length; },
    cancel: () => { timers.length = 0; },
  };
  const camera = startScannerCamera(deps);
  return {
    deps, camera, tracks, video, detect, getUserMedia, doc,
    hide() { shown = false; doc.dispatchEvent(new Event('visibilitychange')); },
    show() { shown = true; doc.dispatchEvent(new Event('visibilitychange')); },
    /** runs the pending ticks once */
    async tick() { const due = timers.splice(0); for (const fn of due) fn(); await settle(); },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('startScannerCamera', () => {
  it('starts the back camera into the video', async () => {
    const h = harness();
    await settle();
    expect(h.getUserMedia).toHaveBeenCalledWith({ video: { facingMode: 'environment' }, audio: false });
    expect(h.video.srcObject).not.toBeNull();
    expect(h.deps.onLive).toHaveBeenCalled();
    h.camera.stop();
  });

  it('close (and unmount) stops the tracks and the loop', async () => {
    const h = harness();
    await settle();
    h.camera.stop();
    expect(h.tracks[0]!.stop).toHaveBeenCalled();
    expect(h.video.srcObject).toBeNull();
    await h.tick();
    expect(h.detect).not.toHaveBeenCalled();
  });

  it('a close before the camera answers stops the late stream', async () => {
    const h = harness();
    h.camera.stop();
    await settle();
    expect(h.tracks[0]!.stop).toHaveBeenCalled();
    expect(h.video.srcObject).toBeNull();
  });

  it('a hidden page stops the tracks; shown again, the camera starts again', async () => {
    const h = harness();
    await settle();
    h.hide();
    expect(h.tracks[0]!.stop).toHaveBeenCalled();
    await h.tick();
    expect(h.detect).not.toHaveBeenCalled();
    h.show();
    await settle();
    expect(h.getUserMedia).toHaveBeenCalledTimes(2);
    expect(h.tracks[1]!.stop).not.toHaveBeenCalled();
    h.camera.stop();
    expect(h.tracks[1]!.stop).toHaveBeenCalled();
  });

  it('locks on the second equal read: tracks stop, the frame stays, no more reads', async () => {
    const h = harness(['0724384960650', '0724384960650', '5012394144777']);
    await settle();
    await h.tick();
    expect(h.deps.onLock).not.toHaveBeenCalled();
    await h.tick();
    expect(h.deps.onLock).toHaveBeenCalledWith('0724384960650');
    expect(h.tracks[0]!.stop).toHaveBeenCalled();
    expect(h.deps.freeze).toHaveBeenCalled();
    expect(h.video.poster).toBe('frame');
    await h.tick();
    expect(h.detect).toHaveBeenCalledTimes(2);
    // shown again after a lock: stays off until Scan again starts a new camera
    h.hide();
    h.show();
    await settle();
    expect(h.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('stop with freeze keeps the last frame (a typed lookup while the camera runs)', async () => {
    const h = harness();
    await settle();
    h.camera.stop({ freeze: true });
    expect(h.deps.freeze).toHaveBeenCalled();
    expect(h.tracks[0]!.stop).toHaveBeenCalled();
  });

  it('a refused camera is a problem, not a crash', async () => {
    const h = harness([], { refuse: true });
    await settle();
    expect(h.deps.onProblem).toHaveBeenCalled();
    // with the error, so the sheet can tell a refusal from no camera
    expect(vi.mocked(h.deps.onProblem).mock.calls[0]![0]).toMatchObject({ name: 'NotAllowedError' });
  });
});

describe('two frames in a row', () => {
  it('a blank frame between two reads of a code resets it: no lock', async () => {
    const h = harness(['0724384960650', null, '0724384960650']);
    await settle();
    await h.tick();
    await h.tick();
    await h.tick();
    expect(h.deps.onLock).not.toHaveBeenCalled();
    h.camera.stop();
  });

  it('a frame the detector could not read resets it too', async () => {
    const h = harness(['0724384960650']);
    await settle();
    await h.tick();
    h.detect.mockImplementationOnce(async () => { throw new Error('unreadable'); });
    await h.tick();
    h.detect.mockImplementationOnce(async () => '0724384960650');
    await h.tick();
    expect(h.deps.onLock).not.toHaveBeenCalled();
    h.camera.stop();
  });

  it('two reads in a row still lock', async () => {
    const h = harness(['0724384960650', '0724384960650']);
    await settle();
    await h.tick();
    await h.tick();
    expect(h.deps.onLock).toHaveBeenCalledWith('0724384960650');
  });
});
