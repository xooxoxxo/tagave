import {
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  numeric,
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
import { tstz } from '../common.js';
import { libraries, users } from '../core.js';
import { localAlbums } from '../music.js';

/**
 * 0095: accept batches, one row per batch accepted at once (the owner's
 * rules or a decider run). run_id has no foreign key: the decider module can
 * be removed and its batches stay undoable.
 */
export const deciderBatches = pgTable(
  'decider_batches',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    deciderId: varchar('decider_id', { length: 40 }).notNull(),
    deciderVersion: varchar('decider_version', { length: 80 }),
    /** rule | model */
    decidedKind: varchar('decided_kind', { length: 10 }).notNull(),
    runId: uuid('run_id'),
    band: varchar({ length: 10 }),
    /** the album states a batch may accept from */
    acceptFrom: text('accept_from').array().notNull().default(sql`'{needs_review}'`),
    /** queued | accepting | accepted | undoing | undone | failed */
    state: varchar({ length: 16 }).notNull().default('queued'),
    message: text(),
    startedByUserId: uuid('started_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    undoByUserId: uuid('undo_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    undoRequestedAt: timestamp('undo_requested_at', { withTimezone: true }),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
  },
  (table) => ({
    libraryIdx: index('idx_decider_batches_library').on(table.libraryId, table.createdAt.desc()),
    activeIdx: index('idx_decider_batches_active').on(table.libraryId).where(sql`state in ('queued', 'accepting', 'undoing')`),
    kindCheck: check('decider_batches_decided_kind_check', sql`decided_kind in ('rule', 'model')`),
    stateCheck: check('decider_batches_state_check', sql`state in ('queued', 'accepting', 'accepted', 'undoing', 'undone', 'failed')`),
  })
);

/**
 * 0095: one row per album in a batch, with the snapshot undo restores
 * (prior_*). local_album_id has no foreign key, so an album merged away
 * meanwhile is reported, not lost.
 */
export const deciderBatchItems = pgTable(
  'decider_batch_items',
  {
    id: uuid().primaryKey().defaultRandom(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => deciderBatches.id, { onDelete: 'cascade' }),
    /** the item's place in its batch, in input order */
    position: integer().notNull(),
    localAlbumId: uuid('local_album_id').notNull(),
    releaseId: uuid('release_id').notNull(),
    distance: numeric({ precision: 5, scale: 4 }).notNull(),
    source: varchar({ length: 50 }),
    probability: numeric({ precision: 5, scale: 4 }),
    evidenceHash: char('evidence_hash', { length: 64 }),
    expectLastIdentifyAt: timestamp('expect_last_identify_at', { withTimezone: true }),
    reason: text().notNull(),
    /** pending | accepted | skipped | undone | left */
    status: varchar({ length: 10 }).notNull().default('pending'),
    /** why an item was skipped (accept) or left (undo) */
    skipReason: varchar('skip_reason', { length: 24 }),
    matchId: uuid('match_id'),
    priorState: varchar('prior_state', { length: 20 }),
    priorIdentifyReason: varchar('prior_identify_reason', { length: 40 }),
    priorReleaseId: uuid('prior_release_id'),
    priorReleaseGroupId: uuid('prior_release_group_id'),
    priorIdentifiedAt: timestamp('prior_identified_at', { withTimezone: true }),
    priorMatchId: uuid('prior_match_id'),
    priorMatchStatus: varchar('prior_match_status', { length: 20 }),
    priorMatchReason: text('prior_match_reason'),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    batchAlbumUnique: unique('decider_batch_items_batch_id_local_album_id_key').on(table.batchId, table.localAlbumId),
    albumIdx: index('idx_decider_batch_items_album').on(table.localAlbumId),
    statusIdx: index('idx_decider_batch_items_status').on(table.batchId, table.status, table.position),
    probabilityCheck: check('decider_batch_items_probability_check', sql`probability is null or (probability >= 0 and probability <= 1)`),
    statusCheck: check('decider_batch_items_status_check', sql`status in ('pending', 'accepted', 'skipped', 'undone', 'left')`),
    skipReasonCheck: check('decider_batch_items_skip_reason_check', sql`skip_reason is null or skip_reason in ('gone', 'state', 'reidentified', 'release_gone', 'evidence_changed', 'state_changed', 'newer_decision', 'locks', 'tag_plan')`),
    skipReasonSet: check('decider_batch_items_skip_reason_set', sql`(status in ('skipped', 'left')) = (skip_reason is not null)`),
  })
);

