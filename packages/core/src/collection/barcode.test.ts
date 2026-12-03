import { describe, expect, it } from 'vitest';
import { barcodeVariants, gtinCheckDigitOk } from './barcode.js';

describe('barcode', () => {
  it('accepts a right EAN-13, UPC-A and EAN-8 check digit', () => {
    expect(gtinCheckDigitOk('5012394144777')).toBe(true);
    expect(gtinCheckDigitOk('724384960650')).toBe(true);
    expect(gtinCheckDigitOk('96385074')).toBe(true);
  });

  it('refuses a misread digit and odd lengths', () => {
    expect(gtinCheckDigitOk('5012394144778')).toBe(false);
    expect(gtinCheckDigitOk('12345')).toBe(false);
    expect(gtinCheckDigitOk('ABC12345')).toBe(false);
  });

  it('pairs a UPC-A with its EAN-13 spelling, both ways', () => {
    expect(barcodeVariants('724384960650')).toEqual(['724384960650', '0724384960650']);
    expect(barcodeVariants('0724384960650')).toEqual(['0724384960650', '724384960650']);
    expect(barcodeVariants('5012394144777')).toEqual(['5012394144777']);
    expect(barcodeVariants('LC0316')).toEqual(['LC0316']);
  });
});
