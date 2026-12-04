/**
 * A sign-out the server did not get (no network, or it failed): this device
 * is signed out at once (useAuth's signOutLocally), and a flag here keeps the
 * server's part. While it is set, /auth/me is not trusted (a cookie the
 * server still takes does not sign anyone in again); the next start and every
 * `online` send the sign-out, and only a sign-out the server took clears it.
 * A sign-in clears it too: the new session is not the one to end.
 */

const KEY = 'tagave-sign-out-pending';

export function signOutPending(): boolean {
  try {
    return globalThis.localStorage?.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export function markSignOutPending(): void {
  try {
    globalThis.localStorage?.setItem(KEY, '1');
  } catch { /* storage blocked: the server's answer is all there is */ }
}

export function clearPendingSignOut(): void {
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch { /* storage blocked */ }
}

type SignOutCall = () => Promise<{ error?: { status?: number } | null } | null | undefined>;

/**
 * Asks the server to end the session (Better Auth). Resolves once it has, or
 * when it says there is none (401/403); rejects otherwise.
 */
export async function serverSignOut(call?: SignOutCall): Promise<void> {
  const send = call ?? (async () => (await import('./authClient')).authClient().signOut());
  const { error } = (await send()) ?? {};
  if (!error) return;
  if (error.status === 401 || error.status === 403) return;
  throw error;
}

let flushing: Promise<boolean> | null = null;

/**
 * Sends a pending sign-out: true once none is pending (sent now, or none was),
 * false while the server cannot take it. One at a time.
 */
export function flushPendingSignOut(send: () => Promise<void> = serverSignOut): Promise<boolean> {
  if (!signOutPending()) return Promise.resolve(true);
  flushing ??= send()
    .then(() => { clearPendingSignOut(); return true; }, () => false)
    .finally(() => { flushing = null; });
  return flushing;
}

/** Sends a pending sign-out whenever the network comes back; returns the stop. */
export function watchPendingSignOut(
  win: EventTarget = globalThis as unknown as EventTarget,
  send: () => Promise<void> = serverSignOut,
): () => void {
  const onOnline = () => { void flushPendingSignOut(send); };
  win.addEventListener('online', onOnline);
  return () => win.removeEventListener('online', onOnline);
}
