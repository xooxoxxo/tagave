/**
 * The scanner's reading: when the camera can be used at all, when a read
 * code locks (the same code on two frames in a row), and what a detector
 * hands on (one spelling per barcode; a misread check digit never locks).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCAN_FORMATS, acceptScan, cameraProblem, cameraRefusal, createDetector, scannedCode, upcEToUpcA } from './barcodeDetect';

// ZXing as the bundled reader answers: a UPC-E comes back already expanded
const zxingReads = vi.hoisted(() => ({ results: [] as Array<{ text: string; format: string; isValid: boolean }> }));
vi.mock('zxing-wasm/reader', () => ({
  prepareZXingModule: vi.fn(async () => undefined),
  readBarcodes: vi.fn(async () => zxingReads.results),
}));

describe('cameraProblem', () => {
  it('needs https, then a camera', () => {
    expect(cameraProblem({ isSecureContext: false, hasMediaDevices: true })).toBe('insecure');
    expect(cameraProblem({ isSecureContext: false, hasMediaDevices: false })).toBe('insecure');
    expect(cameraProblem({ isSecureContext: true, hasMediaDevices: false })).toBe('unsupported');
    expect(cameraProblem({ isSecureContext: true, hasMediaDevices: true })).toBeNull();
  });
});

describe('cameraRefusal', () => {
  it('a camera the person or the page refused is denied; anything else is no camera', () => {
    expect(cameraRefusal(new DOMException('denied', 'NotAllowedError'))).toBe('denied');
    expect(cameraRefusal(new DOMException('policy', 'SecurityError'))).toBe('denied');
    expect(cameraRefusal(new DOMException('none', 'NotFoundError'))).toBe('unsupported');
    expect(cameraRefusal(new DOMException('busy', 'NotReadableError'))).toBe('unsupported');
    expect(cameraRefusal(new Error('no detector'))).toBe('unsupported');
    expect(cameraRefusal(undefined)).toBe('unsupported');
  });
});

describe('acceptScan', () => {
  it('locks on the second equal read', () => {
    const first = acceptScan(null, '0724384960650');
    expect(first).toEqual({ code: '0724384960650', hits: 1, locked: false });
    expect(acceptScan(first, '0724384960650')).toEqual({ code: '0724384960650', hits: 2, locked: true });
  });

  it('starts over on a different code', () => {
    const first = acceptScan(null, '0724384960650');
    expect(acceptScan(first, '5012394144777')).toEqual({ code: '5012394144777', hits: 1, locked: false });
  });
});

describe('scannedCode', () => {
  it('spells a UPC-A as its EAN-13', () => {
    expect(scannedCode('724384960650', 'upc_a')).toBe('0724384960650');
    expect(scannedCode('5012394144777', 'ean_13')).toBe('5012394144777');
  });

  it('drops a bad check digit', () => {
    expect(scannedCode('5012394144778', 'ean_13')).toBeNull();
    expect(scannedCode('724384960651', 'upc_a')).toBeNull();
  });

  it('expands a UPC-E to its UPC-A before checking', () => {
    expect(upcEToUpcA('04252614')).toBe('042100005264');
    expect(scannedCode('04252614', 'upc_e')).toBe('0042100005264');
    expect(scannedCode('04252615', 'upc_e')).toBeNull();
  });

  it('takes a UPC-E the reader already expanded (ZXing), checking it as it is', () => {
    expect(scannedCode('0042100005264', 'upc_e')).toBe('0042100005264');
    expect(scannedCode('042100005264', 'upc_e')).toBe('0042100005264');
    expect(scannedCode('0042100005265', 'upc_e')).toBeNull();
  });

  it('keeps a Code 128 as read', () => {
    expect(scannedCode('CAT-123', 'code_128')).toBe('CAT123');
  });
});

describe('createDetector', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubNative(reads: Array<{ rawValue: string; format: string }>) {
    class FakeDetector {
      static getSupportedFormats = vi.fn(async () => [...SCAN_FORMATS, 'qr_code']);
      formats: string[];
      constructor(opts: { formats: string[] }) { this.formats = opts.formats; }
      detect = vi.fn(async () => reads);
    }
    vi.stubGlobal('BarcodeDetector', FakeDetector);
    return FakeDetector;
  }

  it('uses the browser detector and hands on the EAN-13 spelling', async () => {
    stubNative([{ rawValue: '724384960650', format: 'upc_a' }]);
    const detector = await createDetector();
    expect(detector.kind).toBe('native');
    expect(await detector.detect({} as HTMLVideoElement)).toBe('0724384960650');
  });

  it('ignores a read with a bad check digit', async () => {
    stubNative([{ rawValue: '724384960651', format: 'upc_a' }]);
    const detector = await createDetector();
    expect(await detector.detect({} as HTMLVideoElement)).toBeNull();
  });

  it('answers null when nothing is in view', async () => {
    stubNative([]);
    const detector = await createDetector();
    expect(await detector.detect({} as HTMLVideoElement)).toBeNull();
  });

  it('ZXing (no browser detector): its expanded UPC-E read of 04252614 is kept', async () => {
    vi.stubGlobal('BarcodeDetector', undefined);
    vi.stubGlobal('OffscreenCanvas', class {
      width: number; height: number;
      constructor(w: number, h: number) { this.width = w; this.height = h; }
      getContext() { return { drawImage: () => undefined, getImageData: () => ({}) }; }
    });
    zxingReads.results = [{ text: '0042100005264', format: 'UPCE', isValid: true }];
    const detector = await createDetector();
    expect(detector.kind).toBe('zxing');
    expect(await detector.detect({ videoWidth: 640, videoHeight: 480 } as HTMLVideoElement)).toBe('0042100005264');
  });
});
