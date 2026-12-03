import {
  bigint,
  boolean,
  char,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { files, libraries, mcLinks, sidecarFiles, users } from './core.js';

export const localAlbums = pgTable(
  'local_albums',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    clusterKey: varchar('cluster_key', { length: 512 }).notNull(),
    dirPaths: text('dir_paths').array().notNull().default(sql`'{}'`),
    titleGuess: varchar('title_guess', { length: 255 }),
    artistGuess: varchar('artist_guess', { length: 255 }),
    yearGuess: integer('year_guess'),
    // 0092: where year_guess came from: tag | folder; null = no year or not known
    yearSource: varchar('year_source', { length: 10 }),
    // 0092: where title_guess came from: tag | folder (no album tags); null = not known
    titleSource: varchar('title_source', { length: 10 }),
    discCount: integer('disc_count'),
    trackCount: integer('track_count'),
    totalDurationMs: bigint('total_duration_ms', { mode: 'number' }),
    formats: text().array().default(sql`'{}'`),
    state: varchar({ length: 20 }).notNull().default('pending'),
    releaseId: uuid('release_id'),
    releaseGroupId: uuid('release_group_id'),
    qualityFlags: jsonb('quality_flags').default('[]'),
    preferred: boolean().default(false),
    /** why unidentified / needs review: no_tags | no_candidates | weak_candidates | ambiguous | provider_errors */
    identifyReason: varchar('identify_reason', { length: 40 }),
    identifyAttempts: integer('identify_attempts').notNull().default(0),
    lastIdentifyAt: timestamp('last_identify_at', { withTimezone: true }),
    identifiedAt: timestamp('identified_at', { withTimezone: true }),
    /** first MusicBrainz release id found in the album's file tags (IDN-1a fast path); feeds the fast-path metrics */
    embeddedMbid: varchar('embedded_mbid', { length: 36 }),
    // 0026: when all local_tracks have been linked to canonical_tracks
    tracksLinkedAt: timestamp('tracks_linked_at', { withTimezone: true }),
    // 0029: set by "Treat as one album"; what "Split back" restores (see mergeAlbums.ts)
    mergedFrom: jsonb('merged_from'),
    // 0022: when the album was last looked up on AcoustID, and the outcome
    // (matched | no_candidates | no_fingerprints | error)
    fingerprintedAt: timestamp('fingerprinted_at', { withTimezone: true }),
    acoustidResult: varchar('acoustid_result', { length: 20 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_local_albums_library').on(table.libraryId),
    clusterKeyIdx: index('idx_local_albums_cluster_key').on(table.clusterKey),
    stateIdx: index('idx_local_albums_state').on(table.state),
    releaseGroupIdx: index('idx_local_albums_release_group_id').on(table.releaseGroupId),
    releaseIdx: index('idx_local_albums_release').on(table.releaseId).where(sql`release_id is not null`),
    libStateIdx: index('idx_local_albums_lib_state').on(table.libraryId, table.state),
    libCreatedIdx: index('idx_local_albums_lib_created').on(table.libraryId, table.createdAt.desc()),
    dirPathsGinIdx: index('idx_local_albums_dir_paths_gin').using('gin', table.dirPaths),
    // 0025: cluster_key IS the album's identity within a library. Two sibling
    // folders of one multi-disc album can be clustered concurrently, and a
    // select-then-insert let both jobs miss and both insert. clusterDirJob
    // upserts on this index.
    libraryClusterKeyUniq: uniqueIndex('local_albums_library_cluster_key_uniq')
      .on(table.libraryId, table.clusterKey),
    // 0026: find albums needing track linking
    unlinkedIdx: index('idx_local_albums_unlinked')
      .on(table.libraryId)
      .where(sql`state = 'matched' and tracks_linked_at is null`),
    // 0102: at most one preferred copy per (library_id, release_group_id)
    onePreferredIdx: uniqueIndex('idx_local_albums_one_preferred')
      .on(table.libraryId, table.releaseGroupId)
      .where(sql`preferred = true and release_group_id is not null`),
  })
);

export const localTracks = pgTable(
  'local_tracks',
  {
    id: uuid().primaryKey().defaultRandom(),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, { onDelete: 'cascade' }),
    audioFileId: uuid('audio_file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    discNo: integer('disc_no'),
    trackNo: integer('track_no'),
    titleGuess: varchar('title_guess', { length: 255 }),
    // 0092: where title_guess came from: tag | filename | none; null = not known
    titleSource: varchar('title_source', { length: 10 }),
    artistGuess: varchar('artist_guess', { length: 255 }),
    durationMs: integer('duration_ms'),
    // 0026: FK reference to canonical_tracks; stable per (release, medium, position)
    canonicalTrackId: uuid('canonical_track_id').references(() => canonicalTracks.id, { onDelete: 'set null' }),
    recordingId: uuid('recording_id'),
    matchDistance: numeric('match_distance', { precision: 5, scale: 4 }),
    state: varchar({ length: 20 }).default('unmatched'),
    origin: varchar({ length: 10 }).notNull().default('file'),
    cueStartMs: integer('cue_start_ms'),
    cueRelPath: varchar('cue_rel_path', { length: 2048 }),
    // 0024: per-virtual-track Chromaprint for cue images (file-backed tracks use files.fingerprint)
    fingerprint: text('fingerprint'),
    fingerprintDuration: integer('fingerprint_duration'),
    fingerprintedAt: timestamp('fingerprinted_at', { withTimezone: true }),
    fingerprintError: text('fingerprint_error'),
  },
  (table) => ({
    albumIdx: index('idx_local_tracks_album').on(table.localAlbumId),
    // 0026: index for finding linked tracks
    canonicalTrackIdx: index('idx_local_tracks_canonical_track').on(table.canonicalTrackId),
    originCheck: check('origin_check', sql`origin in ('file', 'cue')`),
    // 0053: tracks are upserted in place on this key; plain files have
    // cue_start_ms NULL, so NULLS NOT DISTINCT (one row per plain file)
    fileCueKey: unique('local_tracks_file_cue_key').on(table.audioFileId, table.cueStartMs).nullsNotDistinct(),
  })
);

export const clusterOverrides = pgTable(
  'cluster_overrides',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    audioFileId: uuid('audio_file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, {
      onDelete: 'cascade',
    }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_cluster_overrides_library').on(table.libraryId),
    fileIdx: index('idx_cluster_overrides_file').on(table.audioFileId),
    albumIdx: index('idx_cluster_overrides_album').on(table.localAlbumId).where(sql`local_album_id is not null`),
  })
);

