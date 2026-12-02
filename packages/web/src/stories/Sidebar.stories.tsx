/**
 * App shell & collapsible sidebar (PR 2):
 * - Pure 236px <-> 60px collapsible left rail on --rail with 1px right border
 * - Crisp 17px monochrome NavIcons, flat active tint, Care group with tabular count
 * - Bottom circular AccountFooter opening a 232px popover to the right, bottom-aligned above PlayerBar
 * - Optional whisper-faint top-center FloatingSearchTrigger (rest & hover glow, or Off)
 * - Unified <=900px 56px top bar + slide-over drawer (300px tablet, full-width phone) with inline account actions
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { PlayerBarView } from '../features/player/PlayerBar';
import { CoverArt, PageShell } from '../ui/primitives';
import type { SidebarMode } from '../lib/prefs/displayPrefs';
import { COVERS, COVER_KEYS } from './adaptiveCovers';
import { DesktopFrame, OWNER, type FramePerson } from './DesktopFrame';
import s from './DesktopFrame.module.css';

interface Args {
  person: FramePerson;
  sidebarMode?: SidebarMode;
  showSearchBar?: boolean;
  searchHovered?: boolean;
  /** <=900px: slide-over drawer open */
  sheetOpen?: boolean;
}

const noop = () => undefined;
const TRACK = COVERS.moody;

function Albums() {
  return (
    <PageShell title="Albums" aside="1,204 albums">
      <div className={s.grid}>
        {[...COVER_KEYS, ...COVER_KEYS].map((k, i) => (
          <div key={i} className={s.album}>
            <CoverArt src={COVERS[k].src} title={COVERS[k].album} loading="eager" />
            <a href="#" onClick={(e) => e.preventDefault()}>{COVERS[k].album}</a>
            <span>{COVERS[k].artist}</span>
          </div>
        ))}
      </div>
    </PageShell>
  );
}

function InTheApp({ person, sidebarMode = 'expanded', showSearchBar = true, searchHovered = false, sheetOpen = false }: Args) {
  const dock = (
    <PlayerBarView
      title={TRACK.title}
      artist={TRACK.artist}
      album={TRACK.album}
      coverUrl={TRACK.src}
      status="paused"
      position={96}
      duration={321}
      volume={0.8}
      canPrevious
      canNext
      empty={false}
      onToggle={noop}
      onPrevious={noop}
      onNext={noop}
      onSeek={noop}
      onVolume={noop}
      onRetry={noop}
      onQueue={noop}
    />
  );
  return (
    <DesktopFrame
      dock={dock}
      person={person}
      sidebarMode={sidebarMode}
      showSearchBar={showSearchBar}
      searchHovered={searchHovered}
      sheetOpen={sheetOpen}
    >
      <Albums />
    </DesktopFrame>
  );
}

const OWNER_WITH_UPDATE: FramePerson = { ...OWNER, updateAvailable: true, taskCount: 12 };
const EDITOR: FramePerson = { name: 'Deniz', email: 'editor@example.com', role: 'editor', canCare: true, hasSettings: true, owner: false, taskCount: 3 };
const LISTENER: FramePerson = { name: 'Sam', email: 'listener@example.com', role: 'listener', canCare: false, hasSettings: false, owner: false };
const LONG: FramePerson = { ...OWNER_WITH_UPDATE, name: 'Deniz Kaya-Okafor Lindqvist-Montgomery of the Long Household Name', email: 'deniz.kaya-okafor@a-long-household-domain.example' };

const meta = {
  title: 'Components/Sidebar',
  component: InTheApp,
  tags: ['!autodocs'],
  args: { person: OWNER_WITH_UPDATE, sidebarMode: 'expanded', showSearchBar: true, searchHovered: false, sheetOpen: false },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof InTheApp>;
export default meta;
type Story = StoryObj<typeof meta>;

const phone = { globals: { viewport: { value: 'phone' } } } satisfies Story;
const tablet = { globals: { viewport: { value: 'tablet' } } } satisfies Story;

const openAccountPopover: Story['play'] = async ({ canvasElement }) => {
  const btn = await within(canvasElement).findByRole('button', { name: /Account: Robin/ });
  await userEvent.click(btn);
  await expect(await within(document.body).findByRole('menu')).toBeVisible();
};

export const Expanded: Story = {
  name: 'Expanded (desktop 1440)',
  tags: ['viewport-1440'],
};

export const ExpandedPopover: Story = {
  name: 'Expanded, account popover open',
  tags: ['viewport-1440'],
  play: openAccountPopover,
};

export const CollapsedRail: Story = {
  name: 'Collapsed 60px icon rail',
  tags: ['viewport-1440'],
  args: { sidebarMode: 'rail' },
};

export const CollapsedRailPopover: Story = {
  name: 'Collapsed 60px icon rail, popover open',
  tags: ['viewport-1440'],
  args: { sidebarMode: 'rail' },
  play: openAccountPopover,
};

export const FloatingSearchHover: Story = {
  name: 'Floating search trigger, hover glow',
  tags: ['viewport-1440'],
  args: { searchHovered: true },
};

export const SearchBarOff: Story = {
  name: 'Floating search trigger off',
  tags: ['viewport-1440'],
  args: { showSearchBar: false },
};

export const NarrowDesktop1024: Story = {
  name: 'Expanded, 1024',
  tags: ['viewport-1024'],
};

export const CollapsedRail1024: Story = {
  name: 'Collapsed 60px icon rail, 1024',
  tags: ['viewport-1024'],
  args: { sidebarMode: 'rail' },
};

export const EditorWithTasks: Story = {
  name: 'Editor with 3 open tasks',
  tags: ['viewport-1440'],
  args: { person: EDITOR },
};

export const Listener: Story = {
  tags: ['viewport-1440'],
  args: { person: LISTENER },
};

export const LongName: Story = {
  name: 'Long name',
  tags: ['viewport-1440'],
  args: { person: LONG },
};

export const Tablet820: Story = {
  ...tablet,
  name: 'Tablet 820, collapsed top bar',
  tags: ['viewport-820'],
};

export const Tablet820DrawerOpen: Story = {
  ...tablet,
  name: 'Tablet 820, slide-over drawer open',
  tags: ['viewport-820'],
  args: { sheetOpen: true },
};

export const PhoneDrawerOpen: Story = {
  ...phone,
  name: 'Phone 390, drawer open (owner with update)',
  tags: ['phone'],
  args: { sheetOpen: true },
};

export const PhoneListenerDrawer: Story = {
  ...phone,
  name: 'Phone 390, drawer open (listener)',
  tags: ['phone'],
  args: { person: LISTENER, sheetOpen: true },
};

export const PhoneLongName: Story = {
  ...phone,
  name: 'Phone 390, long name',
  tags: ['phone'],
  args: { person: LONG, sheetOpen: true },
};
