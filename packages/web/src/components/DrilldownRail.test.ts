import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { effectiveDrilldownKind, pathDrilldownKind } from './DrilldownRail';

describe('DrilldownRail state transitions (B-01 regression)', () => {
  it('classifies Settings, Care, and browse paths', () => {
    expect(pathDrilldownKind('/settings')).toBe('settings');
    expect(pathDrilldownKind('/settings/account')).toBe('settings');
    expect(pathDrilldownKind('/you/appearance')).toBe('settings');
    expect(pathDrilldownKind('/work')).toBe('care');
    expect(pathDrilldownKind('/plans')).toBe('care');
    expect(pathDrilldownKind('/plans/plan-1')).toBe('care');
    expect(pathDrilldownKind('/')).toBeNull();
    expect(pathDrilldownKind('/albums')).toBeNull();
    expect(pathDrilldownKind('/artists')).toBeNull();
  });

  it('keeps desktop sidebar visible on direct landing when no DrilldownRailPortal is mounted (e.g., Listener on /plans)', () => {
    // Listener lacks library.edit: guarded('/plans') renders <NotAvailable /> without a portal.
    expect(effectiveDrilldownKind(pathDrilldownKind('/plans'), null)).toBeNull();
    expect(effectiveDrilldownKind(pathDrilldownKind('/plans/123'), null)).toBeNull();
    // Before lazy SettingsPage mounts its portal, main sidebar remains visible (never blank).
    expect(effectiveDrilldownKind(pathDrilldownKind('/settings/account'), null)).toBeNull();
  });

  it('activates drilldown once matching DrilldownRailPortal mounts and clears when navigating out', () => {
    // Direct land on Settings -> portal mounts
    expect(effectiveDrilldownKind(pathDrilldownKind('/settings/account'), 'settings')).toBe('settings');
    // Navigate out to /albums -> clears immediately even before portal unmount effect runs
    expect(effectiveDrilldownKind(pathDrilldownKind('/albums'), 'settings')).toBeNull();
    expect(effectiveDrilldownKind(pathDrilldownKind('/'), 'settings')).toBeNull();

    // Navigate into Care -> portal mounts
    expect(effectiveDrilldownKind(pathDrilldownKind('/work'), 'care')).toBe('care');
    expect(effectiveDrilldownKind(pathDrilldownKind('/plans'), 'care')).toBe('care');
    // Navigate from Care -> Settings before Care portal unmounts: never shows stale care rail
    expect(effectiveDrilldownKind(pathDrilldownKind('/settings/account'), 'care')).toBeNull();
    // Navigate out of Care -> browse route
    expect(effectiveDrilldownKind(pathDrilldownKind('/artists'), 'care')).toBeNull();
    // Portal unmounts -> null
    expect(effectiveDrilldownKind(pathDrilldownKind('/work'), null)).toBeNull();
  });

  it('Layout never seeds drilldownKind from pathDrilldown and resets it when leaving drilldown paths', () => {
    const tsx = readFileSync(new URL('./Layout.tsx', import.meta.url), 'utf8');
    expect(tsx).toMatch(/useState<DrilldownKind \| null>\(null\)/);
    expect(tsx).not.toMatch(/useState<DrilldownKind \| null>\(\(\) => pathDrilldown\)/);
    expect(tsx).not.toMatch(/drilldownKind \?\? pathDrilldown/);
    expect(tsx).toMatch(/if \(pathDrilldown === null\) setDrilldownKind\(null\)/);
    expect(tsx).toMatch(/effectiveDrilldownKind\(pathDrilldown, drilldownKind\)/);
  });
});
