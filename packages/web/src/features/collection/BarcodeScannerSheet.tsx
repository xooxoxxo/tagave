/**
 * Scan a barcode (Record Store Mode, Track 4 PR 4B): a phone in a record shop
 * points its camera at a sleeve and learns, even offline, whether the record
 * is already owned. A short camera strip with a lock line; the barcode field
 * and the answer stay below it, always in view. A sheet from the bottom on a
 * phone, from the right on a desktop.
 *
 * The same code read on two frames in a row locks (acceptScan). The library
 * answers first (remote=0), or the pocket index when the network does not
 * (withPocketFallback); the pressings MusicBrainz and Discogs know follow
 * while online. Add to shelf hands the code and the answer to the add form.
 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { barcodeOwnedLine, canonicalBarcode, type BarcodeLookupView } from '@tagave/shared';
import { Badge, Button, CloseIcon, IconButton, Input, SegmentedControl } from '../../ui/primitives';
import { Sheet } from '../../ui/primitives/Sheet';
import { acceptScan, cameraProblem, createDetector, type BarcodeReader } from '../../lib/offline/barcodeDetect';
import { openPocket } from '../../lib/offline/pocketDb';
import { pocketBarcodeView, pocketHasRows, pocketLibraryFor, withPocketFallback } from '../../lib/offline/pocketAnswer';
import { usePocketStatus, type PocketStatus } from '../../lib/offline/pocketSync';
import { PocketStatusLine } from '../../lib/offline/PocketStatusLine';
import { useBarcodeLookup } from './usePhysicalCopies';
import styles from './BarcodeScannerSheet.module.css';

/** At most one detection per this many ms. */
export const SCAN_INTERVAL_MS = 120;

export type ScannerCamera = 'starting' | 'live' | 'insecure' | 'unsupported';

export type ScannerAnswer =
  | { state: 'scanning' }
  | { state: 'looking'; code: string }
  | { state: 'answer'; view: BarcodeLookupView; wanted: boolean; remotePending: boolean }
  | { state: 'error'; message: string };

export interface ScannerPanelProps {
  camera: ScannerCamera;
  /** the live video goes here */
  videoRef?: RefObject<HTMLVideoElement | null> | undefined;
  /** in place of the video (stories) */
  stage?: ReactNode;
  /** the code the camera (or the field) locked on: the pill on the strip */
  locked: string | null;
  field: string;
  onFieldChange: (value: string) => void;
  onLookUp: (code: string) => void;
  /** the torch's state, or null when the camera has none */
  torch: boolean | null;
  onTorch: (on: boolean) => void;
  answer: ScannerAnswer;
  /** shown on top while offline (PocketStatusLine) */
  status: PocketStatus | null;
  /** the time "Synced 2h ago" counts from (stories pin it) */
  now?: Date | undefined;
  onScanAgain: () => void;
  onAdd: () => void;
  onClose: () => void;
}

const CAMERA_LINE: Record<'insecure' | 'unsupported', string> = {
  insecure: 'Camera needs https. Type the barcode.',
  unsupported: 'No camera. Type the barcode.',
};

const TORCH_OPTIONS = [{ value: 'off' as const, label: 'Off' }, { value: 'on' as const, label: 'On' }];

/** "Kid A · Radiohead": the owned record, else the first pressing; null when there is neither. */
export function scannerTitleLine(view: BarcodeLookupView): string | null {
  const first = view.physical[0] ?? view.digital[0] ?? view.candidates[0];
  if (!first?.title) return null;
  return [first.title, first.artist].filter(Boolean).join(' · ');
}

/** A crossed-out camera: no camera here. */
function CameraOffIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M8.5 6.5 9.6 5h4.8l1.4 2H19a1.5 1.5 0 0 1 1.5 1.5v8.6M17.5 19H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 7h1.5" />
      <path d="M9.6 10.4a3.2 3.2 0 0 0 4.3 4.5" />
      <path d="M3.5 3.5l17 17" />
    </svg>
  );
}

