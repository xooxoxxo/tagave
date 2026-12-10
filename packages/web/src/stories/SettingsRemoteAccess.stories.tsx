import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { RemoteAccessView, TurnOffDialog, turnOffInitial } from '../features/settings/SettingsRemoteAccessPage';
import { NotAvailable } from '../ui/primitives/NotAvailable';
import shell from '../features/settings/SettingsPage.module.css';
import { HOME, NOT_CONNECTED_VIEW, NOW, OFF_VIEW, ON_VIEW, PUBLIC, tunnelRun } from './tunnelFixtures';

const noop = () => undefined;

const meta = {
  title: 'Settings/Remote access',
  component: RemoteAccessView,
  args: { view: OFF_VIEW, origin: HOME, now: NOW, onEnable: noop, onTurnOff: noop, onDismiss: noop, onEdit: noop },
  parameters: {
    docs: {
      description: {
        component: 'Settings › Remote access (the owner’s): a Cloudflare Tunnel turned on and off by the updater. Off: the Cloudflare steps, the address and token, what changes, Turn on. On: the connection, the address, the token’s date, Replace token, Change address, Turn off. A run shows its steps, and where to sign in next once the session ends at the switch.',
      },
    },
  },
  decorators: [(Story) => (
    <div style={{ maxWidth: 1000, padding: 24 }}>
      <header className={shell.header}><h1 className={shell.title}>Remote access</h1></header>
      <Story />
    </div>
  )],
} satisfies Meta<typeof RemoteAccessView>;
export default meta;
type Story = StoryObj<typeof meta>;

const typed = { initial: { address: PUBLIC } };
const everyone = { ...OFF_VIEW, phonePeople: 2, passkeyOnlyPeople: 1, oidc: true, openJoining: true };

/** Off: the guide and an empty form. */
export const Off: Story = {};
export const OffPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } } };
/** The address typed: the route line, and the Changes list with the http lines, phone apps and open joining. */
export const Changes: Story = { args: { ...typed, view: everyone } };
export const ChangesPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { ...typed, view: everyone } };
/** Joining through the login service is limited to a group. */
export const ChangesGroup: Story = { args: { ...typed, view: { ...everyone, joinGroup: 'family' } } };
/** Over https at the old address: no http lines. */
export const ChangesOverHttps: Story = { args: { ...typed, origin: 'https://old.example.com', view: { ...OFF_VIEW, publicUrl: 'https://old.example.com' } } };
/** The player is off: no player port choice. */
export const PlayerOff: Story = { args: { view: { ...OFF_VIEW, playerOn: false } } };
/** A 400 naming the token, under Tunnel token. */
export const TokenRefused: Story = { args: { ...typed, errors: { token: 'Paste the tunnel token or the install command from Cloudflare' } } };
/** The sign-in guard (409), beside Turn on. */
export const GuardRefused: Story = { args: { ...typed, refusal: 'Add a password first: Your passkeys only work at 192.168.1.10.' } };
export const GuardRefusedPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { ...typed, refusal: 'Add a password first: Your passkeys only work at 192.168.1.10.' } };

/** Cloudflare refused the token: one sentence, and cloudflared's own lines in the folded Log. */
const CLOUDFLARED_LINES = [
  '2026-12-09T10:00:31Z INF Starting tunnel',
  '2026-12-09T10:00:32Z ERR Failed to get tunnel error="Unauthorized"',
  '2026-12-09T10:00:32Z ERR Register tunnel error from server side error="Unauthorized"',
];
function notAccepted(reason: string, lines: readonly string[]) {
  const run = tunnelRun('enable', 'connect', 'failed', reason);
  return { ...run, log: [...run.log, ...lines.map((line) => ({ at: run.finishedAt!, level: 'warn' as const, message: `cloudflared: ${line}` }))] };
}
const NOT_ACCEPTED = notAccepted('Cloudflare did not accept the new token. Copy it again from Cloudflare. Nothing was changed.', CLOUDFLARED_LINES);
export const TokenNotAccepted: Story = { args: { view: { ...OFF_VIEW, run: NOT_ACCEPTED } } };
export const TokenNotAcceptedPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { view: { ...OFF_VIEW, run: NOT_ACCEPTED } } };

