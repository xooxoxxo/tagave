import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@tagave/shared';
import { forgetPocketSession, pocketSession, rememberPocketSession } from './pocketSession';

const USER: SessionUser = { id: '01890000-0000-7000-8000-000000000001', email: 'a@example.test', displayName: 'A', role: 'owner', createdAt: '2026-01-01T00:00:00.000Z' };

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

  it('remembers the person, and forgets them', () => {
    expect(pocketSession()).toBeNull();
    rememberPocketSession(USER);
    expect(pocketSession()).toEqual(USER);
    forgetPocketSession();
    expect(pocketSession()).toBeNull();
  });

  it('reads nothing from a corrupt note', () => {
    store.set('tagave-pocket-session', '{not json');
    expect(pocketSession()).toBeNull();
    store.set('tagave-pocket-session', JSON.stringify({ id: 1 }));
    expect(pocketSession()).toBeNull();
  });
});
