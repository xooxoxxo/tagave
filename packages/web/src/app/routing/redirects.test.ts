import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { moduleRowOf, moduleStates, redirectFor, type Redirect, type Who } from './redirects';
import { MOVED_SECTIONS } from '../../features/settings/moduleSettings';
import { PERSONAL_SECTIONS } from '../../features/settings/personalSections';
import { SERVER_SECTIONS } from '../../features/settings/settingsSections';
import { WORK_TABS } from '../../features/care/workTabs';

/*
 * Every legacy /you/* and moved /settings/* address redirects to its canonical
 * home under unified Settings (/settings/<section>) or Library care (/work),
 * carrying its query in one hop with replace: true.
 */
const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const OWNER: Who = { owner: true, hasSettings: true, editor: true };
const EDITOR: Who = { owner: false, hasSettings: true, editor: true };
const LISTENER: Who = { owner: false, hasSettings: false, editor: false };
const Q = { job: 'j1', note: 'kept' };
const ON = { autotagger: true, dj: true, 'listen-links': true, mc: true };
const OFF = { autotagger: false, dj: false, 'listen-links': false, mc: false };
const withModules = (who: Who, modules: Who['modules']): Who => ({ ...who, ...(modules && { modules }) });

/** Every target a test saw, checked against the real sections at the end. */
const seen: Redirect[] = [];
/** The redirect, its search the incoming one unless `expected` says otherwise. */
function go(pathname: string, search: Record<string, unknown> = Q, who?: Who, expected: Record<string, unknown> = search): Redirect {
  const r = redirectFor(pathname, search, who);
  expect(r, pathname).not.toBeNull();
  seen.push(r!);
  expect(r!.search).toEqual(expected);
  return r!;
}

