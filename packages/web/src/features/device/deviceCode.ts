/**
 * A terminal's user code (RFC 8628): sent upper case without dashes, shown
 * as XXXX-XXXX. /device opened while signed out is remembered for this tab,
 * with its code if it has one (as long as a code lives), and signing in comes
 * back to it (connectReturn.ts). The page forgets it.
 */
const KEY = 'tagave-device-code';
/** connectReturn.ts's remembered consent request: only the latest of the two is kept. */
export const CONSENT_KEY = 'tagave-connect-request';
/** Better Auth's user code: eight letters and digits. */
const CODE_RE = /^[A-Z0-9]{8}$/;
/** The device code's life (auth: deviceAuthorization expiresIn). */
const KEEP_MS = 10 * 60 * 1000;

/** Upper case, everything but letters and digits removed. */
export function normaliseUserCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** "WDJBMJHT" → "WDJB-MJHT"; any other length as typed, upper case. */
export function displayUserCode(input: string): string {
  const code = normaliseUserCode(input);
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : input.trim().toUpperCase();
}

export function isUserCode(input: unknown): input is string {
  return typeof input === 'string' && CODE_RE.test(normaliseUserCode(input));
}

/** Remember the /device page, and its code when that is well formed. */
export function rememberDeviceCode(code: unknown, now = Date.now()): void {
  try {
    sessionStorage.removeItem(CONSENT_KEY);
    sessionStorage.setItem(KEY, JSON.stringify({ code: isUserCode(code) ? normaliseUserCode(code) : null, at: now }));
  } catch {
    /* storage blocked: sign-in lands on Home */
  }
}

function remembered(now: number): { code: string | null } | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const { code, at } = JSON.parse(raw) as { code?: unknown; at?: unknown };
    if (typeof at === 'number' && now - at >= 0 && now - at < KEEP_MS) return { code: isUserCode(code) ? normaliseUserCode(code) : null };
    sessionStorage.removeItem(KEY);
    return null;
  } catch {
    return null;
  }
}

/** The remembered code, normalised, if any (still remembered after reading). */
export function rememberedDeviceCode(now = Date.now()): string | null {
  return remembered(now)?.code ?? null;
}

export interface DeviceTarget {
  to: '/device';
  search: { user_code?: string };
}

/** Back to the remembered /device page, if any: with its code, or the entry form. */
export function deviceTarget(now = Date.now()): DeviceTarget | null {
  const r = remembered(now);
  return r && { to: '/device', search: r.code ? { user_code: displayUserCode(r.code) } : {} };
}

export function forgetDeviceCode(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nothing to forget */
  }
}

/**
 * The code the open /device page is on, when the address does not say: one
 * typed there, or null for the entry form after "Different code". Sign-in
 * comes back to it. Undefined: the address is right.
 */
let onPage: string | null | undefined;

export function showDeviceCode(code: string | null | undefined): void {
  onPage = code;
}

/** The page closed. */
export function leaveDevicePage(): void {
  onPage = undefined;
}

/** The code the page is on, given the address's. */
export function pageDeviceCode(fromAddress: unknown): unknown {
  return onPage === undefined ? fromAddress : onPage;
}
