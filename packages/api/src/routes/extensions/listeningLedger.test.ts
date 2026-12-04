/** The ledger's calendar windows in a time zone (pure; the database test covers the route). */
import { describe, expect, it } from 'vitest';
import { listeningLedgerQuerySchema } from '@tagave/shared';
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

describe('a day whose midnight is skipped', () => {
  it('America/Lima, 1 January 1990: the day starts at 01:00 local (05:00 UTC), never in 1989', () => {
    const start = zonedMidnight(1990, 0, 1, 'America/Lima');
    expect(start).toEqual(new Date('1990-01-01T05:00:00.000Z'));
    expect(zonedDay(start, 'America/Lima')).toBe('1990-01-01');
    expect(zonedDay(new Date(start.getTime() - 1), 'America/Lima')).toBe('1989-12-31');
    expect(resolveLedgerWindow('1990', new Date(), 'America/Lima').from).toEqual(start);
  });

  it('an ordinary midnight is unchanged', () => {
    expect(zonedMidnight(2026, 0, 1, 'America/Lima')).toEqual(new Date('2026-01-01T05:00:00.000Z'));
    expect(zonedMidnight(2026, 12, 1, 'UTC')).toEqual(new Date('2027-01-01T00:00:00.000Z'));
  });
});

describe('the tz parameter', () => {
  const tz = (value?: string) => listeningLedgerQuerySchema.safeParse(value === undefined ? {} : { tz: value });
  it('takes IANA names and sends the canonical one on', () => {
    expect(tz().data?.tz).toBe('UTC');
    expect(tz('Europe/Amsterdam').data?.tz).toBe('Europe/Amsterdam');
    expect(tz('europe/amsterdam').data?.tz).toBe('Europe/Amsterdam');
    expect(tz('utc').data?.tz).toBe('UTC');
    expect(tz('US/Pacific').data?.tz).toBe('America/Los_Angeles');
    expect(tz('Etc/GMT+5').data?.tz).toBe('Etc/GMT+5');
  });

  it('refuses offsets and POSIX strings, which Postgres reads with another sign, and unknown names', () => {
    for (const bad of ['+02:00', '-05:00', 'UTC+2', 'GMT-3', 'EST5EDT', '+0200', 'Mars/Olympus', '']) expect(tz(bad).success, bad).toBe(false);
  });
});
