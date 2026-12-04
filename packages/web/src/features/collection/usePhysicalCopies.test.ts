import { afterEach, describe, expect, it, vi } from 'vitest';
import { MutationObserver, QueryClient, onlineManager } from '@tanstack/react-query';
import { barcodeLookup } from './usePhysicalCopies';

describe('the barcode lookup in an open tab that went offline', () => {
  afterEach(() => { onlineManager.setOnline(true); });

  it('runs (and fails at once) instead of pausing, so the scanner answers rather than spins', async () => {
    onlineManager.setOnline(false);
    const get = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const observer = new MutationObserver(new QueryClient(), barcodeLookup('lib-1', true, get));
    const outcome = await Promise.race([
      observer.mutate('0724384960650').then(() => 'ok', () => 'failed'),
      new Promise<'paused'>((r) => setTimeout(() => r('paused'), 300)),
    ]);
    expect(outcome).toBe('failed');
    expect(get).toHaveBeenCalledWith('/libraries/lib-1/collection/barcode/0724384960650');
  });
});
