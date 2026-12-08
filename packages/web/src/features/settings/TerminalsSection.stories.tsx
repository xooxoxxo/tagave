import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TerminalSessionView } from '@tagave/shared';
import { TrustedDevicesSection } from './SettingsSecurityPage';
import { TERMINALS_KEY } from './useSecurity';
import type { SecurityStatus } from './securityModel';
import styles from './SettingsSecurityPage.module.css';

const now = Date.now();
const ago = (ms: number) => new Date(now - ms).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;

const studio: TerminalSessionView = { id: 'b1f0c2a4-0000-4000-8000-000000000001', name: 'tagave on studio', createdAt: ago(12 * DAY), lastSeenAt: ago(2 * MIN), current: false };
const laptop: TerminalSessionView = { id: 'b1f0c2a4-0000-4000-8000-000000000002', name: 'tagave on deniz-mbp', createdAt: ago(40 * DAY), lastSeenAt: ago(3 * DAY), current: false };

const SAFARI_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const SAFARI_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

const status = (browsers: boolean): SecurityStatus => ({
  config: { publicUrl: 'https://music.example.com', passkeysAvailable: true },
  password: { set: true, changedAt: ago(60 * DAY) },
  twoFactor: { enabled: true, backupCodesLeft: 7 },
  passkeys: [],
  trustedDevices: browsers
    ? [
        { id: 'a0', userAgent: SAFARI_MAC, ipAddress: '192.168.2.31', createdAt: ago(5 * DAY), lastUsedAt: ago(20 * MIN), expiresAt: ago(-25 * DAY), current: true },
        { id: 'a1', userAgent: SAFARI_IOS, ipAddress: null, createdAt: ago(12 * DAY), lastUsedAt: ago(2 * DAY), expiresAt: ago(-18 * DAY), current: false },
      ]
    : [],
});

/** The real Trusted devices group, its terminals already loaded (nothing fetched). */
function Section({ terminals, browsers = true }: { terminals: TerminalSessionView[]; browsers?: boolean }) {
  const [client] = useState(() => {
    const c = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    c.setQueryData(TERMINALS_KEY, terminals);
    return c;
  });
  return (
    <QueryClientProvider client={client}>
      <div className={styles.page}>
        <TrustedDevicesSection data={status(browsers)} />
      </div>
    </QueryClientProvider>
  );
}

const meta = {
  title: 'Pages/Settings › Account › Trusted devices',
  component: Section,
  // the "ago" labels count from the real clock: kept out of the visual baselines
  tags: ['no-shot'],
  parameters: {
    docs: {
      description: {
        component: 'Trusted devices: the remembered browsers (Forget), then the terminals signed in to this account, badged Terminal (Sign out).',
      },
    },
  },
  decorators: [(Story) => <div style={{ maxWidth: 850, width: '100%' }}><Story /></div>],
} satisfies Meta<typeof Section>;
export default meta;
type Story = StoryObj<typeof meta>;

export const NoTerminals: Story = { name: 'No terminals', args: { terminals: [] } };
export const TwoTerminals: Story = { name: 'Two terminals', args: { terminals: [studio, laptop] } };
export const OneCurrent: Story = { name: 'This terminal', args: { terminals: [{ ...studio, current: true }, laptop] } };
export const Nothing: Story = { name: 'None', args: { terminals: [], browsers: false } };