/** Turning on, at Check the address answers. */
export const Running: Story = { args: { view: { ...OFF_VIEW, run: tunnelRun('enable', 'reach') } } };
export const RunningPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { view: { ...OFF_VIEW, run: tunnelRun('enable', 'reach') } } };
/** The session ended at the switch (a 401): where to sign in next. */
export const SignedOutAfterSwitch: Story = { args: { view: { ...OFF_VIEW, run: tunnelRun('enable', 'switch') }, signedOut: PUBLIC } };
export const SignedOutAfterSwitchPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { view: { ...OFF_VIEW, run: tunnelRun('enable', 'switch') }, signedOut: PUBLIC } };
/** Turning off, still at the tunnel address: sign in at the return address in time. */
export const ConfirmAtTunnel: Story = { args: { origin: PUBLIC, view: { ...ON_VIEW, run: tunnelRun('disable', 'confirm') } } };
export const ConfirmAtTunnelPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { origin: PUBLIC, view: { ...ON_VIEW, run: tunnelRun('disable', 'confirm') } } };
/** Turning off, signed in at the return address: the page confirms by itself. */
export const ConfirmAtReturn: Story = { args: { origin: HOME, view: { ...ON_VIEW, run: tunnelRun('disable', 'confirm') } } };
/** At the return address with a session from before the switch: only a new sign-in confirms. */
export const SignInAgain: Story = { args: { origin: HOME, view: { ...ON_VIEW, run: tunnelRun('disable', 'confirm') }, confirmError: `Sign in again at ${HOME}`, onSignInAgain: noop } };
export const SignInAgainPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { origin: HOME, view: { ...ON_VIEW, run: tunnelRun('disable', 'confirm') }, confirmError: `Sign in again at ${HOME}`, onSignInAgain: noop } };
/** The return address goes through the tunnel itself: refused for good. */
const throughTunnel = { origin: HOME, view: { ...ON_VIEW, run: tunnelRun('disable', 'confirm') }, confirmError: HOME + ' goes through the tunnel you are turning off. Use an address that works without it.' };
export const ConfirmThroughTunnel: Story = { args: throughTunnel };
export const ConfirmThroughTunnelPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: throughTunnel };
/** Turning off: the session at the tunnel address ended at the switch (a 401); the deadline was seen before it. */
export const SignedOutTurningOff: Story = { args: { origin: PUBLIC, view: { ...ON_VIEW, run: tunnelRun('disable', 'switch') }, signedOut: HOME, confirmBy: new Date(NOW + 9 * 60_000 + 12_000).toISOString() } };
export const SignedOutTurningOffPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { origin: PUBLIC, view: { ...ON_VIEW, run: tunnelRun('disable', 'switch') }, signedOut: HOME } };
/** A run that rolled back, with Done. */
export const RolledBack: Story = { args: { view: { ...OFF_VIEW, run: tunnelRun('enable', 'reach', 'rolled_back', `${PUBLIC} reaches another server`) } } };
/** Rolled back, but the check connector may still run: no "everything is as it was". */
const leftRun = tunnelRun('enable', 'connect', 'rolled_back', 'could not remove the check connector (cannot remove container). The check connector tagave-tunnel-check may still run. Remove it with docker rm -f tagave-tunnel-check, or turn the tunnel off with ./install-tagave.sh disable-tunnel in the install folder.');
const checkLeft = { origin: PUBLIC, view: { ...ON_VIEW, run: { ...leftRun, leftChanged: true, steps: leftRun.steps.map((s) => (s.id === 'rollback' ? { ...s, status: 'failed' as const } : s)) } } };
export const CheckConnectorLeft: Story = { args: checkLeft };
export const CheckConnectorLeftPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: checkLeft };

/** On and connected. */
export const OnConnected: Story = { args: { origin: PUBLIC, view: ON_VIEW } };
export const OnConnectedPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { origin: PUBLIC, view: ON_VIEW } };
export const OnNotConnected: Story = { args: { origin: PUBLIC, view: NOT_CONNECTED_VIEW } };
/** On, just turned on here: the run that did it, with Done. */
export const OnAfterRun: Story = { args: { origin: PUBLIC, view: { ...ON_VIEW, run: tunnelRun('enable', 'verify', 'succeeded') } } };
export const ReplaceToken: Story = { args: { origin: PUBLIC, view: ON_VIEW, editing: 'token' } };
export const ChangeAddress: Story = { args: { origin: PUBLIC, view: ON_VIEW, editing: 'address', initial: { address: 'https://tunes.example.com' } } };
export const ChangeAddressPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { origin: PUBLIC, view: ON_VIEW, editing: 'address', initial: { address: 'https://tunes.example.com' } } };

