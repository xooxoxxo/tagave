/**
 * Your settings is the person's own: what it lists (spec §2).
 */
import { describe, expect, it } from 'vitest';
import { PERSONAL_SECTIONS, personalGate, personalModules, personalNav, type PersonalModules } from './personalSections';

const allNull: PersonalModules = { player: null, dj: null, listenElsewhere: null, connections: null };
const values = (modules: PersonalModules) => personalNav(modules).map((s) => s.value);

describe('personalNav', () => {
  it('everyone has Account and Appearance', () => {
    expect(values(allNull)).toEqual(['account', 'appearance']);
  });

  it('a module section shows while its module is on', () => {
    expect(values({ player: true, dj: false, listenElsewhere: true, connections: null })).toEqual(['account', 'appearance', 'listening', 'listen-elsewhere']);
  });

  it('order with every module on', () => {
    expect(values({ player: true, dj: true, listenElsewhere: true, connections: true })).toEqual(['account', 'appearance', 'listening', 'dj', 'listen-elsewhere', 'connections']);
  });

  it('custom theme is unlisted', () => {
    const on: PersonalModules = { player: true, dj: true, listenElsewhere: true, connections: true };
    expect(values(on)).not.toContain('custom-theme');
    expect(values(allNull)).not.toContain('custom-theme');
    expect(PERSONAL_SECTIONS.find((s) => s.value === 'custom-theme')?.unlisted).toBe(true);
  });
});

describe('personalGate', () => {
  const on: PersonalModules = { player: true, dj: true, listenElsewhere: true, connections: true };

  it('a personal module section that is off goes to Account & security', () => {
    expect(personalGate('dj', { ...on, dj: false })).toBe('/settings/account');
    expect(personalGate('listening', { ...on, player: false })).toBe('/settings/account');
    expect(personalGate('listen-elsewhere', { ...on, listenElsewhere: false })).toBe('/settings/account');
    expect(personalGate('connections', { ...on, connections: false })).toBe('/settings/account');
  });

  it('a module section waits while its module loads', () => {
    for (const s of ['listening', 'dj', 'listen-elsewhere', 'connections']) expect(personalGate(s, allNull)).toBe('wait');
  });

  it('a section that is on, or has no module, opens', () => {
    for (const s of ['listening', 'dj', 'listen-elsewhere', 'connections']) expect(personalGate(s, on)).toBeNull();
    for (const s of ['account', 'appearance', 'custom-theme']) {
      expect(personalGate(s, allNull)).toBeNull();
      expect(personalGate(s, { player: false, dj: false, listenElsewhere: false, connections: false })).toBeNull();
    }
  });
});

describe('personalModules', () => {
  it('personalModules maps facet ids', () => {
    expect(personalModules({ enabled: { dj: true, 'listen-links': false, mc: true }, playerInstalled: false }))
      .toEqual({ player: false, dj: true, listenElsewhere: false, connections: true });
    expect(personalModules({ enabled: null, playerInstalled: true }))
      .toEqual({ player: true, dj: null, listenElsewhere: null, connections: null });
    expect(personalModules({ enabled: null, playerInstalled: null })).toEqual(allNull);
  });

  it('a module the server does not name is off once the facets are known', () => {
    expect(personalModules({ enabled: {}, playerInstalled: null }))
      .toEqual({ player: null, dj: false, listenElsewhere: false, connections: false });
  });
});
