import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@tagave/shared';
import { forgetPocketSession, pocketSession, pocketSessionUser, rememberPocketSession } from './pocketSession';

const USER: SessionUser = { id: '01890000-0000-7000-8000-000000000001', email: 'a@example.test', displayName: 'A', role: 'owner', createdAt: '2026-01-01T00:00:00.000Z' };
const LIB = 'lib-1';

describe('pocketSession', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('remembers only the id, role, name and library, and forgets them', () => {
    expect(pocketSession()).toBeNull();
    rememberPocketSession(USER, LIB);
    expect(pocketSession()).toEqual({ id: USER.id, role: 'owner', displayName: 'A', libraryId: LIB });
    expect(store.get('tagave-pocket-session')).not.toContain('example.test');
    forgetPocketSession();
    expect(pocketSession()).toBeNull();
  });

  it('reads nothing from a corrupt note or an unknown role', () => {
    store.set('tagave-pocket-session', '{not json');
    expect(pocketSession()).toBeNull();
    store.set('tagave-pocket-session', JSON.stringify({ id: 1 }));
    expect(pocketSession()).toBeNull();
    store.set('tagave-pocket-session', JSON.stringify({ id: USER.id, role: 'admin', displayName: 'A', libraryId: LIB }));
    expect(pocketSession()).toBeNull();
  });

  it('stands in only when the stored copy of that library is the same person\'s', async () => {
    rememberPocketSession(USER, LIB);
    const mine = vi.fn(async () => ({ userId: USER.id }));
    await expect(pocketSessionUser(mine)).resolves.toMatchObject({ id: USER.id, role: 'owner', displayName: 'A' });
    expect(mine).toHaveBeenCalledWith(LIB);
    await expect(pocketSessionUser(async () => ({ userId: 'someone-else' }))).resolves.toBeNull();
    await expect(pocketSessionUser(async () => null)).resolves.toBeNull();
    await expect(pocketSessionUser(async () => { throw new Error('no IndexedDB'); })).resolves.toBeNull();
    forgetPocketSession();
    await expect(pocketSessionUser(mine)).resolves.toBeNull();
  });
});
