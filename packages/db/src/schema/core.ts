import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { tstz } from './common.js';

// Platform tables (not library-scoped)

// Also Better Auth's user model (user.modelName "users", name -> display_name;
// see @tagave/auth). 0036 added email_verified .. two_factor_enabled.
export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  email: varchar({ length: 255 }).notNull().unique(),
  displayName: varchar({ length: 255 }),
  // Legacy argon2id hash. Better Auth reads auth_accounts.password; this copy
  // is mirrored for rollback during the bridge release and dropped later.
  passwordHash: varchar({ length: 255 }),
  // owner | editor | listener (0043); setup names its owner explicitly.
  role: varchar({ length: 20 }).notNull().default('listener'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Cannot sign in while set (reversible). */
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  /** Account closed with its data kept (0043). */
  removedAt: timestamp('removed_at', { withTimezone: true }),
  emailVerified: boolean('email_verified').notNull().default(true),
  image: text(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  twoFactorEnabled: boolean('two_factor_enabled').notNull().default(false),
});

// Better Auth tables (0036). Written by Better Auth through @tagave/auth; the
// app reads them only for Settings > Security and tagave-doctor.
export const authAccounts = pgTable(
  'auth_accounts',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text(),
    password: text(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('auth_accounts_provider_id_account_id_key').on(t.providerId, t.accountId),
    index('idx_auth_accounts_user').on(t.userId),
  ],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid().primaryKey().defaultRandom(),
    token: text().notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_auth_sessions_user').on(t.userId)],
);

