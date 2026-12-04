/**
 * The signed-in person the pocket index belongs to, kept on this device next
 * to it: offline, /auth/me cannot answer, and without this the app would send
 * them to /login with their library in their pocket. Only what the offline
 * app shows (id, role, name) and the library of the copy. Written only after
 * a sync stored a copy for this user; gone when the index is turned off, the
 * person signs out, the server says the session is over (401/403), or someone
 * else signs in. No pocket index, no remembered session.
 */
import { ROLES, type Role, type SessionUser } from '@tagave/shared';
import { openPocket } from './pocketDb';

const KEY = 'tagave-pocket-session';

export interface RememberedSession {
  id: string;
  role: Role;
  displayName: string;
  /** the library whose pocket copy this person's is */
  libraryId: string;
}

export function rememberPocketSession(user: Pick<SessionUser, 'id' | 'role' | 'displayName'>, libraryId: string): void {
  const note: RememberedSession = { id: user.id, role: user.role, displayName: user.displayName, libraryId };
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(note));
  } catch { /* storage blocked */ }
}

/** The remembered person, or null (none, or not readable, or a role tagave does not know). */
export function pocketSession(): RememberedSession | null {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? 'null') as Partial<RememberedSession> | null;
    if (
      raw && typeof raw === 'object'
      && typeof raw.id === 'string' && typeof raw.displayName === 'string' && typeof raw.libraryId === 'string'
      && (ROLES as readonly string[]).includes(raw.role as string)
    ) {
      return { id: raw.id, role: raw.role as Role, displayName: raw.displayName, libraryId: raw.libraryId };
    }
  } catch { /* storage blocked or corrupt */ }
  return null;
}

export function forgetPocketSession(): void {
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch { /* storage blocked */ }
}

const storedOwner = async (libraryId: string) => (await openPocket()).meta(libraryId);

/**
 * The remembered person as the session user, only while this device's pocket
 * copy of their library is theirs (its meta's userId). Email and createdAt are
 * not kept: empty here.
 */
export async function pocketSessionUser(
  owner: (libraryId: string) => Promise<{ userId: string } | null> = storedOwner,
): Promise<SessionUser | null> {
  const note = pocketSession();
  if (!note) return null;
  try {
    const meta = await owner(note.libraryId);
    if (meta?.userId !== note.id) return null;
  } catch {
    return null;
  }
  return { id: note.id, role: note.role, displayName: note.displayName, email: '', createdAt: '' };
}
