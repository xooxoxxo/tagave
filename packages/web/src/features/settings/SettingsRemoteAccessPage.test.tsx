/**
 * Settings › Remote access: the Cloudflare guide and the form while the
 * tunnel is off, the rows while it is on, the run while it runs (and the
 * sign-in it waits for), and the installer commands without a usable updater.
 */
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { tunnelEnableSchema, type TunnelView } from '@tagave/shared';
import {
  SIGNED_OUT_POLL_MS, confirmAt, confirmUntil, isSignInAgain, movedAddress, playerLocalDefault, postTunnelAction, rememberConfirmBy, signedOutAddress, toConfirm,
  tunnelBody, tunnelError, tunnelPollMs,
} from './useTunnel';
import { RemoteAccessView, TurnOffFields, routeHost, submitForm, tunnelChanges, turnOffAfter, turnOffInitial, type RemoteAccessViewProps } from './SettingsRemoteAccessPage';
import { settingsNav } from './settingsSections';
import { searchSettings } from './settingsIndex';
import { HOME, NOT_CONNECTED_VIEW, NOW, OFF_VIEW, ON_VIEW, PUBLIC, tunnelRun } from '../../stories/tunnelFixtures';

const TOKEN = 'eyJhIjoiMDAwMDAwMDAwMDAwMDAwMDAwMDAwIn0=';
const noop = () => undefined;
const render = (p: Partial<RemoteAccessViewProps> & { view: TunnelView }) =>
  renderToStaticMarkup(<RemoteAccessView origin={HOME} now={NOW} onEnable={noop} onTurnOff={noop} onDismiss={noop} {...p} />);
/** The Off | On control named `label`: 'on' or 'off' as checked, null when it is not there. */
const offOn = (html: string, label: string): 'on' | 'off' | null => {
  const at = html.indexOf(`role="radiogroup" aria-label="${label}"`);
  if (at < 0) return null;
  const radios = [...html.slice(at).matchAll(/<input[^>]*type="radio"[^>]*>/g)].slice(0, 2).map((m) => m[0]);
  const checked = radios.filter((r) => /checked=""/.test(r));
  expect(checked, `one checked option in ${label}`).toHaveLength(1);
  return /value="on"/.test(checked[0]!) ? 'on' : 'off';
};
/** The markup of the field whose label is `label`, up to the next field. */
const field = (html: string, label: string) => {
  const start = html.indexOf(`>${label}<`);
  return start < 0 ? '' : html.slice(start, html.indexOf('</div>', start));
};