/** 0038: Review matches › Auto-accept rules, one row per library (no row = defaults, off). */
export const autoAcceptRules = pgTable('auto_accept_rules', {
  libraryId: uuid('library_id')
    .primaryKey()
    .references(() => libraries.id, { onDelete: 'cascade' }),
  enabled: boolean().notNull().default(false),
  minMatch: integer('min_match').notNull().default(95),
  allChecksAgree: boolean('all_checks_agree').notNull().default(true),
  clearWinnerGap: integer('clear_winner_gap').notNull().default(5),
  preferSource: text('prefer_source').notNull().default('either'),
  officialOnly: boolean('official_only').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// The autotagger module (migrations/modules/autotagger/0001): its own tables,
// emptied by "Delete its data"; no core table references them. Read and
// written through autotaggerModule.ts (and the decider's own code).

/** Per library: the sealed API key, its hint and the module's settings. */
export const deciderLibrarySettings = pgTable('decider_library_settings', {
  libraryId: uuid('library_id').primaryKey().references(() => libraries.id, { onDelete: 'cascade' }),
  /** the API key, sealed with the app secret (the table refuses a plain one); never exported */
  sealedKey: text('sealed_key'),
  keyHint: varchar('key_hint', { length: 8 }),
  config: jsonb().notNull().default(sql`'{}'::jsonb`),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});

/** What a model costs per million input tokens; model '*' prices every model of the decider. */
export const deciderPrices = pgTable(
  'decider_prices',
  {
    deciderId: varchar('decider_id', { length: 40 }).notNull(),
    model: varchar({ length: 80 }).notNull(),
    perMillionInput: numeric('per_million_input', { precision: 12, scale: 6 }).notNull(),
    currency: char({ length: 3 }).notNull(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.deciderId, table.model] }),
    priceCheck: check('decider_prices_per_million_input_check', sql`per_million_input >= 0`),
  })
);

/** One owner-started run over a population. */
export const deciderRuns = pgTable(
  'decider_runs',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    deciderId: varchar('decider_id', { length: 40 }).notNull(),
    specHash: varchar('spec_hash', { length: 80 }).notNull(),
    modelRequested: varchar('model_requested', { length: 80 }).notNull(),
    deciderVersion: varchar('decider_version', { length: 80 }),
    /** needs_review | weak | backtest | measure */
    population: varchar({ length: 16 }).notNull(),
    /** queued | running | paused | done | cancelled | failed */
    state: varchar({ length: 16 }).notNull().default('queued'),
    pauseReason: varchar('pause_reason', { length: 24 }),
    message: text(),
    seed: integer().notNull().default(sql`floor(random() * 2147483647)::int`),
    startedByUserId: uuid('started_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: tstz('created_at').notNull().defaultNow(),
    startedAt: tstz('started_at'),
    finishedAt: tstz('finished_at'),
  },
  (table) => ({
    libraryIdx: index('idx_decider_runs_library').on(table.libraryId, table.createdAt.desc()),
    populationCheck: check('decider_runs_population_check', sql`population in ('needs_review', 'weak', 'backtest', 'measure')`),
    stateCheck: check('decider_runs_state_check', sql`state in ('queued', 'running', 'paused', 'done', 'cancelled', 'failed')`),
  })
);

/** Every billed call, unique per album, evidence, question spec, dated model and run. */
export const deciderCalls = pgTable(
  'decider_calls',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id').notNull().references(() => localAlbums.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => deciderRuns.id, { onDelete: 'set null' }),
    evidenceHash: char('evidence_hash', { length: 64 }).notNull(),
    specHash: varchar('spec_hash', { length: 80 }).notNull(),
    deciderId: varchar('decider_id', { length: 40 }).notNull(),
    deciderVersion: varchar('decider_version', { length: 80 }).notNull(),
    requestBytes: integer('request_bytes').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    cost: numeric({ precision: 12, scale: 6 }).notNull(),
    currency: char({ length: 3 }).notNull(),
    /** null on a call that may have been billed but got no answer */
    answers: jsonb(),
    possiblyBilled: boolean('possibly_billed').notNull().default(false),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    once: uniqueIndex('decider_calls_answer_key').on(
      table.localAlbumId, table.evidenceHash, table.specHash, table.deciderVersion, table.runId,
    ).where(sql`not possibly_billed`),
    monthIdx: index('idx_decider_calls_library_month').on(table.libraryId, table.createdAt),
  })
);

