/**
 * Your settings › Account › Security on the settings layout (spec §6):
 * groups in order, help behind `?`, Off and On instead of a checkbox.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TerminalSessionView } from '@tagave/shared';
import { SecurityView, askSignOutTerminal, terminalErrorLine, trustedDevicesErrorLine } from './SettingsSecurityPage';
import { SECURITY_KEY, TERMINALS_KEY, fetchTerminals, refreshSecurity, signOutTerminalOptions } from './useSecurity';
import type { SecurityStatus } from './securityModel';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  del: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock('../../lib/api/api', () => ({ api: { get: (...a: unknown[]) => mocks.get(...a), delete: (...a: unknown[]) => mocks.del(...a) } }));
vi.mock('../../ui/primitives', async (orig) => ({ ...(await orig<object>()), confirmDialog: (o: unknown) => mocks.confirm(o) }));

const data: SecurityStatus = {
  config: { publicUrl: 'https://music.example.com', passkeysAvailable: true },
  password: { set: true, changedAt: '2026-10-01T10:00:00.000Z' },
  twoFactor: { enabled: true, backupCodesLeft: 7 },
  passkeys: [],
  trustedDevices: [
    { id: 'd1', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', ipAddress: null, createdAt: '2026-11-01T10:00:00.000Z', lastUsedAt: '2026-11-19T10:00:00.000Z', expiresAt: '2026-12-01T10:00:00.000Z', current: true },
  ],
};

const render = (status: SecurityStatus = data) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><SecurityView data={status} email="robin@example.com" /></QueryClientProvider>);
/** The markup with every closed help region taken out. */
const visible = (html: string) => html.replace(/<div[^>]*hidden=""[^>]*>[\s\S]*?<\/div>/g, '');

describe('Your settings › Account › Security', () => {
  it('merges passkeys, authenticator app, and backup codes under Sign-in protection with dot health meta', () => {
    const html = render();
    const at = (title: string) => html.indexOf(`<section aria-label="${title}"`);
    expect(at('Sign-in protection')).toBeGreaterThan(-1);
    expect(at('Sign-in protection')).toBeLessThan(at('Trusted devices'));
    expect(at('Trusted devices')).toBeLessThan(at('Password'));
    // Self-echoing single-row groups are gone
    expect(at('Sign-in')).toBe(-1);
    expect(at('Authenticator app')).toBe(-1);
    expect(at('Backup codes')).toBe(-1);
    // Health dot sits right in Sign-in protection's group meta
    expect(html).toContain('1 factor, 7 backup codes');
    expect(html).toMatch(/_dot_/);
    // Rows appear in order inside Sign-in protection
    expect(html.indexOf('>Authenticator app<')).toBeLessThan(html.indexOf('>Backup codes<'));
    expect(html).not.toMatch(/<h2/);
  });

  it('values, not sentences, and empty Trusted devices uses quiet meta without echoing its heading', () => {
    const html = render();
    expect(html).toContain('7 of 10 left');
    expect(html).toMatch(/>On</);
    expect(html).toContain('Turn off');
    const off = render({ ...data, twoFactor: { enabled: false, backupCodesLeft: null }, trustedDevices: [] });
    expect(off).toContain('No second factor');
    expect(off).toContain('Not set');
    expect(off).toContain('Set up');
    expect(off).toMatch(/>None</);
    expect(off).not.toContain('data-setting-label="Backup codes"');
    // Trusted devices empty state shows None in meta, not a duplicate "Trusted devices" row
    expect(off).not.toContain('data-setting-label="Trusted devices"');
  });

  it('help, not hints', () => {
    const html = render();
    expect(visible(html)).not.toContain('also forgets trusted devices');
    expect(visible(html)).not.toContain('At least 12 characters');
    expect(html).toContain('also forgets trusted devices and backup codes');
    expect(html).toContain('At least 12 characters');
  });

  it('Sign out other devices is a crisp checkbox tied to Change password (never a fake instant-save switch), and Change password hides until ready', () => {
    const html = render();
    expect(html).toContain('type="checkbox"');
    expect(html).not.toMatch(/role="radiogroup" aria-label="Sign out other devices"/);
    expect(html).not.toContain('Change password');
    // Password validation slots use fieldStack so errors stack beneath inputs without horizontal shift
    expect(html).toMatch(/_fieldStack_/);
  });
});