describe('the tunnel is off', () => {
  it('shows the status, steps 1 to 3 and Copy for http://app:3000', () => {
    const html = render({ view: OFF_VIEW });
    expect(html).toContain('Tunnel off');
    expect(html).toContain(HOME);
    for (const step of ['Create the tunnel', 'Add the route', 'Paste the token and address']) expect(html).toContain(step);
    expect(html).toContain('Networking › Tunnels › Create a tunnel');
    expect(html).toContain('Back in Networking › Tunnels, click the tunnel&#x27;s name, then its Routes tab › Add route › Published application. Not Networking › Routes.');
    expect(html).toMatch(/http:\/\/app:3000<\/code>.*?>Copy</);
    expect(html).toContain('In Cloudflare');
    expect(html).toContain('In tagave');
  });

  it('the token field is a password field, autocomplete off; the address a url field', () => {
    const html = render({ view: OFF_VIEW });
    expect(field(html, 'Tunnel token')).toMatch(/type="password"/);
    expect(field(html, 'Tunnel token')).toMatch(/autocomplete="new-password"/i);
    expect(field(html, 'Address')).toMatch(/type="url"/);
    expect(html).toContain('>Turn on<');
  });

  it('the route has one Subdomain + Domain row, the whole host name, once an address is typed', () => {
    expect(routeHost('')).toBeNull();
    expect(routeHost('not an address')).toBeNull();
    expect(routeHost(' HTTPS://Music.Example.com/ ')).toBe('music.example.com');
    expect(routeHost('https://example.co.uk')).toBe('example.co.uk');
    expect(render({ view: OFF_VIEW })).not.toContain('Subdomain');
    expect(render({ view: OFF_VIEW, initial: { address: 'https://tagave.example.co.uk' } })).toMatch(/<dt>Subdomain \+ Domain<\/dt><dd[^>]*>tagave\.example\.co\.uk<\/dd><dt>Path</);
  });

  it('Player port on this computer only: only while the player runs, checked when the bind is local (R6)', () => {
    expect(playerLocalDefault(null)).toBe(true);
    expect(playerLocalDefault('')).toBe(true);
    for (const b of ['127.0.0.1', '127.0.0.2', 'localhost', 'LOCALHOST', '::1', ' [::1] ']) expect(playerLocalDefault(b)).toBe(true);
    expect(playerLocalDefault('0.0.0.0')).toBe(false);
    expect(playerLocalDefault('192.168.1.10')).toBe(false);
    const label = 'Player port on this computer only';
    expect(offOn(render({ view: OFF_VIEW }), label)).toBe('on');
    expect(offOn(render({ view: { ...OFF_VIEW, playerBind: '127.0.0.1' } }), label)).toBe('on');
    expect(offOn(render({ view: { ...OFF_VIEW, playerBind: '0.0.0.0' } }), label)).toBe('off');
    // Settings' Off | On, never a checkbox
    expect(render({ view: OFF_VIEW })).not.toContain('type="checkbox"');
    expect(render({ view: { ...OFF_VIEW, playerOn: false } })).not.toContain('Player port on this computer only');
  });

  it('submit sends the normalised address and the token alone, then clears the token field', async () => {
    const out = submitForm({ address: ' HTTPS://Music.Example.com/ ', token: `sudo cloudflared service install ${TOKEN}\r\n`, playerLocalOnly: true }, OFF_VIEW, 'new');
    expect(out.errors).toEqual({});
    expect(out.next.token).toBe('');
    expect(out.input).toEqual({ action: 'enable', publicUrl: ' HTTPS://Music.Example.com/ ', token: `sudo cloudflared service install ${TOKEN}\r\n`, playerLocalOnly: true });
    const post = vi.fn(async () => ({ run: tunnelRun('enable', 'preflight') }));
    await postTunnelAction(out.input!, post);
    expect(post).toHaveBeenCalledWith('/tunnel/enable', { publicUrl: PUBLIC, token: TOKEN, playerLocalOnly: true });
  });

  it('an address that is not https, or a missing first token, is refused under its field before anything is sent', () => {
    const bad = submitForm({ address: 'http://music.example.com/x', token: TOKEN, playerLocalOnly: true }, OFF_VIEW, 'new');
    expect(bad.input).toBeNull();
    expect(bad.errors.publicUrl).toMatch(/https address/);
    expect(bad.next.token).toBe('');
    const none = submitForm({ address: PUBLIC, token: '  ', playerLocalOnly: false }, OFF_VIEW, 'new');
    expect(none.input).toBeNull();
    expect(none.errors.token).toMatch(/Paste the tunnel token/);
  });

  it('a 400 naming the token shows under Tunnel token; the guard beside Turn on', () => {
    expect(tunnelError({ status: 400, title: 'Bad Request', detail: 'Paste the tunnel token or the install command from Cloudflare', field: 'token' }))
      .toEqual({ field: 'token', text: 'Paste the tunnel token or the install command from Cloudflare' });
    expect(tunnelError({ status: 409, title: 'Add a password first', detail: 'Your passkeys only work at 192.168.1.10.' }))
      .toEqual({ field: null, text: 'Add a password first: Your passkeys only work at 192.168.1.10.' });
    const html = render({ view: OFF_VIEW, errors: { token: 'Paste the tunnel token or the install command from Cloudflare' } });
    expect(field(html, 'Tunnel token')).toContain('Paste the tunnel token or the install command from Cloudflare');
    expect(field(html, 'Address')).not.toContain('Paste the tunnel token');
    const guard = render({ view: OFF_VIEW, refusal: 'Add a password first: Your passkeys only work at 192.168.1.10.' });
    expect(guard).toMatch(/>Turn on<.*Add a password first: Your passkeys only work at 192\.168\.1\.10\./s);
  });
});

