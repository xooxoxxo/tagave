import { describe, expect, it } from 'vitest';
import { formatSummaryItems, labelCountryName, labelYearSpan } from './LabelPage';

describe('LabelPage helpers', () => {
  it('resolves ISO country codes to human-readable names', () => {
    expect(labelCountryName('GB')).toBe('United Kingdom');
    expect(labelCountryName('XW')).toBe('Worldwide');
    expect(labelCountryName('XE')).toBe('Europe');
    expect(labelCountryName(null)).toBeNull();
  });

  it('formats label year spans cleanly', () => {
    expect(labelYearSpan(1989, 2024)).toBe('1989–2024');
    expect(labelYearSpan(1991, 1991)).toBe('1991');
    expect(labelYearSpan(1991, null)).toBe('1991');
    expect(labelYearSpan(null, null)).toBeNull();
  });

  it('omits zero-count formats and capitalizes format summary labels', () => {
    const items = formatSummaryItems([
      { format: 'lossless', count: 38 },
      { format: 'mixed', count: 0 },
      { format: 'lossy', count: 4 },
    ]);
    expect(items.map((i) => `${i.count} ${i.label}`)).toEqual(['38 Lossless', '4 Lossy']);
  });
});