export const authVerifications = pgTable(
  'auth_verifications',
  {
    id: uuid().primaryKey().defaultRandom(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_auth_verifications_identifier').on(t.identifier)],
);

export const authPasskeys = pgTable(
  'auth_passkeys',
  {
    id: uuid().primaryKey().defaultRandom(),
    name: text(),
    publicKey: text('public_key').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull().unique(),
    counter: bigint({ mode: 'number' }).notNull().default(0),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull().default(false),
    transports: text(),
    aaguid: text(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
    // tagave's own: the PUBLIC_URL host (WebAuthn RP ID) it was registered for
    rpId: text('rp_id'),
  },
  (t) => [index('idx_auth_passkeys_user').on(t.userId)],
);

export const authTwoFactors = pgTable('auth_two_factors', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  secret: text().notNull(),
  backupCodes: text('backup_codes').notNull(),
  verified: boolean().notNull().default(true),
  failedVerificationCount: integer('failed_verification_count').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
});

export const authRateLimits = pgTable('auth_rate_limits', {
  id: uuid().primaryKey().defaultRandom(),
  key: text().notNull().unique(),
  count: integer().notNull(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
});

// tagave's own: names the trusted-device verification rows (Settings > Security).
export const authTrustedDevices = pgTable(
  'auth_trusted_devices',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    identifier: text().notNull().unique(),
    userAgent: text('user_agent'),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_auth_trusted_devices_user').on(t.userId)],
);

// Step-up (0039): the last re-verification of a session for a sensitive
// action. A sign-in counts through auth_sessions.created_at.
export const authStepUps = pgTable(
  'auth_step_ups',
  {
    sessionId: uuid('session_id')
      .primaryKey()
      .references(() => authSessions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    method: text().notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_auth_step_ups_user').on(t.userId)],
);

// Legacy (0.6.x) sessions: read only by the session bridge, dropped later.
export const sessions = pgTable('sessions', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
});

// Invite and set-password links from Settings › Users (0043). Only the
// SHA-256 of the token is stored.
export const userInvites = pgTable('user_invites', {
  id: uuid().primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  purpose: text().notNull(),
  email: varchar({ length: 255 }).notNull(),
  role: varchar({ length: 20 }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  clearSecondFactors: boolean('clear_second_factors').notNull().default(false),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

// Each person's own preferences that follow them between devices (0059):
// the colour theme of Settings › Appearance, and the DJ module's Simple mode
// (0087). Written by api › routes/userPrefs.ts.
export const userPrefs = pgTable('user_prefs', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  theme: jsonb(),
  dj: jsonb(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});

export const libraries = pgTable('libraries', {
  id: uuid().primaryKey().defaultRandom(),
  // Who created it. Every account reads every library (0043); deleting this
  // account is refused until the library is handed to someone else.
  ownerUserId: uuid('owner_user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  name: varchar({ length: 255 }).notNull(),
  settings: jsonb().default('{}'),
  // The app the library is for (0096, one app per library): which handlers its
  // walk indexes and which job groups its files. Every library before it is music.
  app: text().notNull().default('music'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const providerState = pgTable('provider_state', {
  provider: varchar({ length: 50 }).primaryKey(),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true }),
  requestsUsed: integer('requests_used').default(0),
  circuitOpenUntil: timestamp('circuit_open_until', { withTimezone: true }),
  last429At: timestamp('last_429_at', { withTimezone: true }),
  lastError: text('last_error'),
  nextSlotAt: timestamp('next_slot_at', { withTimezone: true }),
});

export const jobRuns = pgTable(
  'job_runs',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    pgbossId: varchar('pgboss_id', { length: 255 }),
    type: varchar({ length: 50 }).notNull(),
    subjectType: varchar('subject_type', { length: 50 }),
    subjectId: uuid('subject_id'),
    state: varchar({ length: 20 }).notNull().default('created'),
    progress: jsonb().default('{"done": 0, "total": 0}'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    error: text(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libCreatedIdx: index('idx_job_runs_lib_created').on(table.libraryId, table.createdAt.desc()),
    libTypeCreatedIdx: index('idx_job_runs_lib_type_created').on(table.libraryId, table.type, table.createdAt.desc()),
  })
);

export const maintenanceTasks = pgTable('maintenance_tasks', {
  id: uuid().primaryKey().defaultRandom(),
  libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
  kind: text().notNull().$type<'cover' | 'embed-cover' | 'split' | 'empty-trash' | 'flac-upgrade'>(),
  scopeKey: text('scope_key').notNull(),
  subjectId: uuid('subject_id'),
  queue: text().notNull(),
  input: jsonb().notNull().$type<Record<string, unknown>>(),
  state: text().notNull().$type<'waiting' | 'running' | 'interrupted' | 'review' | 'done' | 'failed' | 'cancelled'>(),
  stage: text().notNull(),
  progress: jsonb().$type<{ done: number; total: number }>(),
  error: text(),
  checkpoint: jsonb().$type<Record<string, unknown>>(),
  attemptId: uuid('attempt_id').notNull().defaultRandom(),
  attempt: integer().notNull().default(1),
  history: jsonb().notNull().default([]),
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  cancelRequested: boolean('cancel_requested').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('maintenance_tasks_open_scope').on(t.libraryId, t.kind, t.scopeKey).where(sql`state not in ('done', 'cancelled')`),
  index('maintenance_tasks_activity').on(t.libraryId, t.updatedAt.desc()),
  index('maintenance_tasks_outbox').on(t.updatedAt).where(sql`state in ('waiting', 'running')`),
]);

// Observed layer (per library)

export const scanRoots = pgTable(
  'scan_roots',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    path: varchar({ length: 2048 }).notNull(),
    displayName: varchar('display_name', { length: 255 }).notNull(),
    writable: boolean().notNull().default(true),
    enabled: boolean().notNull().default(true),
    pollIntervalS: integer('poll_interval_s').notNull().default(21600),
    lastScanAt: timestamp('last_scan_at', { withTimezone: true }),
    lastStatus: varchar('last_status', { length: 50 }),
    validationStatus: varchar('validation_status', { length: 20 }).notNull().default('pending'),
    validationMessage: varchar('validation_message'),
    validatedAt: timestamp('validated_at', { withTimezone: true }),
    probeWritable: boolean('probe_writable'),
    /** 0073: the root on the computer that holds the music (the file worker's TAGAVE_MUSIC_HOST_DIR); null when unknown */
    hostPath: text('host_path'),
    /** 0097: what the folder watch last saw: unknown (no reading yet), online, offline, unmounted */
    reach: varchar({ length: 16 }).notNull().default('unknown'),
    /** 0097: when reach last changed (a transition only, so it survives restarts) */
    reachSince: timestamp('reach_since', { withTimezone: true }),
    /** 0097: when the watch last looked */
    reachCheckedAt: timestamp('reach_checked_at', { withTimezone: true }),
    /** 0097: a fixed reason code (server_silent, timeout, io_error, stale, empty, not_mounted), never host text */
    reachReason: varchar('reach_reason', { length: 32 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_scan_roots_library').on(table.libraryId),
    validationStatusCheck: check('validation_status_check', sql`validation_status in ('pending','ok','missing','not_directory','unreadable')`),
    reachCheck: check('scan_roots_reach_check', sql`reach in ('unknown','online','offline','unmounted')`),
    reachReasonCheck: check('scan_roots_reach_reason_check', sql`reach_reason is null or reach_reason in ('server_silent','timeout','io_error','stale','empty','not_mounted')`),
  })
);

/**
 * 0097: work held back while its music folder is offline, sent again when the
 * folder comes back. One row per root, queue and singleton key.
 */
export const parkedJobs = pgTable(
  'parked_jobs',
  {
    id: uuid().primaryKey().defaultRandom(),
    scanRootId: uuid('scan_root_id')
      .notNull()
      .references(() => scanRoots.id, { onDelete: 'cascade' }),
    queue: varchar({ length: 64 }).notNull(),
    data: jsonb().notNull(),
    singletonKey: varchar('singleton_key', { length: 255 }),
    parkedAt: timestamp('parked_at', { withTimezone: true }).notNull().defaultNow(),
    reason: varchar({ length: 32 }).notNull(),
  },
  (table) => ({
    rootIdx: index('idx_parked_jobs_root').on(table.scanRootId),
    rootQueueKey: uniqueIndex('parked_jobs_root_queue_key').on(table.scanRootId, table.queue, table.singletonKey).where(sql`singleton_key is not null`),
  })
);

export const scans = pgTable(
  'scans',
  {
    id: uuid().primaryKey().defaultRandom(),
    scanRootId: uuid('scan_root_id')
      .notNull()
      .references(() => scanRoots.id, { onDelete: 'cascade' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    status: varchar({ length: 20 }).notNull().default('running'),
    stats: jsonb().default('{}'),
    cursor: jsonb(),
  },
  (table) => ({
    scanRootIdx: index('idx_scans_scan_root').on(table.scanRootId),
  })
);

/** Directory mtimes per root for quick scans (0019). */
export const scanDirs = pgTable(
  'scan_dirs',
  {
    scanRootId: uuid('scan_root_id')
      .notNull()
      .references(() => scanRoots.id, { onDelete: 'cascade' }),
    relPath: text('rel_path').notNull(),
    mtime: bigint({ mode: 'number' }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.scanRootId, table.relPath] }),
  })
);

/**
 * Every indexed file, one row each (0058: was audio_files, which stays as a
 * read-only view for one release). `handler` names the file-type handler that
 * reads it (@tagave/core/files); the typed columns are audio-shaped because
 * audio is the only handler so far.
 */
export const files = pgTable(
  'files',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    scanRootId: uuid('scan_root_id')
      .notNull()
      .references(() => scanRoots.id, { onDelete: 'cascade' }),
    relPath: varchar('rel_path', { length: 2048 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    mtime: bigint({ mode: 'number' }),
    inode: varchar({ length: 100 }),
    container: varchar({ length: 20 }),
    codec: varchar({ length: 50 }),
    lossless: boolean(),
    durationMs: integer('duration_ms'),
    sampleRate: integer('sample_rate'),
    bitDepth: integer('bit_depth'),
    channels: integer(),
    bitrateKbps: integer('bitrate_kbps'),
    hasEmbeddedArt: boolean('has_embedded_art').default(false),
    tagsRaw: jsonb('tags_raw'),
    tagsDigest: varchar('tags_digest', { length: 64 }),
    tagsReadAt: timestamp('tags_read_at', { withTimezone: true }),
    /** 0052: normalized tag signature for Tier 2 move detection (the handler's identityDigest; audio: coreTagsDigest) */
    coreTagsDigest: varchar('core_tags_digest', { length: 64 }),
    audioHash: varchar('audio_hash', { length: 64 }),
    audioHashAt: timestamp('audio_hash_at', { withTimezone: true }),
    fingerprint: varchar({ length: 255 }),
    fingerprintDuration: integer('fingerprint_duration'),
    status: varchar({ length: 20 }).notNull().default('present'),
    parseError: text('parse_error'),
    /** 0052: cluster.dir waits for Tier 2 on this row's folder (max one hour) */
    reconcileHoldAt: timestamp('reconcile_hold_at', { withTimezone: true }),
    /** 0057: a held scan found this file gone; marked missing once still gone 24 h later */
    missingHeldAt: timestamp('missing_held_at', { withTimezone: true }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** 0058: the file-type handler id ('audio'); no default, every writer names it */
    handler: text().notNull(),
    /** 0058: the handler's MIME type for the file; set by the walk */
    mediaType: text('media_type'),
  },
  (table) => ({
    scanRootPathKey: uniqueIndex('files_scan_root_id_rel_path_key').on(
      table.scanRootId,
      table.relPath
    ),
    libraryIdx: index('idx_files_library').on(table.libraryId),
    statusIdx: index('idx_files_status').on(table.status),
    librarySizeIdx: index('idx_files_library_size').on(table.libraryId, table.sizeBytes),
    reconcileHoldIdx: index('idx_files_reconcile_hold').on(table.scanRootId).where(sql`reconcile_hold_at is not null`),
    missingHeldIdx: index('idx_files_missing_held').on(table.scanRootId).where(sql`missing_held_at is not null`),
    digestBackfillIdx: index('idx_files_digest_backfill').on(table.id).where(sql`core_tags_digest is null and tags_raw is not null`),
  })
);

export const sidecarFiles = pgTable(
  'sidecar_files',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    scanRootId: uuid('scan_root_id')
      .notNull()
      .references(() => scanRoots.id, { onDelete: 'cascade' }),
    relPath: varchar('rel_path', { length: 2048 }).notNull(),
    kind: varchar({ length: 20 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    mtime: bigint({ mode: 'number' }),
    /** the last walk that saw the file; rows a completed walk did not see are removed (0021) */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_sidecar_files_library').on(table.libraryId),
    rootPathKey: uniqueIndex('sidecar_files_root_path_key').on(table.scanRootId, table.relPath),
  })
);

/**
 * Staged PDF booklets and downscaled sleeve scans (0102). Left out of every
 * backup (pg_dump --exclude-table-data): worker-files re-stages on demand from
 * the music folder.
 */
export const sidecarCache = pgTable(
  'sidecar_cache',
  {
    sidecarFileId: uuid('sidecar_file_id')
      .primaryKey()
      .references(() => sidecarFiles.id, { onDelete: 'cascade' }),
    contentType: varchar('content_type', { length: 80 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    mtime: bigint({ mode: 'number' }),
    sha256: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('sha256').notNull(),
    bytes: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('bytes').notNull(),
    accessedAt: timestamp('accessed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accessedIdx: index('idx_sidecar_cache_accessed').on(table.accessedAt),
  })
);

// Deleting songs and albums (0073): one row per file the owner deleted from
// tagave, marked (they delete it themselves) or moved to the root's trash
// folder by the file worker. While the row exists the file's tracks are out
// of the library; everything attached to them stays until the file row goes.
export const fileDeletions = pgTable(
  'file_deletions',
  {
    fileId: uuid('file_id').primaryKey().references(() => files.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    scanRootId: uuid('scan_root_id').notNull().references(() => scanRoots.id, { onDelete: 'cascade' }),
    /** mark | trash */
    kind: text().notNull(),
    /** marked (mark) · moving | trashed | restoring (trash) */
    purgeTaskId: uuid('purge_task_id').references(() => maintenanceTasks.id, { onDelete: 'set null' }),
    state: text().notNull(),
    relPath: text('rel_path').notNull(),
    trashRelPath: text('trash_rel_path'),
    trashMount: text('trash_mount'),
    error: text(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
    trashedAt: tstz('trashed_at'),
  },
  (table) => ({
    libraryIdx: index('idx_file_deletions_library').on(table.libraryId, table.kind),
    kindCheck: check('file_deletions_kind_check', sql`kind in ('mark', 'trash')`),
    stateCheck: check('file_deletions_state_check', sql`state in ('marked', 'moving', 'trashed', 'restoring', 'purged', 'holding')`),
    kindStateCheck: check('file_deletions_kind_state', sql`(kind = 'mark') = (state = 'marked')`),
  })
);

export const credentials = pgTable(
  'credentials',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    provider: varchar({ length: 50 }).notNull(),
    ciphertext: text().notNull(),
    nonce: text().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerKey: uniqueIndex('idx_credentials_provider').on(table.libraryId, table.provider),
  })
);

export const settings = pgTable(
  'settings',
  {
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    key: varchar({ length: 100 }).notNull(),
    value: jsonb(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.libraryId, table.key] }),
  })
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid().primaryKey().defaultRandom(),
    // null for per-person events such as Music Connections links (0047)
    libraryId: uuid('library_id').references(() => libraries.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: varchar({ length: 50 }).notNull(),
    subjectType: varchar('subject_type', { length: 50 }),
    subjectId: uuid('subject_id'),
    payload: jsonb(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_audit_log_library').on(table.libraryId),
    atIdx: index('idx_audit_log_at').on(table.at),
  })
);

/**
 * One row per worker process, refreshed every 30 s (0027). Not per library:
 * workers run before the first library exists.
 */
export const workerHeartbeats = pgTable(
  'worker_heartbeats',
  {
    workerId: text('worker_id').primaryKey(),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
    info: jsonb().notNull().default('{}'),
  },
  (table) => ({
    seenAtIdx: index('idx_worker_heartbeats_seen_at').on(table.seenAt),
  })
);

export const providerCache = pgTable(
  'provider_cache',
  {
    id: uuid().primaryKey().defaultRandom(),
    provider: varchar({ length: 50 }).notNull(),
    cacheKey: varchar('cache_key', { length: 512 }).notNull(),
    payload: jsonb().notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => ({
    providerKeyKey: uniqueIndex('provider_cache_provider_cache_key_key').on(
      table.provider,
      table.cacheKey
    ),
  })
);

// The module ledger (0065): which apps and modules this install has, and
// whether each is on. Read and written through @tagave/db modules.ts.
export const installedModules = pgTable('installed_modules', {
  id: text().primaryKey(),
  kind: text().notNull().default('in-process'),
  version: text(),
  enabled: boolean().notNull().default(false),
  enabledAt: tstz('enabled_at'),
  schemaVersion: text('schema_version'),
  settings: jsonb().notNull().default(sql`'{}'::jsonb`),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});

// The facet change log (0048): which facet of which entity changed, in order.
// Written only by triggers (see the migration); read through @tagave/db ›
// facetLog.ts (the /mc/v1 feeds, in-process consumers), tombstones purged
// after 90 days by mc.purge once no older row of their feed is left
// (facetPurgeMarks).
export const facetChanges = pgTable(
  'facet_changes',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    facet: text().notNull(),
    key: text().notNull(),
    op: text().notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    sourceModule: text('source_module'),
    sourceRef: uuid('source_ref'),
    changedAt: tstz('changed_at').notNull().default(sql`clock_timestamp()`),
  },
  (table) => ({
    feedIdx: index('idx_facet_changes_feed').on(table.facet, table.userId, table.changedAt, table.id),
    keyIdx: index('idx_facet_changes_key').on(table.facet, table.key),
    tombstonesIdx: index('idx_facet_changes_tombstones').on(table.changedAt).where(sql`op = 'delete'`),
    facetCheck: check('facet_changes_facet_check', sql`facet in ('album.rating@1', 'album.collection@1', 'album.listens@1', 'album.identity@1')`),
    opCheck: check('facet_changes_op_check', sql`op in ('upsert', 'delete')`),
  })
);

// How far mc.purge has removed tombstones from each feed (0099): one row per
// facet, library and person (null for the library's feeds), the newest
// changed_at of a tombstone it removed. A feed answers 410 Gone only to a
// cursor at or before it.
export const facetPurgeMarks = pgTable(
  'facet_purge_marks',
  {
    facet: text().notNull(),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    purgedThrough: tstz('purged_through').notNull(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    scopeKey: unique('facet_purge_marks_scope_key').on(table.facet, table.libraryId, table.userId).nullsNotDistinct(),
    facetCheck: check('facet_purge_marks_facet_check', sql`facet in ('album.rating@1', 'album.collection@1', 'album.listens@1', 'album.identity@1')`),
  })
);

// Where an in-process consumer stopped reading a facet (0048).
export const facetCursors = pgTable(
  'facet_cursors',
  {
    consumer: text().notNull(),
    facet: text().notNull(),
    scopeKey: text('scope_key').notNull().default(''),
    cursor: text().notNull(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.consumer, table.facet, table.scopeKey] }) })
);

export const mcOauthClients = pgTable('mc_oauth_clients', {
  clientId: text('client_id').primaryKey(),
  clientSecretHash: text('client_secret_hash').notNull(),
  name: text().notNull(),
  redirectUri: text('redirect_uri').notNull(),
  createdAt: tstz('created_at').notNull().defaultNow(),
  disabledAt: tstz('disabled_at'),
});

export const mcOauthRequests = pgTable(
  'mc_oauth_requests',
  {
    id: text().primaryKey(),
    clientId: text('client_id').notNull().references(() => mcOauthClients.clientId, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    scopes: text().array().notNull(),
    state: text(),
    codeChallenge: text('code_challenge').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    expiresAt: tstz('expires_at').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    decidedAt: tstz('decided_at'),
    codeHash: text('code_hash').unique(),
    codeExpiresAt: tstz('code_expires_at'),
    codeUsedAt: tstz('code_used_at'),
    familyId: uuid('family_id'),
  },
  (table) => ({ expiresIdx: index('idx_mc_oauth_requests_expires').on(table.expiresAt) })
);

export const mcOauthTokens = pgTable(
  'mc_oauth_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    familyId: uuid('family_id').notNull(),
    clientId: text('client_id').notNull().references(() => mcOauthClients.clientId, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    scopes: text().array().notNull(),
    accessTokenHash: text('access_token_hash').notNull().unique(),
    accessExpiresAt: tstz('access_expires_at').notNull(),
    refreshTokenHash: text('refresh_token_hash').unique(),
    refreshExpiresAt: tstz('refresh_expires_at'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    rotatedAt: tstz('rotated_at'),
    revokedAt: tstz('revoked_at'),
  },
  (table) => ({
    familyIdx: index('idx_mc_oauth_tokens_family').on(table.familyId),
    userIdx: index('idx_mc_oauth_tokens_user').on(table.userId),
  })
);

// Music Connections, tagave as a client (0049): one row per person and linked
// remote, and the authorizations in flight. Written by api ›
// routes/mcConnections.ts and worker › jobs/connectionsPull.ts; tokens and
// client secrets are sealed (APP_SECRET).
export const mcLinks = pgTable(
  'mc_links',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    remoteUrl: text('remote_url').notNull(),
    manifest: jsonb().notNull(),
    manifestCheckedAt: tstz('manifest_checked_at'),
    clientId: text('client_id').notNull(),
    sealedTokens: text('sealed_tokens').notNull().default(''),
    scopes: text().array().notNull().default(sql`'{}'`),
    requestedScopes: text('requested_scopes').array().notNull().default(sql`'{}'`),
    cursors: jsonb().notNull().default(sql`'{}'::jsonb`),
    handlerVersions: jsonb('handler_versions').notNull().default(sql`'{}'::jsonb`),
    // 0050: a snapshot in progress per capability; parked rows dropped over the cap
    snapshotSince: jsonb('snapshot_since').notNull().default(sql`'{}'::jsonb`),
    parkedDropped: integer('parked_dropped').notNull().default(0),
    state: text().notNull().default('active'),
    lastSyncAt: tstz('last_sync_at'),
    lastAttemptAt: tstz('last_attempt_at'),
    lastError: text('last_error'),
    failures: integer().notNull().default(0),
    nextAttemptAt: tstz('next_attempt_at'),
    lastCounts: jsonb('last_counts'),
    pullLeaseUntil: tstz('pull_lease_until'),
    pullLeaseOwner: text('pull_lease_owner'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    userRemote: uniqueIndex('mc_links_user_id_remote_url_key').on(table.userId, table.remoteUrl),
    dueIdx: index('idx_mc_links_due').on(table.nextAttemptAt).where(sql`state = 'active'`),
    stateCheck: check('mc_links_state_check', sql`state in ('active', 'needs_reapproval', 'revoked')`),
  })
);
