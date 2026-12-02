/**
 * Personal sections inside unified Settings (/settings/account, appearance,
 * custom-theme, listening, dj, listen-elsewhere, connections) and legacy
 * /you/* redirects (router.tsx).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('Personal sections inside unified Settings', () => {
  it('Account & security holds Account and Security', () => {
    const tsx = source('./SettingsPage.tsx');
    const account = tsx.slice(tsx.indexOf("section === 'account'"));
    const branch = account.slice(0, account.indexOf('\n'));
    expect(branch).toMatch(/<SettingsAccountPage \/><SettingsSecurityPage \/>/);
    expect(tsx).not.toMatch(/section === 'security'/);
  });

  it('Appearance has no Maintenance', () => {
    const tsx = source('./AppearanceSection.tsx');
    expect(tsx).not.toContain('Maintenance');
    expect(tsx).not.toContain('useMaintenance');
    expect(tsx).not.toContain('library.edit');
  });

  it('no Off placeholder for personal modules: off redirects to /settings/account', () => {
    const tsx = source('./SettingsPage.tsx');
    expect(tsx).not.toContain('YouModuleOff');
    expect(tsx).toMatch(/personalGate\(/);
    expect(tsx).toMatch(/<Navigate\b[^>]*to="\/settings\/\$section" params=\{\{ section: 'account' \}\}[^>]*\breplace\b[^>]*\/>/);
  });

  it('no module section passes heading', () => {
    const tsx = source('./SettingsPage.tsx');
    expect(tsx).not.toContain('heading={false}');
    for (const file of ['./SettingsListeningPage.tsx', './SettingsListenElsewherePage.tsx', './SettingsConnectionsPage.tsx']) {
      expect(source(file), file).not.toMatch(/\bheading\??:/);
    }
  });

  it('legacy /you and /you/$section routes redirect via redirectMoved', () => {
    const router = source('../../app/router.tsx');
    expect(router).not.toContain('YouPage');
    expect(router).toMatch(/path: '\/you',\s*beforeLoad: redirectMoved/);
    expect(router).toMatch(/path: '\/you\/\$section',\s*beforeLoad: redirectMoved/);
  });

  it('Custom theme on a phone opens at /settings/custom-theme', () => {
    expect(source('../../ui/themes/ThemeSetting.tsx')).toMatch(/to: '\/settings\/\$section', params: \{ section: CUSTOM_THEME_SECTION \}/);
  });
});
