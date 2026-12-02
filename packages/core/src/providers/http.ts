/**
 * Shared HTTP timeout, Retry-After parsing, and typed rate-limit error helpers
 * for external metadata providers (B-06, O-11/O-18).
 */

/** Default per-request network timeout so hung upstream sockets never deadlock serialized pacer chains. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 20_000;

/** Typed error for HTTP 429/503 or provider body rate limits (e.g. Last.fm error 29). */
export class ProviderRateLimitError extends Error {
  readonly isRateLimit = true;
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(message: string, opts: { status: number; retryAfterMs?: number }) {
    super(message);
    this.name = 'ProviderRateLimitError';
    this.status = opts.status;
    if (opts.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0) {
      this.retryAfterMs = opts.retryAfterMs;
    }
  }
}

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds.
 * Returns `undefined` when missing or unparseable (never returns `NaN` or negative values).
 */
export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, dateMs - now);
}

/** Build an AbortSignal bounded by `timeoutMs`, optionally combined with a caller signal. */
export function providerSignal(timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS, caller?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}
