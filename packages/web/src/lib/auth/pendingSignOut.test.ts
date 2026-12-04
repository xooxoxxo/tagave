/**
 * A sign-out the server did not get (offline, or it failed): the device is
 * cleared at once, a pending flag remembers the server's part, and the next
 * start or `online` sends it before /auth/me is trusted again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  vi.resetModules();
});
afterEach(() => vi.unstubAllGlobals());

describe('pending sign-out', () => {
  it('flushes: sends the sign-out, and only then clears the flag', async () => {
    const { flushPendingSignOut, markSignOutPending, signOutPending } = await import('./pendingSignOut');
    markSignOutPending();
    let release: () => void = () => undefined;
    const send = vi.fn(() => new Promise<void>((r) => { release = r; }));
    const done = flushPendingSignOut(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(signOutPending()).toBe(true); // not before the server answered
    release();
    await expect(done).resolves.toBe(true);
    expect(signOutPending()).toBe(false);
  });

  it('keeps the flag when the server cannot be reached', async () => {
    const { flushPendingSignOut, markSignOutPending, signOutPending } = await import('./pendingSignOut');
    markSignOutPending();
    await expect(flushPendingSignOut(async () => { throw new TypeError('Failed to fetch'); })).resolves.toBe(false);
    expect(signOutPending()).toBe(true);
  });

  it('sends nothing with no sign-out pending', async () => {
    const { flushPendingSignOut } = await import('./pendingSignOut');
    const send = vi.fn(async () => undefined);
    await expect(flushPendingSignOut(send)).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('tries again when the network comes back', async () => {
    const { markSignOutPending, signOutPending, watchPendingSignOut } = await import('./pendingSignOut');
    markSignOutPending();
    const win = new EventTarget();
    const send = vi.fn(async () => undefined);
    const stop = watchPendingSignOut(win, send);
    win.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(signOutPending()).toBe(false));
    expect(send).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a session the server already ended (401) counts as signed out', async () => {
    const { serverSignOut } = await import('./pendingSignOut');
    await expect(serverSignOut(async () => ({ error: { status: 401 } }))).resolves.toBeUndefined();
    await expect(serverSignOut(async () => ({ error: { status: 500 } }))).rejects.toMatchObject({ status: 500 });
  });
});
