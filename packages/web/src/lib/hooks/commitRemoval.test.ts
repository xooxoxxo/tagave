import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { onPocketChanged } from '../offline/pocketChanged';
import { commitCollectionRemoval } from './useLibrary';

describe('a collection removal commits', () => {
  it('lets the pocket sync run once the deferred DELETE succeeded, not before', async () => {
    const changed = vi.fn();
    const off = onPocketChanged(changed);
    let finish: () => void = () => undefined;
    const del = vi.fn(() => new Promise<void>((r) => { finish = r; }));
    const pending = commitCollectionRemoval(new QueryClient(), 'lib-1', 'item-1', { keepalive: false }, del);
    await Promise.resolve();
    expect(del).toHaveBeenCalledWith('/collection-items/item-1', undefined);
    expect(changed).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(changed).toHaveBeenCalledTimes(1);
    off();
  });

  it('a refused DELETE changes nothing in the pocket', async () => {
    const changed = vi.fn();
    const off = onPocketChanged(changed);
    await expect(commitCollectionRemoval(new QueryClient(), 'lib-1', 'item-1', { keepalive: true }, async () => { throw { status: 500 }; }))
      .rejects.toEqual({ status: 500 });
    expect(changed).not.toHaveBeenCalled();
    off();
  });
});
