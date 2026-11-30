/**
 * SecretRow progressive disclosure (§4.3):
 * - At rest: `Set · ••••a1b2` (or `Not set`) + flat 32px `Replace`/`Set` + quiet-red `Forget`
 * - Editing: inline 240px (--field-md) password input + primary `Save` + quiet `Cancel`
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { SettingsGroup } from '../components/ui';
import { SecretRow } from '../components/settings/SecretRow';
import { Stack } from './fixtures';

const noop = () => undefined;

function SecretPair({ editing = false }: { editing?: boolean }) {
  return (
    <SettingsGroup title="Integrations" meta="API tokens and keys">
      <SecretRow
        label="Discogs token"
        help="Personal access token from Discogs developer settings."
        set
        hint="a1b2"
        placeholder="Discogs API token"
        defaultEditing={editing}
        onSet={noop}
        onForget={noop}
      />
      <SecretRow
        label="AcoustID key"
        help="Application key for audio fingerprint lookups."
        set={false}
        placeholder="AcoustID application key"
        onSet={noop}
        onForget={noop}
      />
    </SettingsGroup>
  );
}

const meta = {
  title: 'Settings/Secret row',
  component: SecretPair,
  tags: ['!autodocs'],
  args: { editing: false },
  render: (args) => <Stack width={880}><SecretPair {...args} /></Stack>,
} satisfies Meta<typeof SecretPair>;
export default meta;
type Story = StoryObj<typeof meta>;

const phone = { globals: { viewport: { value: 'phone' } }, render: (args: { editing?: boolean }) => <SecretPair {...args} /> } satisfies Story;

export const AtRest: Story = { name: 'At rest', tags: ['viewport-1440'] };
export const Editing: Story = { tags: ['viewport-1440'], args: { editing: true } };
export const PhoneAtRest: Story = { ...phone, name: 'Phone, at rest', tags: ['phone'] };
export const PhoneEditing: Story = { ...phone, name: 'Phone, editing', tags: ['phone'], args: { editing: true } };