/** The sheet's content, driven by props (the sheet, stories, tests). */
export function ScannerPanel({
  camera, videoRef, stage, locked, field, onFieldChange, onLookUp, torch, onTorch, answer, status, now, onScanAgain, onAdd, onClose,
}: ScannerPanelProps) {
  const code = canonicalBarcode(field);
  const noCamera = camera === 'insecure' || camera === 'unsupported';

  return (
    <div className={styles.panel}>
      {status && <PocketStatusLine status={status} {...(now ? { now } : {})} />}
      <header className={styles.head}>
        <span className={styles.title}>Scan a barcode</span>
        <IconButton label="Close" variant="quiet" size="sm" onClick={onClose}><CloseIcon /></IconButton>
      </header>

      {noCamera ? (
        <div className={styles.noCamera}>
          <CameraOffIcon />
          <p className={styles.noCameraLine}>{CAMERA_LINE[camera]}</p>
        </div>
      ) : (
        <div className={styles.strip} data-locked={locked ? '' : undefined}>
          {stage ?? <video ref={videoRef} className={styles.video} muted playsInline autoPlay aria-hidden="true" />}
          <span className={styles.lockLine} aria-hidden="true" />
          {locked && <span className={styles.pill}>{locked}</span>}
        </div>
      )}

      <form className={styles.lookupRow} onSubmit={(e) => { e.preventDefault(); if (code) onLookUp(code); }}>
        <Input
          aria-label="Barcode" inputMode="numeric" autoComplete="off" enterKeyHint="search" placeholder="EAN or UPC"
          value={field} onChange={(e) => onFieldChange(e.target.value)}
        />
        <Button type="submit" variant="secondary" className={styles.lookupButton} disabled={!code} loading={answer.state === 'looking'}>Look up</Button>
      </form>

      {torch !== null && !noCamera && (
        <div className={styles.torchRow}>
          <span className={styles.torchLabel} aria-hidden="true">Torch</span>
          <SegmentedControl size="sm" label="Torch" options={TORCH_OPTIONS} value={torch ? 'on' : 'off'} onChange={(v) => onTorch(v === 'on')} />
        </div>
      )}

      <ScannerAnswerView answer={answer} camera={camera} onScanAgain={onScanAgain} onAdd={onAdd} />
    </div>
  );
}

