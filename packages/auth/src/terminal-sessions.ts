/**
 * Ending terminal sign-ins (the tagave CLI): the checked sign-out with its
 * audit row, and the end of a person's device codes. Shared by the api's
 * routes and the Better Auth hooks, so every path that signs terminals out
 * does the same two things.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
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

/** A key of its own: a device code's signature is never a session's, nor the other way round. */
function deviceCodeSignature(env: Pick<AuthEnvConfig, 'appSecret'>, code: string): string {
  const key = Buffer.from(hkdfSync('sha256', env.appSecret, '', 'tagave/device-code', 32));
  return createHmac('sha256', key).update(code).digest('base64url');
}

/**
 * The device code as the terminal gets it: the stored code and a signature
 * that is never stored, so a copy of the database redeems nothing.
 */
export function deviceCredential(env: Pick<AuthEnvConfig, 'appSecret'>, code: string): string {
  return `${code}.${deviceCodeSignature(env, code)}`;
}

/** The stored code inside a device credential, or null when its signature is missing or wrong. */
export function openDeviceCredential(env: Pick<AuthEnvConfig, 'appSecret'>, credential: string): string | null {
  const dot = credential.indexOf('.');
  if (dot <= 0) return null;
  const code = credential.slice(0, dot);
  const got = Buffer.from(credential.slice(dot + 1));
  const expected = Buffer.from(deviceCodeSignature(env, code));
  return got.length === expected.length && timingSafeEqual(got, expected) ? code : null;
}

/** The code a person typed: as typed, then without dashes or spaces in upper case (Better Auth's own match). */
export async function deviceCodeByUserCode<T extends postgres.MaybeRow>(sql: postgres.Sql | postgres.TransactionSql, columns: string, userCode: string, lock = false): Promise<T | null> {
  const rows = await sql.unsafe<T[]>(
    `select ${columns} from auth_device_codes
      where user_code = $1 or user_code = upper(regexp_replace($1, '[^a-zA-Z0-9]', '', 'g'))
      order by (user_code = $1) desc limit 1${lock ? ' for update' : ''}`,
    [userCode],
  );
  return (rows[0] as T | undefined) ?? null;
}

export type DeviceDecision = 'done' | 'unknown' | 'expired' | 'decided' | 'unclaimed' | 'someone_else' | 'signed_out';

/**
 * Approve or deny a code its person claimed: only while it is pending, with
 * the audit row, in one transaction holding the code's row. Of two decisions
 * at once the second finds it decided. The person's row is locked first, as
 * endTerminalSignIns does, and the deciding session must still be there: a
 * revocation since the session was checked wins.
 */
export async function decideDeviceCode(
  sql: postgres.Sql,
  opts: { userId: string; sessionId: string; userCode: string; status: 'approved' | 'denied' },
): Promise<DeviceDecision> {
  return sql.begin(async (tx): Promise<DeviceDecision> => {
    await tx`select 1 from users where id = ${opts.userId} for no key update`;
    const [session] = await tx`
      select 1 from auth_sessions where id = ${opts.sessionId} and user_id = ${opts.userId} and expires_at > ${new Date()}`;
    if (!session) return 'signed_out';
    const code = await deviceCodeByUserCode<{ id: string; user_id: string | null; status: string; expires_at: Date; client_name: string | null }>(
      tx, 'id, user_id, status, expires_at, client_name', opts.userCode, true,
    );
    if (!code) return 'unknown';
    if (code.expires_at < new Date()) return 'expired';
    if (code.status !== 'pending') return 'decided';
    if (!code.user_id) return 'unclaimed';
    if (code.user_id !== opts.userId) return 'someone_else';
    await tx`update auth_device_codes set status = ${opts.status} where id = ${code.id}`;
    await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
             values (null, ${opts.userId}, ${`device_auth.${opts.status}`}, 'device_code', ${code.id},
                     ${JSON.stringify({ clientName: code.client_name })}::text::jsonb)`;
    return 'done';
  }) as Promise<DeviceDecision>;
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