// Canonical layer (global cache)

export const artists = pgTable(
  'artists',
  {
    id: uuid().primaryKey().defaultRandom(),
    mbid: varchar({ length: 36 }).unique(),
    discogsId: integer('discogs_id').unique(),
    name: varchar({ length: 255 }).notNull(),
    sortName: varchar('sort_name', { length: 255 }),
    disambiguation: text(),
    type: varchar({ length: 50 }),
    country: varchar({ length: 2 }),
    beginDate: date('begin_date'),
    endDate: date('end_date'),
    bio: jsonb(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
    aliases: text().array().notNull().default(sql`'{}'`),
    enrichedAt: timestamp('enriched_at', { withTimezone: true }),
    enrichError: text('enrich_error'),
  }
);

// Synthetic RG limitation (XO-302): if Discogs later assigns a master to a masterless release,
// the synthetic RG (identified by discogs_release_id) is not migrated automatically;
// on-demand refresh only.
export const releaseGroups = pgTable(
  'release_groups',
  {
    id: uuid().primaryKey().defaultRandom(),
    mbid: varchar({ length: 36 }).unique(),
    discogsmasterId: integer('discogs_master_id').unique(),
    // Synthetic RG for Discogs-only release (no master).
    discogsReleaseId: integer('discogs_release_id').unique(),
    title: varchar({ length: 255 }).notNull(),
    primaryType: varchar('primary_type', { length: 50 }),
    secondaryTypes: text('secondary_types').array().default(sql`'{}'`),
    firstReleaseDate: date('first_release_date'),
    artistCredit: jsonb('artist_credit'),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
    editionsFetchedAt: timestamp('editions_fetched_at', { withTimezone: true }),
    reviewsFetchedAt: timestamp('reviews_fetched_at', { withTimezone: true }),
    artistsResolvedAt: timestamp('artists_resolved_at', { withTimezone: true }),
  },
  (table) => ({
    identityCheck: check(
      'release_groups_identity',
      sql`mbid IS NOT NULL OR discogs_master_id IS NOT NULL OR discogs_release_id IS NOT NULL`
    ),
  })
);

export const releaseGroupArtists = pgTable(
  'release_group_artists',
  {
    releaseGroupId: uuid('release_group_id')
      .notNull()
      .references(() => releaseGroups.id, { onDelete: 'cascade' }),
    artistId: uuid('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    position: integer().notNull(),
    creditedName: varchar('credited_name', { length: 255 }),
    joinPhrase: varchar('join_phrase', { length: 50 }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.releaseGroupId, table.position] }),
    artistIdx: index('idx_rga_artist').on(table.artistId),
  })
);

export const releases = pgTable(
  'releases',
  {
    id: uuid().primaryKey().defaultRandom(),
    releaseGroupId: uuid('release_group_id')
      .notNull()
      .references(() => releaseGroups.id, { onDelete: 'cascade' }),
    mbid: varchar({ length: 36 }).unique(),
    discogsReleaseId: integer('discogs_release_id').unique(),
    title: varchar({ length: 255 }).notNull(),
    status: varchar({ length: 50 }),
    date: date(),
    country: varchar({ length: 2 }),
    barcode: varchar({ length: 50 }),
    labels: jsonb().default('[]'),
    media: jsonb().default('[]'),
    trackCount: integer('track_count'),
    packaging: varchar({ length: 50 }),
    sourceOfTruth: varchar('source_of_truth', { length: 20 }).default('musicbrainz'),
    bridgeAttemptedAt: timestamp('bridge_attempted_at', { withTimezone: true }),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
    // 0026: when canonical tracks had track_mbid ids refreshed from MB
    tracksRefreshedAt: timestamp('tracks_refreshed_at', { withTimezone: true }),
    // 0102: when release credits were last fetched (enables incremental backfill)
    creditsFetchedAt: timestamp('credits_fetched_at', { withTimezone: true }),
  },
  (table) => ({
    releaseGroupIdx: index('idx_releases_release_group').on(table.releaseGroupId),
  })
);

