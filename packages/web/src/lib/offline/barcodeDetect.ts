/**
 * Reading a sleeve's barcode from the camera (BarcodeScannerSheet): the
 * browser's own BarcodeDetector where it reads EAN-13 (Chrome on Android),
 * else ZXing compiled to WebAssembly (iOS Safari, Firefox). The wasm is
 * served from tagave's own /assets and cached by the service worker with the
 * pocket screens (SW_POCKET), so the scanner works in a shop with no signal.
 *
 * A read becomes one spelling (canonicalBarcode: a UPC-A is its EAN-13) and
 * a GTIN with a wrong check digit is dropped, so a misread digit never locks.
 */
import { canonicalBarcode, gtinCheckDigitOk } from '@tagave/shared';
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import { nativeReadsEan13 } from './barcodeSupport';

/** The formats a record sleeve carries, as BarcodeDetector names them. */
export const SCAN_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] as const;
export type ScanFormat = (typeof SCAN_FORMATS)[number];

const ZXING_FORMATS = ['EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code128'] as const;
const FROM_ZXING: Record<string, ScanFormat> = { EAN13: 'ean_13', EAN8: 'ean_8', UPCA: 'upc_a', UPCE: 'upc_e', Code128: 'code_128' };

/** Why the camera cannot be used here: getUserMedia needs https (or localhost), and a camera API. */
export function cameraProblem(env: { isSecureContext: boolean; hasMediaDevices: boolean }): 'insecure' | 'unsupported' | null {
  if (!env.isSecureContext) return 'insecure';
  if (!env.hasMediaDevices) return 'unsupported';
  return null;
}

/**
 * Why getUserMedia (or the detector) gave up: 'denied' when the person or the
 * page's permissions refused the camera (NotAllowedError, SecurityError),
 * else 'unsupported' (no camera, one in use, no detector).
 */
export function cameraRefusal(err: unknown): 'denied' | 'unsupported' {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'unsupported';
}

/** The same code on two frames in a row locks it. */
export function acceptScan(prev: { code: string; hits: number } | null, code: string): { code: string; hits: number; locked: boolean } {
  const hits = prev?.code === code ? prev.hits + 1 : 1;
  return { code, hits, locked: hits >= 2 };
}

/** A UPC-E (8 digits: number system, 6 digits, check) as the UPC-A it stands for; null for what is not one. */
export function upcEToUpcA(code: string): string | null {
  if (!/^[01]\d{7}$/.test(code)) return null;
  const ns = code[0]!;
  const d = code.slice(1, 7);
  const check = code[7]!;
  const last = d[5]!;
  let body: string;
  if (last <= '2') body = `${d.slice(0, 2)}${last}0000${d.slice(2, 5)}`;
  else if (last === '3') body = `${d.slice(0, 3)}00000${d.slice(3, 5)}`;
  else if (last === '4') body = `${d.slice(0, 4)}00000${d[4]}`;
  else body = `${d.slice(0, 5)}0000${last}`;
  return `${ns}${body}${check}`;
}

/** A detector's read as tagave spells it, or null for a misread. */
export function scannedCode(raw: string, format: string): string | null {
  const retail = format !== 'code_128';
  const text = format === 'upc_e' ? upcEToUpcA(raw.trim()) : raw;
  if (text === null) return null;
  const code = canonicalBarcode(text);
  if (code === null) return null;
  if (retail && !gtinCheckDigitOk(code)) return null;
  return code;
}

export interface BarcodeReader {
  /** The first good code in this frame, or null. */
  detect(source: HTMLVideoElement): Promise<string | null>;
  kind: 'native' | 'zxing';
}

const firstGood = (reads: Array<{ raw: string; format: string }>): string | null => {
  for (const r of reads) {
    const code = scannedCode(r.raw, r.format);
    if (code) return code;
  }
  return null;
};

interface NativeDetector {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue: string; format: string }>>;
}
interface NativeDetectorClass {
  new (opts: { formats: string[] }): NativeDetector;
  getSupportedFormats(): Promise<string[]>;
}

async function nativeReader(): Promise<BarcodeReader | null> {
  const Native = (globalThis as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
  if (!Native || !(await nativeReadsEan13())) return null;
  try {
    const supported = await Native.getSupportedFormats();
    const detector = new Native({ formats: SCAN_FORMATS.filter((f) => supported.includes(f)) });
    return {
      kind: 'native',
      detect: async (source) => firstGood((await detector.detect(source)).map((b) => ({ raw: b.rawValue, format: b.format }))),
    };
  } catch {
    return null;
  }
}

type ZXingReader = typeof import('zxing-wasm/reader');
let zxing: Promise<ZXingReader> | null = null;

/** The ZXing module with its wasm ready (loaded once; a failure may be tried again). */
function loadZxing(): Promise<ZXingReader> {
  zxing ??= import('zxing-wasm/reader')
    .then(async (m) => {
      await m.prepareZXingModule({
        overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) },
        fireImmediately: true,
      });
      return m;
    })
    .catch((err: unknown) => {
      zxing = null;
      throw err;
    });
  return zxing;
}

/** Loads ZXing and its wasm ahead of a scan (after a pocket sync), so it is cached for offline. Errors are ignored. */
export async function warmZxing(): Promise<void> {
  try {
    await loadZxing();
  } catch { /* the scanner tries again when it opens */ }
}

type FrameCanvas = OffscreenCanvas | HTMLCanvasElement;

/** The video's middle band (what the strip shows), at most 960 px wide, drawn on the detector's one canvas. */
function middleBand(video: HTMLVideoElement, canvas: { current: FrameCanvas | null }): ImageData | null {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return null;
  const scale = Math.min(1, 960 / w);
  const bandH = Math.round(h * 0.5);
  const outW = Math.round(w * scale);
  const outH = Math.round(bandH * scale);
  if (!canvas.current) {
    canvas.current = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(outW, outH) : Object.assign(document.createElement('canvas'), { width: outW, height: outH });
  }
  const c = canvas.current;
  if (c.width !== outW || c.height !== outH) {
    c.width = outW;
    c.height = outH;
  }
  const ctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.drawImage(video, 0, Math.round((h - bandH) / 2), w, bandH, 0, 0, outW, outH);
  return ctx.getImageData(0, 0, outW, outH);
}

/** The browser's detector when it reads EAN-13, else ZXing. */
export async function createDetector(): Promise<BarcodeReader> {
  const native = await nativeReader();
  if (native) return native;
  const m = await loadZxing();
  const canvas: { current: FrameCanvas | null } = { current: null };
  return {
    kind: 'zxing',
    detect: async (video) => {
      const frame = middleBand(video, canvas);
      if (!frame) return null;
      const results = await m.readBarcodes(frame, { formats: [...ZXING_FORMATS], tryHarder: true, maxNumberOfSymbols: 1 });
      return firstGood(results.filter((r) => r.isValid).map((r) => ({ raw: r.text, format: FROM_ZXING[r.format] ?? 'code_128' })));
    },
  };
}