describe('at the retired address', () => {
  const running = { ...OFF_VIEW, run: tunnelRun('enable', 'switch') };
  const ended = { ...ON_VIEW, run: tunnelRun('enable', 'verify', 'succeeded') };
  const soon = Date.parse(ended.run.finishedAt!) + 60_000;

  it('movedAddress: the run’s address while it runs and for 10 minutes after it succeeded, never at that address itself', () => {
    expect(movedAddress(running, HOME, NOW)).toBe(PUBLIC);
    expect(movedAddress(running, `${PUBLIC}:443`, NOW)).toBeNull();
    expect(movedAddress(ended, HOME, soon)).toBe(PUBLIC);
    expect(movedAddress(ended, HOME, soon + 10 * 60_000)).toBeNull();
    expect(movedAddress({ ...OFF_VIEW, run: tunnelRun('enable', 'reach', 'rolled_back') }, HOME, soon)).toBeNull();
    expect(movedAddress(undefined, HOME, NOW)).toBeNull();
    expect(signedOutAddress(ended, { status: 401 }, HOME, soon)).toBe(PUBLIC);
    expect(signedOutAddress(ended, { status: 502 }, HOME, soon)).toBeNull();
  });

  it('signed out after the run ended: where to sign in, and nothing that needs a session', () => {
    const html = render({ view: ended, signedOut: PUBLIC });
    expect(html).toContain(`href="${PUBLIC}/settings/remote-access"`);
    expect(html).not.toMatch(/Replace token|Turn off</);
  });
});