describe('redirectFor', () => {
  it('legacy /you and /you/<section> redirect to unified /settings/* preserving query strings', () => {
    expect(go('/you').to).toBe('/settings');
    expect(go('/you/account', { oidc: 'linked' }).to).toBe('/settings/account');
    expect(go('/you/appearance').to).toBe('/settings/appearance');
    expect(go('/you/custom-theme').to).toBe('/settings/custom-theme');
    expect(go('/you/listening', { lastfm: 'connected', queued: '12' }).to).toBe('/settings/listening');
    expect(go('/you/dj').to).toBe('/settings/dj');
    expect(go('/you/listen-elsewhere').to).toBe('/settings/listen-elsewhere');
    expect(go('/you/connections', { linked: 'l1' }).to).toBe('/settings/connections');
    expect(go('/you/connections', { error: 'access_denied' }).to).toBe('/settings/connections');
    expect(go('/you/security').to).toBe('/settings/account');
    expect(go('/you/unknown').to).toBe('/settings');
  });

  it('/settings/security goes to /settings/account', () => {
    expect(go('/settings/security').to).toBe('/settings/account');
  });

  it('each MOVED_SECTIONS entry goes straight to canonical /settings/*', () => {
    const keys = Object.keys(MOVED_SECTIONS);
    expect(keys).toEqual(['playback']);
    for (const key of keys) {
      const r = go(`/settings/${key}`, {});
      expect(r.to).toMatch(/^\/settings\//);
      expect(r.to).toBe(MOVED_SECTIONS[key]);
      expect(redirectFor(r.to, {})).toBeNull();
      expect(redirectFor(r.to, {}, LISTENER)).toBeNull();
    }
    expect(go('/settings/playback', { lastfm: 'ok' }).to).toBe('/settings/listening');
  });

  it('a Music Connections return goes to /settings/connections for the owner too', () => {
    expect(go('/settings/modules/music-connections', { linked: 'l1' }).to).toBe('/settings/connections');
    expect(go('/settings/modules/music-connections', { error: 'access_denied' }).to).toBe('/settings/connections');
    expect(go('/settings/modules/music-connections', { linked: 'l1' }, OWNER).to).toBe('/settings/connections');
  });

  it('a Last.fm return goes to /settings/listening', () => {
    expect(go('/settings/modules/player', { lastfm: 'ok' }).to).toBe('/settings/listening');
    expect(go('/settings/modules/player', { lastfm: 'connected', queued: '3' }, OWNER).to).toBe('/settings/listening');
  });

  it('the owner keeps the Player, Lidarr and Books pages', () => {
    for (const modules of [undefined, ON, OFF]) {
      const who = withModules(OWNER, modules);
      expect(redirectFor('/settings/modules/player', {}, who)).toBeNull();
      expect(redirectFor('/settings/modules/lidarr', {}, who)).toBeNull();
      expect(redirectFor('/settings/modules/books', {}, who)).toBeNull();
      expect(redirectFor('/settings/modules', {}, who)).toBeNull();
    }
    expect(redirectFor('/settings/modules/player', {})).toBeNull();
  });

  it("a non-owner's Player page goes to /settings/listening", () => {
    for (const who of [LISTENER, EDITOR]) expect(go('/settings/modules/player', Q, who).to).toBe('/settings/listening');
    // the role rows wait for the role
    expect(redirectFor('/settings/modules/player', {})).toBeNull();
  });

  it("the Autotagger's settings page goes to its tab while on", () => {
    for (const who of [OWNER, EDITOR]) {
      expect(redirectFor('/settings/modules/autotagger', {}, withModules(who, { autotagger: true }))).toEqual({ to: '/work', search: { tab: 'autotagger' } });
      expect(go('/settings/modules/autotagger', Q, withModules(who, ON), { ...Q, tab: 'autotagger' }).to).toBe('/work');
    }
  });

  it("the Autotagger's settings page with the module off: Modules for the owner", () => {
    expect(go('/settings/modules/autotagger', Q, withModules(OWNER, { autotagger: false })).to).toBe('/settings/modules');
  });

  it("the Autotagger's settings page with the module off: Library care for editors, Settings for listeners", () => {
    expect(go('/settings/modules/autotagger', { ...Q, tab: 'autotagger' }, withModules(EDITOR, { autotagger: false }), Q).to).toBe('/work');
    expect(go('/settings/modules/autotagger', Q, withModules(LISTENER, { autotagger: false })).to).toBe('/settings');
  });

  it("a module row waits for the module's state", () => {
    expect(redirectFor('/settings/modules/autotagger', {})).toBeNull();
    for (const who of [OWNER, EDITOR, LISTENER]) {
      expect(redirectFor('/settings/modules/autotagger', {}, who)).toBeNull();
      expect(redirectFor('/settings/modules/autotagger', {}, withModules(who, { autotagger: null }))).toBeNull();
      expect(redirectFor('/settings/modules/dj', {}, withModules(who, { dj: null }))).toBeNull();
      expect(redirectFor('/settings/modules/listen-elsewhere', {}, who)).toBeNull();
      expect(redirectFor('/settings/modules/music-connections', {}, withModules(who, {}))).toBeNull();
    }
  });

  it("DJ, Listen elsewhere and Music Connections go to personal Settings while on, the owner's too", () => {
    for (const who of [OWNER, EDITOR, LISTENER]) {
      expect(go('/settings/modules/dj', Q, withModules(who, ON)).to).toBe('/settings/dj');
      expect(go('/settings/modules/listen-elsewhere', Q, withModules(who, ON)).to).toBe('/settings/listen-elsewhere');
      expect(go('/settings/modules/music-connections', Q, withModules(who, ON)).to).toBe('/settings/connections');
    }
  });

  it('DJ, Listen elsewhere and Music Connections with the module off', () => {
    const cases: Array<[string, string]> = [['/settings/modules/dj', 'dj'], ['/settings/modules/listen-elsewhere', 'listen-links'], ['/settings/modules/music-connections', 'mc']];
    for (const [path, id] of cases) {
      expect(go(path, Q, withModules(OWNER, { [id]: false })).to, path).toBe('/settings/modules');
      for (const who of [EDITOR, LISTENER]) expect(go(path, Q, withModules(who, { [id]: false })).to, path).toBe('/settings/account');
    }
  });

  it('moduleStates: null while the facets load, off when the server does not name one', () => {
    expect(moduleStates(null)).toEqual({ autotagger: null, dj: null, 'listen-links': null, mc: null });
    expect(moduleStates({ autotagger: true, dj: false })).toEqual({ autotagger: true, dj: false, 'listen-links': false, mc: false });
    expect(moduleRowOf('/settings/modules/autotagger/')).toBe('autotagger');
    expect(moduleRowOf('/settings/modules/player')).toBeNull();
  });

  it("a personal return goes to /settings/* whatever the module's state", () => {
    for (const who of [OWNER, EDITOR, LISTENER]) {
      expect(go('/settings/modules/music-connections', { linked: 'l1' }, withModules(who, OFF)).to).toBe('/settings/connections');
      expect(go('/settings/modules/player', { lastfm: 'ok' }, withModules(who, OFF)).to).toBe('/settings/listening');
    }
  });

  it('the switch-only module pages go to Modules', () => {
    for (const who of [undefined, OWNER, EDITOR, LISTENER]) {
      expect(go('/settings/modules/playlists', Q, who).to).toBe('/settings/modules');
      expect(go('/settings/modules/similar-artists', Q, who).to).toBe('/settings/modules');
    }
  });

  it('Genre mapping goes to its tab in one hop', () => {
    for (const who of [undefined, OWNER, EDITOR, LISTENER]) {
      expect(go('/settings/genre-mapping', Q, who, { ...Q, tab: 'genres' }).to).toBe('/work');
      expect(go('/settings/genres', Q, who, { ...Q, tab: 'genres' }).to).toBe('/work');
    }
    expect(redirectFor('/work', { tab: 'genres' })).toBeNull();
    expect(redirectFor('/work', { tab: 'genres' }, OWNER)).toBeNull();
  });

  it('Background activity keeps ?job=', () => {
    expect(redirectFor('/settings/activity', { job: 'j1' })).toEqual({ to: '/work', search: { job: 'j1', tab: 'activity' } });
    expect(redirectFor('/jobs', { job: 'j1' })).toEqual({ to: '/work', search: { job: 'j1', tab: 'activity' } });
    for (const who of [OWNER, EDITOR]) expect(go('/settings/activity', Q, who, { ...Q, tab: 'activity' }).to).toBe('/work');
    expect(go('/jobs', {}, undefined, { tab: 'activity' }).to).toBe('/work');
  });

  it('a stray tab is replaced', () => {
    expect(go('/jobs', { tab: 'review' }, undefined, { tab: 'activity' }).to).toBe('/work');
    expect(go('/settings/genre-mapping', { tab: 'activity', job: 'j1' }, undefined, { tab: 'genres', job: 'j1' }).to).toBe('/work');
  });

  it('unified /settings stays for every role; non-owner /settings/modules goes to /settings/account', () => {
    for (const who of [undefined, OWNER, EDITOR, LISTENER]) {
      expect(redirectFor('/settings', {}, who)).toBeNull();
    }
    expect(go('/settings/modules', Q, LISTENER).to).toBe('/settings/account');
    expect(go('/settings/modules', Q, EDITOR).to).toBe('/settings/account');
    expect(redirectFor('/settings/modules', {})).toBeNull();
    expect(redirectFor('/settings/tag-writing', {}, EDITOR)).toBeNull();
  });

  it('/settings/system and /settings/storage go to Status', () => {
    expect(go('/settings/system').to).toBe('/settings/status');
    expect(go('/settings/storage').to).toBe('/settings/status');
  });

  it('/settings/deleting goes to Library', () => {
    expect(go('/settings/deleting').to).toBe('/settings/library');
  });

  it('/settings/providers goes to Modules', () => {
    expect(go('/settings/providers').to).toBe('/settings/modules');
  });

  it('/settings/users goes to People', () => {
    expect(go('/settings/users').to).toBe('/settings/people');
  });

  it('/settings/metadata goes to Tag writing', () => {
    expect(go('/settings/metadata').to).toBe('/settings/tag-writing');
  });

  it('old chains are one hop', () => {
    expect(go('/settings/tag-writes').to).toBe('/settings/tag-writing');
    expect(go('/settings/following').to).toBe('/settings/follow-rules');
    expect(go('/settings/scan-roots').to).toBe('/settings/library');
    for (const from of ['/you', '/you/account', '/you/connections', '/settings/tag-writes', '/settings/following', '/settings/scan-roots', '/settings/genres', '/settings/genre-mapping', '/settings/activity', '/jobs']) {
      const r = redirectFor(from, {})!;
      expect(redirectFor(r.to, r.search, withModules(OWNER, ON)), from).toBeNull();
    }
  });

  it('every canonical personal and server section is left alone', () => {
    for (const who of [undefined, OWNER, EDITOR, LISTENER]) {
      for (const s of PERSONAL_SECTIONS) expect(redirectFor(`/settings/${s.value}`, { linked: 'l1', lastfm: 'ok' }, who)).toBeNull();
    }
    for (const who of [undefined, OWNER, EDITOR]) {
      for (const s of SERVER_SECTIONS) {
        if (s.value === 'modules' && who === EDITOR) continue;
        expect(redirectFor(`/settings/${s.value}`, {}, who), s.value).toBeNull();
      }
    }
  });

  it('a trailing slash is the same address', () => {
    expect(go('/settings/users/').to).toBe('/settings/people');
    expect(go('/you/').to).toBe('/settings');
    expect(go('/settings/modules/player/', { lastfm: 'ok' }).to).toBe('/settings/listening');
  });

  it('every target is a real section', () => {
    expect(seen.length).toBeGreaterThan(0);
    const personal = new Set(PERSONAL_SECTIONS.map((s) => `/settings/${s.value}`));
    const server = new Set(SERVER_SECTIONS.map((s) => `/settings/${s.value}`));
    const tabs = new Set<unknown>(WORK_TABS);
    for (const { to, search } of seen) {
      const work = to === '/work' && (search['tab'] === undefined || tabs.has(search['tab']));
      expect(to === '/settings' || personal.has(to) || server.has(to) || to === '/settings/modules' || work, to).toBe(true);
    }
  });

  it('the router replaces, never pushes', () => {
    const router = source('../router.tsx');
    const uses = [...router.matchAll(/redirectFor\(/g)];
    expect(uses.length).toBeGreaterThan(0);
    for (const m of uses) {
      const after = router.slice(m.index!, m.index! + 400);
      expect(after).toMatch(/throw redirect\(\{[^}]*replace: true[^}]*\}\)/);
    }
    expect(router).not.toMatch(/MOVED_SECTIONS/);
    expect(router).not.toMatch(/path: '\/settings\/(providers|system|scan-roots|tag-writes|genres|following)'/);
    const jobs = router.slice(router.indexOf('const jobsOldRoute'));
    expect(jobs.slice(0, jobs.indexOf('});'))).toMatch(/beforeLoad: redirectMoved/);
    expect(router).not.toMatch(/section: 'activity'/);
    const page = source('../../features/settings/SettingsPage.tsx');
    expect(page).toMatch(/redirectFor\(/);
    expect(page).toMatch(/<Navigate\b[^>]*\breplace\b[^>]*\/>/);
  });
});