function ScannerAnswerView({ answer, camera, onScanAgain, onAdd }: Pick<ScannerPanelProps, 'answer' | 'camera' | 'onScanAgain' | 'onAdd'>) {
  if (answer.state === 'scanning') {
    return camera === 'live' || camera === 'starting' ? <p className={styles.hint}>Line the barcode up with the line</p> : null;
  }
  if (answer.state === 'looking') return <p className={styles.hint} role="status">Looking up {answer.code}</p>;
  if (answer.state === 'error') {
    return (
      <div className={styles.answer}>
        <p className={styles.hint} role="alert">{answer.message}</p>
        <div className={styles.actions}><Button onClick={onScanAgain}>Scan again</Button></div>
      </div>
    );
  }

  const { view, wanted, remotePending } = answer;
  const owned = barcodeOwnedLine(view);
  const record = scannerTitleLine(view);
  return (
    <div className={styles.answer} aria-live="polite">
      <p className={styles.status}>
        <span className={owned ? `${styles.dot} ${styles.dotOk}` : styles.dot} aria-hidden="true" />
        {owned ?? 'Not in your library'}
      </p>
      {owned && record && <p className={styles.record} dir="auto">{record}</p>}
      {wanted && <p className={styles.record}>On your wantlist</p>}
      {!owned && remotePending && <p className={styles.record} role="status">Asking MusicBrainz and Discogs…</p>}
      {!owned && view.candidates.length > 0 && (
        <ul className={styles.candidates} aria-label="Pressings with this barcode">
          {view.candidates.map((c) => {
            const facts = [c.year, c.country, c.format, [c.label, c.catalogNumber].filter(Boolean).join(' ')].filter(Boolean);
            return (
              <li key={`${c.source}:${c.releaseMbid ?? c.discogsReleaseId}`} className={styles.candidate}>
                <span className={styles.candidateTitle} dir="auto">{c.title}</span>
                <span className={styles.candidateMeta} dir="auto">{[c.artist, ...facts].join(' · ')}</span>
                {(c.ownedDigital || c.ownedPhysical || c.inWantlist) && (
                  <span className={styles.candidateMarks}>
                    {c.ownedPhysical && <Badge size="sm" tone="success">On the shelf</Badge>}
                    {c.ownedDigital && <Badge size="sm" tone="success">On disk</Badge>}
                    {c.inWantlist && <Badge size="sm" tone="accent">Wanted</Badge>}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className={styles.actions}>
        {owned ? (
          <>
            <Button onClick={onScanAgain}>Scan again</Button>
            <Button variant="quiet" onClick={onAdd}>Add a copy</Button>
          </>
        ) : (
          <>
            <Button onClick={onAdd}>Add to shelf</Button>
            <Button variant="quiet" onClick={onScanAgain}>Scan again</Button>
          </>
        )}
      </div>
    </div>
  );
}

/** The sheet with the panel in it, driven by props (the scanner, stories). */
export function ScannerSheetView({ open, onOpenChange, side, returnFocus, panel }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: 'bottom' | 'right';
  returnFocus?: RefObject<HTMLElement | null> | undefined;
  panel: ScannerPanelProps;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title="Scan a barcode" side={side} returnFocus={returnFocus} className={styles.sheet}>
      {open && <ScannerPanel {...panel} />}
    </Sheet>
  );
}

// ---------------------------------------------------------------------------
// The live scanner.

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const pageVisible = () => globalThis.document?.visibilityState !== 'hidden';

function initialCamera(): ScannerCamera {
  const problem = cameraProblem({
    isSecureContext: globalThis.isSecureContext ?? false,
    hasMediaDevices: typeof globalThis.navigator?.mediaDevices?.getUserMedia === 'function',
  });
  return problem ?? 'starting';
}

/** Whether the camera track offers a torch. */
function hasTorch(track: MediaStreamTrack | undefined): boolean {
  const caps = track?.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined;
  return !!caps?.torch;
}

export interface BarcodeScannerSheetProps {
  libraryId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: 'bottom' | 'right';
  /** Add to shelf / Add a copy: the code and what the lookup answered */
  onAdd: (code: string, view: BarcodeLookupView | null) => void;
  returnFocus?: RefObject<HTMLElement | null> | undefined;
}

export function BarcodeScannerSheet({ libraryId, open, onOpenChange, side, onAdd, returnFocus }: BarcodeScannerSheetProps) {
  const status = usePocketStatus();
  const localLookup = useBarcodeLookup(libraryId, { remote: false });
  const fullLookup = useBarcodeLookup(libraryId);

  const [camera, setCamera] = useState<ScannerCamera>(initialCamera);
  const [visible, setVisible] = useState(pageVisible);
  const [field, setField] = useState('');
  const [locked, setLocked] = useState<string | null>(null);
  const [answer, setAnswer] = useState<ScannerAnswer>({ state: 'scanning' });
  const [torch, setTorch] = useState<boolean | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  /** the lookup the answer is for: an older one that answers late is dropped */
  const lookupSeq = useRef(0);
  const lockedRef = useRef<string | null>(null);
  lockedRef.current = locked;

  // a fresh scanner each time it opens
  useEffect(() => {
    if (!open) return;
    setCamera(initialCamera());
    setField('');
    setLocked(null);
    setAnswer({ state: 'scanning' });
    setTorch(null);
    lookupSeq.current += 1;
  }, [open]);

  useEffect(() => {
    const onVisibility = () => setVisible(pageVisible());
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const lookUp = async (code: string) => {
    const seq = ++lookupSeq.current;
    const current = () => seq === lookupSeq.current;
    setAnswer({ state: 'looking', code });
    const pocketLib = pocketLibraryFor(status, libraryId);
    let wanted = false;
    try {
      const first = await withPocketFallback<BarcodeLookupView>(
        async () => {
          // no library known (offline, before the session answers): only the pocket can say
          if (!libraryId) throw new TypeError('no library');
          return localLookup.mutateAsync(code);
        },
        async () => {
          if (!pocketLib || !pocketHasRows(status)) return null;
          const rows = await (await openPocket()).findByBarcode(pocketLib, code);
          wanted = rows.some((r) => r.kind === 'want');
          // a synced pocket that holds nothing with this code is an answer too: not owned
          return pocketBarcodeView(code, rows);
        },
      );
      if (!current()) return;
      const view = first.value;
      const isWanted = (v: BarcodeLookupView) => wanted || v.candidates.some((c) => c.inWantlist);
      const askRemote = !!libraryId && (globalThis.navigator?.onLine ?? true);
      setAnswer({ state: 'answer', view, wanted: isWanted(view), remotePending: askRemote });
      if (!askRemote) return;
      try {
        const full = await fullLookup.mutateAsync(code);
        if (current()) setAnswer({ state: 'answer', view: full, wanted: isWanted(full), remotePending: false });
      } catch {
        if (current()) setAnswer({ state: 'answer', view, wanted: isWanted(view), remotePending: false });
      }
    } catch {
      if (current()) setAnswer({ state: 'error', message: 'The lookup did not answer. Try again.' });
    }
  };

  const lock = (code: string, fromCamera: boolean) => {
    // at once, so the camera loop stops reading before the next render
    lockedRef.current = code;
    setLocked(code);
    setField(code);
    videoRef.current?.pause();
    if (fromCamera && !reducedMotion()) globalThis.navigator?.vibrate?.(30);
    void lookUp(code);
  };

  // the camera loop reads the newest lock through this (the lookup changes with every render)
  const lockRef = useRef(lock);
  lockRef.current = lock;

  // the camera: on while the sheet is open and the page is shown; stopped on close and when hidden
  const cameraWanted = open && visible && (camera === 'starting' || camera === 'live');
  useEffect(() => {
    if (!cameraWanted) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: BarcodeReader | null = null;
    let prev: { code: string; hits: number } | null = null;

    /** The stream into the video (it may mount after the camera answers). */
    const attach = () => {
      const video = videoRef.current;
      if (!video || !stream || video.srcObject === stream) return;
      video.srcObject = stream;
      if (!lockedRef.current) void video.play().catch(() => undefined);
    };

    const tick = async () => {
      attach();
      const video = videoRef.current;
      if (!stopped && reader && video && !lockedRef.current && video.readyState >= 2) {
        try {
          const code = await reader.detect(video);
          if (code && !stopped && !lockedRef.current) {
            const next = acceptScan(prev, code);
            prev = next.locked ? null : next;
            if (next.locked) lockRef.current(next.code, true);
          }
        } catch { /* a frame the detector could not read */ }
      }
      if (!stopped) timer = setTimeout(() => { void tick(); }, SCAN_INTERVAL_MS);
    };

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      } catch {
        // permission refused, or no camera
        if (!stopped) setCamera('unsupported');
        return;
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const track = stream.getVideoTracks()[0];
      trackRef.current = track ?? null;
      setTorch(hasTorch(track) ? false : null);
      attach();
      setCamera('live');
      try {
        reader = await createDetector();
      } catch {
        // no detector here (the wasm did not load): the field still works
        if (!stopped) setCamera('unsupported');
        return;
      }
      if (!stopped) void tick();
    })();

    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
      trackRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      setTorch(null);
    };
  }, [cameraWanted]);

  const scanAgain = () => {
    lookupSeq.current += 1;
    setLocked(null);
    setField('');
    setAnswer({ state: 'scanning' });
    void videoRef.current?.play().catch(() => undefined);
  };

  const switchTorch = (on: boolean) => {
    const track = trackRef.current;
    if (!track) return;
    setTorch(on);
    track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] }).catch(() => setTorch(!on));
  };

  const close = () => onOpenChange(false);
  const add = () => {
    const code = locked ?? canonicalBarcode(field);
    if (!code) return;
    onAdd(code, answer.state === 'answer' ? answer.view : null);
  };

  return (
    <ScannerSheetView open={open} onOpenChange={onOpenChange} side={side} returnFocus={returnFocus}
      panel={{
        camera,
        videoRef,
        locked,
        field,
        onFieldChange: (value) => {
          setField(value);
          // typing another code lets go of the one locked
          if (locked && canonicalBarcode(value) !== locked) {
            lookupSeq.current += 1;
            setLocked(null);
            setAnswer({ state: 'scanning' });
            void videoRef.current?.play().catch(() => undefined);
          }
        },
        onLookUp: (code) => lock(code, false),
        torch,
        onTorch: switchTorch,
        answer,
        status: status.online ? null : status,
        onScanAgain: scanAgain,
        onAdd: add,
        onClose: close,
      }}
    />
  );
}
