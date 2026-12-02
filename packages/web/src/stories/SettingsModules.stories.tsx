import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { CatalogueModuleView, ModuleSwitchView, ModulesListView, SettingOffChoices, TurnOffChoices, YourPart, mcDeleted, moduleLink, turnOffKey, type CatalogueModuleViewProps, type ModuleRowView, type OffChoice, type TurnOffChoice } from '../features/settings/SettingsModulesPage';
import { ConfirmDialog } from '../ui/primitives/ConfirmDialog';
import { BASE_VIEW, DUMMY, PLAYER, playerRun } from './modulesFixtures';

/** A row as moduleRows makes it: the control and link follow from the module. */
const listRow = (slug: string, id: string, name: string, on: boolean, hasPage: boolean, summary?: string): ModuleRowView =>
  ({ slug, name, ...(summary ? { summary } : {}), state: on ? 'On' : 'Off', on, control: hasPage ? 'page' : 'switch', link: moduleLink({ id, slug, name, on, hasPage }) });

const ROWS: ModuleRowView[] = [
  listRow('player', 'player', 'Player', true, true, '512 MB memory · 260 MB disk'),
  listRow('autotagger', 'autotagger', 'Autotagger', true, false),
  listRow('dj', 'dj', 'DJ', true, false),
  listRow('lidarr', 'lidarr', 'Lidarr', false, true, 'Get missing albums'),
  listRow('playlists', 'playlists', 'Playlists', false, false),
];

const META: Record<string, string> = { autotagger: '4 runs · 212 decisions', dj: '1,204 of 1,310 tracks analysed', playlists: '0 playlists · 0 people' };
/** each switched row's Off | On, as the page renders it (Off asks first in the app) */
const switchFor = (rows: ModuleRowView[]) => (slug: string) => {
  const r = rows.find((x) => x.slug === slug)!;
  return <ModuleSwitchView name={r.name} on={r.on} meta={META[slug] ?? null} onSwitch={() => undefined} />;
};

const meta = {
  title: 'Settings/Modules',
  component: ModulesListView,
  args: { rows: ROWS, switchFor: switchFor(ROWS) },
  parameters: {
    docs: {
      description: {
        component: 'Settings › Modules (the owner’s): one row per module, its name, its Off | On and a link to where it lives. A module with a page of its own (Player, Lidarr, Books, a catalogue module) shows its state and switches on that page; every other one switches in its row. While a module is on its row links its place (the Autotagger’s setup in Library care, each person’s part in Your settings); while it is off, nothing.',
      },
    },
  },
  decorators: [(Story) => <div style={{ maxWidth: 850, padding: 24 }}><Story /></div>],
} satisfies Meta<typeof ModulesListView>;
export default meta;
type Story = StoryObj<typeof meta>;

export const List: Story = {};
export const Phone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } } };
const AUTOTAGGER_OFF = ROWS.map((r) => (r.slug === 'autotagger' ? listRow('autotagger', 'autotagger', 'Autotagger', false, false) : r));
/** The Autotagger off: its Off | On, no link (a module that is off shows nowhere else). */
export const AutotaggerOff: Story = { args: { rows: AUTOTAGGER_OFF, switchFor: switchFor(AUTOTAGGER_OFF) } };

const noop = () => undefined;
const page = (p: Partial<CatalogueModuleViewProps>) => <><h2>Player</h2><CatalogueModuleView view={BASE_VIEW} id="player" name="Player" onSwitch={noop} onDismiss={noop} {...p} /></>;

