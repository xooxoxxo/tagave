import {
  index,
  integer,
  pgTable,
  primaryKey,
  real,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { tstz } from '../common.js';
import { artists } from '../music.js';

// Similar artists, the similar-artists module (0084): each artist's similar
// artists (ListenBrainz, and Last.fm with the install's key) and when they
// were fetched. Its own tables; no core table references them. Written by
// worker › jobs/similarArtistsFetch.ts and api › routes/similarArtists.ts.
export const similarArtists = pgTable(
  'similar_artists',
  {
    artistId: uuid('artist_id').notNull().references(() => artists.id, { onDelete: 'cascade' }),
    position: integer().notNull(),
    similarMbid: uuid('similar_mbid'),
    name: text().notNull(),
    comment: text(),
    score: real().notNull(),
    sources: text().array().notNull(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.artistId, table.position] }), mbidIdx: index('idx_similar_artists_mbid').on(table.similarMbid) })
);

export const similarArtistChecks = pgTable('similar_artist_checks', {
  artistId: uuid('artist_id').primaryKey().references(() => artists.id, { onDelete: 'cascade' }),
  fetchedAt: tstz('fetched_at').notNull().defaultNow(),
  sources: text().array().notNull().default(sql`'{}'`),
  found: integer().notNull().default(0),
  error: text(),
});
