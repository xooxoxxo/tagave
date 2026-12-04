/**
 * The scanner's camera, outside React (BarcodeScannerSheet runs one while the
 * sheet is open and nothing is locked). The back camera plays into the strip's
 * video and a detector reads it at most every SCAN_INTERVAL_MS; the same code
 * on two frames in a row locks it (a blank or unreadable frame between them
 * starts over). The tracks stop on stop() (close, unmount),
 * while the page is hidden (and start again when it is shown), and on lock,
 * which keeps the last frame on the strip.
 */
import { acceptScan, createDetector, type BarcodeReader } from '../../lib/offline/barcodeDetect';

/** At most one detection per this many ms. */
export const SCAN_INTERVAL_MS = 120;

export interface ScannerCameraDeps {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createDetector: () => Promise<BarcodeReader>;
  /** the strip's video (it may mount after the camera answers) */
  video: () => HTMLVideoElement | null;
  /** where visibilitychange fires, and whether the page is shown */
  doc: EventTarget;
  visible: () => boolean;
  /** the camera plays: its track (for the torch) */
  onLive: (track: MediaStreamTrack | undefined) => void;
  /** refused, no camera, or no detector: with getUserMedia's error (none for the detector) */
  onProblem: (err?: unknown) => void;
  onLock: (code: string) => void;
  /** the video's current frame kept as its poster, so the strip shows it with the camera off */
  freeze?: (video: HTMLVideoElement) => void;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

/** The video's frame as its poster (a JPEG of the frame). */
export function freezeFrame(video: HTMLVideoElement): void {
  try {
    if (!video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')?.drawImage(video, 0, 0);
    video.poster = canvas.toDataURL('image/jpeg', 0.8);
  } catch { /* no frame to keep: the strip shows its background */ }
}

export function defaultCameraDeps(): Pick<ScannerCameraDeps, 'getUserMedia' | 'createDetector' | 'doc' | 'visible' | 'freeze'> {
  return {
    getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
    createDetector,
    doc: document,
    visible: () => document.visibilityState !== 'hidden',
    freeze: freezeFrame,
  };
}

export function startScannerCamera(deps: ScannerCameraDeps): { stop: (opts?: { freeze?: boolean }) => void } {
  const schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = deps.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let disposed = false;
  let locked = false;
  /** each start's number: a stream that answers after its run ended is stopped at once */
  let run = 0;
  let stream: MediaStream | null = null;
  let timer: unknown;
  let reader: BarcodeReader | null = null;
  let prev: { code: string; hits: number } | null = null;

  const attach = () => {
    const video = deps.video();
    if (!video || !stream || video.srcObject === stream) return;
    video.poster = '';
    video.srcObject = stream;
    void video.play().catch(() => undefined);
  };

  /** Camera off: the loop, the tracks, the video's source (its last frame kept when asked). */
  const release = (freeze: boolean) => {
    run += 1;
    if (timer !== undefined) cancel(timer);
    timer = undefined;
    const video = deps.video();
    if (freeze && video && stream && video.srcObject === stream) deps.freeze?.(video);
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    prev = null;
    if (video && video.srcObject) video.srcObject = null;
  };

  const tick = async (mine: number) => {
    timer = undefined;
    attach();
    const video = deps.video();
    if (reader && video && video.readyState >= 2) {
      try {
        const code = await reader.detect(video);
        if (mine !== run) return;
        if (code) {
          const next = acceptScan(prev, code);
          prev = next;
          if (next.locked) {
            locked = true;
            release(true);
            deps.onLock(next.code);
            return;
          }
        } else {
          // no code on this frame: the next read starts over (two frames in a row lock)
          prev = null;
        }
      } catch {
        // a frame the detector could not read: the same
        if (mine === run) prev = null;
      }
    }
    if (mine === run) timer = schedule(() => { void tick(mine); }, SCAN_INTERVAL_MS);
  };

  const start = async () => {
    const mine = ++run;
    let got: MediaStream;
    try {
      got = await deps.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch (err) {
      if (mine === run) deps.onProblem(err);
      return;
    }
    if (mine !== run) {
      got.getTracks().forEach((t) => t.stop());
      return;
    }
    stream = got;
    attach();
    deps.onLive(got.getVideoTracks()[0]);
    try {
      reader ??= await deps.createDetector();
    } catch {
      // no detector here (the wasm did not load): the field still works
      if (mine === run) {
        release(false);
        deps.onProblem();
      }
      return;
    }
    if (mine === run) timer = schedule(() => { void tick(mine); }, SCAN_INTERVAL_MS);
  };

  const onVisibility = () => {
    if (disposed || locked) return;
    if (!deps.visible()) release(false);
    else if (!stream) void start();
  };
  deps.doc.addEventListener('visibilitychange', onVisibility);
  if (deps.visible()) void start();

  return {
    stop(opts = {}) {
      if (disposed) return;
      disposed = true;
      deps.doc.removeEventListener('visibilitychange', onVisibility);
      release(!!opts.freeze);
    },
  };
}