export const canonicalTracks = pgTable(
  'canonical_tracks',
  {
    id: uuid().primaryKey().defaultRandom(),
    releaseId: uuid('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    // 0026: mediumNo is the track's identity within a release; always 1 for single-medium
    mediumNo: integer('medium_no').notNull().default(1),
    position: integer(),
    number: varchar({ length: 20 }),
    title: varchar({ length: 255 }).notNull(),
    artistCredit: jsonb('artist_credit'),
    recordingId: uuid('recording_id'),
    lengthMs: integer('length_ms'),
    isDataTrack: boolean('is_data_track').default(false),
    isVideo: boolean('is_video').default(false),
    // 0026: MusicBrainz recording and track mbids (36-char UUIDs)
    recordingMbid: varchar('recording_mbid', { length: 36 }),
    trackMbid: varchar('track_mbid', { length: 36 }),
  },
  (table) => ({
    releaseIdx: index('idx_canonical_tracks_release').on(table.releaseId),
    // 0026: canonical_track's identity: (release, medium, position) is stable across re-fetches
    uniqueIdx: uniqueIndex('canonical_tracks_release_medium_position_uniq')
      .on(table.releaseId, table.mediumNo, table.position),
    // 0026: fast lookup by recording mbid
    recordingMbidIdx: index('idx_canonical_tracks_recording_mbid').on(table.recordingMbid),
  })
);

export const recordings = pgTable(
  'recordings',
  {
    id: uuid().primaryKey().defaultRandom(),
    mbid: varchar({ length: 36 }).unique(),
    title: varchar({ length: 255 }).notNull(),
    lengthMs: integer('length_ms'),
    isrcs: text().array().default(sql`'{}'`),
    acoustids: text().array().default(sql`'{}'`),
    workMbid: varchar('work_mbid', { length: 36 }),
  }
);

export const labels = pgTable(
  'labels',
  {
    id: uuid().primaryKey().defaultRandom(),
    mbid: varchar({ length: 36 }).unique(),
    discogsId: integer('discogs_id').unique(),
    name: varchar({ length: 255 }).notNull(),
    country: varchar({ length: 2 }),
  }
);

export const releaseLabels = pgTable(
  'release_labels',
  {
    releaseId: uuid('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    labelId: uuid('label_id')
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
    catalogNumber: varchar('catalog_number', { length: 120 }).notNull().default(''),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.releaseId, table.labelId, table.catalogNumber] }),
    labelIdx: index('idx_release_labels_label').on(table.labelId),
  })
);

export const entityTags = pgTable(
  'entity_tags',
  {
    id: uuid().primaryKey().defaultRandom(),
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: uuid('entity_id').notNull(),
    tag: varchar({ length: 100 }).notNull(),
    kind: varchar({ length: 20 }).notNull(),
    source: varchar({ length: 50 }).notNull(),
    weight: numeric({ precision: 10, scale: 4 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    entityIdx: index('idx_entity_tags_entity').on(table.entityType, table.entityId),
    // facet joins probe by entity id alone (release group or release), 0017
    entityIdIdx: index('idx_entity_tags_entity_id').on(table.entityId, table.kind),
    // Note: actual UNIQUE constraint in SQL is (entity_type, entity_id, kind, source, lower(tag))
    // for case-insensitive uniqueness; drizzle schema defines plain columns only.
  })
);

export const credits = pgTable(
  'credits',
  {
    id: uuid().primaryKey().defaultRandom(),
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: uuid('entity_id').notNull(),
    artistId: uuid('artist_id')
      .references(() => artists.id, { onDelete: 'cascade' }),
    creditedName: varchar('credited_name', { length: 255 }),
    role: varchar({ length: 100 }).notNull(),
    roleGroup: varchar('role_group', { length: 32 }).notNull().default('other'),
    attributes: text().array().notNull().default(sql`'{}'`),
    placeName: varchar('place_name', { length: 255 }),
    placeMbid: varchar('place_mbid', { length: 36 }),
    trackPosition: integer('track_position'),
    recordingMbid: varchar('recording_mbid', { length: 36 }),
    source: varchar({ length: 50 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    entityIdx: index('idx_credits_entity').on(table.entityType, table.entityId),
    artistIdx: index('idx_credits_artist')
      .on(table.artistId, table.roleGroup)
      .where(sql`artist_id is not null`),
    placeMbidIdx: index('idx_credits_place_mbid')
      .on(table.placeMbid)
      .where(sql`place_mbid is not null`),
  })
);

export const imageSources = pgTable(
  'image_sources',
  {
    id: uuid().primaryKey().defaultRandom(),
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: uuid('entity_id').notNull(),
    kind: varchar({ length: 50 }).notNull(),
    provider: varchar({ length: 50 }).notNull(),
    sourceUrl: varchar('source_url', { length: 2048 }),
    width: integer(),
    height: integer(),
    licenseNote: text('license_note').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
  },
  (table) => ({
    entityIdx: index('idx_image_sources_entity').on(table.entityType, table.entityId),
    naturalIdx: uniqueIndex('uq_image_sources_natural').on(
      table.entityType,
      table.entityId,
      table.provider,
      table.kind
    ),
  })
);

export const externalIds = pgTable(
  'external_ids',
  {
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: uuid('entity_id').notNull(),
    provider: varchar({ length: 50 }).notNull(),
    externalId: varchar('external_id', { length: 255 }).notNull(),
    url: varchar({ length: 2048 }),
    confidence: numeric({ precision: 5, scale: 4 }),
    source: varchar({ length: 50 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.provider, table.externalId, table.entityType, table.entityId] }),
    entityProviderIdx: index('idx_external_ids_entity_provider').on(table.entityType, table.entityId, table.provider),
  })
);

