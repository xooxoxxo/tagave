import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { tstz } from '../common.js';
import { libraries, users } from '../core.js';
import { listens, localAlbums, localTracks, releaseGroups, releases } from '../music.js';

export const playerLinks = pgTable(
  'player_links',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    name: varchar({ length: 255 }).notNull(),
    urlTemplate: varchar('url_template', { length: 2048 }).notNull(),
    enabled: boolean().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_player_links_library').on(table.libraryId),
  })
);

// The opt-in player module (0041). Empty while the module is off.

/** Which song on the player server is which local track (resolved on demand, cached). */
export const playerTrackMap = pgTable(
  'player_track_map',
  {
    localTrackId: uuid('local_track_id')
      .primaryKey()
      .references(() => localTracks.id, { onDelete: 'cascade' }),
    serverKey: text('server_key').notNull(),
    songId: text('song_id').notNull(),
    serverAlbumId: text('server_album_id'),
    serverPath: text('server_path'),
    /** path | recording | position */
    matchedBy: text('matched_by').notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    serverIdx: index('idx_player_track_map_server').on(table.serverKey),
  })
);

/** What the web player reported (now_playing | completed | skipped); turned into listens and scrobbles later. */
export const playerEvents = pgTable(
  'player_events',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    localTrackId: uuid('local_track_id').references(() => localTracks.id, { onDelete: 'set null' }),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, { onDelete: 'set null' }),
    releaseId: uuid('release_id').references(() => releases.id, { onDelete: 'set null' }),
    recordingMbid: varchar('recording_mbid', { length: 36 }),
    serverKey: text('server_key'),
    serverSongId: text('server_song_id'),
    queueId: uuid('queue_id').notNull(),
    kind: text().notNull(),
    playedMs: integer('played_ms').notNull(),
    positionMs: integer('position_ms').notNull(),
    durationMs: integer('duration_ms'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (table) => ({
    userTimeIdx: index('idx_player_events_user_time').on(table.userId, table.occurredAt),
    trackIdx: index('idx_player_events_track').on(table.localTrackId).where(sql`local_track_id is not null`),
    albumIdx: index('idx_player_events_album').on(table.localAlbumId).where(sql`local_album_id is not null`),
  })
);

/** Folders the player server should re-read, drained by the debounced player.scan job. */
export const playerScanRequests = pgTable(
  'player_scan_requests',
  {
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    /** relative to the music root; '' = the whole library */
    folder: text().notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.libraryId, table.folder] }),
  })
);

// The player per person (0044). Written with raw SQL by the API (lib/player*.ts,
// lib/scrobbling.ts); mirrored here for reference and typed reads.

/** Each person's account on the player server (password sealed with APP_SECRET). */
export const playerUsers = pgTable(
  'player_users',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    serverKey: text('server_key').notNull(),
    username: text().notNull(),
    serverUserId: text('server_user_id'),
    passwordSealed: text('password_sealed').notNull(),
    /** managed (tagave made it) | person (their own login on the owner's server) */
    source: text().notNull(),
    phonePassword: boolean('phone_password').notNull().default(false),
    /** active | disabled */
    state: text().notNull().default('active'),
    serverScrobbles: boolean('server_scrobbles').notNull().default(false),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.userId, table.serverKey] }) })
);

/** Bundled-player accounts of people removed with their data, waiting to be locked on the server (0045). */
export const playerRetiredAccounts = pgTable(
  'player_retired_accounts',
  {
    serverKey: text('server_key').notNull(),
    username: text().notNull(),
    serverUserId: text('server_user_id'),
    retiredAt: timestamp('retired_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  },
  (table) => ({ pk: primaryKey({ columns: [table.serverKey, table.username] }) })
);

/** Each person's Last.fm session key / ListenBrainz token (sealed). */
export const scrobbleAccounts = pgTable(
  'scrobble_accounts',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** lastfm | listenbrainz */
    service: text().notNull(),
    accountName: text('account_name').notNull(),
    secretSealed: text('secret_sealed').notNull(),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
    lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  },
  (table) => ({ pk: primaryKey({ columns: [table.userId, table.service] }) })
);

/** An album listen made from plays (>= half the tracks within 6 h). */
export const playerListens = pgTable(
  'player_listens',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id').notNull().references(() => localAlbums.id, { onDelete: 'cascade' }),
    releaseId: uuid('release_id').references(() => releases.id, { onDelete: 'set null' }),
    releaseGroupId: uuid('release_group_id').references(() => releaseGroups.id, { onDelete: 'set null' }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    tracksHeard: integer('tracks_heard').notNull(),
    tracksTotal: integer('tracks_total').notNull(),
    listenId: uuid('listen_id').references(() => listens.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    albumIdx: index('idx_player_listens_album').on(table.localAlbumId),
  })
);

/** One play of one track by one person; unique per (user, dedupe_key). */
export const playerPlays = pgTable(
  'player_plays',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id').references(() => libraries.id, { onDelete: 'cascade' }),
    dedupeKey: text('dedupe_key').notNull(),
    /** web | server */
    source: text().notNull(),
    localTrackId: uuid('local_track_id').references(() => localTracks.id, { onDelete: 'set null' }),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, { onDelete: 'set null' }),
    releaseId: uuid('release_id').references(() => releases.id, { onDelete: 'set null' }),
    serverKey: text('server_key'),
    serverSongId: text('server_song_id'),
    title: text().notNull(),
    artist: text(),
    album: text(),
    albumArtist: text('album_artist'),
    trackNo: integer('track_no'),
    recordingMbid: varchar('recording_mbid', { length: 36 }),
    releaseMbid: varchar('release_mbid', { length: 36 }),
    durationMs: integer('duration_ms'),
    playedMs: integer('played_ms'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    heard: boolean().notNull(),
    scrobbles: boolean().notNull(),
    /** none | pending | done | failed */
    serverReport: text('server_report').notNull().default('none'),
    playerListenId: uuid('player_listen_id').references(() => playerListens.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    trackIdx: index('idx_player_plays_track').on(table.localTrackId).where(sql`local_track_id is not null`),
    albumIdx: index('idx_player_plays_album').on(table.localAlbumId).where(sql`local_album_id is not null`),
    listenIdx: index('idx_player_plays_listen').on(table.playerListenId).where(sql`player_listen_id is not null`),
  })
);

/** One scrobble per play per service. */
export const playerScrobbles = pgTable(
  'player_scrobbles',
  {
    playId: uuid('play_id').notNull().references(() => playerPlays.id, { onDelete: 'cascade' }),
    service: text().notNull(),
    /** pending | sending | sent | ignored | failed */
    status: text().notNull().default('pending'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.playId, table.service] }) })
);

// The play queue per person, the player module (0055): what plays, what
// comes next and where it stopped, so it follows the person across devices.
// Written by api › routes/playerQueue.ts.
export const playerQueueState = pgTable('player_queue_state', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  items: jsonb().notNull().default(sql`'[]'::jsonb`),
  context: jsonb(),
  idx: integer().notNull().default(-1),
  positionMs: integer('position_ms').notNull().default(0),
  deviceId: text('device_id').notNull(),
  revision: bigint({ mode: 'number' }).notNull().default(1),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});
