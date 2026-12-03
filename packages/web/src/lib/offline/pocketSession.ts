/**
 * The signed-in person the pocket index belongs to, kept on this device next
 * to it: offline, /auth/me cannot answer, and without this the app would send
 * them to /login with their library in their pocket. Written only after a
 * sync stored a copy for this user; gone when the index is turned off or the
 * person signs out. No pocket index, no remembered session.
 */
import type { SessionUser } from '@tagave/shared';

const KEY = 'tagave-pocket-session';

export function rememberPocketSession(user: SessionUser): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(user));
  } catch { /* storage blocked */ }
}

/** The remembered person, or null (none, or not readable). */
export function pocketSession(): SessionUser | null {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? 'null');
    if (raw && typeof raw === 'object' && typeof (raw as SessionUser).id === 'string' && typeof (raw as SessionUser).role === 'string') {
      return raw as SessionUser;
    }
  } catch { /* storage blocked or corrupt */ }
  return null;
}

export function forgetPocketSession(): void {
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch { /* storage blocked */ }
}
