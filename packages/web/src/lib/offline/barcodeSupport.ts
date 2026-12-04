/**
 * Whether the browser's own BarcodeDetector reads EAN-13 (Chrome on Android
 * does; iOS Safari has none). The scanner (barcodeDetect) uses it when it
 * does, else ZXing; the pocket sync warms ZXing only when it does not. Kept
 * apart so the sync can ask without loading the scanner's reader.
 */
interface NativeDetectorStatic {
  getSupportedFormats(): Promise<string[]>;
}

export async function nativeReadsEan13(): Promise<boolean> {
  const Native = (globalThis as { BarcodeDetector?: NativeDetectorStatic }).BarcodeDetector;
  if (!Native) return false;
  try {
    return (await Native.getSupportedFormats()).includes('ean_13');
  } catch {
    return false;
  }
}
