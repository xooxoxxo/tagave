/**
 * Event streams outlive the request that opened them: at every ping the
 * session behind one is checked, and the stream ends once it is signed out
 * or expired, its person turned off or removed, or the check gets no answer (GET /me/player/events,
 * GET /libraries/:id/jobs/stream).
 */
import type { FastifyRequest } from 'fastify';
import { getAuthHandle } from '../middleware/auth.js';

export const EVENTS_PING_MS = 15_000;

/** The session still signs its person in: it exists, has not expired, and the person is active. */
export async function sessionStillValid(sessionId: string): Promise<boolean> {
  const { sql } = getAuthHandle();
  const rows = await sql`
    select 1 from auth_sessions s join users u on u.id = s.user_id
     where s.id = ${sessionId} and s.expires_at > now() and u.disabled_at is null and u.removed_at is null`;
  return rows.length > 0;
}

/**
 * The check for one stream, run at every ping: calls `end` when the session
 * that opened it no longer signs anyone in, or when that cannot be told: the
 * query failed, or is still unanswered at the next ping. One query at a time,
 * so a slow database gets no pile of them. The web app opens the stream again
 * by itself (web sharedStream.ts).
 */
export function sessionWatch(request: FastifyRequest, end: () => void): () => void {
  const { sessionId } = request;
  let asking = false;
  return () => {
    if (!sessionId) return;
    if (asking) {
      request.log.warn('event stream: no answer to the session check; the stream ends');
      end();
      return;
    }
    asking = true;
    sessionStillValid(sessionId).then(
      (valid) => {
        asking = false;
        if (!valid) end();
      },
      (err) => {
        request.log.warn({ err }, 'event stream: session check failed; the stream ends');
        end();
      },
    );
  };
}