/** What a run decided per album. */
export const deciderDecisions = pgTable(
  'decider_decisions',
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid('run_id').notNull().references(() => deciderRuns.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id').notNull().references(() => localAlbums.id, { onDelete: 'cascade' }),
    callId: uuid('call_id').references(() => deciderCalls.id, { onDelete: 'set null' }),
    evidenceHash: char('evidence_hash', { length: 64 }),
    lastIdentifyAt: tstz('last_identify_at'),
    /** pick | none | too_large | no_candidates | rejected | error */
    outcome: varchar({ length: 16 }).notNull(),
    groupLabel: varchar('group_label', { length: 4 }),
    groupReleaseIds: uuid('group_release_ids').array().notNull().default(sql`'{}'`),
    releaseId: uuid('release_id'),
    distance: numeric({ precision: 5, scale: 4 }),
    source: varchar({ length: 50 }),
    probability: numeric({ precision: 5, scale: 4 }),
    margin: numeric({ precision: 5, scale: 4 }),
    band: varchar({ length: 10 }),
    reason: text(),
    requestBytes: integer('request_bytes'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    once: unique('decider_decisions_run_id_local_album_id_key').on(table.runId, table.localAlbumId),
    albumIdx: index('idx_decider_decisions_album').on(table.localAlbumId),
    bandIdx: index('idx_decider_decisions_band').on(table.runId, table.band).where(sql`outcome = 'pick'`),
    outcomeCheck: check('decider_decisions_outcome_check', sql`outcome in ('pick', 'none', 'too_large', 'no_candidates', 'rejected', 'error')`),
    probabilityCheck: check('decider_decisions_probability_check', sql`probability is null or (probability >= 0 and probability <= 1)`),
  })
);

/** The owner's verdict on random decisions per band. */
export const deciderSpotChecks = pgTable(
  'decider_spot_checks',
  {
    id: uuid().primaryKey().defaultRandom(),
    runId: uuid('run_id').notNull().references(() => deciderRuns.id, { onDelete: 'cascade' }),
    decisionId: uuid('decision_id').notNull().unique().references(() => deciderDecisions.id, { onDelete: 'cascade' }),
    band: varchar({ length: 10 }).notNull(),
    /** pending | correct | wrong | unsure */
    verdict: varchar({ length: 8 }).notNull().default('pending'),
    checkedByUserId: uuid('checked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    drawnAt: tstz('drawn_at').notNull().defaultNow(),
    checkedAt: tstz('checked_at'),
  },
  (table) => ({
    bandIdx: index('idx_decider_spot_checks_band').on(table.runId, table.band, table.verdict),
    verdictCheck: check('decider_spot_checks_verdict_check', sql`verdict in ('pending', 'correct', 'wrong', 'unsure')`),
  })
);

/** The local decider's trained models; one active per library and decider (modules/autotagger/0002). */
export const deciderModels = pgTable(
  'decider_models',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    decider: varchar({ length: 16 }).notNull().default('local'),
    /** the hash a decision names (decider_version) */
    version: varchar({ length: 40 }).notNull(),
    featuresSchemaHash: char('features_schema_hash', { length: 64 }).notNull(),
    /** the whole model as the decider reads it */
    model: jsonb().notNull(),
    /** sha256 over the training labels */
    dataHash: char('data_hash', { length: 64 }).notNull(),
    /** albums, rows, owner, auto, rejections */
    counts: jsonb().notNull().default(sql`'{}'::jsonb`),
    /** held-out figures per band */
    metrics: jsonb().notNull().default(sql`'{}'::jsonb`),
    active: boolean().notNull().default(false),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (table) => ({
    oneActive: uniqueIndex('decider_models_one_active').on(table.libraryId, table.decider).where(sql`active`),
    libraryIdx: index('idx_decider_models_library').on(table.libraryId, table.decider, table.createdAt.desc()),
  })
);
