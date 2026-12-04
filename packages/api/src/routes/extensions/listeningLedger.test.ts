/** The ledger's calendar windows in a time zone (pure; the database test covers the route). */
import { describe, expect, it } from 'vitest';
import { resolveLedgerWindow, zonedDay, zonedMidnight } from './listeningLedger.js';

describe('resolveLedgerWindow', () => {
  it('UTC by default, as before', () => {
    expect(resolveLedgerWindow('2026')).toEqual({ from: new Date('2026-01-01T00:00:00.000Z'), to: new Date('2027-01-01T00:00:00.000Z') });
    expect(resolveLedgerWindow('all')).toEqual({ from: null, to: null });
  });

  it('a year starts at local midnight in the zone', () => {
    expect(resolveLedgerWindow('2026', new Date(), 'Europe/Amsterdam')).toEqual({ from: new Date('2025-12-31T23:00:00.000Z'), to: new Date('2026-12-31T23:00:00.000Z') });
    expect(resolveLedgerWindow('2026', new Date(), 'America/New_York').from).toEqual(new Date('2026-01-01T05:00:00.000Z'));
  });

  it('this month and this year follow the zone’s own date, across a DST change', () => {
    // 23:30 UTC on 31 March is already 1 April in Amsterdam (summer time, UTC+2)
    const now = new Date('2026-03-31T23:30:00.000Z');
    expect(resolveLedgerWindow('month', now, 'Europe/Amsterdam')).toEqual({ from: new Date('2026-03-31T22:00:00.000Z'), to: new Date('2026-04-30T22:00:00.000Z') });
    expect(resolveLedgerWindow('month', now)).toEqual({ from: new Date('2026-03-01T00:00:00.000Z'), to: new Date('2026-04-01T00:00:00.000Z') });
    expect(resolveLedgerWindow('year', now, 'Pacific/Kiritimati').from).toEqual(new Date('2025-12-31T10:00:00.000Z'));
  });

  it('day and midnight helpers', () => {
    expect(zonedDay(new Date('2025-12-31T23:30:00.000Z'), 'Europe/Amsterdam')).toBe('2026-01-01');
    expect(zonedDay(new Date('2025-12-31T23:30:00.000Z'), 'UTC')).toBe('2025-12-31');
    expect(zonedMidnight(2026, 2, 29, 'Europe/Amsterdam')).toEqual(new Date('2026-03-28T23:00:00.000Z'));
  });
});
