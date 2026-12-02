/**
 * Dedicated SettingsRail & SettingsSearch (§4.2):
 * - Desktop rail: "← Back to tagave" (to last non-settings route), 34px flat
 *   search input with "/" hint & explicit "×" clear button, PERSONAL & SERVER
 *   groups, owner update dot on Updates.
 * - Role gating: Listener has NO "Server" heading; Editor has Tag writing &
 *   Follow rules; Owner has all 8 Server sections.
 * - Cross-scope search: Personal, Server, Module sub-pages, and quiet
 *   Autotagger Library care cross-link.
 * - Phone/tablet list variant omits Back to tagave and shows chevrons.
 */
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import { SettingsRail } from './SettingsRail';
import { searchSettings } from './settingsIndex';
import { settingsNav, personalNav } from './settingsSections';

const ALL_MODS = { player: true, dj: true, listenElsewhere: true, connections: true };

async function withRouter(children: ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => <>{children}</> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe('SettingsRail', () => {
  it('links Back to tagave to the remembered non-settings route and marks active section', async () => {
    const html = await withRouter(
      <SettingsRail
        returnTo={{ pathname: '/albums', search: { sort: 'recent' } }}
        query=""
        onQueryChange={() => undefined}
        hits={searchSettings('', { personal: personalNav(ALL_MODS), server: settingsNav('owner'), canCare: true, autotaggerOn: true })}
        current="account"
        updateAvailable
      />,
    );
    expect(html).toContain('href="/albums?sort=recent"');
    expect(html).toContain('Back to tagave');
    expect(html).toContain('>Personal</p>');
    expect(html).toContain('>Server</p>');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('aria-label="Update available"');
    expect(html).toContain('>/</kbd>');
    expect(html).not.toContain('aria-label="Clear search"');
  });

  it('hides Server heading completely for Listeners', async () => {
    const html = await withRouter(
      <SettingsRail
        query=""
        onQueryChange={() => undefined}
        hits={searchSettings('', { personal: personalNav(ALL_MODS), server: settingsNav('listener'), canCare: false, autotaggerOn: false })}
        current="account"
      />,
    );
    expect(html).toContain('>Personal</p>');
    expect(html).not.toContain('>Server</p>');
  });

  it('shows cross-scope search matches (module sub-page + Autotagger cross-link) and explicit clear button', async () => {
    const autoHtml = await withRouter(
      <SettingsRail
        query="autotagger"
        onQueryChange={() => undefined}
        hits={searchSettings('autotagger', { personal: personalNav(ALL_MODS), server: settingsNav('owner'), canCare: true, autotaggerOn: true })}
        current="account"
      />,
    );
    expect(autoHtml).toContain('aria-label="Clear search"');
    expect(autoHtml).not.toContain('>/</kbd>');
    expect(autoHtml).toContain('Open in Library care ↗');
    expect(autoHtml).toContain('href="/work?tab=autotagger"');

    const bitrateHtml = await withRouter(
      <SettingsRail
        query="bitrate"
        onQueryChange={() => undefined}
        hits={searchSettings('bitrate', { personal: personalNav(ALL_MODS), server: settingsNav('owner'), canCare: true, autotaggerOn: true })}
        current="account"
      />,
    );
    expect(bitrateHtml).toContain('href="/settings/modules/player"');
    expect(bitrateHtml).toContain('Modules / Player · Bitrate');
  });

  it('phone list variant omits Back to tagave and disables slash shortcut', async () => {
    const html = await withRouter(
      <SettingsRail
        variant="list"
        query=""
        onQueryChange={() => undefined}
        hits={searchSettings('', { personal: personalNav(ALL_MODS), server: settingsNav('owner'), canCare: true, autotaggerOn: true })}
        current={null}
      />,
    );
    expect(html).not.toContain('Back to tagave');
    expect(html).not.toContain('>/</kbd>');
    expect(html).not.toContain('aria-current="page"');
  });
});
