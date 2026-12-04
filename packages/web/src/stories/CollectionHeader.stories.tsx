import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button, Menu, PageShell } from '../ui/primitives';
import { CollectionActions, HEADER_PHONE_QUERY, ScanButton } from '../features/collection/CollectionPage';
import { useMediaQuery } from '../lib/hooks/useMediaQuery';

const noop = () => undefined;

/** The Physical collection header's actions, as the page lays them out. */
function Header({ discogs }: { discogs: boolean }) {
  const narrow = useMediaQuery(HEADER_PHONE_QUERY);
  return (
    <PageShell
      title="Physical collection"
      subtitle={<span>142 copies · Synced 3 Dec</span>}
      alignActionsWithTitle
      actions={(
        <CollectionActions>
          <Button variant="secondary">Add a record</Button>
          <ScanButton narrow={narrow} onClick={noop} />
          {discogs && <Button variant="secondary">Sync now</Button>}
          {discogs && <Menu label="More collection actions" items={[{ key: 'remap', label: 'Re-run mapping', onSelect: noop }]} />}
        </CollectionActions>
      )}
    >
      {null}
    </PageShell>
  );
}

const meta = {
  title: 'Pages/Collection › Header',
  component: Header,
  args: { discogs: true },
  parameters: {
    layout: 'fullscreen',
    docs: { description: { component: 'The Physical collection header: Add a record, Scan, and with Discogs Sync now and more. On a phone Scan is the barcode icon, so the actions keep one row.' } },
  },
} satisfies Meta<typeof Header>;
export default meta;
type Story = StoryObj<typeof meta>;

export const DiscogsPhone: Story = { name: 'With Discogs · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } } };
export const DiscogsPhoneDark: Story = { name: 'With Discogs · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' } };
export const LocalPhone: Story = { name: 'Kept in tagave · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { discogs: false } };
export const DiscogsDesktop: Story = { name: 'With Discogs · Desktop', tags: ['shot-viewport', 'viewport-1280'] };
export const DiscogsDesktopDark: Story = { name: 'With Discogs · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' } };
