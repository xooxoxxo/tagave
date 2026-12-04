/**
 * The Physical collection page as each role sees it: Scan is for anyone who
 * reads the catalogue (catalog.read), apart from the care actions
 * (library.edit), with records and with none.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// the wantlist below the list asks its own queries: not this test's subject
vi.mock('./WantlistSection', () => ({ WantlistSection: () => null }));
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { Role } from '@tagave/shared';
import { CollectionPage } from './CollectionPage';
import { AUTH_QUERY_KEY } from '../../lib/auth/useAuth';
import { setCurrentRole } from '../../lib/auth/usePermissions';
import { LIBRARIES_QUERY_KEY, collectionQuery } from '../../lib/hooks/useLibrary';

const LIB = 'lib-1';

async function renderPage(role: Role, opts: { records: boolean }) {
  setCurrentRole(role);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(AUTH_QUERY_KEY, { id: 'u1', email: '', displayName: 'A', role, createdAt: '' });
  client.setQueryData(LIBRARIES_QUERY_KEY, [{ id: LIB, name: 'Music', app: 'music' }]);
  client.setQueryData(['collection', 'sources', LIB], {
    sources: opts.records ? [{ id: 's1', provider: 'tagave', status: 'idle', lastSyncAt: null, counts: { total: 1, mapped: 1, unmapped: 0, removed: 0 } }] : [],
  });
  client.setQueryData(collectionQuery(LIB, { view: 'active', limit: 50 }).queryKey, {
    items: [], nextCursor: null, counts: { total: 0, removed: 0, unmapped: 0, duplicates: 0, physicalOnly: 0 },
  });
  const root = createRootRoute();
  const page = createRoute({ getParentRoute: () => root, path: '/collection', component: CollectionPage });
  const router = createRouter({ routeTree: root.addChildren([page]), history: createMemoryHistory({ initialEntries: ['/collection'] }) });
  await router.load();
  return renderToStaticMarkup(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
}

afterEach(() => setCurrentRole(null));

describe('Scan on the collection page', () => {
  it('a listener scans with records, and sees no care actions', async () => {
    const html = await renderPage('listener', { records: true });
    expect(html).toContain('>Scan<');
    expect(html).not.toContain('Add a record');
    expect(html).not.toContain('Sync now');
  });

  it('a listener scans with no records yet, and is offered no add', async () => {
    const html = await renderPage('listener', { records: false });
    expect(html).toContain('No records yet');
    expect(html).toContain('>Scan<');
    expect(html).not.toContain('Add a record');
  });

  it('an owner still has Scan beside the care actions, in both states', async () => {
    const full = await renderPage('owner', { records: true });
    expect(full).toContain('>Scan<');
    expect(full).toContain('Add a record');
    const empty = await renderPage('owner', { records: false });
    expect(empty).toContain('>Scan<');
    expect(empty).toContain('Add a record');
  });
});
