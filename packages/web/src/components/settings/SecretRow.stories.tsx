/**
 * SecretRow progressive disclosure (§4.3):
 * - At rest: `Set · ••••a1b2` (or `Not set`) + flat 32px `Replace`/`Set` + quiet-red `Forget`
 * - Editing: inline 240px (--field-md) password input + primary `Save` + quiet `Cancel`
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { SettingsGroup } from '../ui';
import { Stack } from '../../stories/fixtures';
import { SecretRow } from './SecretRow';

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
  title: 'Components/Settings/Secret row',
  component: SecretPair,
  args: { editing: false },
  render: (args) => <Stack width={880}><SecretPair {...args} /></Stack>,
} satisfies Meta<typeof SecretPair>;
export default meta;
type Story = StoryObj<typeof meta>;

const phone = { globals: { viewport: { value: 'phone' } }, render: (args: { editing?: boolean }) => <SecretPair {...args} /> } satisfies Story;

export const AtRest: Story = { name: 'At rest' };
export const Editing: Story = { args: { editing: true } };
export const PhoneAtRest: Story = { ...phone, name: 'Phone, at rest', tags: ['phone'] };
export const PhoneEditing: Story = { ...phone, name: 'Phone, editing', tags: ['phone'], args: { editing: true } };
