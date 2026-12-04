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
import { cameraProblem, cameraRefusal } from '../../lib/offline/barcodeDetect';
import { defaultCameraDeps, startScannerCamera } from './scannerCamera';
import { openPocket } from '../../lib/offline/pocketDb';
import { pocketBarcodeAnswer, pocketHasRows, pocketLibraryFor, pocketOwnerFor, withPocketFallback } from '../../lib/offline/pocketAnswer';
import { useAppDown } from '../../lib/api/appDown';
import { usePocketReaderId, usePocketStatus, type PocketStatus } from '../../lib/offline/pocketSync';
import { PocketStatusLine } from '../../lib/offline/PocketStatusLine';
import { useBarcodeLookup } from './usePhysicalCopies';
import styles from './BarcodeScannerSheet.module.css';

export type ScannerCamera = 'starting' | 'live' | 'insecure' | 'unsupported' | 'denied';

export type ScannerAnswer =
  | { state: 'scanning' }
  | { state: 'looking'; code: string }
  | {
    state: 'answer'; view: BarcodeLookupView; wanted: boolean; remotePending: boolean;
    /** answered by a pocket index a sync cut off, which found nothing: no "Not in your library" */
    incomplete?: boolean;
    /** read from the pocket copy: whose it was (PocketStatus.userId) */
    pocket?: string | null;
  }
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
  /**
   * Add to shelf / Add a copy: 'ready'; 'waiting' (disabled) until the server
   * and the library answer, as offline; 'none' for a person who may not add
   * (a listener scans read-only). Default 'ready'.
   */
  add?: ScannerAdd;
  /** an incomplete pocket index found nothing: ask the library again (only while online) */
  onLookUpAgain?: (() => void) | undefined;
  onClose: () => void;
}

export type ScannerAdd = 'ready' | 'waiting' | 'none';

/** Whether the scanner's add actions show (library.edit) and work (the library known, online). */
export function scannerAddState(opts: { canEdit: boolean; libraryId: string | undefined; online: boolean }): ScannerAdd {
  if (!opts.canEdit) return 'none';
  return opts.libraryId && opts.online ? 'ready' : 'waiting';
}

const CAMERA_LINE: Record<'insecure' | 'unsupported' | 'denied', string> = {
  insecure: 'Camera needs https. Type the barcode.',
  unsupported: 'No camera. Type the barcode.',
  denied: 'Camera not allowed. Type the barcode.',
};

const TORCH_OPTIONS = [{ value: 'off' as const, label: 'Off' }, { value: 'on' as const, label: 'On' }];

/** The pocket status line's status: only with the pocket index on and the device offline. */
/**
 * A shown answer read from the pocket copy that has since changed hands
 * (another tab synced another account): it goes. A resync of the same
 * person's copy keeps it.
 */
export function scannerAnswerStale(answer: ScannerAnswer, owner: string | null): boolean {
  return answer.state === 'answer' && answer.pocket !== undefined && answer.pocket !== owner;
}

export function scannerStatus(status: PocketStatus): PocketStatus | null {
  return status.enabled && !status.online ? status : null;
}

/**
 * "Kid A · Radiohead": the owned record, else the pressing that carries the
 * ownership mark (the one barcodeOwnedLine read), else the first pressing;
 * null when there is none.
 */
export function scannerTitleLine(view: BarcodeLookupView): string | null {
  const first = view.physical[0] ?? view.digital[0]
    ?? view.candidates.find((c) => c.ownedPhysical) ?? view.candidates.find((c) => c.ownedDigital) ?? view.candidates[0];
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
  camera, videoRef, stage, locked, field, onFieldChange, onLookUp, torch, onTorch, answer, status, now, onScanAgain, onAdd, add = 'ready',
  onLookUpAgain, onClose,
}: ScannerPanelProps) {
  const code = canonicalBarcode(field);
  const noCamera = camera === 'insecure' || camera === 'unsupported' || camera === 'denied';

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
          <SegmentedControl label="Torch" options={TORCH_OPTIONS} value={torch ? 'on' : 'off'} onChange={(v) => onTorch(v === 'on')} />
        </div>
      )}

      <ScannerAnswerView answer={answer} camera={camera} onScanAgain={onScanAgain} onAdd={onAdd} add={add} onLookUpAgain={onLookUpAgain} />
    </div>
  );
}

function ScannerAnswerView({ answer, camera, onScanAgain, onAdd, add, onLookUpAgain }: Pick<ScannerPanelProps, 'answer' | 'camera' | 'onScanAgain' | 'onAdd' | 'onLookUpAgain'> & { add: ScannerAdd }) {
  if (answer.state === 'scanning') {
    return camera === 'live' || camera === 'starting' ? <p className={styles.hint}>Line the barcode up with the line</p> : null;
  }
  // the Look up button spins meanwhile
  if (answer.state === 'looking') return null;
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
  // a pocket index a sync cut off that found nothing: it cannot say "not owned"
  if (!owned && answer.incomplete) {
    return (
      <div className={styles.answer} aria-live="polite">
        <p className={styles.status}>
          <span className={styles.dot} aria-hidden="true" />
          Pocket index incomplete
        </p>
        {wanted && <p className={styles.record}>On your wantlist</p>}
        <div className={styles.actions}>
          <Button onClick={onScanAgain}>Scan again</Button>
          {onLookUpAgain && <Button variant="quiet" onClick={onLookUpAgain}>Look up</Button>}
        </div>
      </div>
    );
  }
  const addButton = (label: string, variant?: 'quiet') => add !== 'none' && (
    <Button {...(variant ? { variant } : {})} onClick={onAdd} disabled={add === 'waiting'}>{label}</Button>
  );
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
            {addButton('Add a copy', 'quiet')}
          </>
        ) : add === 'none' ? (
          <Button onClick={onScanAgain}>Scan again</Button>
        ) : (
          <>
            {addButton('Add to shelf')}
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
  /** may add copies (library.edit): without it the scanner is read-only */
  canEdit: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: 'bottom' | 'right';
  /** Add to shelf / Add a copy: the code and what the lookup answered */
  onAdd: (code: string, view: BarcodeLookupView | null) => void;
  returnFocus?: RefObject<HTMLElement | null> | undefined;
}

