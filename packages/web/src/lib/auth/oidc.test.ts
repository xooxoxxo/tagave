import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/api';
import { stepUpWithOidc } from './oidc';

/** The step-up the server reports now: fresh from the sign-in, not yet re-verified at the service. */
let verifiedAt = '2026-12-06T10:00:00.000Z';
const popup = { closed: false, location: { href: '' }, close: () => { popup.closed = true; } };

describe('stepUpWithOidc', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    verifiedAt = '2026-12-06T10:00:00.000Z';
    popup.closed = false;
    vi.stubGlobal('window', { open: () => popup });
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.spyOn(api, 'get').mockImplementation(async () => ({ fresh: true, methods: ['oidc'], verifiedAt }) as never);
    vi.spyOn(api, 'post').mockResolvedValue({ url: 'https://auth.example.com/authorize' } as never);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('a fresh sign-in is enough by default', async () => {
    const done = stepUpWithOidc();
    await vi.advanceTimersByTimeAsync(1500);
    expect((await done).verifiedAt).toBe(verifiedAt);
  });

  it('reprove: a fresh sign-in is not enough; waits for the re-verification itself', async () => {
    let ended = false;
    const done = stepUpWithOidc(undefined, true).then((s) => { ended = true; return s; });
    await vi.advanceTimersByTimeAsync(6000);
    expect([ended, popup.closed]).toEqual([false, false]);
    verifiedAt = '2026-12-06T10:01:00.000Z';
    await vi.advanceTimersByTimeAsync(1500);
    expect((await done).verifiedAt).toBe(verifiedAt);
    expect(popup.closed).toBe(true);
  });

  it('reprove: the popup closed without it rejects', async () => {
    const done = expect(stepUpWithOidc(undefined, true)).rejects.toThrow('did not confirm');
    await vi.advanceTimersByTimeAsync(0);
    popup.closed = true;
    await vi.advanceTimersByTimeAsync(1500);
    await done;
  });
});
