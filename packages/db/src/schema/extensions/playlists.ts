import {
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { tstz } from '../common.js';
import { users } from '../core.js';
import { localTracks } from '../music.js';

// Playlists, the playlists module (0056): each person's private lists. Its own
// tables; no core table references them. api › routes/playlists.ts.
export const playlists = pgTable(
  'playlists',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    source: text().notNull().default('tagave'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (table) => ({ userIdx: index('idx_playlists_user').on(table.userId, table.updatedAt) })
);

export const playlistItems = pgTable(
  'playlist_items',
  {
    id: uuid().primaryKey().defaultRandom(),
    playlistId: uuid('playlist_id').notNull().references(() => playlists.id, { onDelete: 'cascade' }),
    position: integer().notNull(),
    localTrackId: uuid('local_track_id').references(() => localTracks.id, { onDelete: 'set null' }),
    recordingMbid: varchar('recording_mbid', { length: 36 }),
    releaseMbid: varchar('release_mbid', { length: 36 }),
    discNo: integer('disc_no'),
    trackNo: integer('track_no'),
    title: text().notNull(),
    artist: text(),
    album: text(),
    durationMs: integer('duration_ms'),
    addedAt: tstz('added_at').notNull().defaultNow(),
    // who put it there (0079); null once that account is deleted
    addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
  }
);

// Collaborative playlists (0079): who may change a list besides its owner.
export const playlistCollaborators = pgTable(
  'playlist_collaborators',
  {
    playlistId: uuid('playlist_id').notNull().references(() => playlists.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    addedAt: tstz('added_at').notNull().defaultNow(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.playlistId, table.userId] }), userIdx: index('idx_playlist_collaborators_user').on(table.userId) })
);
