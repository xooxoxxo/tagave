/**
 * Request URLs as the request log writes them. A one-time invite or
 * set-password link carries its token in the path, and the Last.fm sign-in
 * comes back with its token and state in the query, and a Music
 * Connections approval with its one-time code, and a cast device's link
 * its signed token (lib/castTokens.ts), and a phone app on the Subsonic
 * gateway (/rest/*) its password or token and salt, and Subsonic's
 * changePassword, createUser and updateUser the new password, and a
 * terminal sign-in its user code (/api/auth/device?user_code=); whoever reads
 * the logs must not be able to use them.
 */
const TOKEN_PATH = /(\/(?:invites?|player\/cast|player\/cast-cover)\/)[^/?#]+/;
const SECRET_QUERY = new Set(['user_code', 'device_code', 'token', 'state', 'code', 'code_verifier', 'refresh_token', 'access_token', 'client_secret', 'apikey', 'api_key', 'password']);
/** Subsonic's credential parameters (routes/extensions/subsonicGateway.ts): secret on any rest path, or beside a `u`. */
const SUBSONIC_SECRET_QUERY = new Set(['p', 't', 's']);

export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  const path = (q < 0 ? url : url.slice(0, q)).replace(TOKEN_PATH, '$1[redacted]');
  if (q < 0) return path;
  const params = new URLSearchParams(url.slice(q + 1));
  // a rest segment anywhere (a client set up with a trailing slash or a sub-path misses
  // the gateway but still sends its password), or a Subsonic username beside them
  const subsonic = /(^|\/)rest([/%\\]|\.view|$)/i.test(path) || params.has('u');
  for (const key of [...params.keys()]) {
    if (SECRET_QUERY.has(key.toLowerCase()) || (subsonic && SUBSONIC_SECRET_QUERY.has(key))) params.set(key, '[redacted]');
  }
  return `${path}?${params.toString()}`;
}

/** Fastify's own request serializer, with the URL redacted. */
export function requestSerializer(req: {
  method: string; url: string; version?: string | undefined; host?: string | undefined; hostname?: string | undefined;
  ip?: string | undefined; socket?: { remotePort?: number | undefined } | undefined;
}): { method: string; url: string; version?: string; host?: string; remoteAddress?: string; remotePort?: number } {
  const host = req.host ?? req.hostname;
  const port = req.socket?.remotePort;
  return {
    method: req.method,
    url: redactUrl(req.url),
    ...(req.version !== undefined ? { version: req.version } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(req.ip !== undefined ? { remoteAddress: req.ip } : {}),
    ...(port !== undefined ? { remotePort: port } : {}),
  };
}