export const externalReviews = pgTable(
  'external_reviews',
  {
    id: uuid().primaryKey().defaultRandom(),
    releaseGroupId: uuid('release_group_id')
      .notNull()
      .references(() => releaseGroups.id, { onDelete: 'cascade' }),
    source: varchar({ length: 50 }).notNull(),
    sourceId: varchar('source_id', { length: 255 }),
    url: varchar({ length: 2048 }),
    author: varchar({ length: 255 }),
    title: varchar({ length: 255 }),
    bodyText: text('body_text'),
    excerpt: text(),
    ratingRaw: numeric('rating_raw', { precision: 5, scale: 2 }),
    ratingScale: integer('rating_scale'),
    ratingNormalized: integer('rating_normalized'),
    license: text().notNull(),
    language: varchar({ length: 10 }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
  },
  (table) => ({
    releaseGroupIdx: index('idx_external_reviews_release_group').on(table.releaseGroupId),
  })
);

export const reviewLinks = pgTable(
  'review_links',
  {
    id: uuid().primaryKey().defaultRandom(),
    releaseGroupId: uuid('release_group_id')
      .notNull()
      .references(() => releaseGroups.id, { onDelete: 'cascade' }),
    source: varchar({ length: 50 }).notNull(),
    url: varchar({ length: 2048 }).notNull(),
    discoveredVia: varchar('discovered_via', { length: 50 }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => ({
    releaseGroupIdx: index('idx_review_links_release_group').on(table.releaseGroupId),
  })
);

// Curated layer (per library)

export const images = pgTable(
  'images',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: uuid('entity_id').notNull(),
    kind: varchar({ length: 50 }).notNull(),
    origin: varchar({ length: 50 }).notNull(),
    imageSourceId: uuid('image_source_id').references(() => imageSources.id, {
      onDelete: 'set null',
    }),
    // 0052: the origin CHECK forbids SET NULL
    audioFileId: uuid('audio_file_id').references(() => files.id, { onDelete: 'cascade' }),
    sidecarFileId: uuid('sidecar_file_id').references(() => sidecarFiles.id, {
      onDelete: 'cascade',
    }),
    localPath: varchar('local_path', { length: 2048 }),
    width: integer(),
    height: integer(),
    bytes: text(),
    /** Unused since 0046 (thumbnails live in cover_thumbs); dropped in the next release. */
    thumbBytes: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('thumb_bytes'),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, { onDelete: 'cascade' }),
    licenseNote: text('license_note').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_images_library').on(table.libraryId),
    entityIdx: index('idx_images_entity').on(table.entityType, table.entityId),
    // 0052: ON DELETE CASCADE and the move dependency probes look up by these
    audioFileIdx: index('idx_images_audio_file').on(table.audioFileId).where(sql`audio_file_id is not null`),
    sidecarFileIdx: index('idx_images_sidecar_file').on(table.sidecarFileId).where(sql`sidecar_file_id is not null`),
    localAlbumIdx: index('idx_images_local_album').on(table.localAlbumId).where(sql`local_album_id is not null`),
  })
);

/**
 * 300px JPEG thumbnail of an image (0046). Left out of every backup
 * (pg_dump --exclude-table-data): the worker rebuilds missing ones from the
 * originals on its cache volume (art.thumb).
 */
export const coverThumbs = pgTable(
  'cover_thumbs',
  {
    imageId: uuid('image_id')
      .notNull()
      .references(() => images.id, { onDelete: 'cascade' }),
    size: smallint().notNull().default(300),
    bytes: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('bytes').notNull(),
    /** Content hash; the api's ETag. */
    sha256: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('sha256').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.imageId, table.size] }),
  })
);

