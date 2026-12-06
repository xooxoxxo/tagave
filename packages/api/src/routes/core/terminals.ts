/**
 * Terminals: the caller's own terminal sessions (the tagave CLI, signed in
 * through the device code; lib/terminalSessions.ts).
 *
 *   GET    /api/v1/me/terminals          { terminals: TerminalSessionView[] }, the last used first
 *   DELETE /api/v1/me/terminals/:id      sign that terminal out: its session is deleted, its token is 401 at once
 *   DELETE /api/v1/me/terminals/current  sign out the terminal making the request (`tagave logout`)
 *
 * A browser session never appears here and is never deleted here; another
 * person's terminal is 404. Each sign-out writes `device_session.revoked`.
 * An event stream the terminal held closes at its next ping
 * (routes/extensions/playerDevices.ts).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TerminalSessionView } from '@tagave/shared';
import { ApiError } from '../../middleware/errorHandler.js';
import { getAuthHandle } from '../../middleware/auth.js';
import { DEFAULT_TERMINAL_NAME } from '../../lib/terminalSessions.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = 'No such terminal';

function caller(request: FastifyRequest): string {
  if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
  return request.user.id;
}

export async function createTerminalRoutes(fastify: FastifyInstance) {
  fastify.get('/me/terminals', async (request): Promise<{ terminals: TerminalSessionView[] }> => {
    const userId = caller(request);
    const { sql } = getAuthHandle();
    // an expired session is signed out already (Better Auth removes it on its next read)
    const rows = await sql<Array<{ id: string; client_name: string | null; created_at: Date; updated_at: Date }>>`
      select id, client_name, created_at, updated_at
        from auth_sessions
       where user_id = ${userId} and client_kind = 'terminal' and expires_at > now()
       order by updated_at desc`;
    const current = request.clientKind === 'terminal' ? request.sessionId : undefined;
    return {
      terminals: rows.map((r) => ({
        id: r.id,
        name: r.client_name ?? DEFAULT_TERMINAL_NAME,
        createdAt: r.created_at.toISOString(),
        lastSeenAt: r.updated_at.toISOString(),
        current: r.id === current,
      })),
    };
  });

  fastify.delete('/me/terminals/:id', async (request) => {
    const userId = caller(request);
    const { id: param } = request.params as { id: string };
    const isCurrent = param === 'current';
    const id = isCurrent ? (request.clientKind === 'terminal' ? request.sessionId : undefined) : param;
    if (!id || !UUID_RE.test(id)) throw new ApiError(404, 'Not Found', NOT_FOUND);
    const { sql } = getAuthHandle();
    const revoked = await sql.begin(async (tx) => {
      const [row] = await tx<Array<{ id: string; client_name: string | null }>>`
        delete from auth_sessions
         where id = ${id} and user_id = ${userId} and client_kind = 'terminal'
         returning id, client_name`;
      if (!row) return null;
      await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
               values (null, ${userId}, 'device_session.revoked', 'auth_session', ${row.id},
                       ${JSON.stringify({ clientName: row.client_name ?? DEFAULT_TERMINAL_NAME, current: isCurrent })}::text::jsonb)`;
      return row;
    });
    if (!revoked) throw new ApiError(404, 'Not Found', NOT_FOUND);
    request.log.info({ event: 'auth.device_session.revoked', userId, sessionId: revoked.id, current: isCurrent }, 'terminal signed out');
    return { ok: true };
  });
}
