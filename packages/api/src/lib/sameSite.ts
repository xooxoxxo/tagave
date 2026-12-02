import type { FastifyRequest } from 'fastify';
import { ApiError } from '../middleware/errorHandler.js';
import { getAuthHandle } from '../middleware/auth.js';

/** Reject cross-origin mutations on session-authenticated routes. */
export function sameSite(request: FastifyRequest): void {
  const origin = request.headers.origin;
  if (origin !== undefined && !getAuthHandle().env.trustedOrigins.includes(origin)) {
    throw new ApiError(403, 'Forbidden', 'Change your connections on tagave itself.');
  }
}