/** Limits of the cover rebuild across sweeps (0046): refetches a day, api sweep requests. */
export const coverRebuildLog = pgTable(
  'cover_rebuild_log',
  {
    id: bigint({ mode: 'number' }).primaryKey(),
    kind: text().notNull(),
    albumId: uuid('album_id'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindAtIdx: index('idx_cover_rebuild_log_kind_at').on(table.kind, table.at),
  })
);

export const matchCandidates = pgTable(
  'match_candidates',
  {
    id: uuid().primaryKey().defaultRandom(),
    localAlbumId: uuid('local_album_id')
      .notNull()
      .references(() => localAlbums.id, { onDelete: 'cascade' }),
    releaseId: uuid('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    distance: numeric({ precision: 5, scale: 4 }).notNull(),
    breakdown: jsonb().default('{}'),
    source: varchar({ length: 50 }).notNull(),
    excluded: boolean().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // 0092: what the matcher compared (core/matching/evidence.ts); null before 0092
    evidence: jsonb(),
    // 0092: share of the album's fingerprints matched on this release; null = not looked up
    acoustidCoverage: numeric('acoustid_coverage', { precision: 5, scale: 4 }),
  },
  (table) => ({
    albumIdx: index('idx_match_candidates_album').on(table.localAlbumId),
    albumDistIdx: index('idx_match_candidates_album_dist').on(table.localAlbumId, table.distance).where(sql`not excluded`),
    releaseIdx: index('idx_match_candidates_release').on(table.releaseId),
  })
);

/** 0092: the local side of the matching evidence, once per album. */
export const albumEvidence = pgTable('album_evidence', {
  localAlbumId: uuid('local_album_id').primaryKey().references(() => localAlbums.id, { onDelete: 'cascade' }),
  v: smallint().notNull(),
  evidence: jsonb().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const albumMatches = pgTable(
  'album_matches',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id')
      .notNull()
      .references(() => localAlbums.id, { onDelete: 'cascade' }),
    releaseId: uuid('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    releaseGroupOnly: boolean('release_group_only').default(false),
    distance: numeric({ precision: 5, scale: 4 }).notNull(),
    status: varchar({ length: 20 }).notNull().default('auto'),
    decidedBy: varchar('decided_by', { length: 20 }).notNull().default('system'),
    reason: text(),
    /** provenance of the chosen candidate: mbid | mb_search | discogs_search | user_mbid | user_discogs (same vocabulary as match_candidates.source) */
    source: varchar({ length: 50 }),
    decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** 0093: who or what decided: user | system | rule | model | unknown (decided_by stays for older readers) */
    decidedKind: varchar('decided_kind', { length: 10 }).notNull().default('unknown'),
    /** 0093: the person, when known */
    decidedByUserId: uuid('decided_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** 0093: which decider, and which dated version of it */
    deciderId: varchar('decider_id', { length: 40 }),
    deciderVersion: varchar('decider_version', { length: 80 }),
    /** 0093: the decider's probability for the chosen tracklist (0..1) */
    probability: numeric({ precision: 5, scale: 4 }),
    /** 0093: the accept batch; no foreign key */
    batchId: uuid('batch_id'),
  },
  (table) => ({
    libraryIdx: index('idx_album_matches_library').on(table.libraryId),
    batchIdx: index('idx_album_matches_batch').on(table.batchId).where(sql`batch_id is not null`),
    albumIdx: index('idx_album_matches_album').on(table.localAlbumId),
    releaseIdx: index('idx_album_matches_release').on(table.releaseId),
    liveIdx: uniqueIndex('idx_album_matches_live')
      .on(table.localAlbumId)
      .where(sql`status IN ('auto', 'confirmed')`),
  })
);

/**
 * Outcome of an owner-requested identification (manual MBID / Discogs id,
 * release-group pick, re-identify), written by identify.album when it ends.
 * outcome: matched | needs_review | unidentified | release_group |
 * not_found | failed | cancelled | skipped.
 */
export const identifyRuns = pgTable(
  'identify_runs',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id').notNull().references(() => libraries.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id').notNull().references(() => localAlbums.id, { onDelete: 'cascade' }),
    jobId: uuid('job_id'),
    kind: text().notNull(),
    pinned: text(),
    outcome: text().notNull(),
    message: text().notNull(),
    detail: jsonb(),
    finishedAt: timestamp('finished_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    albumIdx: index('idx_identify_runs_album').on(table.localAlbumId, table.finishedAt),
    jobIdx: index('idx_identify_runs_job').on(table.jobId),
  })
);

export const followedArtists = pgTable(
  'followed_artists',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    artistId: uuid('artist_id')
      .notNull()
      .references(() => artists.id, { onDelete: 'cascade' }),
    mode: varchar({ length: 20 }).notNull().default('auto'),
    includePrimary: text('include_primary').array().default(sql`'{"Album"}'`),
    excludeSecondary: text('exclude_secondary')
      .array()
      .default(
        sql`'{"Compilation", "Live", "Remix", "DJ-mix", "Mixtape/Street", "Demo", "Soundtrack"}'`
      ),
    lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
    lastViewedAt: timestamp('last_viewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_followed_artists_library').on(table.libraryId),
  })
);

