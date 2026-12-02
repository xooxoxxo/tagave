/**
 * Music Connections links (0049), shared by the linking routes (api) and the
 * pull job (worker): the audit trail of a link (spec §5 Security: create,
 * approve, refresh failure, revoke, scope change). Entries carry hosts,
 * scopes and reasons, never a token or a secret.
 */
import { createHash } from 'node:crypto';
import type postgres from 'postgres';

type Sql = postgres.Sql<any> | postgres.TransactionSql<any>;

export type McLinkAuditAction =
  | 'mc.consumer.link_create'
  | 'mc.consumer.link_approve'
  | 'mc.consumer.scope_change'
  | 'mc.consumer.refresh_failed'
  | 'mc.consumer.url_change'
  | 'mc.consumer.capabilities_available'
  | 'mc.consumer.revoke';

export async function mcLinkAudit(
  sql: Sql,
  entry: { action: McLinkAuditAction; userId: string; linkId: string | null; payload: Record<string, unknown> },
): Promise<void> {
  await sql`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
            values (null, ${entry.userId}, ${entry.action}, 'mc_link', ${entry.linkId}, ${JSON.stringify(entry.payload)}::text::jsonb)`;
}

/** In-process per-link queue so concurrent callers in one process don't each reserve a DB connection. */
const localRefreshLocks = new Map<string, Promise<void>>();

async function withLocalLinkLock<T>(linkId: string, fn: () => Promise<T>): Promise<T> {
  const prev = localRefreshLocks.get(linkId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => gate);
  localRefreshLocks.set(linkId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (localRefreshLocks.get(linkId) === tail) localRefreshLocks.delete(linkId);
  }
}

/** Deterministic two-int4 Postgres advisory lock key for one mc_links row. */
function refreshAdvisoryKey(linkId: string): [number, number] {
  const digest = createHash('sha256').update(`mc_link_refresh:${linkId}`).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

/**
 * Refresh a link's tokens one refresher at a time (the pull, a wantlist
 * decision): a rotating refresh token spent twice looks like theft to the
 * issuer, which then kills the whole token family.
 *
 * Serialization uses an in-process per-link queue + a session-level Postgres
 * advisory lock OUTSIDE any DB transaction (O-06), so the external OAuth
 * `exchange()` HTTP call never holds a Postgres transaction or `FOR UPDATE`
 * row lock, and never pins MVCC / `facetLogHorizon()`:
 *
 *   - if the sealed tokens already changed while waiting, another refresher
 *     was first, so its newer pair comes back and nothing is spent;
 *   - otherwise `exchange()` runs outside any DB transaction and the new pair
 *     is committed with a compare-and-swap on `state = 'active'`, `remote_url`,
 *     and `sealed_tokens = heldSealed`.
 *
 * Null when the link is gone, revoked or moved. `exchange` throwing releases
 * the advisory lock cleanly and passes the error on.
 */
export async function refreshLinkTokensLocked(
  sql: postgres.Sql<any>,
  link: { id: string; remoteUrl: string },
  heldSealed: string,
  exchange: () => Promise<string>,
): Promise<{ sealed: string; refreshed: boolean } | null> {
  const [k1, k2] = refreshAdvisoryKey(link.id);
  return withLocalLinkLock(link.id, async () => {
    const conn = await sql.reserve();
    try {
      await conn`select pg_advisory_lock(${k1}::int, ${k2}::int)`;
      try {
        // Standalone read — no open transaction, no FOR UPDATE row lock.
        const [row] = await conn<Array<{ sealed_tokens: string }>>`
          select sealed_tokens from mc_links
           where id = ${link.id} and state = 'active' and remote_url = ${link.remoteUrl}`;
        if (!row) return null;
        if (row.sealed_tokens !== heldSealed) return { sealed: row.sealed_tokens, refreshed: false };

        // External OAuth HTTP call executes completely outside any DB transaction.
        const next = await exchange();

        // Atomic compare-and-swap commit (fails cleanly if link was revoked/moved concurrently).
        const saved = await conn`
          update mc_links set sealed_tokens = ${next}, updated_at = now()
           where id = ${link.id} and state = 'active' and remote_url = ${link.remoteUrl} and sealed_tokens = ${heldSealed}
          returning id`;
        return saved.length > 0 ? { sealed: next, refreshed: true } : null;
      } finally {
        await conn`select pg_advisory_unlock(${k1}::int, ${k2}::int)`.catch(() => undefined);
      }
    } finally {
      conn.release();
    }
  });
}
