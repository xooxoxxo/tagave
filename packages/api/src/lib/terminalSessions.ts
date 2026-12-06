/**
 * Terminal sessions: the ones the device-code sign-in makes for the tagave
 * CLI (routes/core/betterAuth.ts). They are marked `terminal`, carry the name
 * the terminal sent, and last a year from their last use (resolveSession
 * moves the end at most once a day).
 */
import type postgres from 'postgres';

export const TERMINAL_SESSION_DAYS = 365;
export const TERMINAL_SESSION_MS = TERMINAL_SESSION_DAYS * 24 * 60 * 60 * 1000;
/** How often the end of a terminal session moves: Better Auth's updateAge. */
export const TERMINAL_SLIDE_EVERY_MS = 24 * 60 * 60 * 1000;
export const TERMINAL_NAME_MAX = 60;
export const DEFAULT_TERMINAL_NAME = 'tagave CLI';

/** The name as kept: trimmed, at most 60 characters, "tagave CLI" when there is none. */
export function terminalName(name: unknown): string {
  if (typeof name !== 'string') return DEFAULT_TERMINAL_NAME;
  // no control characters, bidi overrides or isolates in a name shown in Settings › Security
  const clean = name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  const cut = Array.from(clean).slice(0, TERMINAL_NAME_MAX).join('').trim();
  return cut || DEFAULT_TERMINAL_NAME;
}

/** Mark a session as a terminal's: its kind, its name and a 365-day end. */
export async function markTerminalSession(sql: postgres.Sql, sessionId: string, name: string): Promise<void> {
  await sql`
    update auth_sessions
       set client_kind = 'terminal',
           client_name = ${terminalName(name)},
           expires_at = now() + make_interval(days => ${TERMINAL_SESSION_DAYS}),
           updated_at = now()
     where id = ${sessionId}`;
}

/** Due when the end is more than a day short of a year away. */
export function terminalSlideDue(expiresAt: Date | string, now = Date.now()): boolean {
  return new Date(expiresAt).getTime() < now + TERMINAL_SESSION_MS - TERMINAL_SLIDE_EVERY_MS;
}

/** How often a terminal's last use (updated_at) moves between slides. */
export const TERMINAL_TOUCH_EVERY_MS = 60 * 60 * 1000;

/** Due when the last use on record is more than an hour old. */
export function terminalTouchDue(updatedAt: Date | string, now = Date.now()): boolean {
  return new Date(updatedAt).getTime() < now - TERMINAL_TOUCH_EVERY_MS;
}

/** Record a terminal's use now; a no-op when it was recorded within the hour, or on any other session. */
export async function touchTerminalSession(sql: postgres.Sql, sessionId: string): Promise<void> {
  await sql`
    update auth_sessions set updated_at = now()
     where id = ${sessionId} and client_kind = 'terminal' and updated_at < now() - interval '1 hour'`;
}

/**
 * A terminal signed itself out (`POST /api/auth/sign-out`, `tagave logout`):
 * the same audit row as Settings › Security's Sign out, written only once the
 * session is gone.
 */
export async function auditTerminalSignOut(
  sql: postgres.Sql,
  session: { id: string; userId: string; name: string | null },
): Promise<void> {
  await sql`
    insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
    select null, ${session.userId}, 'device_session.revoked', 'auth_session', ${session.id},
           ${JSON.stringify({ clientName: session.name ?? DEFAULT_TERMINAL_NAME, current: true })}::text::jsonb
     where not exists (select 1 from auth_sessions where id = ${session.id})`;
}

/** Move a terminal session's end to a year from now (a no-op on any other session). */
export async function slideTerminalSession(sql: postgres.Sql, sessionId: string): Promise<void> {
  await sql`
    update auth_sessions
       set expires_at = now() + make_interval(days => ${TERMINAL_SESSION_DAYS}),
           updated_at = now()
     where id = ${sessionId} and client_kind = 'terminal'`;
}