export const gaps = pgTable(
  'gaps',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    kind: varchar({ length: 50 }).notNull(),
    subjectType: varchar('subject_type', { length: 50 }).notNull(),
    subjectId: uuid('subject_id').notNull(),
    details: jsonb().default('{}'),
    state: varchar({ length: 20 }).notNull().default('open'),
    dismissReason: varchar('dismiss_reason', { length: 50 }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /** quality gaps: one row per flag (noCover, lowBitrate, …); '' for every other kind (0032) */
    flag: varchar({ length: 50 }).notNull().default(''),
    /** set when the owner chose "Add to my tasks"; kept after a scan resolves it, so it shows as done */
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    /** the owner's note on a task */
    note: text(),
    /** when the owner last chose hide / wrong / task */
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (table) => ({
    kindIdx: index('idx_gaps_kind').on(table.kind),
    libStateKindSeenIdx: index('idx_gaps_lib_state_kind_seen').on(
      table.libraryId, table.state, table.kind, table.firstSeenAt.desc(), table.subjectId, table.flag
    ),
    // per-album open-gap probes from the grid facets and filters, 0017
    subjectIdx: index('idx_gaps_subject').on(table.subjectId, table.state),
  })
);

export const collectionSources = pgTable(
  'collection_sources',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    provider: varchar({ length: 50 }).notNull(),
    username: varchar({ length: 255 }),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    syncCursor: jsonb('sync_cursor'),
    status: varchar({ length: 20 }),
    folders: jsonb().default('[]'),
    fields: jsonb().default('[]'),
    lastError: text('last_error'),
    itemCount: integer('item_count'),
    /** the Music Connections link a relayed collection comes from (provider 'music-connections', 0098) */
    mcLinkId: uuid('mc_link_id').references(() => mcLinks.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_collection_sources_library').on(table.libraryId),
    /** one tagave source per library (0104) */
    oneTagave: uniqueIndex('idx_collection_sources_one_tagave').on(table.libraryId).where(sql`provider = 'tagave'`),
  })
);

export const collectionItems = pgTable(
  'collection_items',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    collectionSourceId: uuid('collection_source_id')
      .notNull()
      .references(() => collectionSources.id, { onDelete: 'cascade' }),
    providerItemId: varchar('provider_item_id', { length: 255 }),
    discogsReleaseId: integer('discogs_release_id'),
    discogsMasterId: integer('discogs_master_id'),
    releaseId: uuid('release_id').references(() => releases.id, { onDelete: 'set null' }),
    releaseGroupId: uuid('release_group_id').references(() => releaseGroups.id, {
      onDelete: 'set null',
    }),
    folderId: integer('folder_id'),
    folderName: varchar('folder_name', { length: 255 }),
    formats: jsonb().default('[]'),
    basicInfo: jsonb('basic_info'),
    mediaCondition: varchar('media_condition', { length: 50 }),
    sleeveCondition: varchar('sleeve_condition', { length: 50 }),
    rating: integer(),
    notes: text(),
    dateAdded: timestamp('date_added', { withTimezone: true }),
    mappingState: varchar('mapping_state', { length: 50 }).default('unmapped'),
    mappingSource: varchar('mapping_source', { length: 30 }),
    mappedAt: timestamp('mapped_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    pushState: varchar('push_state', { length: 20 }).default('synced'),
    pushError: text('push_error'),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, { onDelete: 'set null' }),
    /** the owner said they own this copy on top of an earlier one of the same release: not a duplicate */
    extraCopy: boolean('extra_copy').notNull().default(false),
    /** Record Store Mode collector fields (0104): local to tagave, never pushed to Discogs */
    shelfLocation: varchar('shelf_location', { length: 120 }),
    purchaseDate: date('purchase_date', { mode: 'string' }),
    purchasePriceCents: integer('purchase_price_cents'),
    purchaseCurrency: char('purchase_currency', { length: 3 }),
    purchaseShop: varchar('purchase_shop', { length: 160 }),
    matrixRunout: text('matrix_runout'),
    barcode: varchar({ length: 50 }),
    /** the MusicBrainz release (pressing) the owner picked, kept without a releases row (0104) */
    releaseMbid: uuid('release_mbid'),
    /** Discogs fields changed in tagave, not yet confirmed by Discogs (0104) */
    pendingFields: text('pending_fields').array().notNull().default(sql`'{}'::text[]`),
    /** Discogs price suggestions { low, median, high, currency, fetchedAt } (filled by a later collection.sync) */
    marketValue: jsonb('market_value'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_collection_items_library').on(table.libraryId),
    shelfIdx: index('idx_collection_items_shelf').on(table.libraryId, table.shelfLocation).where(sql`shelf_location is not null`),
    barcodeIdx: index('idx_collection_items_barcode').on(table.libraryId, table.barcode).where(sql`barcode is not null`),
    mappingStateIdx: index('idx_collection_items_mapping_state').on(table.libraryId, table.mappingState),
    releaseGroupIdx: index('idx_collection_items_release_group').on(table.libraryId, table.releaseGroupId),
    localAlbumIdx: index('idx_collection_items_local_album').on(table.localAlbumId).where(sql`local_album_id is not null`),
    releaseIdx: index('idx_collection_items_release').on(table.releaseId).where(sql`release_id is not null`),
    pushStateIdx: index('idx_collection_items_push_state').on(table.libraryId, table.pushState),
    sourceItemUnique: uniqueIndex('collection_items_source_item_unique').on(table.collectionSourceId, table.providerItemId),
  })
);

