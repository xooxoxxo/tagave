import { betterAuth } from 'better-auth';
import { bearer, deviceAuthorization, twoFactor } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
// Lets declaration emit name the WebAuthn types inside the passkey plugin's options.
import type {} from '@simplewebauthn/server';
import { APIError as BetterAuthAPIError } from 'better-auth/api';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres from 'postgres';
import { CLIENT_IP_HEADER, deriveAuthSecret as deriveSecret, type AuthEnvConfig } from './config.js';
import { hashPassword, verifyPassword } from './password.js';
import { SIGNS_OUT_OTHERS, tagavePlugin } from './tagave-plugin.js';
import { signOutTerminals } from './terminal-sessions.js';
import { recordTrustedDevice } from './trusted-devices.js';
import {
  OIDC_PROVIDER_ID,
  oidcGate,
  discoverOidc,
  serviceFetch,
  oidcPlugin,
  oidcUserCreateBefore,
  readOidcSettings,
  withoutOidcTokens,
  type OidcDiscovery,
  type OidcSettings,
} from './oidc.js';

export * from './config.js';
export { fromNodeHeaders } from 'better-auth/node';
export { APIError } from 'better-auth/api';
export { hashPassword, verifyPassword } from './password.js';
export * from './trusted-devices.js';
export * from './reseal.js';
export * from './step-up.js';
export * from './oidc.js';
export * from './terminal-sessions.js';

/** Cookie names are `tagave.<name>`, `__Secure-tagave.<name>` when PUBLIC_URL is https. */
export const COOKIE_PREFIX = 'tagave';

/** The legacy 0.6.x session cookie (raw uuid of a `sessions` row). */
export const LEGACY_SESSION_COOKIE = 'sessionId';

export const SESSION_EXPIRES_IN_S = 30 * 24 * 60 * 60;

/** The one client the device-code flow serves: the tagave CLI. */
export const TERMINAL_CLIENT_ID = 'tagave-cli';

/** Both spellings of the Better Auth session cookie. */
export function sessionCookieNames(): string[] {
  return [`${COOKIE_PREFIX}.session_token`, `__Secure-${COOKIE_PREFIX}.session_token`];
}

export interface CreateAuthOptions {
  env: AuthEnvConfig;
  /** A postgres.js URL; the auth layer keeps a small pool of its own. */
  databaseUrl: string;
  /** Better Auth's rate limiter (database storage). Default: on in production. */
  rateLimit?: boolean;
  /** Pool size for the auth connections (default 5). */
  maxConnections?: number;
  /** How long the login service may take to answer discovery (default 5 s; tests). */
  oidcDiscoveryTimeoutMs?: number;
}

function positiveIntEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Open the auth layer's own postgres.js pool. int8 columns (passkey counter,
 * rate-limit timestamps) come back as numbers, which is what Better Auth
 * compares them as.
 */
export function openAuthSql(databaseUrl: string, max?: number): postgres.Sql {
  const poolMax = max ?? positiveIntEnv('PG_AUTH_POOL_MAX', 5);
  const idle_timeout = positiveIntEnv('PG_IDLE_TIMEOUT_S', 30);
  const connect_timeout = positiveIntEnv('PG_CONNECT_TIMEOUT_S', 10);
  const statement_timeout = positiveIntEnv('PG_AUTH_STATEMENT_TIMEOUT_MS', 15_000);
  const idle_in_transaction_session_timeout = positiveIntEnv('PG_AUTH_IDLE_IN_TX_TIMEOUT_MS', 30_000);
  const lock_timeout = positiveIntEnv('PG_AUTH_LOCK_TIMEOUT_MS', 10_000);

  return postgres(databaseUrl, {
    max: poolMax,
    idle_timeout,
    connect_timeout,
    connection: {
      statement_timeout,
      idle_in_transaction_session_timeout,
      lock_timeout,
    },
    onnotice: () => undefined,
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (x: number | bigint | string) => String(x),
        parse: (x: string) => Number(x),
      },
    },
  });
}

