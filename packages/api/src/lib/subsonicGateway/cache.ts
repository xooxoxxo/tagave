/**
 * Verified phone-app credentials, kept for a minute after their last use
 * (each hit restarts the minute) so a phone syncing an album does not look
 * up and unseal a password per request, and a phone in use is not counted
 * against the sign-in limits. The key is a
 * hash (credentialCacheKey), never the credential. A change to the person's
 * player account or tagave account drops their entries at once
 * (invalidateGatewayCredentials), so nothing outlives a new password, a
 * cleared one, a lock or a disabled account.
 */
const TTL_MS = 60_000;
const MAX_KEYS = 10_000;

const entries = new Map<string, { userId: string; until: number }>();

export function cachedGatewayUser(key: string, now = Date.now()): string | null {
  const e = entries.get(key);
  if (!e) return null;
  if (now >= e.until) {
    entries.delete(key);
    return null;
  }
  e.until = now + TTL_MS;
  return e.userId;
}

export function rememberGatewayUser(key: string, userId: string, now = Date.now()): void {
  entries.delete(key);
  while (entries.size >= MAX_KEYS) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }
  entries.set(key, { userId, until: now + TTL_MS });
}

/** Called whenever a person's phone password, player account or tagave account changes. */
export function invalidateGatewayCredentials(userId: string): void {
  for (const [k, v] of entries) if (v.userId === userId) entries.delete(k);
}

/** Tests. */
export function clearGatewayCredentials(): void {
  entries.clear();
}
