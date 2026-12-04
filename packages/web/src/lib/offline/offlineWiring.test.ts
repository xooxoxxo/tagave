/**
 * Where the pocket index answers: the pieces are tested on their own
 * (pocketAnswer, useAuth's fetchMe); these hold the pages to using them.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('offline wiring', () => {
  it('Search and the Collection list wait 2 s for the server, then the pocket answers (answerWithPocket)', () => {
    // Search's query lives in searchPocket.ts; the page computes `reachable` and hands it in
    const search = source('../../app/shell/searchPocket.ts');
    const collection = source('../../features/collection/CollectionPage.tsx');
    for (const tsx of [search, collection]) {
      expect(tsx).toMatch(/answerWithPocket</);
      // offline or while the app is down, at once; a late server answer replaces the pocket's
      expect(tsx).toMatch(/isOnline: \(\) => reachable/);
      expect(tsx).toMatch(/queryClient\.setQueryData\(queryKey, /);
      // an open tab gone offline in place still runs it (TanStack would pause an online-only query)
      expect(tsx).toMatch(/networkMode: 'offlineFirst'/);
    }
    for (const tsx of [source('../../app/shell/SearchModal.tsx'), collection]) {
      expect(tsx).toMatch(/const reachable = pocketStatus\.online && !down;/);
    }
    expect(source('../../app/shell/SearchModal.tsx')).toMatch(/\.\.\.searchQuery\(queryClient, \{/);
  });

  it('a copy or a wantlist entry changed here syncs the pocket at once (pocketChanged)', () => {
    const physical = source('../hooks/useLibrary.ts').match(/export function useInvalidatePhysical[\s\S]*?\n}\n/)?.[0] ?? '';
    expect(physical).toMatch(/pocketChanged\(\);/);
    // the add and edit hooks go through it
    expect(source('../../features/collection/usePhysicalCopies.ts').match(/onSuccess: invalidate,/g)).toHaveLength(2);
    expect(source('../../features/collection/useWantlist.ts').match(/pocketChanged\(\);/g)).toHaveLength(2);
  });

  it('/auth/me falls back to the pocket index\'s person, never to an invented one', () => {
    const auth = source('../auth/useAuth.ts');
    expect(auth).toMatch(/queryFn: meQueryFn\(queryClient, deps\),/);
    expect(auth).toMatch(/return useQuery\(meQuery\(queryClient\)\);/);
  });

  it('the down screen gives way to the offline line when the pocket index has rows', () => {
    const tsx = source('../../features/settings/update/UpdateDownScreen.tsx');
    expect(tsx).toMatch(/const cover = pocketCover\(down, pocket\);/);
    expect(tsx).toMatch(/if \(cover === 'line'\) return null;/);
    expect(tsx).toMatch(/pocketCover\(down, pocket\) !== 'line'/);
    // in the flow above <main>, not fixed over the header
    expect(source('../../app/shell/Layout.tsx')).toMatch(/<PocketDownLine \/>\s*<main id="main-content"/);
    expect(source('../../features/settings/update/UpdateDownScreen.module.css')).not.toMatch(/\.pocketLine \{[^}]*position: fixed/);
    expect(tsx).toMatch(/if \(cover === 'screen'\) root\.setAttribute\('data-app-down', ''\);/);
  });
});