describe('the Changes list', () => {
  const texts = (view: TunnelView, origin = HOME, playerLocalOnly: boolean | null = true) =>
    tunnelChanges({ view, address: PUBLIC, origin, newToken: true, playerLocalOnly }).map((c) => `${c.before}${c.value ?? ''}${c.after ?? ''}`);

  it('the new address, the sign-in that ends over http, the passkeys, the token sent over http', () => {
    expect(texts(OFF_VIEW)).toEqual([
      `tagave's address: ${PUBLIC}`,
      `Sign-in at ${HOME}: ends`,
      'Passkeys: add again at the new address',
      'Player port: this computer only',
      'Tunnel token: sent over http on your network',
    ]);
  });

  it('who else the new address affects: phone apps, passkey-only people, the login service and open joining', () => {
    const all = texts({ ...OFF_VIEW, phonePeople: 2, passkeyOnlyPeople: 1, oidcOnlyPeople: 3, oidc: true, openJoining: true });
    expect(all).toContain(`Phone apps: 2 people can sign in at ${PUBLIC}`);
    expect(all).toContain('1 person signs in with passkeys only');
    expect(all).toContain('3 people sign in through the login service only');
    expect(all).toContain(`Login service redirect URI: ${PUBLIC}/api/auth/callback/oidc`);
    expect(all).toContain('Login service: anyone it lets in joins');
    const group = texts({ ...OFF_VIEW, oidc: true, openJoining: true, joinGroup: 'family' });
    expect(group).toContain('Login service: people in family can join');
    expect(group.join()).not.toContain('anyone');
  });

  it('the player port as it will be, and whether it changes; null: Replace token and Change address', () => {
    const port = (playerBind: string | null, choice: boolean | null) => texts({ ...OFF_VIEW, playerBind }, HOME, choice).find((l) => l.startsWith('Player port'));
    expect(port(null, true)).toBe('Player port: this computer only');
    expect(port('192.168.1.10', true)).toBe('Player port: this computer only');
    expect(port('[::1]', false)).toBe('Player port: your whole network');
    expect(port(null, false)).toBe('Player port: your whole network (no change)');
    expect(port('192.168.1.10', false)).toBe('Player port: 192.168.1.10 (no change)');
    for (const b of ['[::1]', 'LOCALHOST', '127.0.0.2']) {
      expect(port(b, true)).toBe('Player port: this computer only (no change)');
      expect(port(b, null)).toBe('Player port: this computer only (no change)');
    }
    expect(port('192.168.1.10', null)).toBe('Player port: 192.168.1.10 (no change)');
    for (const b of [null, '', '0.0.0.0', '[::]']) expect(port(b, null)).toBe('Player port: your whole network (no change)');
    expect(texts({ ...OFF_VIEW, playerOn: false }).join()).not.toContain('Player port');
    const replace = render({ view: { ...ON_VIEW, playerBind: '[::1]' }, origin: PUBLIC, editing: 'token' });
    expect(replace).toContain('Player port: this computer only (no change)');
  });

  it('the same host name: passkeys stay; the same address: nothing moves', () => {
    const view = { ...OFF_VIEW, publicUrl: 'http://music.example.com', passkeyOnlyPeople: 1, oidcOnlyPeople: 1, oidc: true };
    const same = texts(view, 'http://music.example.com').join('\n');
    expect(same).not.toMatch(/[Pp]asskeys/);
    expect(same).toMatch(/login service only/);
    expect(same).toMatch(/redirect URI/);
    const still = texts({ ...view, publicUrl: `${PUBLIC}:443` }, PUBLIC).join('\n');
    expect(still).not.toMatch(/tagave's address|[Pp]asskeys|login service only|redirect URI/);
  });

  it('none of the http lines on https, nothing for nobody', () => {
    const https = texts(OFF_VIEW, 'https://old.example.com');
    expect(https.join('\n')).not.toMatch(/Sign-in at|sent over http/);
    expect(https.join('\n')).not.toMatch(/Phone apps|passkeys only|Login service/);
  });

  it('is rendered under the form once the address is typed, with the installer command over http', () => {
    const html = render({ view: { ...OFF_VIEW, phonePeople: 2, openJoining: true }, initial: { address: PUBLIC } });
    expect(html).toContain('Changes');
    expect(html).toContain('Phone apps: 2 people can sign in at');
    expect(html).toContain('Login service: anyone it lets in joins');
    expect(html).toContain(`./install-tagave.sh enable-tunnel --public-url ${PUBLIC}`);
    expect(render({ view: OFF_VIEW })).not.toContain('Changes');
  });
});

describe('the tunnel is on', () => {
  it('shows Connected, the address, the token’s date and its actions', () => {
    const html = render({ view: ON_VIEW, origin: PUBLIC });
    expect(html).toContain('Connected');
    expect(html).toContain('4 connections to Cloudflare');
    expect(html).toContain(PUBLIC);
    expect(html).toMatch(/Saved \d/);
    for (const label of ['Replace token', 'Change address', 'Turn off']) expect(html).toContain(`>${label}<`);
    expect(html).not.toContain('type="password"');
  });

  it('Not connected says so', () => {
    const html = render({ view: NOT_CONNECTED_VIEW, origin: PUBLIC });
    expect(html).toContain('Not connected');
    expect(html).toContain('cloudflared /ready answers 503');
  });

  // M4: the status line follows view.on only
  it('the status line reads Tunnel off while the tunnel is off, whatever the connection check says', () => {
    const html = render({ view: { ...OFF_VIEW, connection: 'not_connected', connectionDetail: 'cloudflared /ready answers 503' } });
    expect(html).toContain('Tunnel off');
    expect(html).not.toContain('Not connected');
  });

  // a turn-off's switch clears what the check asks, while cloudflared still runs
  it('on with no connection check reads Tunnel on, never Tunnel off', () => {
    for (const run of [null, tunnelRun('disable', 'confirm')]) {
      const html = render({ view: { ...ON_VIEW, run, connection: 'off', connectionDetail: null } });
      expect(html).toContain('Tunnel on');
      expect(html).not.toContain('Tunnel off');
    }
  });

  it('Replace token shows only the token field; Change address only the address', () => {
    const token = render({ view: ON_VIEW, origin: PUBLIC, editing: 'token' });
    expect(token).toContain('type="password"');
    expect(token).not.toContain('type="url"');
    const address = render({ view: ON_VIEW, origin: PUBLIC, editing: 'address' });
    expect(address).toContain('type="url"');
    expect(address).not.toContain('type="password"');
  });

  it('Replace token at the same address sends no address change; neither it nor Change address says anything of the player port', () => {
    const out = submitForm({ address: '', token: TOKEN, playerLocalOnly: false }, ON_VIEW, 'token');
    expect(out.input).toEqual({ action: 'enable', publicUrl: PUBLIC, token: TOKEN });
    const change = submitForm({ address: 'https://tunes.example.com', token: '', playerLocalOnly: false }, ON_VIEW, 'address');
    expect(change.input).toEqual({ action: 'enable', publicUrl: 'https://tunes.example.com' });
  });

  // From the form through the body, the api's schema and the updater's own parsing to .env.
  it.each([['[::1]'], ['LOCALHOST'], ['127.0.0.2'], ['192.168.1.10'], [''], [null]])('Replace token and Change address leave TAGAVE_PLAYER_BIND as it is: %s', async (bind) => {
    const updater = new URL('../../../../updater/src/', import.meta.url);
    const { tunnelEnableBody } = await import(/* @vite-ignore */ new URL('server.ts', updater).pathname) as { tunnelEnableBody: (json: unknown) => { value: { publicUrl: string; playerLocalOnly: boolean | null } } };
    const { tunnelOnEnv } = await import(/* @vite-ignore */ new URL('tunnelEnv.ts', updater).pathname) as { tunnelOnEnv: (env: string, o: unknown) => string };
    const line = bind === null ? [] : [`TAGAVE_PLAYER_BIND=${bind}`];
    const env = ['COMPOSE_PROFILES=app,player,tunnel', `PUBLIC_URL=${PUBLIC}`, ...line, 'TAGAVE_VERSION=0.10.0', ''].join('\n');
    const view = { ...ON_VIEW, playerBind: bind || null };
    for (const playerLocalOnly of [true, false]) {
      for (const [form, mode] of [[{ address: '', token: TOKEN }, 'token'], [{ address: 'https://tunes.example.com', token: '' }, 'address']] as const) {
        const body = tunnelEnableSchema.parse(tunnelBody(submitForm({ ...form, playerLocalOnly }, view, mode).input!));
        const { value } = tunnelEnableBody(JSON.parse(JSON.stringify(body)));
        const out = tunnelOnEnv(env, { ...value, tunnelUser: '' });
        expect(out.split('\n').filter((l) => l.includes('TAGAVE_PLAYER_BIND'))).toEqual(line);
      }
    }
  });

  it('Turn off asks for the address after, the one from before the tunnel by default, and the token is kept', () => {
    expect(turnOffInitial(ON_VIEW)).toEqual({ address: HOME, deleteToken: false });
    expect(turnOffInitial({ ...ON_VIEW, preTunnelUrl: null })).toEqual({ address: '', deleteToken: false });
    const html = renderToStaticMarkup(<TurnOffFields value={turnOffInitial(ON_VIEW)} error={null} onChange={noop} />);
    expect(html).toContain('Address after');
    expect(html).toContain(`value="${HOME}"`);
    expect(offOn(html, 'Delete the saved token')).toBe('off');
    expect(offOn(renderToStaticMarkup(<TurnOffFields value={{ address: HOME, deleteToken: true }} error={null} onChange={noop} />), 'Delete the saved token')).toBe('on');
    expect(html).not.toContain('type="checkbox"');
  });
});

describe('a refused Turn off', () => {
  it('the api names the address: the dialog opens again with what was typed and why', () => {
    const typed = { address: PUBLIC, deleteToken: true };
    expect(turnOffAfter(typed, { field: 'publicUrl', text: "That is the tunnel's address" })).toEqual({ open: typed, error: "That is the tunnel's address", refusal: null });
    expect(turnOffAfter(typed, { field: null, text: 'Add an authenticator app first: x' })).toEqual({ open: null, error: null, refusal: 'Add an authenticator app first: x' });
  });
});

describe('a run', () => {
  it('shows its steps and the last log line while it runs', () => {
    const html = render({ view: { ...OFF_VIEW, run: tunnelRun('enable', 'reach') } });
    expect(html).toContain('Turning on the tunnel');
    expect(html).toContain('Start cloudflared');
    expect(html).toContain(`Check ${PUBLIC} answers`);
    expect(html).not.toContain('type="password"');
  });

  it('polls every 2 s while it runs, every minute otherwise, every 15 s once signed out under a run', () => {
    const running = { ...OFF_VIEW, run: tunnelRun('enable', 'switch') };
    expect(tunnelPollMs(running, null)).toBe(2000);
    expect(tunnelPollMs(OFF_VIEW, null)).toBe(60_000);
    expect(tunnelPollMs(undefined, null)).toBe(60_000);
    // the app restarts: a failed poll keeps polling
    expect(tunnelPollMs(running, { status: 502 })).toBe(2000);
    // I2: signed out, a slow poll, so a later roll back shows once the session works again
    expect(SIGNED_OUT_POLL_MS).toBe(15_000);
    expect(tunnelPollMs(running, { status: 401 })).toBe(SIGNED_OUT_POLL_MS);
    expect(tunnelPollMs({ ...OFF_VIEW, run: tunnelRun('enable', 'reach') }, { status: 401 })).toBe(SIGNED_OUT_POLL_MS);
  });

  it('a 401 while a run runs shows Next: sign in at the run’s address, linking to Remote access there', () => {
    expect(signedOutAddress({ ...OFF_VIEW, run: tunnelRun('enable', 'switch') }, { status: 401 })).toBe(PUBLIC);
    expect(signedOutAddress({ ...OFF_VIEW, run: tunnelRun('enable', 'verify') }, { status: 401 })).toBe(PUBLIC);
    // I2: the last good poll may predate the switch: any 401 while the run runs counts
    expect(signedOutAddress({ ...OFF_VIEW, run: tunnelRun('enable', 'reach') }, { status: 401 })).toBe(PUBLIC);
    expect(signedOutAddress({ ...ON_VIEW, run: tunnelRun('disable', 'preflight') }, { status: 401 })).toBe(HOME);
    expect(signedOutAddress({ ...OFF_VIEW, run: tunnelRun('enable', 'switch') }, { status: 502 })).toBeNull();
    // no run, or one that ended: an ordinary sign-out
    expect(signedOutAddress(OFF_VIEW, { status: 401 })).toBeNull();
    expect(signedOutAddress({ ...OFF_VIEW, run: tunnelRun('enable', 'reach', 'rolled_back', 'x') }, { status: 401 })).toBeNull();
    const html = render({ view: { ...OFF_VIEW, run: tunnelRun('enable', 'switch') }, signedOut: PUBLIC });
    // I1: the link opens Settings › Remote access there
    expect(html).toMatch(/Next: sign in at<\/p>.*href="https:\/\/music\.example\.com\/settings\/remote-access".*>https:\/\/music\.example\.com</s);
  });

  it('turning off, at the tunnel address: sign in at the return address within 10 minutes, with the time left', () => {
    const view = { ...ON_VIEW, run: tunnelRun('disable', 'confirm') };
    expect(confirmAt(view, PUBLIC)).toBe('tunnel');
    const html = render({ view, origin: PUBLIC });
    expect(html).toContain(`Sign in at ${HOME} within 10 minutes`);
    // I1: the link opens Settings › Remote access at the return address, where the page confirms
    expect(html).toContain(`href="${HOME}/settings/remote-access"`);
    expect(html).toContain(`>${HOME}<`);
    expect(html).toContain('9:12 left');
  });

  it('turning off, signed out at the tunnel address after the switch: R3’s sign-in, with the time left when the deadline was seen', () => {
    const run = tunnelRun('disable', 'switch');
    const view = { ...ON_VIEW, run };
    expect(signedOutAddress(view, { status: 401 })).toBe(HOME);
    const unknown = render({ view, origin: PUBLIC, signedOut: HOME });
    expect(unknown).toContain(`Sign in at ${HOME} within 10 minutes`);
    expect(unknown).toContain(`href="${HOME}/settings/remote-access"`);
    expect(unknown).not.toContain('Next: sign in at');
    expect(unknown).not.toContain(' left<');
    const seen = new Date(NOW + 4 * 60_000 + 5_000).toISOString();
    expect(render({ view, origin: PUBLIC, signedOut: HOME, confirmBy: seen })).toContain('4:05 left');
  });

  it('the deadline seen last is kept for its run once polls fail', () => {
    const waiting = tunnelRun('disable', 'confirm');
    const seen = rememberConfirmBy(null, waiting);
    expect(seen).toEqual({ runId: waiting.id, confirmBy: waiting.confirmBy });
    expect(rememberConfirmBy(seen, { ...waiting, confirmBy: null })).toBe(seen);
    expect(rememberConfirmBy(seen, null)).toBe(seen);
    expect(rememberConfirmBy(seen, tunnelRun('enable', 'switch'))).toBeNull();
  });

  describe('confirming at the return address', () => {
    const conflict = { status: 409, title: 'Conflict', detail: 'That run is not waiting for a sign-in' };
    const setup = (minutes: number) => {
      let t = 0;
      return { runId: 'r1', deadline: minutes * 60_000, now: () => t, wait: vi.fn(async (ms: number) => { t += ms; }), signal: new AbortController().signal, onRetry: vi.fn() };
    };

    it('a 409, a 502, 503 or 504 and no answer at all are sent again every 3 s until it works', async () => {
      const done = { run: tunnelRun('disable', 'stop') };
      const post = vi.fn().mockResolvedValue(done);
      for (const err of [conflict, { status: 502 }, { status: 503 }, { status: 504 }, new TypeError('Failed to fetch')]) post.mockRejectedValueOnce(err);
      const o = setup(10);
      await expect(confirmUntil({ ...o, post })).resolves.toBe(done);
      expect(post).toHaveBeenCalledTimes(6);
      expect(o.wait.mock.calls.map(([ms]) => ms)).toEqual(Array(5).fill(3000));
      expect(o.onRetry).toHaveBeenCalledWith(conflict);
    });

    it('at the deadline the last reason is thrown; past it there is still one try', async () => {
      const post = vi.fn(async () => { throw conflict; });
      await expect(confirmUntil({ ...setup(1), post })).rejects.toBe(conflict);
      expect(post).toHaveBeenCalledTimes(20);
      post.mockClear();
      await expect(confirmUntil({ ...setup(-1), post })).rejects.toBe(conflict);
      expect(post).toHaveBeenCalledTimes(1);
    });

    it('a refusal that lasts is not sent again', async () => {
      for (const status of [400, 401, 403, 500]) {
        const post = vi.fn(async () => { throw { status }; });
        await expect(confirmUntil({ ...setup(10), post })).rejects.toEqual({ status });
        expect(post).toHaveBeenCalledTimes(1);
      }
    });

    it('stops when the page goes away or the run no longer waits', async () => {
      const stop = new AbortController();
      const post = vi.fn(async () => { throw conflict; });
      await expect(confirmUntil({ ...setup(10), post, signal: stop.signal, wait: async () => stop.abort() })).resolves.toBeNull();
      expect(post).toHaveBeenCalledTimes(1);
    });
  });

  it('turning off, at the return address: the page confirms by itself', () => {
    const view = { ...ON_VIEW, run: tunnelRun('disable', 'confirm') };
    const due = { runId: view.run!.id, confirmBy: view.run!.confirmBy };
    expect(confirmAt(view, HOME)).toBe('return');
    expect(toConfirm(view, HOME)).toEqual(due);
    expect(toConfirm(view, `${HOME}/`)).toEqual(due);
    expect(toConfirm(view, PUBLIC)).toBeNull();
    // not before the run waits at confirm (the api answers 409 then)
    expect(toConfirm({ ...ON_VIEW, run: tunnelRun('disable', 'switch') }, HOME)).toBeNull();
    expect(toConfirm({ ...ON_VIEW, run: tunnelRun('enable', 'switch') }, HOME)).toBeNull();
    const html = render({ view, origin: HOME });
    expect(html).not.toContain('within 10 minutes');
    expect(html).not.toContain('Sign in again');
    expect(html).toContain('Stop cloudflared');
  });

  it('a session from before the switch: Sign in again at the address, and one button', () => {
    const view = { ...ON_VIEW, run: tunnelRun('disable', 'confirm') };
    const err = { status: 403, title: 'Sign in again', detail: `Sign in again at ${HOME}` };
    expect(isSignInAgain(err)).toBe(true);
    expect(isSignInAgain({ status: 403, title: 'Forbidden' })).toBe(false);
    expect(tunnelError(err).text).toBe(`Sign in again at ${HOME}`);
    const html = render({ view, origin: HOME, confirmError: `Sign in again at ${HOME}`, onSignInAgain: noop });
    expect(html).toContain(`>Sign in again at ${HOME}<`);
    expect(html.match(/>Sign in again</g)).toHaveLength(1);
  });

  it('a run that ended shows how, with Done', () => {
    const html = render({ view: { ...OFF_VIEW, run: tunnelRun('enable', 'reach', 'rolled_back', `${PUBLIC} reaches another server`) } });
    expect(html).toContain(`${PUBLIC} reaches another server`);
    expect(html).toContain('everything is as it was');
    expect(html).toContain('>Done<');
  });

  // M3: the run says when a roll back did not put everything back
  it('a roll back that left something changed shows its reason, not "everything is as it was"', () => {
    const run = { ...tunnelRun('enable', 'verify', 'rolled_back', 'cloudflared lost its connection to Cloudflare. The new token is kept.'), leftChanged: true };
    const kept = render({ view: { ...ON_VIEW, run } });
    expect(kept).not.toContain('everything is as it was');
    expect(kept).toContain('Turning on the tunnel failed');
    expect(kept).toContain('The new token is kept.');
    // the field decides, not the words
    expect(render({ view: { ...ON_VIEW, run: { ...run, leftChanged: false } } })).toContain('everything is as it was');
  });
});

describe('the body of each action', () => {
  it('omits an empty token and keeps only the token of a pasted command', () => {
    expect(tunnelBody({ action: 'enable', publicUrl: 'HTTPS://Music.Example.com/', token: '', playerLocalOnly: false })).toEqual({ publicUrl: PUBLIC, playerLocalOnly: false });
    expect(tunnelBody({ action: 'enable', publicUrl: PUBLIC, token: `cloudflared service install ${TOKEN}\n`, playerLocalOnly: true })).toEqual({ publicUrl: PUBLIC, token: TOKEN, playerLocalOnly: true });
    expect(tunnelBody({ action: 'disable', publicUrl: `${HOME}/`, deleteToken: true })).toEqual({ publicUrl: HOME, deleteToken: true });
  });
});

describe('without a usable updater', () => {
  it('no updater: the Cloudflare steps and both commands, no form', () => {
    const html = render({ view: { ...OFF_VIEW, updater: false } });
    expect(html).toContain('Create the tunnel');
    expect(html).toContain('./install-tagave.sh enable-tunnel --public-url https://music.example.com');
    expect(html).toContain('./install-tagave.sh disable-tunnel');
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain('>Turn on<');
    // no typed address: no Subdomain/Domain made up from the example
    expect(html).not.toContain('Subdomain');
    expect(render({ view: { ...ON_VIEW, updater: false } })).toContain('Subdomain');
  });

  it('an updater too old for the tunnel: update first, and the commands', () => {
    const html = render({ view: { ...OFF_VIEW, updater: 'old', problem: 'the updater here is older than the tunnel; update tagave first' } });
    expect(html).toContain('Update tagave to set the tunnel here');
    expect(html).toContain('./install-tagave.sh disable-tunnel');
    expect(html).not.toContain('type="password"');
  });

  it('an updater that does not answer: the run is unknown', () => {
    const html = render({ view: { ...ON_VIEW, updater: 'unreachable', problem: 'the updater does not answer' } });
    expect(html).toContain('Unknown');
    expect(html).toContain('The updater does not answer');
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain('>Turn off<');
  });
});

describe('who finds it', () => {
  it('the owner, between Modules and Backups; nobody else', () => {
    const owner = settingsNav('owner').map((s) => s.value);
    expect(owner.indexOf('remote-access')).toBe(owner.indexOf('modules') + 1);
    expect(owner.indexOf('backups')).toBe(owner.indexOf('remote-access') + 1);
    expect(settingsNav('editor').map((s) => s.value)).not.toContain('remote-access');
    expect(settingsNav('listener').map((s) => s.value)).not.toContain('remote-access');
  });

  it('Settings search finds it by tunnel and Cloudflare', () => {
    const vis = { personal: [], server: settingsNav('owner') };
    for (const q of ['tunnel', 'cloudflare', 'remote access', 'tunnel token', 'public address']) {
      expect(searchSettings(q, vis).map((h) => h.section), q).toContain('remote-access');
    }
  });
});
