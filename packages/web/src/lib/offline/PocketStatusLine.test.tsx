import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PocketStatus } from './pocketSync';
import { PocketStatusLine } from './PocketStatusLine';

const LIB = 'lib-1';

describe('PocketStatusLine', () => {
  const NOW = new Date('2026-12-03T12:00:00.000Z');
  const base: PocketStatus = { enabled: true, online: true, syncedAt: null, counts: null, syncing: false, libraryId: LIB, userId: 'u1', complete: true, snapshot: null };

  it('says nothing while online', () => {
    expect(renderToStaticMarkup(<PocketStatusLine status={{ ...base, syncedAt: '2026-12-03T10:00:00.000Z' }} now={NOW} />)).toBe('');
  });

  it('offline: how old the pocket index is, or that there is none', () => {
    const synced = renderToStaticMarkup(
      <PocketStatusLine status={{ ...base, online: false, syncedAt: '2026-12-03T10:00:00.000Z' }} now={NOW} />,
    );
    expect(synced).toContain('Offline pocket index · Synced 2h ago');
    expect(synced).toContain('role="status"');
    const empty = renderToStaticMarkup(<PocketStatusLine status={{ ...base, online: false }} now={NOW} />);
    expect(empty).toContain('Offline · No pocket index');
    expect(synced + empty).not.toContain('—');
  });

  it('offline with a copy a sync cut off: incomplete', () => {
    const cut = renderToStaticMarkup(
      <PocketStatusLine status={{ ...base, online: false, syncedAt: '2026-12-03T10:00:00.000Z', complete: false }} now={NOW} />,
    );
    expect(cut).toContain('Offline pocket index · Incomplete');
  });
});
