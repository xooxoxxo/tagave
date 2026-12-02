import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { OidcSettingsResponse } from '@tagave/shared';
import { SignInServiceForm, draftFrom } from '../features/settings/users/SignInService';
import { OidcLinkPanel } from '../features/settings/users/OidcLinkSection';
import { InviteFormView } from '../features/onboarding/InvitePage';

const noop = () => undefined;
const configured: OidcSettingsResponse = {
  settings: { name: 'Zitadel', issuer: 'https://auth.example.com', clientId: '293847561928374', secretSet: true, enabled: true, joinEnabled: true, joinGroup: 'music', updatedAt: '2026-11-02T10:00:00Z' },
  redirectUri: 'https://music.example.com/api/auth/callback/oidc',
  active: true,
  secretUnreadable: false,
};
const empty: OidcSettingsResponse = { settings: null, redirectUri: configured.redirectUri, active: false, secretUnreadable: false };

function Form({ view, join = null, group }: { view: OidcSettingsResponse; join?: 'saved' | 'failed' | null; group?: string }) {
  const [draft, setDraft] = useState(() => ({ ...draftFrom(view), ...(group !== undefined ? { joinGroup: group } : {}) }));
  return (
    <div style={{ maxWidth: 850, padding: 24, display: 'flex', flexDirection: 'column', gap: 24 }}>
      <SignInServiceForm view={view} draft={draft} onChange={setDraft} onTest={noop} onSave={noop} onInstant={noop} onSaveGroup={noop} join={{ state: join }} />
    </div>
  );
}

const meta = {
  title: 'Components/Sign-in service',
  component: Form,
  // The older stories have no baseline yet; the settings layout's stories opt in with `!no-shot`.
  tags: ['no-shot'],
  args: { view: configured },
  parameters: {
    docs: {
      description: {
        component: 'Sign in with your own login service (OpenID Connect): the owner\'s groups in Settings › People (Sign-in service with one Save, the client secret its own Set and Forget once saved; Join, shown once the service is saved, whose choices save when changed and whose Group has its own Save), each person\'s link in Your settings › Account, and the invite page\'s second way to accept.',
      },
    },
  },
} satisfies Meta<typeof Form>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Settings: Story = {};
/** Not saved yet: one group, its Save for Name, Issuer, Client ID and Client secret; no Join. */
export const SettingsEmpty: Story = { args: { view: empty } };
export const SettingsNotReachable: Story = { args: { view: { ...configured, active: false, secretUnreadable: true } } };
/** A saved service: Sign-in button just flipped, ✓ Saved in Join's head. */
export const SettingsJoinSaved: Story = { tags: ['!no-shot'], name: 'Settings, join saved', args: { view: configured, join: 'saved' } };
/** A Group typed: its own Save waits no more. */
export const SettingsGroupChanged: Story = { tags: ['!no-shot'], name: 'Settings, group changed', args: { view: configured, group: 'friends' } };
export const SettingsPhone: Story = { name: 'Settings, phone', tags: ['phone', '!no-shot'], globals: { viewport: { value: 'phone' } }, args: { view: configured } };
export const SettingsEmptyPhone: Story = { name: 'Settings empty, phone', tags: ['phone', '!no-shot'], globals: { viewport: { value: 'phone' } }, args: { view: empty } };

export const AccountNotLinked: Story = {
  render: () => <div style={{ maxWidth: 640, padding: 24 }}><OidcLinkPanel view={{ name: 'Zitadel', linked: false, linkedAt: null, canUnlink: false }} onLink={noop} onUnlink={noop} /></div>,
};

export const AccountLinked: Story = {
  render: () => <div style={{ maxWidth: 640, padding: 24 }}><OidcLinkPanel view={{ name: 'Zitadel', linked: true, linkedAt: '2026-11-02T10:00:00Z', canUnlink: true }} onLink={noop} onUnlink={noop} /></div>,
};

export const AccountOnlyWayIn: Story = {
  render: () => <div style={{ maxWidth: 640, padding: 24 }}><OidcLinkPanel view={{ name: 'Zitadel', linked: true, linkedAt: '2026-11-02T10:00:00Z', canUnlink: false }} onLink={noop} onUnlink={noop} /></div>,
};

export const InviteWithService: Story = {
  render: () => (
    <div style={{ maxWidth: 560, padding: 24 }}>
      <InviteFormView
        link={{ purpose: 'invite', email: 'kim@example.com', role: 'listener', name: null, expiresAt: '2026-11-09T00:00:00Z', clearSecondFactors: false }}
        onSubmit={noop}
        oidcName="Zitadel"
        onOidc={noop}
      />
    </div>
  ),
};
