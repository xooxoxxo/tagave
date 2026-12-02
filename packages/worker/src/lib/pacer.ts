/**
 * Provider pacer shared across worker processes through provider_state
 * (spec §10.2.1: one limiter per provider, shared by every job). A process-
 * local promise chain serialises calls inside one process; the DB row
 * serialises across processes (file worker, identify worker, api).
 */
import { ProviderRateLimitError } from '@tagave/core';
import type { Sql } from './context.js';

/** provider_state rows. Discogs has ONE budget whether or not a token is
 * used (token → per-token, else per-IP; all our processes share both). */
export type ProviderName = 'musicbrainz' | 'discogs' | 'wikidata' | 'caa' | 'critiquebrainz' | 'wikipedia' | 'acoustid' | 'itunes' | 'listenbrainz' | 'lastfm';

/** Request intervals in ms (spec §10.2.1 headroom under each limit). */
export const PROVIDER_INTERVALS = {
  musicbrainz: 1100,   // 1 req/s
  discogsAuth: 1091,   // 55/min authenticated (limit 60)
  discogsAnon: 2400,   // 25/min unauthenticated
  wikidata: 1000,
  critiquebrainz: 1000, // MetaBrainz etiquette, 1 req/s
  wikipedia: 1000,      // Action API: serial requests, maxlag=5
  acoustid: 340,        // 3 req/s (IDN-5)
  itunes: 4000,         // Apple's keyless lookup allows about 20 a minute: 15 (Listen elsewhere)
  listenbrainz: 1000,   // ListenBrainz: "never more than ONE call per second" (Similar artists)
  lastfm: 1000,         // Last.fm asks for no more than 5 a second; one is plenty (Similar artists)
} as const;

/** Maximum cooldown duration (5 minutes) so a hostile/broken Retry-After never parks a provider for hours (O-11). */
export const MAX_COOLDOWN_MS = 5 * 60_000;

/** Default outer timeout for a single paced provider call so a hung socket cannot deadlock the serialized chain (B-06). */
export const DEFAULT_PACED_CALL_TIMEOUT_MS = 90_000;

/**
 * Escalating cooldown. MusicBrainz answers 503 the moment a per-IP window is
 * exceeded and recovers within seconds, so a minute-long freeze per 503 was
 * costing more throughput than the overrun itself: 5 s → 15 s → 45 s.
 * A provider's Retry-After (Discogs 429) wins when longer, capped at MAX_COOLDOWN_MS.
 */
export function cooldownMsForAttempt(attempt: number, retryAfterMs?: number): number {
  const base = 5_000 * 3 ** Math.max(0, Math.min(attempt, 3) - 1);
  const validRetry = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
    ? retryAfterMs
    : 0;
  return Math.min(MAX_COOLDOWN_MS, Math.max(validRetry, base));
}

/** Apply ±20% jitter to a cooldown duration, keeping it within [1_000, MAX_COOLDOWN_MS] (O-11). */
export function jitterCooldownMs(baseMs: number, random: () => number = Math.random): number {
  const factor = 0.8 + random() * 0.4;
  return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, Math.round(baseMs * factor)));
}

/**
 * 503 (MusicBrainz) and 429 (Discogs/Wikidata) both mean "back off".
 * Prefers typed rate-limit errors (`ProviderRateLimitError`, `isRateLimit: true`,
 * or HTTP `status` 429/503) so 404 paths like `/releases/429` never trigger false cooldowns (O-11).
 */
export function isRateLimitError(err: unknown): boolean {
  if (err instanceof ProviderRateLimitError) return true;
  if (err && typeof err === 'object') {
    const typed = err as { isRateLimit?: unknown; status?: unknown };
    if (typed.isRateLimit === true) return true;
    if (typed.status === 429 || typed.status === 503) return true;
    if (typeof typed.status === 'number') return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /^(?:429|503)\b|\bHTTP\s+(?:429|503)\b|\((?:429|503)\)|rate[- ]?limit/i.test(msg);
}

/**
 * MusicBrainz answers 503 "web server is currently busy" under its own load,
 * unrelated to our per-IP budget: that request should simply be retried,
 * while everyone else keeps their 1.1 s cadence. Only a real rate-limit
 * message ("exceeding the allowable rate") earns the shared cooldown.
 */
export function isServerBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /currently busy|try again later/i.test(msg) && !/exceeding|rate limit exceeded/i.test(msg);
}

