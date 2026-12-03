/**
 * Barcodes on a record's sleeve (Record Store Mode, Track 4 Bet #4). A UPC-A
 * is an EAN-13 with a leading zero, and catalogues store either, so a lookup
 * tries both spellings. The check digit tells a misread digit from a real
 * barcode; Code 128 and other alphanumeric codes carry none.
 */

export { gtinCheckDigitOk } from '@tagave/shared';

/**
 * The spellings a catalogue may store a normalized barcode under: itself,
 * and for a UPC-A / EAN-13 pair the other one. Alphanumeric codes are as given.
 */
export function barcodeVariants(code: string): string[] {
  if (/^\d{12}$/.test(code)) return [code, `0${code}`];
  if (/^0\d{12}$/.test(code)) return [code, code.slice(1)];
  return [code];
}
