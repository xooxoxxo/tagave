/**
 * A terminal's user code (RFC 8628): sent upper case without dashes, shown
 * as XXXX-XXXX. /device opened while signed out remembers the code for this
 * tab (as long as the code itself lives), and signing in comes back to it
 * (connectReturn.ts). The decision forgets it.
 */
const KEY = 'tagave-device-code';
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

export function rememberDeviceCode(code: unknown, now = Date.now()): void {
  if (!isUserCode(code)) return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ code: normaliseUserCode(code), at: now }));
  } catch {
    /* storage blocked: sign-in lands on Home */
  }
}

/** The remembered code, normalised, if any (still remembered after reading). */
export function rememberedDeviceCode(now = Date.now()): string | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const { code, at } = JSON.parse(raw) as { code?: unknown; at?: unknown };
    if (isUserCode(code) && typeof at === 'number' && now - at >= 0 && now - at < KEEP_MS) return normaliseUserCode(code);
    sessionStorage.removeItem(KEY);
    return null;
  } catch {
    return null;
  }
}

export function forgetDeviceCode(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nothing to forget */
  }
}
