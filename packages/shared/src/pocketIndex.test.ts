import { describe, expect, it } from 'vitest';
import { bucketOf, canonicalBarcode, parseBucketList, pocketSearchText } from './pocketIndex.js';

describe('pocket index contract', () => {
  it('puts an id in the bucket of its first two hex characters', () => {
    expect(bucketOf('00e1c3a2-0000-4000-8000-000000000000')).toBe(0);
    expect(bucketOf('FFe1c3a2-0000-4000-8000-000000000000')).toBe(255);
    expect(bucketOf('a7000000-0000-4000-8000-000000000000')).toBe(0xa7);
  });
  it('spells UPC-A and EAN-13 the same', () => {
    expect(canonicalBarcode('724384960650')).toBe('0724384960650');
    expect(canonicalBarcode('0724384960650')).toBe('0724384960650');
    expect(canonicalBarcode(' 7 24384 96065 0 ')).toBe('0724384960650');
    expect(canonicalBarcode('96385074')).toBe('96385074');
    expect(canonicalBarcode('!!')).toBeNull();
  });
  it('folds accents and case for search', () => {
    expect(pocketSearchText('Björk', null, 'Homogénic')).toBe('bjork homogenic');
  });
  it('reads a bucket list', () => {
    expect(parseBucketList('ff,0,a7,0')).toEqual([0, 0xa7, 255]);
    expect(parseBucketList('')).toBeNull();
    expect(parseBucketList('100')).toBeNull();
    expect(parseBucketList('zz')).toBeNull();
    expect(parseBucketList(Array.from({ length: 65 }, (_, i) => i.toString(16)).join(','))).toBeNull();
  });
});