function buildOptions(opts: CreateAuthOptions, sql: postgres.Sql, oidc: () => OidcSettings | null) {
  const { env } = opts;
  return {
    appName: 'tagave',
    baseURL: env.publicUrl.origin,
    basePath: '/api/auth',
    secret: deriveSecret(env.appSecret),
    trustedOrigins: env.trustedOrigins,
    database: { dialect: new PostgresJSDialect({ postgres: sql }), type: 'postgres' as const },
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: false,
      minPasswordLength: 12,
      password: { hash: hashPassword, verify: verifyPassword },
    },
    user: {
      modelName: 'users',
      fields: {
        name: 'display_name',
        emailVerified: 'email_verified',
        image: 'image',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      additionalFields: {
        // owner | editor | listener (0043). Never writable through the HTTP API.
        role: { type: 'string' as const, required: false, defaultValue: 'listener', input: false, fieldName: 'role' },
        disabledAt: { type: 'date' as const, required: false, input: false, fieldName: 'disabled_at' },
        removedAt: { type: 'date' as const, required: false, input: false, fieldName: 'removed_at' },
      },
      // Who the login service may sign in, make or link (oidc.ts); every other way passes.
      validateUserInfo: oidcGate(sql, oidc) as never,
    },
    session: {
      modelName: 'auth_sessions',
      fields: {
        expiresAt: 'expires_at',
        token: 'token',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        ipAddress: 'ip_address',
        userAgent: 'user_agent',
        userId: 'user_id',
      },
      additionalFields: {
        // browser | terminal (0107): a terminal's session lasts 365 days, sliding.
        clientKind: { type: 'string' as const, required: false, defaultValue: 'browser', input: false, fieldName: 'client_kind' },
        // The name a terminal sent at sign-in ("tagave on studio").
        clientName: { type: 'string' as const, required: false, input: false, fieldName: 'client_name' },
      },
      expiresIn: SESSION_EXPIRES_IN_S,
      updateAge: 24 * 60 * 60,
      // Freshness by age is off: step-up (Keyward, L5) replaces it.
      freshAge: 0,
      cookieCache: { enabled: false },
    },
    account: {
      modelName: 'auth_accounts',
      fields: {
        accountId: 'account_id',
        providerId: 'provider_id',
        userId: 'user_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        scope: 'scope',
        password: 'password',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      // Linking is open only to the explicit link a signed-in person makes from
      // Account (the api calls linkSocial; it is not on the HTTP router):
      // nothing ever links by a matching email (disableImplicitLinking), and
      // the link may name another address than the account's.
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
        allowDifferentEmails: true,
        updateUserInfoOnLink: false,
        trustedProviders: [OIDC_PROVIDER_ID] as string[],
      },
    },
    verification: {
      modelName: 'auth_verifications',
      fields: {
        identifier: 'identifier',
        value: 'value',
        expiresAt: 'expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
    },
    rateLimit: {
      ...(opts.rateLimit === undefined ? {} : { enabled: opts.rateLimit }),
      storage: 'database' as const,
      modelName: 'auth_rate_limits',
      fields: { key: 'key', count: 'count', lastRequest: 'last_request' },
      // Terminal sign-in is held to sign-in's limit (3 in 10 s per address).
      customRules: {
        '/device/code': { window: 10, max: 3 },
        '/device/approve': { window: 10, max: 3 },
        '/device/deny': { window: 10, max: 3 },
        // Better Auth's window restarts only after a quiet window, so the
        // default (100 per 10 s) stops a terminal polling every 5 s after
        // ~8 minutes. The plugin's slow_down paces each code; this only
        // stops a flood (more than 5 calls with no 1 s gap, per address).
        '/device/token': { window: 1, max: 5 },
      },
    },
    advanced: {
      cookiePrefix: COOKIE_PREFIX,
      useSecureCookies: env.publicUrl.secure,
      database: { generateId: 'uuid' as const },
      // the client's address as the api worked it out (TRUST_PROXY), never X-Forwarded-For as sent
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    databaseHooks: {
      user: {
        // An account the login service makes: the invite's role and address, or a listener.
        create: { before: async (user: Record<string, unknown>) => oidcUserCreateBefore(sql)(user) as never },
      },
      session: {
        // The one place every sign-in (password, passkey, authenticator code,
        // invite, set-password link) makes its session: a turned-off or
        // removed account gets none.
        create: { before: async (session: { userId?: string }) => refuseInactiveAccount(sql, session.userId) },
        // Better Auth signing out every other session: a terminal among them
        // is deleted here, with its audit row, before Better Auth's own delete.
        // A terminal signing itself out is left to the api, which deletes it
        // once Better Auth accepted the request (Better Auth hides a failed delete).
        delete: {
          before: async (session: Record<string, unknown>, ctx: unknown) => {
            const path = (ctx as { path?: string } | null)?.path;
            if (session.clientKind !== 'terminal' || !path) return;
            if (path === '/sign-out') return false;
            if (!SIGNS_OUT_OTHERS.has(path)) return;
            const userId = String(session.userId);
            await sql.begin((tx) => signOutTerminals(tx, { userId, actorId: userId, id: String(session.id) }));
          },
        },
      },
      verification: {
        // Name trusted-device rows so Settings > Security can list and revoke them.
        create: {
          after: async (verification: { identifier?: string; value?: string }, ctx: unknown) =>
            recordTrustedDevice(sql, verification, ctx as Parameters<typeof recordTrustedDevice>[2]),
        },
      },
      account: {
        // While the bridge release lasts, users.password_hash mirrors the
        // credential hash so rolling back to 0.6.x keeps every password.
        create: {
          before: async (account: Record<string, unknown>) => withoutOidcTokens(account) as never,
          after: async (account: { id: string }) => mirrorPasswordHash(sql, account.id),
        },
        update: {
          before: async (account: Record<string, unknown>) => withoutOidcTokens(account) as never,
          after: async (account: { id: string }) => mirrorPasswordHash(sql, account.id),
        },
      },
    },
    plugins: [
      twoFactor({
        issuer: 'tagave',
        // "Don't ask again on this device": 30 days, revocable in Settings > Security.
        trustDeviceMaxAge: 30 * 24 * 60 * 60,
        schema: {
          user: { fields: { twoFactorEnabled: 'two_factor_enabled' } },
          twoFactor: {
            modelName: 'auth_two_factors',
            fields: {
              secret: 'secret',
              backupCodes: 'backup_codes',
              userId: 'user_id',
              verified: 'verified',
              failedVerificationCount: 'failed_verification_count',
              lockedUntil: 'locked_until',
            },
          },
        },
      }),
      passkey({
        // Credentials are bound to PUBLIC_URL's host name for good.
        rpID: env.publicUrl.hostname,
        rpName: 'tagave',
        origin: env.publicUrl.origin,
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        schema: {
          passkey: {
            modelName: 'auth_passkeys',
            fields: {
              name: 'name',
              publicKey: 'public_key',
              userId: 'user_id',
              credentialID: 'credential_id',
              counter: 'counter',
              deviceType: 'device_type',
              backedUp: 'backed_up',
              transports: 'transports',
              createdAt: 'created_at',
              aaguid: 'aaguid',
            },
          },
        },
        // A passkey sign-in skips the authenticator code, so the key must have
        // checked a PIN or fingerprint (user verification), both times.
        registration: {
          afterVerification: ({ verification }) => {
            if (!verification.registrationInfo?.userVerified) throw userVerificationRequired();
          },
        },
        authentication: {
          afterVerification: ({ verification }) => {
            if (!verification.authenticationInfo.userVerified) throw userVerificationRequired();
          },
        },
      }),
      tagavePlugin(sql, env.publicUrl.hostname),
      // `Authorization: Bearer <token.signature>` (the tagave CLI) reads as the
      // session cookie; the stored token without its signature is nobody.
      bearer({ requireSignature: true }),
      terminalSignIn(),
    ],
  };
}

/**
 * Terminal sign-in (RFC 8628). The api guards approval with step-up and marks
 * the sessions it makes (routes/core/betterAuth.ts). Typed by its id only:
 * nothing calls its endpoints through `auth.api`, and their inferred types
 * cannot be named in this package's declarations.
 */
function terminalSignIn(): { id: 'device-authorization' } {
  return deviceAuthorization({
    verificationUri: '/device',
    expiresIn: '10m',
    interval: '5s',
    validateClient: (id: string) => id === TERMINAL_CLIENT_ID,
    schema: {
      deviceCode: {
        modelName: 'auth_device_codes',
        fields: {
          deviceCode: 'device_code',
          userCode: 'user_code',
          userId: 'user_id',
          expiresAt: 'expires_at',
          status: 'status',
          lastPolledAt: 'last_polled_at',
          pollingInterval: 'polling_interval',
          clientId: 'client_id',
          scope: 'scope',
        },
      },
    },
  }) as { id: 'device-authorization' };
}

/** The passkey or security key did not check its PIN or fingerprint. */
export const USER_VERIFICATION_REQUIRED = 'USER_VERIFICATION_REQUIRED';

function userVerificationRequired() {
  return new BetterAuthAPIError('BAD_REQUEST', {
    code: USER_VERIFICATION_REQUIRED,
    message:
      'Your passkey or security key did not check a PIN or fingerprint. Set a PIN on the key (a YubiKey asks you to create one) and try again.',
  });
}

/** Turned off or removed in Settings › Users. */
export const ACCOUNT_INACTIVE = 'ACCOUNT_INACTIVE';

async function refuseInactiveAccount(sql: postgres.Sql, userId: string | undefined): Promise<void> {
  if (!userId) return;
  const [row] = await sql<Array<{ inactive: boolean }>>`
    select (disabled_at is not null or removed_at is not null) as inactive from users where id = ${userId}`;
  if (row?.inactive) {
    throw new BetterAuthAPIError('FORBIDDEN', {
      code: ACCOUNT_INACTIVE,
      message: 'This account is turned off. Ask the owner of this tagave to turn it back on.',
    });
  }
}

async function mirrorPasswordHash(sql: postgres.Sql, accountId: string | undefined): Promise<void> {
  if (!accountId) return;
  await sql`
    update users u set password_hash = a.password
      from auth_accounts a
     where a.id = ${accountId} and a.provider_id = 'credential'
       and a.password is not null and a.user_id = u.id
       and u.password_hash is distinct from a.password`;
}

function makeAuth(opts: CreateAuthOptions, sql: postgres.Sql) {
  return betterAuth(buildOptions(opts, sql, () => null));
}

export type Auth = ReturnType<typeof makeAuth>;

/** How the login service stands after the last (re)build. */
export interface OidcStatus {
  /** Set up and switched on in Settings › Users. */
  configured: boolean;
  /** Its button works: discovery answered with the issuer that was set. */
  active: boolean;
  name: string | null;
  /** The stored client secret does not open with this APP_SECRET. */
  secretUnreadable: boolean;
  checkedAt: Date | null;
}

export interface AuthHandle {
  /** Replaced by reload(): read it per request, never keep it. */
  auth: Auth;
  /** The settings it was built from (PUBLIC_URL, trusted origins). */
  env: AuthEnvConfig;
  /** The auth layer's pool (also used for tagave's own auth tables). */
  sql: postgres.Sql;
  close: () => Promise<void>;
  /**
   * Rebuild the Better Auth instance from the login-service settings in the
   * database (boot, every save in Settings › Users). Better Auth configures
   * its providers once, at start-up, so a change means a new instance; both
   * share this pool and keep their state (sessions, OAuth state, limits) in
   * the database, so a flow started on the old one finishes on the new.
   */
  reload: () => Promise<OidcStatus>;
  /** reload(), at most every `minIntervalMs`, while the service is set up but its button does not work yet. */
  retryOidc: (minIntervalMs?: number) => Promise<OidcStatus>;
  /** Take the login service off this instance now (before its accounts are unlinked). */
  suspendOidc: () => Promise<void>;
  oidcStatus: () => OidcStatus;
  /** The settings in use (secret included: never send them anywhere). */
  oidcSettings: () => OidcSettings | null;
}

const OIDC_RETRY_MS = 30_000;

/** The one Better Auth configuration, shared by the api and tagave-doctor. */
export function createAuth(opts: CreateAuthOptions): AuthHandle {
  const sql = openAuthSql(opts.databaseUrl, opts.maxConnections ?? 5);
  let settings: OidcSettings | null = null;
  let status: OidcStatus = { configured: false, active: false, name: null, secretUnreadable: false, checkedAt: null };
  let chain: Promise<unknown> = Promise.resolve();
  const logger = { warn: (m: string) => console.warn(m) };

  const discoveryTimeoutMs = opts.oidcDiscoveryTimeoutMs ?? 5000;

  const install = (auth: Auth, next: OidcSettings | null, s: OidcStatus) => {
    settings = next;
    handle.auth = auth;
    status = s;
  };

  const rebuild = async (): Promise<OidcStatus> => {
    const read = await readOidcSettings(sql, opts.env.appSecret).catch(() => ({ settings: null, secretUnreadable: false }));
    const wanted = read.settings?.enabled ? read.settings : null;
    // Discovery here, with a time limit that aborts the request: Better Auth
    // is then given the endpoints and fetches nothing itself.
    let discovery: OidcDiscovery | null = null;
    if (wanted) {
      discovery = await discoverOidc(wanted.issuer, serviceFetch, discoveryTimeoutMs).catch(() => null);
      if (!discovery || discovery.issuer !== wanted.issuer) {
        if (discovery) logger.warn(`Sign in with ${wanted.name}: discovery names another issuer now; the button stays hidden.`);
        else logger.warn(`Sign in with ${wanted.name}: the issuer did not answer; the button stays hidden until it does.`);
        discovery = null;
      }
    }
    const options = buildOptions(opts, sql, () => settings);
    const auth = wanted && discovery
      ? (betterAuth({ ...options, plugins: [...options.plugins, oidcPlugin(wanted, discovery)] }) as unknown as Auth)
      : betterAuth(options);
    const ctx = await auth.$context;
    const active = Boolean(wanted && discovery) && ctx.socialProviders.some((p) => p.id === OIDC_PROVIDER_ID);
    install(auth, wanted, {
      configured: Boolean(wanted),
      active,
      name: read.settings?.name ?? null,
      secretUnreadable: read.secretUnreadable,
      checkedAt: new Date(),
    });
    if (read.secretUnreadable) {
      logger.warn('Sign in with your login service is off: its client secret does not open with this APP_SECRET. Run tagave-doctor reseal, or enter the secret again in Settings › Users.');
    }
    return status;
  };

  const queue = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.catch(() => undefined);
    return run;
  };

  // one retry at a time, however many requests ask for it
  let retrying: Promise<OidcStatus> | null = null;
  const retryDue = (minIntervalMs: number) =>
    status.configured && !status.active && (!status.checkedAt || Date.now() - status.checkedAt.getTime() >= minIntervalMs);

  const handle: AuthHandle = {
    auth: makeAuth(opts, sql),
    sql,
    env: opts.env,
    close: () => sql.end({ timeout: 5 }),
    reload: () => queue(rebuild),
    retryOidc: (minIntervalMs = OIDC_RETRY_MS) => {
      if (retrying) return retrying;
      if (!retryDue(minIntervalMs)) return Promise.resolve(status);
      // counted from now, so the next caller waits for this one instead of starting another
      status = { ...status, checkedAt: new Date() };
      const run = queue(async () => (status.configured && !status.active ? rebuild() : status));
      retrying = run.finally(() => { retrying = null; });
      return retrying;
    },
    suspendOidc: () => queue(async () => {
      install(betterAuth(buildOptions(opts, sql, () => null)), null, { ...status, active: false, checkedAt: new Date() });
    }),
    oidcStatus: () => status,
    oidcSettings: () => settings,
  };
  return handle;
}


/**
 * Self-heal for rollback-and-return: a user created by 0.6.x (with only
 * users.password_hash) gets its credential account, as 0036 did for
 * everyone. Idempotent; the api runs it on boot.
 */
export async function ensureCredentialAccounts(sql: postgres.Sql): Promise<number> {
  const rows = await sql`
    insert into auth_accounts (user_id, account_id, provider_id, password, created_at, updated_at)
    select u.id, u.id::text, 'credential', u.password_hash, u.created_at, now()
      from users u
     where u.password_hash is not null
       and not exists (select 1 from auth_accounts a where a.user_id = u.id and a.provider_id = 'credential')
    on conflict (provider_id, account_id) do nothing
    returning id`;
  return rows.length;
}

