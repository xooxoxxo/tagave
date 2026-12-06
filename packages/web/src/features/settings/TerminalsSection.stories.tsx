import type { Meta, StoryObj } from '@storybook/react-vite';
import type { TerminalSessionView } from '@tagave/shared';
import { DevicesAndTerminalsSection, TerminalsSection, type TrustedBrowserRow } from './TerminalsSection';
import styles from './SettingsSecurityPage.module.css';

const now = new Date('2026-12-06T10:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;

const studio: TerminalSessionView = { id: 'b1f0c2a4-0000-4000-8000-000000000001', name: 'tagave on studio', createdAt: ago(12 * DAY), lastSeenAt: ago(2 * MIN), current: false };
const laptop: TerminalSessionView = { id: 'b1f0c2a4-0000-4000-8000-000000000002', name: 'tagave on deniz-mbp', createdAt: ago(40 * DAY), lastSeenAt: ago(3 * DAY), current: false };

const browser: TrustedBrowserRow = { id: 'a0', label: 'Safari on macOS', lastUsedAt: ago(20 * MIN), expiresAt: new Date(now.getTime() + 25 * DAY).toISOString(), ipAddress: '192.168.2.31', current: true };
const phone: TrustedBrowserRow = { id: 'a1', label: 'Safari on iOS', lastUsedAt: ago(2 * DAY), expiresAt: new Date(now.getTime() + 18 * DAY).toISOString(), ipAddress: null, current: false };

const lists = {
  none: [] as TerminalSessionView[],
  two: [studio, laptop],
  oneCurrent: [{ ...studio, current: true }, laptop],
};

function Section({ direction, terminals }: { direction: 'A' | 'B'; terminals: TerminalSessionView[] }) {
  return (
    <div className={styles.page}>
      {direction === 'A' ? (
        <>
          {/* Trusted devices as it is today (no terminals), then the new group */}
          <DevicesAndTerminalsSection devices={[browser, phone]} terminals={[]} now={now} />
          <TerminalsSection terminals={terminals} now={now} />
        </>
      ) : (
        <DevicesAndTerminalsSection devices={[browser, phone]} terminals={terminals} now={now} />
      )}
    </div>
  );
}

const meta = {
  title: 'Pages/Settings › Account › Terminals (pick a direction)',
  component: Section,
  // two directions for the owner to compare; the one not picked is deleted
  tags: ['no-shot'],
  parameters: {
    docs: {
      description: {
        component: 'Terminals signed in to this account. A: a Terminals group of its own after Trusted devices, the same row: name, last seen, Sign out. B: one Trusted devices group, terminal rows badged Terminal.',
      },
    },
  },
  decorators: [(Story) => <div style={{ maxWidth: 850, width: '100%' }}><Story /></div>],
} satisfies Meta<typeof Section>;
export default meta;
type Story = StoryObj<typeof meta>;

export const ANone: Story = { name: 'A · None', args: { direction: 'A', terminals: lists.none } };
export const ATwo: Story = { name: 'A · Two terminals', args: { direction: 'A', terminals: lists.two } };
export const AOneCurrent: Story = { name: 'A · One current', args: { direction: 'A', terminals: lists.oneCurrent } };
export const BNone: Story = { name: 'B · None', args: { direction: 'B', terminals: lists.none } };
export const BTwo: Story = { name: 'B · Two terminals', args: { direction: 'B', terminals: lists.two } };
export const BOneCurrent: Story = { name: 'B · One current', args: { direction: 'B', terminals: lists.oneCurrent } };