export const wantlistItems = pgTable(
  'wantlist_items',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    collectionSourceId: uuid('collection_source_id')
      .notNull()
      .references(() => collectionSources.id, { onDelete: 'cascade' }),
    discogsReleaseId: integer('discogs_release_id'),
    releaseGroupId: uuid('release_group_id').references(() => releaseGroups.id, {
      onDelete: 'set null',
    }),
    dateAdded: timestamp('date_added', { withTimezone: true }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // 0050, owned by the wantlist (@tagave/db › wantlist.ts, wantlist.add): an
    // entry for an album with no release group here carries its names, and origin
    // records the module that added it (mc:<link id>)
    releaseGroupMbid: varchar('release_group_mbid', { length: 36 }),
    title: varchar({ length: 300 }),
    artist: varchar({ length: 300 }),
    origin: text(),
  },
  (table) => ({
    libraryIdx: index('idx_wantlist_items_library').on(table.libraryId),
  })
);

export const userReviews = pgTable(
  'user_reviews',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    releaseGroupId: uuid('release_group_id')
      .notNull()
      .references(() => releaseGroups.id, { onDelete: 'cascade' }),
    rating: numeric({ precision: 2, scale: 1 }),
    bodyMd: text('body_md'),
    favoriteTrackIds: uuid('favorite_track_ids').array().default(sql`'{}'`),
    tags: text().array().default(sql`'{}'`),
    visibility: varchar({ length: 20 }),
    currentRevision: integer('current_revision').default(1),
    publishedTo: jsonb('published_to').default('{}'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_user_reviews_library').on(table.libraryId),
    releaseGroupIdx: index('idx_user_reviews_release_group').on(table.releaseGroupId),
  })
);

export const userReviewRevisions = pgTable(
  'user_review_revisions',
  {
    id: uuid().primaryKey().defaultRandom(),
    userReviewId: uuid('user_review_id')
      .notNull()
      .references(() => userReviews.id, { onDelete: 'cascade' }),
    revision: integer().notNull(),
    rating: numeric({ precision: 2, scale: 1 }),
    bodyMd: text('body_md'),
    editedAt: timestamp('edited_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    reviewIdx: index('idx_user_review_revisions_review').on(table.userReviewId),
  })
);

export const clippings = pgTable(
  'clippings',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    releaseGroupId: uuid('release_group_id')
      .notNull()
      .references(() => releaseGroups.id, { onDelete: 'cascade' }),
    url: varchar({ length: 2048 }),
    sourceLabel: varchar('source_label', { length: 255 }),
    scoreRaw: numeric('score_raw', { precision: 5, scale: 2 }),
    note: text(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_clippings_library').on(table.libraryId),
  })
);

export const listens = pgTable(
  'listens',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    releaseGroupId: uuid('release_group_id')
      .notNull()
      .references(() => releaseGroups.id, { onDelete: 'cascade' }),
    releaseId: uuid('release_id').references(() => releases.id, { onDelete: 'set null' }),
    listenedAt: timestamp('listened_at', { withTimezone: true }).notNull(),
    format: varchar({ length: 50 }),
    note: text(),
    /** manual (logged on the album page) | player (made from plays, 0044) */
    source: text().notNull().default('manual'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_listens_library').on(table.libraryId),
    releaseGroupIdx: index('idx_listens_release_group').on(table.releaseGroupId),
  })
);

export const savedViews = pgTable(
  'saved_views',
  {
    id: uuid().primaryKey().defaultRandom(),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    // Per person since 0043 (null only on rows an older version wrote).
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: varchar({ length: 255 }).notNull(),
    query: jsonb().notNull(),
    // 0101: optional Navidrome .nsp smart playlist sync state
    nspSync: boolean('nsp_sync').notNull().default(false),
    nspFilename: varchar('nsp_filename', { length: 120 }),
    nspSyncedAt: timestamp('nsp_synced_at', { withTimezone: true }),
    nspError: text('nsp_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_saved_views_library').on(table.libraryId),
    userIdx: index('idx_saved_views_user').on(table.libraryId, table.userId),
  })
);

/**
 * Filter-rail summary rows (0018, renamed 0067, extended 0101 for Focus 2.0):
 * one narrow row per live album, rebuilt by facets.refresh.
 */