/** Turn off's confirmation: the address after (the one from before the tunnel), and the token kept. */
export const TurnOff: Story = { tags: ['shot-viewport'], render: () => <TurnOffDialog initial={turnOffInitial(ON_VIEW)} onResult={noop} /> };

/** Turn off refused by the api under its address: the dialog again, with what was typed. */
export const TurnOffRefused: Story = {
  tags: ['shot-viewport'],
  render: () => <TurnOffDialog initial={{ address: PUBLIC, deleteToken: true }} error="tagave already uses that address. If it goes through the tunnel, use one that works without it, like http://192.168.1.10:3100. If not, run ./install-tagave.sh disable-tunnel in the install folder" onResult={noop} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await expect((dialog.getByLabelText(/Address after/) as HTMLInputElement).value).toBe(PUBLIC);
    await expect(dialog.getByText(/tagave already uses that address/)).toBeVisible();
  },
};
/** No way to re-verify at the address after (409), beside Turn off. */
export const TurnOffGuardRefused: Story = { args: { origin: PUBLIC, view: ON_VIEW, refusal: `Add an authenticator app first: Your passkeys do not work at ${HOME}, and an account with a passkey cannot confirm with its password.` } };
export const TurnOffGuardRefusedPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { origin: PUBLIC, view: ON_VIEW, refusal: `Add an authenticator app first: Your passkeys do not work at ${HOME}, and an account with a passkey cannot confirm with its password.` } };

/** No updater: the Cloudflare steps and the installer's commands. */
export const NoUpdater: Story = { args: { view: { ...OFF_VIEW, updater: false } } };
export const NoUpdaterPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { view: { ...OFF_VIEW, updater: false } } };
/** An updater older than the tunnel. */
export const OldUpdater: Story = { args: { view: { ...OFF_VIEW, updater: 'old', problem: 'the updater here is older than the tunnel; update tagave first' } } };
/** The updater does not answer: the run is unknown. */
export const Unreachable: Story = { args: { origin: PUBLIC, view: { ...ON_VIEW, updater: 'unreachable', problem: 'the updater does not answer' } } };
/** Anyone but the owner (the api answers 403). */
export const NonOwner: Story = { render: () => <NotAvailable inline /> };

const TOKEN = 'eyJhIjoiMDAwMDAwMDAwMDAwMDAwMDAwMDAwIn0=';

/** Turn on empties the token field, whatever happens to the request. */
export const TokenClearedAfterSubmit: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(await canvas.findByLabelText('Address'), PUBLIC);
    const token = canvas.getByLabelText('Tunnel token') as HTMLInputElement;
    await userEvent.type(token, TOKEN);
    await expect(token.value).toBe(TOKEN);
    await userEvent.click(canvas.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect((canvas.getByLabelText('Tunnel token') as HTMLInputElement).value).toBe(''));
  },
};

function ReplaceTokenFlow() {
  const [editing, setEditing] = useState<'token' | 'address' | null>(null);
  return <RemoteAccessView view={ON_VIEW} origin={PUBLIC} now={NOW} editing={editing} onEdit={setEditing} onEnable={noop} onTurnOff={noop} onDismiss={noop} />;
}

/** Replace token focuses the field; Cancel takes the form away and the token with it. */
export const TokenClearedOnCancel: Story = {
  render: () => <ReplaceTokenFlow />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: 'Replace token' }));
    const token = canvas.getByLabelText('Tunnel token') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(token));
    await userEvent.type(token, TOKEN);
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    await expect(canvas.queryByLabelText('Tunnel token')).toBeNull();
    await expect(token.value).toBe('');
    await userEvent.click(canvas.getByRole('button', { name: 'Replace token' }));
    await expect((canvas.getByLabelText('Tunnel token') as HTMLInputElement).value).toBe('');
  },
};