/**
 * Claim the next slot for a provider and sleep until it arrives. One atomic
 * upsert: the row's next_slot_at is pushed forward by intervalMs from
 * max(previous slot, now, circuit_open_until); the caller gets its own slot
 * time back. Sleep is computed from the server's clock (slot_at - now())
 * so host clock skew cannot shorten the interval.
 */
export async function claimSlot(sql: Sql, provider: ProviderName, intervalMs: number): Promise<void> {
  const secs = intervalMs / 1000;
  const rows = await sql`
    insert into provider_state (provider, window_started_at, requests_used, next_slot_at)
    values (${provider}, now(), 1, now() + make_interval(secs => ${secs}))
    on conflict (provider) do update set
      next_slot_at = greatest(
        coalesce(provider_state.next_slot_at, now()),
        now(),
        coalesce(provider_state.circuit_open_until, now())
      ) + make_interval(secs => ${secs}),
      requests_used = coalesce(provider_state.requests_used, 0) + 1
    returning
      extract(epoch from (next_slot_at - make_interval(secs => ${secs}) - now())) * 1000 as wait_ms
  ` as unknown as Array<{ wait_ms: number | string }>;
  const waitMs = Math.max(0, Math.round(Number(rows[0]?.wait_ms ?? 0)));
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
}

/** Open the provider's circuit for `ms` (never shortens an existing cooldown). */
export async function openCooldown(sql: Sql, provider: ProviderName, ms: number, reason: string): Promise<void> {
  await sql`
    insert into provider_state (provider, window_started_at, requests_used, circuit_open_until, last_429_at, last_error)
    values (${provider}, now(), 0, now() + make_interval(secs => ${ms / 1000}), now(), ${reason.slice(0, 500)})
    on conflict (provider) do update set
      circuit_open_until = greatest(coalesce(provider_state.circuit_open_until, now()), now() + make_interval(secs => ${ms / 1000})),
      last_429_at = now(),
      last_error = ${reason.slice(0, 500)}
  `;
}

interface PacedOptions {
  /** attempts including the first (default 3) */
  maxAttempts?: number;
  /** runs after every successful call (e.g. inspect rate-limit headers) */
  afterCall?: () => Promise<void> | void;
  /** outer per-call timeout in ms (default DEFAULT_PACED_CALL_TIMEOUT_MS) */
  timeoutMs?: number;
}

function withOuterTimeout<T>(fn: () => Promise<T>, timeoutMs: number, provider: ProviderName): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fn();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${provider} request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    fn().then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

const chains = new Map<ProviderName, Promise<void>>();

/** Optional observer so the worker can log every shared cooldown it opens. */
let onCooldown: ((provider: ProviderName, ms: number, attempt: number, reason: string) => void) | undefined;
export function setCooldownObserver(fn: typeof onCooldown): void { onCooldown = fn; }

/**
 * Serialise + pace + retry a provider call. Rate-limit errors (503/429)
 * open a shared cooldown that every process honours through claimSlot,
 * then retry up to maxAttempts; other errors propagate immediately.
 */
export function paced<T>(
  sql: Sql,
  provider: ProviderName,
  intervalMs: number,
  fn: () => Promise<T>,
  opts: PacedOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PACED_CALL_TIMEOUT_MS;
  const prev = chains.get(provider) ?? Promise.resolve();
  const run = prev.then(async () => {
    for (let attempt = 1; ; attempt++) {
      await claimSlot(sql, provider, intervalMs);
      try {
        const out = await withOuterTimeout(fn, timeoutMs, provider);
        await opts.afterCall?.();
        return out;
      } catch (err) {
        if (!isRateLimitError(err)) throw err;
        if (isServerBusyError(err)) {
          // per-request backoff only; the shared cadence stays untouched
          if (attempt >= maxAttempts) throw err;
          await new Promise((r) => setTimeout(r, 2_000 * attempt));
          continue;
        }
        const retryAfterMs = (err as { retryAfterMs?: number }).retryAfterMs;
        const ms = jitterCooldownMs(cooldownMsForAttempt(attempt, retryAfterMs));
        await openCooldown(sql, provider, ms, (err as Error).message);
        onCooldown?.(provider, ms, attempt, (err as Error).message);
        if (attempt >= maxAttempts) throw err;
        // claimSlot on the next loop waits out the cooldown (server time).
      }
    }
  });
  chains.set(provider, run.then(() => undefined, () => undefined));
  return run;
}