/** Settings › Modules › Player, its Off | On from the updater. */
export const PlayerOff: Story = { render: () => page({}) };
export const PlayerTurningOn: Story = { render: () => page({ view: { ...BASE_VIEW, run: playerRun('running'), modules: [{ ...PLAYER, state: 'installing' }, DUMMY] } }) };
export const PlayerOn: Story = { render: () => page({ view: { ...BASE_VIEW, run: playerRun('succeeded'), modules: [{ ...PLAYER, state: 'on' }, DUMMY] } }) };
const FAILED = 'Player did not report healthy within 120 s: player reports unhealthy';
export const PlayerFailed: Story = { render: () => page({ view: { ...BASE_VIEW, run: playerRun('rolled_back', FAILED), modules: [{ ...PLAYER, state: 'failed', lastError: FAILED }, DUMMY] } }) };
export const PlayerWithoutUpdater: Story = { render: () => page({ view: { ...BASE_VIEW, mode: 'command', modules: [PLAYER, DUMMY] } }) };
/** Run from source: no updater, no release keys, so nothing to run. */
export const PlayerNotAvailableHere: Story = { render: () => page({ view: { ...BASE_VIEW, mode: 'command', verified: false, problem: null, modules: [{ ...PLAYER, available: false, reason: 'Not available on this install.' }] } }) };
export const NotSigned: Story = { render: () => page({ view: { ...BASE_VIEW, verified: false, problem: 'the release manifest does not match its signature: it was changed after tagave signed it (key 3f0c9a1e5b7d2c44)', modules: [] } }) };
export const PlayerPhone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, render: () => page({ view: { ...BASE_VIEW, run: playerRun('running'), modules: [{ ...PLAYER, state: 'installing' }, DUMMY] } }) };
/** The owner's Player page: the server's part here, each person's Listening a row away in Personal Settings. */
export const OwnerPlayerPage: Story = { name: 'Owner Player page', render: () => <>{page({ view: { ...BASE_VIEW, modules: [{ ...PLAYER, state: 'on' }, DUMMY] } })}<YourPart group="Listening" label="Your listening" to="/settings/listening" /></> };
export const OwnerPlayerPagePhone: Story = { name: 'Owner Player page, phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, render: () => <>{page({ view: { ...BASE_VIEW, modules: [{ ...PLAYER, state: 'on' }, DUMMY] } })}<YourPart group="Listening" label="Your listening" to="/settings/listening" /></> };

/** A module that is a setting (Lidarr): the same Off | On, with its label and what it holds. */
export const SettingSwitch: Story = { render: () => <><h2>Lidarr</h2><ModuleSwitchView name="Lidarr" label="Get missing albums" on meta="2 getting" onSwitch={noop} /></> };

/** The Turn off dialog of the player: the choices as given (they still switch in the story, and the key follows). */
function TurnOffDialog({ initial }: { initial?: TurnOffChoice }) {
  const m = { ...PLAYER, state: 'on' as const };
  const [data, setData] = useState(initial?.deleteData ?? false);
  return (
    <ConfirmDialog
      title={`Turn off ${m.name}?`}
      message={<TurnOffChoices m={m} onChange={(c) => setData(c.deleteData)} {...(initial ? { initial } : {})} />}
      {...turnOffKey(data)}
      onResult={() => undefined}
    />
  );
}
export const TurnOffDialogKeep: Story = { render: () => <TurnOffDialog /> };
export const TurnOffDialogData: Story = { render: () => <TurnOffDialog initial={{ deleteData: true, deleteHistory: false }} /> };
export const TurnOffDialogHistory: Story = { render: () => <TurnOffDialog initial={{ deleteData: true, deleteHistory: true }} /> };

/** The Turn off dialog of a module that is a setting (Music Connections): Kept, then Delete its data. */
function SettingOffDialog({ initial }: { initial?: OffChoice }) {
  const [data, setData] = useState(initial?.deleteData ?? false);
  return (
    <ConfirmDialog
      title="Turn off Music Connections?"
      message={<SettingOffChoices kept="connections, items, filled IDs" deleted={mcDeleted} keepFills onChange={(c) => setData(c.deleteData)} {...(initial ? { initial } : {})} />}
      {...turnOffKey(data)}
      onResult={() => undefined}
    />
  );
}
export const SettingOffDialogKeep: Story = { render: () => <SettingOffDialog /> };
export const SettingOffDialogDelete: Story = { render: () => <SettingOffDialog initial={{ deleteData: true, keepFills: false }} /> };
