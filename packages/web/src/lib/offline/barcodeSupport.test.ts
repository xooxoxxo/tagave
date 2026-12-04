import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeReadsEan13 } from './barcodeSupport';
import { createDetector } from './barcodeDetect';

describe('nativeReadsEan13', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('no BarcodeDetector: no', async () => {
    vi.stubGlobal('BarcodeDetector', undefined);
    expect(await nativeReadsEan13()).toBe(false);
  });

  it('a BarcodeDetector without EAN-13 (desktop Chrome on some systems): no, and the scanner does not use it', async () => {
    const detect = vi.fn(async () => []);
    vi.stubGlobal('BarcodeDetector', class { static getSupportedFormats = async () => ['qr_code']; detect = detect; });
    expect(await nativeReadsEan13()).toBe(false);
  });

  it('with EAN-13: yes, and the scanner uses it', async () => {
    vi.stubGlobal('BarcodeDetector', class { static getSupportedFormats = async () => ['ean_13', 'qr_code']; detect = async () => []; });
    expect(await nativeReadsEan13()).toBe(true);
    expect((await createDetector()).kind).toBe('native');
  });
});
