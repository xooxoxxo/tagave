/**
 * Barcodes on a record's sleeve (Record Store Mode, Track 4 Bet #4). A UPC-A
 * is an EAN-13 with a leading zero, and catalogues store either, so a lookup
 * tries both spellings. A UPC-E is a UPC-A with its zeros left out: a copy
 * entered by hand may carry the eight printed digits while the camera reads
 * the expanded code, so each finds the other. The check digit tells a
 * misread digit from a real barcode; Code 128 and other alphanumeric codes
 * carry none.
 */
import { upcAToUpcE, upcEAlias } from '@tagave/shared';

export { gtinCheckDigitOk } from '@tagave/shared';

/**
 * The spellings a catalogue may store a normalized barcode under: itself,
 * for a UPC-A / EAN-13 pair the other one, and for a UPC-E its compact or
 * expanded form. An 8-digit code is a UPC-E only when upcEAlias says so (an
 * EAN-8 is not). Alphanumeric codes are as given.
 */
export function barcodeVariants(code: string): string[] {
  if (/^\d{12}$/.test(code)) return withCompact([code, `0${code}`], code);
  if (/^0\d{12}$/.test(code)) return withCompact([code, code.slice(1)], code.slice(1));
  if (/^\d{8}$/.test(code)) {
    const upcA = upcEAlias(code);
    return upcA ? [code, upcA, `0${upcA}`] : [code];
  }
  return [code];
}

function withCompact(codes: string[], upcA: string): string[] {
  const compact = upcAToUpcE(upcA);
  return compact ? [...codes, compact] : codes;
}
