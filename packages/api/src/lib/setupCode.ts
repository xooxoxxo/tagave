/**
 * When first-run setup asks for the setup code (the file helpers are in
 * @tagave/core/setup-code). Only a direct client on a private address, with
 * PUBLIC_URL on a private host, sets up without it: a proxied request may come
 * from anywhere, and a public PUBLIC_URL means the install is meant to be
 * reached from outside.
 */
import os from 'node:os';
import { defaultCacheDir } from '@tagave/core';
import { ensureSetupCode, formatSetupCode, readSetupCode } from '@tagave/core/setup-code';
import { hasProxyHeaders, isPrivateClientAddress, isPublicHost } from '@tagave/core/net';

export function setupCodeRequired(
  req: { ip: string; headers: Record<string, string | string[] | undefined> },
  publicUrlHost: string,
): boolean {
  const direct = isPrivateClientAddress(req.ip) && !hasProxyHeaders(req.headers) && !isPublicHost(publicUrlHost);
  return !direct;
}

/** CACHE_DIR, then ~/tagave-cache: where the setup code lives (the doctor resolves it the same way). */
export function setupCodeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CACHE_DIR'] || defaultCacheDir(os.homedir());
}

/** The one log line that shows the code: at start, and when a lost code file is written again. */
export function setupCodeLogLine(code: string): string {
  return `Setup code: ${formatSetupCode(code)} (needed to create the owner from outside your network)`;
}

/**
 * Writes a new code when none is pending (the file was removed while the app
 * runs and no owner exists) and logs it, so a remote setup is not refused
 * until a restart.
 */
export async function ensurePendingSetupCode(cacheDir: string, log: { info: (msg: string) => void }): Promise<void> {
  if (await readSetupCode(cacheDir)) return;
  log.info(setupCodeLogLine(await ensureSetupCode(cacheDir)));
}
