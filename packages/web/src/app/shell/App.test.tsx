/** Signed out while a tunnel run moves tagave: Remote access alone at the old address, the router's page anywhere else. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { tunnelKey } from '../../features/settings/useTunnel';
import { HOME, OFF_VIEW, PUBLIC, tunnelRun } from '../../stories/tunnelFixtures';
import { App } from './App';

let isError = true;
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  Outlet: () => 'the page',
  useNavigate: () => () => undefined,
  useLocation: () => ({ pathname: '/settings/remote-access', href: '/settings/remote-access', search: {} }),
}));
vi.mock('../../lib/auth/useAuth', async (original) => ({ ...(await original<object>()), useMe: () => ({ data: undefined, isLoading: false, isError }) }));

function at(origin: string, seen: boolean): string {
  vi.stubGlobal('window', { location: { origin } });
  const client = new QueryClient();
  if (seen) client.setQueryData(tunnelKey, { ...OFF_VIEW, run: tunnelRun('enable', 'switch') });
  return renderToStaticMarkup(<QueryClientProvider client={client}><App /></QueryClientProvider>);
}

describe('App, signed out under a tunnel run', () => {
  afterEach(() => { vi.unstubAllGlobals(); isError = true; });

  it('shows Remote access only to a tab at the old address that saw the run', () => {
    expect(at(HOME, true)).toContain('Remote access</h1>');
    expect(at(HOME, false)).toBe('the page');
    expect(at(PUBLIC, true)).toBe('the page');
    isError = false;
    expect(at(HOME, true)).toBe('the page');
  });
});
