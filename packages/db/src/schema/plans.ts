import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { tstz } from './common.js';
import { files, libraries, users } from './core.js';
import { localAlbums, releases } from './music.js';

export const fieldLocks = pgTable(
  'field_locks',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    scope: varchar({ length: 20 }).notNull(),
    scopeId: uuid('scope_id').notNull(),
    field: varchar({ length: 50 }).notNull(),
    value: jsonb(),
    reason: text(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_field_locks_library').on(table.libraryId),
    libraryScopeIdIdx: index('idx_field_locks_library_scope_id').on(table.libraryId, table.scopeId),
    scopeIdx: index('idx_field_locks_scope').on(table.scope, table.scopeId),
  })
);

export const tagPlans = pgTable(
  'tag_plans',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    name: varchar({ length: 255 }).notNull(),
    /** 0031: the owner typed this name (rename); never rewritten automatically */
    nameByUser: boolean('name_by_user').notNull().default(false),
    scope: jsonb().notNull(),
    policy: jsonb().notNull(),
    /** draft, previewed, applying, paused, waiting (0097: its music folder is offline), cancelled, applied, partially_failed, reverted */
    status: varchar({ length: 20 }).notNull().default('draft'),
    stats: jsonb().default('{}'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    /** 0037: a finished plan the owner archived (hidden from the default list) */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (table) => ({
    libraryIdx: index('idx_tag_plans_library').on(table.libraryId),
    libraryArchivedIdx: index('idx_tag_plans_library_archived').on(table.libraryId, table.archivedAt),
  })
);

export const tagPlanItems = pgTable(
  'tag_plan_items',
  {
    id: uuid().primaryKey().defaultRandom(),
    tagPlanId: uuid('tag_plan_id')
      .notNull()
      .references(() => tagPlans.id, { onDelete: 'cascade' }),
    audioFileId: uuid('audio_file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    before: jsonb().notNull(),
    after: jsonb().notNull(),
    diff: jsonb().notNull(),
    status: varchar({ length: 20 }).default('pending'),
    error: text(),
    audioHashBefore: varchar('audio_hash_before', { length: 64 }),
    audioHashAfter: varchar('audio_hash_after', { length: 64 }),
    sizeAfter: integer('size_after'),
    mtimeAfter: integer('mtime_after'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    // 0077: the release track the file was paired with at preview, and the
    // pairing's distance (local_tracks.match_distance). No FK, see 0077.
    canonicalTrackId: uuid('canonical_track_id'),
    matchDistance: numeric('match_distance', { precision: 5, scale: 4 }),
    // 0081 adds path_before, path_after, path_state. They are read and
    // written with SQL, not declared here: three more columns tipped the
    // schema's types past what the compiler infers (callbacks of sql.begin
    // across the API lost their types).
  },
  (table) => ({
    planIdx: index('idx_tag_plan_items_plan').on(table.tagPlanId),
    fileIdx: index('idx_tag_plan_items_file').on(table.audioFileId),
    hashCheck: check(
      'tag_plan_items_audio_hash_check',
      sql`(status != 'applied' OR audio_hash_before = audio_hash_after)`
    ),
    // Mirrors migration 0023: 'applying' is the in-flight state tags.apply sets.
    statusCheck: check(
      'tag_plan_items_status_check',
      sql`status in ('pending', 'applying', 'applied', 'failed', 'skipped')`
    ),
  })
);

// Whole album in one file (0078): one row per split the owner asked for. The
// file worker (files.split) finds the cut points (plan), then writes one FLAC
// per track and moves the source into the root's trash.
export const albumSplits = pgTable(
  'album_splits',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, { onDelete: 'set null' }),
    fileId: uuid('file_id').references(() => files.id, { onDelete: 'set null' }),
    releaseId: uuid('release_id').references(() => releases.id, { onDelete: 'set null' }),
    /** analyzing | ready | splitting | done | failed | undone (0089: a plan's revert) */
    state: text().notNull(),
    /** SplitPlan (@tagave/shared) */
    plan: jsonb(),
    writeCheckpoint: jsonb('write_checkpoint'),
    /** relative paths of the files the split wrote */
    outputs: text().array(),
    error: text(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
    finishedAt: tstz('finished_at'),
    /** 0089: the tag plan that asked for the split (null for the album page's Split) */
    tagPlanId: uuid('tag_plan_id').references(() => tagPlans.id, { onDelete: 'set null' }),
  },
  (table) => ({
    albumIdx: index('idx_album_splits_album').on(table.localAlbumId, table.createdAt),
    fileIdx: index('idx_album_splits_file').on(table.fileId).where(sql`file_id is not null`),
    stateCheck: check('album_splits_state_check', sql`state in ('analyzing', 'ready', 'splitting', 'done', 'failed', 'undone')`),
  })
);
