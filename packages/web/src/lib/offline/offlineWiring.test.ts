/**
 * Where the pocket index answers: the pieces are tested on their own
 * (pocketAnswer, useAuth's fetchMe); these hold the pages to using them.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('offline wiring', () => {
  it('Search and the Collection list wait 2 s for the server, then the pocket answers (answerWithPocket)', () => {
    for (const file of ['../../app/shell/SearchModal.tsx', '../../features/collection/CollectionPage.tsx']) {
      const tsx = source(file);
      expect(tsx).toMatch(/answerWithPocket</);
      // offline or while the app is down, at once; a late server answer replaces the pocket's
      expect(tsx).toMatch(/isOnline: \(\) => reachable/);
      expect(tsx).toMatch(/const reachable = pocketStatus\.online && !down;/);
      expect(tsx).toMatch(/queryClient\.setQueryData\(queryKey, /);
    }
  });

  it('/auth/me falls back to the pocket index\'s person, never to an invented one', () => {
    expect(source('../auth/useAuth.ts')).toMatch(/queryFn: async \(\) => \{\s*try \{\s*const user = await fetchMe\(/);
  });

  it('the down screen gives way to the offline line when the pocket index has rows', () => {
    const tsx = source('../../features/settings/update/UpdateDownScreen.tsx');
    expect(tsx).toMatch(/const cover = pocketCover\(down, pocket\);/);
    expect(tsx).toMatch(/if \(cover === 'line'\)/);
    expect(tsx).toMatch(/if \(cover === 'screen'\) root\.setAttribute\('data-app-down', ''\);/);
  });
});