export function BarcodeScannerSheet({ libraryId, canEdit, open, onOpenChange, side, onAdd, returnFocus }: BarcodeScannerSheetProps) {
  const status = usePocketStatus();
  const { down } = useAppDown();
  const reachable = status.online && !down;
  // offline (a cold start too) the answer is readable, but nothing can be saved: no write queue
  const addState = scannerAddState({ canEdit, libraryId, online: reachable });
  const readerId = usePocketReaderId();
  const localLookup = useBarcodeLookup(libraryId, { remote: false });
  const fullLookup = useBarcodeLookup(libraryId);

  const [camera, setCamera] = useState<ScannerCamera>(initialCamera);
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

  // the copy an answer was read from changed hands: that answer goes
  useEffect(() => {
    if (!scannerAnswerStale(answer, status.userId)) return;
    lookupSeq.current += 1;
    lockedRef.current = null;
    setLocked(null);
    setAnswer({ state: 'scanning' });
  }, [answer, status.userId]);

  const lookUp = async (code: string) => {
    const seq = ++lookupSeq.current;
    const current = () => seq === lookupSeq.current;
    setAnswer({ state: 'looking', code });
    const pocketLib = pocketLibraryFor(status, libraryId, readerId);
    const owner = pocketOwnerFor(status, readerId);
    let wanted = false;
    let incomplete = false;
    try {
      const first = await withPocketFallback<BarcodeLookupView>(
        async () => {
          // no library known (offline, before the session answers): only the pocket can say
          if (!libraryId) throw new TypeError('no library');
          return localLookup.mutateAsync(code);
        },
        async () => {
          if (!pocketLib || !owner || !pocketHasRows(status)) return null;
          const pocket = await pocketBarcodeAnswer(await openPocket(), pocketLib, code, { complete: status.complete, owner });
          wanted = pocket.wanted;
          // a whole pocket that holds nothing with this code is an answer too: not owned;
          // one a sync cut off says it is incomplete instead
          incomplete = pocket.incomplete;
          return pocket.view;
        },
      );
      if (!current()) return;
      const view = first.value;
      const fromPocket = first.from === 'pocket';
      const isWanted = (v: BarcodeLookupView) => (fromPocket && wanted) || v.candidates.some((c) => c.inWantlist);
      const askRemote = !!libraryId && (globalThis.navigator?.onLine ?? true);
      const pocket = fromPocket ? { pocket: status.userId } : {};
      setAnswer({ state: 'answer', view, wanted: isWanted(view), remotePending: askRemote, incomplete: fromPocket && incomplete, ...pocket });
      if (!askRemote) return;
      try {
        const full = await fullLookup.mutateAsync(code);
        if (current()) setAnswer({ state: 'answer', view: full, wanted: isWanted(full), remotePending: false });
      } catch {
        if (current()) setAnswer({ state: 'answer', view, wanted: isWanted(view), remotePending: false, incomplete: fromPocket && incomplete, ...pocket });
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
    if (fromCamera && !reducedMotion()) globalThis.navigator?.vibrate?.(30);
    void lookUp(code);
  };

  // the camera reads the newest lock through this (the lookup changes with every render)
  const lockRef = useRef(lock);
  lockRef.current = lock;

  // the camera: on while the sheet is open and nothing is locked (scannerCamera also stops it while
  // the page is hidden); a lock, a close and an unmount stop its tracks
  const cameraWanted = open && !locked && (camera === 'starting' || camera === 'live');
  useEffect(() => {
    if (!cameraWanted) return;
    const cam = startScannerCamera({
      ...defaultCameraDeps(),
      video: () => videoRef.current,
      onLive: (track) => {
        trackRef.current = track ?? null;
        setTorch(hasTorch(track) ? false : null);
        setCamera('live');
      },
      onProblem: (err) => setCamera(cameraRefusal(err)),
      onLock: (code) => lockRef.current(code, true),
    });
    return () => {
      // a typed lookup locks too: the strip keeps the frame it showed
      cam.stop({ freeze: !!lockedRef.current });
      trackRef.current = null;
      setTorch(null);
    };
  }, [cameraWanted]);

  const scanAgain = () => {
    lookupSeq.current += 1;
    setLocked(null);
    setField('');
    setAnswer({ state: 'scanning' });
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
    if (!code || addState !== 'ready') return;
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
          }
        },
        onLookUp: (code) => lock(code, false),
        torch,
        onTorch: switchTorch,
        answer,
        status: scannerStatus(status),
        onScanAgain: scanAgain,
        onAdd: add,
        add: addState,
        onLookUpAgain: reachable && locked ? () => { void lookUp(locked); } : undefined,
        onClose: close,
      }}
    />
  );
}