export const albumFilterCounts = pgTable(
  'album_filter_counts',
  {
    albumId: uuid('album_id')
      .primaryKey()
      .references(() => localAlbums.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    releaseGroupId: uuid('release_group_id'),
    state: varchar({ length: 20 }).notNull(),
    format: varchar({ length: 10 }).notNull(),
    containers: text().array().notNull().default(sql`'{}'`),
    decade: integer(),
    labels: text().array().notNull().default(sql`'{}'`),
    genres: text().array().notNull().default(sql`'{}'`),
    gapKinds: text('gap_kinds').array().notNull().default(sql`'{}'`),
    owned: boolean().notNull().default(false),
    decided: text().array().notNull().default(sql`'{}'`),
    // 0101: Focus 2.0 dimensions
    yearGuess: integer('year_guess'),
    country: varchar({ length: 2 }),
    primaryType: varchar('primary_type', { length: 50 }),
    secondaryTypes: text('secondary_types').array().notNull().default(sql`'{}'`),
    maxBitDepth: smallint('max_bit_depth'),
    maxSampleRate: integer('max_sample_rate'),
    isHiRes: boolean('is_hi_res').notNull().default(false),
    isDsd: boolean('is_dsd').notNull().default(false),
  },
  (table) => ({
    libraryIdx: index('idx_album_filter_counts_library').on(table.libraryId),
    labelsIdx: index('idx_album_filter_counts_labels').using('gin', table.labels),
    gapKindsIdx: index('idx_album_filter_counts_gap_kinds').using('gin', table.gapKinds),
    secondaryTypesIdx: index('idx_album_filter_counts_secondary_types').using('gin', table.secondaryTypes),
    countryIdx: index('idx_album_filter_counts_country').on(table.libraryId, table.country).where(sql`country is not null`),
    yearIdx: index('idx_album_filter_counts_year').on(table.libraryId, table.yearGuess).where(sql`year_guess is not null`),
  })
);

/**
 * Audiophile Integrity & Mastering Lab per-file analysis (0103, Track 4 §4.1):
 * flac -t / decode integrity, EBU R128 / ReplayGain 2.0, DR14 dynamic range,
 * fake-FLAC spectral cutoff verdict, and compact 320x120 spectrogram PNG (only for suspect tracks).
 */
export const fileAudioAnalysis = pgTable(
  'file_audio_analysis',
  {
    fileId: uuid('file_id')
      .primaryKey()
      .references(() => files.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    audioHash: varchar('audio_hash', { length: 64 }),
    fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }),
    fileMtime: bigint('file_mtime', { mode: 'number' }),
    integrityStatus: varchar('integrity_status', { length: 20 }),
    integrityError: text('integrity_error'),
    integrityCheckedAt: timestamp('integrity_checked_at', { withTimezone: true }),
    lufsIntegrated: real('lufs_integrated'),
    truePeakDbtp: real('true_peak_dbtp'),
    rgTrackGainDb: real('rg_track_gain_db'),
    rgTrackPeak: real('rg_track_peak'),
    rgAlbumGainDb: real('rg_album_gain_db'),
    rgAlbumPeak: real('rg_album_peak'),
    drScore: smallint('dr_score'),
    albumDrScore: smallint('album_dr_score'),
    spectralCutoffHz: integer('spectral_cutoff_hz'),
    spectralConfidence: real('spectral_confidence'),
    transcodeVerdict: varchar('transcode_verdict', { length: 20 }),
    spectrogramPng: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('spectrogram_png'),
    analyzedAt: timestamp('analyzed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    libraryIdx: index('idx_file_audio_analysis_library').on(table.libraryId),
    integrityIdx: index('idx_file_audio_analysis_integrity').on(table.libraryId, table.integrityCheckedAt),
    verdictIdx: index('idx_file_audio_analysis_verdict')
      .on(table.libraryId, table.transcodeVerdict)
      .where(sql`transcode_verdict = 'suspect'`),
    hashIdx: index('idx_file_audio_analysis_hash')
      .on(table.audioHash)
      .where(sql`audio_hash is not null`),
  })
);

/**
 * Parsed EAC / XLD / Whipper AccurateRip rip logs linked to sidecar_files (0103, Track 4 §4.1).
 */
export const sidecarRipLogs = pgTable(
  'sidecar_rip_logs',
  {
    sidecarFileId: uuid('sidecar_file_id')
      .primaryKey()
      .references(() => sidecarFiles.id, { onDelete: 'cascade' }),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    localAlbumId: uuid('local_album_id').references(() => localAlbums.id, { onDelete: 'set null' }),
    ripper: varchar({ length: 20 }),
    accurateripStatus: varchar('accuraterip_status', { length: 24 }),
    accurateripConfidence: integer('accuraterip_confidence'),
    tracksVerified: integer('tracks_verified'),
    tracksTotal: integer('tracks_total'),
    checksumValid: boolean('checksum_valid'),
    summary: jsonb(),
    parsedAt: timestamp('parsed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    albumIdx: index('idx_sidecar_rip_logs_album').on(table.libraryId, table.localAlbumId),
  })
);
