/**
 * Barcodes on a record's sleeve (Record Store Mode, Track 4 Bet #4). A UPC-A
 * is an EAN-13 with a leading zero, and catalogues store either, so a lookup
 * tries both spellings. The check digit tells a misread digit from a real
 * barcode; Code 128 and other alphanumeric codes carry none.
 */

/** Whether the GS1 check digit of an EAN-8, UPC-A, EAN-13 or GTIN-14 is right. */
export function gtinCheckDigitOk(code: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  const digits = [...code].map(Number);
  const check = digits.pop()!;
  // from the right, the digit next to the check digit weighs 3, then 1, 3, 1…
  const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/**
 * The spellings a catalogue may store a normalized barcode under: itself,
 * and for a UPC-A / EAN-13 pair the other one. Alphanumeric codes are as given.
 */
export function barcodeVariants(code: string): string[] {
  if (/^\d{12}$/.test(code)) return [code, `0${code}`];
  if (/^0\d{12}$/.test(code)) return [code, code.slice(1)];
  return [code];
}
