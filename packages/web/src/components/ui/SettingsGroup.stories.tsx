import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { SettingsGroup, SettingsRow } from './SettingsGroup';
import { SegmentedControl } from './SegmentedControl';
import { Input, Select } from './FormControl';
import { SaveStatus } from './SaveStatus';
import { SettingsSave } from './SettingsSave';
import { Button } from './Button';
import { Stack } from '../../stories/fixtures';

function Rows() {
  const [on, setOn] = useState<'off' | 'on'>('on');
  return <>
    <SettingsRow label="Library name">
      <Input dense defaultValue="Home" style={{ width: 'var(--field-md)' }} />
    </SettingsRow>
    <SettingsRow label="Scan on start" as="div">
      <SegmentedControl label="Scan on start" size="sm" value={on} onChange={setOn} options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} />
    </SettingsRow>
    <SettingsRow label="Tracks" as="div" value={<span style={{ color: 'var(--ink-2)', fontVariantNumeric: 'tabular-nums' }}>12,408</span>}>
      <Button size="sm" variant="secondary">Recheck</Button>
    </SettingsRow>
  </>;
}

const meta = {
  title: 'Components/UI/Settings group',
  component: SettingsGroup,
  parameters: {
    docs: {
      description: {
        component: 'Spacious cardless 2-column editorial hairline SettingsGroup: 220px left column with sentence-case title, optional `?` help, quiet meta/subtitle, and status; 48px gutter; 1fr right column (max 620px) with 1px hairline-divided rows directly on --canvas (no Surface card, no drop shadow). Collapses cleanly to 1 column at <=1080px.',
      },
    },
  },
  args: { title: 'Library', meta: '3 settings' },
  render: (args) => <Stack width={880}><SettingsGroup {...args}><Rows /></SettingsGroup></Stack>,
} satisfies Meta<typeof SettingsGroup>;
export default meta;
type Story = StoryObj<typeof meta>;

const withHelp = { args: { help: 'Applies to every person in this tagave.' } } satisfies Story;
const withStatus = { args: { status: <span role="status" style={{ color: 'var(--ink-3)', fontSize: 'var(--font-size-xs)' }}>✓ Saved</span> } } satisfies Story;
/** tags inline on each story: the indexer reads them statically */
const phone = { globals: { viewport: { value: 'phone' } }, render: (args) => <SettingsGroup {...args}><Rows /></SettingsGroup> } satisfies Story;

export const Default: Story = { tags: ['viewport-1440'] };
export const WithHelp: Story = { ...withHelp, tags: ['viewport-1440'] };
export const WithStatus: Story = { ...withStatus, tags: ['viewport-1440'] };
export const PhoneDefault: Story = { ...phone, tags: ['phone'] };
export const PhoneWithHelp: Story = { ...phone, ...withHelp, tags: ['phone'] };
export const PhoneWithStatus: Story = { ...phone, ...withStatus, tags: ['phone'] };

/* the save model: an instant choice shows its status in the head; a typed group shows a dirty-only 32px footer bar */
function InstantRows() {
  return <SettingsRow label="Schedule">
    <Select dense defaultValue="nightly" style={{ width: 'var(--field-sm)' }}>
      <option value="off">Off</option>
      <option value="nightly">Nightly</option>
      <option value="weekly">Weekly</option>
    </Select>
  </SettingsRow>;
}
function TypedRows() {
  return <>
    <SettingsRow label="Server address">
      <Input dense defaultValue="https://music.example.com" style={{ width: 'var(--field-md)' }} />
    </SettingsRow>
    <SettingsRow label="User name">
      <Input dense defaultValue="robin" style={{ width: 'var(--field-md)' }} />
    </SettingsRow>
  </>;
}
const noop = () => {};
const onPhone = { globals: { viewport: { value: 'phone' } } };
const instant = { args: { title: 'Scheduled backups', meta: null, status: <SaveStatus state="saved" /> } } satisfies Story;
const changed = { args: { title: 'Connection', meta: 'Server address and credentials', after: <SettingsSave dirty onSave={noop} onReset={noop} /> } } satisfies Story;
const failed = { args: { title: 'Connection', meta: null, after: <SettingsSave dirty onSave={noop} state="failed" detail="the server did not answer" /> } } satisfies Story;
const instantAt = (width?: number): NonNullable<Story['render']> => (args) => <Stack {...(width ? { width } : {})}><SettingsGroup {...args}><InstantRows /></SettingsGroup></Stack>;
const typedAt = (width?: number): NonNullable<Story['render']> => (args) => <Stack {...(width ? { width } : {})}><SettingsGroup {...args}><TypedRows /></SettingsGroup></Stack>;

export const InstantChoiceSaved: Story = { ...instant, name: 'Instant choice saved', tags: ['viewport-1440'], render: instantAt(880) };
export const TypedGroupChanged: Story = { ...changed, name: 'Typed group, changed', tags: ['viewport-1440'], render: typedAt(880) };
export const TypedGroupFailed: Story = { ...failed, name: 'Typed group, failed', tags: ['viewport-1440'], render: typedAt(880) };
export const PhoneInstantChoiceSaved: Story = { ...instant, ...onPhone, name: 'Phone instant choice saved', render: instantAt(), tags: ['phone'] };
export const PhoneTypedGroupChanged: Story = { ...changed, ...onPhone, name: 'Phone typed group, changed', render: typedAt(), tags: ['phone'] };
export const PhoneTypedGroupFailed: Story = { ...failed, ...onPhone, name: 'Phone typed group, failed', render: typedAt(), tags: ['phone'] };
