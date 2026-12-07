/**
 * Event streams outlive the request that opened them: at every ping the
 * session behind one is checked, and the stream ends once it is signed out
 * or expired, or its person turned off or removed (GET /me/player/events,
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
 * that opened it no longer signs anyone in. One query at a time: while the
 * database is slow, pings do not pile checks up on the sign-in pool.
 */
export function sessionWatch(request: FastifyRequest, end: () => void): () => void {
  const { sessionId } = request;
  let asking = false;
  return () => {
    if (!sessionId || asking) return;
    asking = true;
    sessionStillValid(sessionId).then(
      (valid) => { if (!valid) end(); },
      // the database did not answer: the next ping asks again
      (err) => request.log.warn({ err }, 'event stream: session check failed'),
    ).finally(() => { asking = false; });
  };
}
