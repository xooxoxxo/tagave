/**
 * Ending terminal sign-ins (the tagave CLI): the checked sign-out with its
 * audit row, and the end of a person's device codes. Shared by the api's
 * routes and the Better Auth hooks, so every path that signs terminals out
 * does the same two things.
 */
import { makeSignature } from 'better-auth/crypto';
import type postgres from 'postgres';
import { deriveAuthSecret, type AuthEnvConfig } from './config.js';

export const DEFAULT_TERMINAL_NAME = 'tagave CLI';

/**
 * What a terminal holds: its session row's token, signed like the session
 * cookie (`token.signature`, base64, so one dot and b64token characters
 * only). The stored token alone signs nobody in (bearer's requireSignature),
 * and a new APP_SECRET ends every terminal.
 */
export async function terminalCredential(env: Pick<AuthEnvConfig, 'appSecret'>, token: string): Promise<string> {
  return `${token}.${await makeSignature(token, deriveAuthSecret(env.appSecret))}`;
}

/**
 * Delete a person's terminal sessions (one with `id`, else all of them) and
 * write `device_session.revoked` for each one deleted. Run it in a
 * transaction: the delete and its audit rows are one change.
 */
export async function signOutTerminals(
  tx: postgres.TransactionSql,
  opts: { userId: string; actorId: string; id?: string; current?: boolean },
): Promise<string[]> {
  const rows = await tx<Array<{ id: string; client_name: string | null }>>`
    delete from auth_sessions
     where user_id = ${opts.userId} and client_kind = 'terminal' and (${opts.id ?? null}::uuid is null or id = ${opts.id ?? null}::uuid)
     returning id, client_name`;
  for (const row of rows) {
    await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
             values (null, ${opts.actorId}, 'device_session.revoked', 'auth_session', ${row.id},
                     ${JSON.stringify({ clientName: row.client_name ?? DEFAULT_TERMINAL_NAME, current: opts.current ?? false })}::text::jsonb)`;
  }
  return rows.map((r) => r.id);
}

/**
 * End a person's terminal sign-ins, finished or not: their device codes and
 * terminal sessions. users.updated_at moves first, which also locks the row
 * until the transaction ends: an exchange that already took its code compares
 * it under the same lock before its session counts (api deviceAuth.ts), so
 * it sees this change and gives the session up.
 */
export async function endTerminalSignIns(tx: postgres.TransactionSql, userId: string, actorId: string): Promise<void> {
  await tx`update users set updated_at = clock_timestamp() where id = ${userId}`;
  await tx`delete from auth_device_codes where user_id = ${userId}`;
  await signOutTerminals(tx, { userId, actorId });
}