const MIN = 60_000;
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const studio: TerminalSessionView = { id: 'b1f0c2a4-0000-4000-8000-000000000001', name: 'tagave on studio', createdAt: ago(12 * DAY), lastSeenAt: ago(2 * MIN), current: false };
const laptop: TerminalSessionView = { id: 'b1f0c2a4-0000-4000-8000-000000000002', name: 'tagave on deniz-mbp', createdAt: ago(40 * DAY), lastSeenAt: ago(3 * DAY), current: false };

/** SecurityView with the terminals already loaded. */
const renderWith = (terminals: TerminalSessionView[], status: SecurityStatus = data) => {
  const client = new QueryClient();
  client.setQueryData(TERMINALS_KEY, terminals);
  return renderToStaticMarkup(<QueryClientProvider client={client}><SecurityView data={status} email="robin@example.com" /></QueryClientProvider>);
};
/** The Trusted devices group's markup. */
const trusted = (html: string) => {
  const from = html.indexOf('<section aria-label="Trusted devices"');
  return html.slice(from, html.indexOf('</section>', from));
};

describe('Your settings › Account › Security: terminals in Trusted devices', () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.del.mockReset();
    mocks.confirm.mockReset();
  });

  it('lists the terminals from GET /me/terminals with the name and last seen', async () => {
    mocks.get.mockResolvedValue({ terminals: [studio, laptop] });
    await expect(fetchTerminals()).resolves.toEqual([studio, laptop]);
    expect(mocks.get).toHaveBeenCalledWith('/me/terminals');

    const group = trusted(renderWith([studio, laptop]));
    // one group: the browser first, then the terminals, badged
    expect(group).toContain('This device');
    expect(group.indexOf('>Forget<')).toBeLessThan(group.indexOf('tagave on studio'));
    expect(group.indexOf('tagave on studio')).toBeLessThan(group.indexOf('tagave on deniz-mbp'));
    expect(group).toContain('2 min ago');
    expect(group).toContain('3 d ago');
    expect(group.match(/>Terminal</g)).toHaveLength(2);
    expect(group.match(/>Sign out</g)).toHaveLength(2);
    expect(renderWith([studio])).not.toContain('<section aria-label="Terminals"');
  });

  it('a refresh after a password change asks for the terminals again too', async () => {
    const client = new QueryClient();
    client.setQueryData(SECURITY_KEY, data);
    client.setQueryData(TERMINALS_KEY, [studio]);
    await refreshSecurity(client);
    expect(client.getQueryState(SECURITY_KEY)?.isInvalidated).toBe(true);
    expect(client.getQueryState(TERMINALS_KEY)?.isInvalidated).toBe(true);
  });

  it('the terminal making the request says This terminal', () => {
    const group = trusted(renderWith([{ ...studio, current: true }, laptop]));
    expect(group).toContain('>This terminal<');
    expect(group.match(/>Terminal</g)).toHaveLength(1);
  });

  it('Sign out asks first (the Forget confirm), then signs that terminal out', async () => {
    const signOut = vi.fn();
    mocks.confirm.mockResolvedValueOnce(false);
    await askSignOutTerminal(studio.id, false, signOut);
    expect(signOut).not.toHaveBeenCalled();
    expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Sign out that terminal?', confirmLabel: 'Sign out', tone: 'danger' }));

    mocks.confirm.mockResolvedValueOnce(true);
    await askSignOutTerminal(studio.id, false, signOut);
    expect(signOut).toHaveBeenCalledWith(studio.id);

    // the current one (only a terminal's own request sees it) asks about this terminal
    mocks.confirm.mockResolvedValueOnce(true);
    await askSignOutTerminal(laptop.id, true, signOut);
    expect(mocks.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Sign out this terminal?' }));
    expect(signOut).toHaveBeenLastCalledWith(laptop.id);
  });

  it('signing out calls DELETE /me/terminals/:id and refreshes the list, also when it fails', async () => {
    const client = new QueryClient();
    const refresh = vi.spyOn(client, 'invalidateQueries');
    mocks.del.mockResolvedValue({ ok: true });
    await new MutationObserver(client, signOutTerminalOptions(client)).mutate(studio.id);
    expect(mocks.del).toHaveBeenCalledWith(`/me/terminals/${studio.id}`);
    expect(refresh).toHaveBeenCalledWith({ queryKey: TERMINALS_KEY });

    refresh.mockClear();
    mocks.del.mockRejectedValue({ status: 404, title: 'Not Found', detail: 'No such terminal' });
    await new MutationObserver(client, signOutTerminalOptions(client)).mutate(laptop.id).catch(() => undefined);
    expect(refresh).toHaveBeenCalledWith({ queryKey: TERMINALS_KEY });
  });

  it('a failed sign-out shows a fixed line, never the server text; gone already shows nothing', () => {
    expect(terminalErrorLine({ status: 404, title: 'Not Found', detail: 'No such terminal' })).toBeNull();
    expect(terminalErrorLine({ status: 500, title: 'Internal', detail: 'boom: db down' })).toBe('Could not sign out that terminal.');
    expect(terminalErrorLine(new Error('Failed to fetch'))).toBe('Could not sign out that terminal.');
  });

  it('terminals that did not load: the browsers still show, with the fixed line', () => {
    // a failed load as the page holds it (no retry while rendering)
    const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
    client.getQueryCache().build(client, { queryKey: TERMINALS_KEY, queryFn: fetchTerminals })
      .setState({ status: 'error', error: new Error('db down'), fetchStatus: 'idle', data: undefined });
    const group = trusted(renderToStaticMarkup(<QueryClientProvider client={client}><SecurityView data={data} email="robin@example.com" /></QueryClientProvider>));
    expect(group).toContain('>Forget<');
    expect(group).toContain('Could not load terminals.');
    expect(group).not.toContain('db down');
  });

  it('the status line: a Sign out 404 has none of its own and falls through to terminals that did not load', () => {
    const notFound = { status: 404, title: 'Not Found', detail: 'No such terminal' };
    const boom = { status: 500, title: 'Internal', detail: 'boom' };
    expect(trustedDevicesErrorLine({ forgetError: null, signOutError: notFound, terminalsError: new Error('x'), terminalsLoaded: false })).toBe('Could not load terminals.');
    expect(trustedDevicesErrorLine({ forgetError: null, signOutError: notFound, terminalsError: null, terminalsLoaded: true })).toBeNull();
    expect(trustedDevicesErrorLine({ forgetError: null, signOutError: boom, terminalsError: new Error('x'), terminalsLoaded: false })).toBe('Could not sign out that terminal.');
    expect(trustedDevicesErrorLine({ forgetError: boom, signOutError: boom, terminalsError: null, terminalsLoaded: true })).toBe('Could not forget that device.');
    // loaded before, failing to refresh: the list stays, no line
    expect(trustedDevicesErrorLine({ forgetError: null, signOutError: null, terminalsError: new Error('x'), terminalsLoaded: true })).toBeNull();
  });

  it('no terminals: only the browsers; no browsers and no terminals: None', () => {
    const group = trusted(renderWith([]));
    expect(group).toContain('>Forget<');
    expect(group).not.toContain('Sign out');
    expect(group).not.toMatch(/>None</);
    expect(trusted(renderWith([], { ...data, trustedDevices: [] }))).toMatch(/>None</);
  });
});
