/**
 * Living Liner credits & labels ingestion + credits.backfill job tests (Track 4 §3.3).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { artists, credits, labels, libraries, localAlbums, makeDb, releaseGroups, releaseLabels, releases, users } from '@tagave/db';
import { upsertReleaseCredits, upsertReleaseLabels } from '../../lib/canonical.js';
import { creditsBackfillJob } from './creditsBackfill.js';

describe.skipIf(!process.env.TEST_DATABASE_URL)('credits ingestion & credits.backfill (db)', () => {
  let db: any;
  let client: any;
  let ctx: any;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const rgId = randomUUID();
  const releaseId = randomUUID();
  const albumId = randomUUID();
  const existingArtistMbid = randomUUID();
  const existingArtistId = randomUUID();
  const releaseMbid = randomUUID();
  const labelMbid = randomUUID();

  beforeAll(async () => {
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;
    ctx = {
      db,
      sql: client,
      boss: { send: async () => null },
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    };

    await db.insert(users).values({ id: ownerId, email: `cb-${ownerId}@test.com`, passwordHash: 'x' });
    await db.insert(libraries).values({ id: libraryId, name: 'CB Lib', ownerUserId: ownerId, settings: {} });
    await db.insert(artists).values({
      id: existingArtistId,
      mbid: existingArtistMbid,
      name: 'Nigel Godrich',
      bio: { summary: 'Rich existing bio must never be clobbered', license: 'CC BY-SA 4.0' },
    });
    await db.insert(releaseGroups).values({ id: rgId, mbid: randomUUID(), title: 'OK Computer' });
    await db.insert(releases).values({ id: releaseId, releaseGroupId: rgId, mbid: releaseMbid, title: 'OK Computer' });
    await db.insert(localAlbums).values({
      id: albumId,
      libraryId,
      clusterKey: `c:${albumId}`,
      dirPaths: ['Radiohead/OK Computer'],
      titleGuess: 'OK Computer',
      artistGuess: 'Radiohead',
      state: 'matched',
      releaseId,
      releaseGroupId: rgId,
    });
  });

  afterAll(async () => {
    await db?.delete(credits).where(eq(credits.entityId, releaseId));
    await db?.delete(releaseLabels).where(eq(releaseLabels.releaseId, releaseId));
    await db?.delete(localAlbums).where(eq(localAlbums.libraryId, libraryId));
    await db?.delete(releases).where(eq(releases.id, releaseId));
    await db?.delete(releaseGroups).where(eq(releaseGroups.id, rgId));
    await db?.delete(labels).where(eq(labels.mbid, labelMbid));
    await db?.delete(artists).where(eq(artists.id, existingArtistId));
    await db?.delete(libraries).where(eq(libraries.id, libraryId));
    await db?.delete(users).where(eq(users.id, ownerId));
    await client?.end({ timeout: 5 });
  });

  it('idempotently upserts credits & labels without clobbering existing artist bios and stamps credits_fetched_at', async () => {
    const newPersonMbid = randomUUID();
    const fakeProviders = {
      mb: {
        getRelease: async () => ({
          id: releaseMbid,
          releaseGroupId: rgId,
          title: 'OK Computer',
          artists: ['Radiohead'],
          tracks: [],
          source: 'musicbrainz' as const,
          labels: [{ name: 'Parlophone', catalogNumber: '7243 8 55229 2 5', mbid: labelMbid, country: 'GB' }],
          credits: [
            {
              entityType: 'release' as const,
              artistMbid: existingArtistMbid,
              creditedName: 'Nigel Godrich',
              role: 'producer',
              roleGroup: 'producer' as const,
              source: 'musicbrainz' as const,
            },
            {
              entityType: 'release' as const,
              artistMbid: newPersonMbid,
              creditedName: 'Chris Blair',
              role: 'mastering',
              roleGroup: 'mastering' as const,
              source: 'musicbrainz' as const,
            },
            {
              entityType: 'release' as const,
              placeName: 'Abbey Road Studios',
              role: 'mastered at',
              roleGroup: 'studio' as const,
              source: 'musicbrainz' as const,
            },
          ],
        }),
      },
      discogs: { authenticated: false },
    } as any;

    const first = await creditsBackfillJob(ctx, { libraryId, limit: 25 }, { getProviders: () => fakeProviders });
    expect(first).toEqual({ processed: 1, creditsWritten: 3, skippedRetryable: 0 });

    // Existing artist bio is untouched
    const [nigel] = await db.select({ bio: artists.bio, name: artists.name }).from(artists).where(eq(artists.id, existingArtistId));
    expect(nigel.bio).toEqual({ summary: 'Rich existing bio must never be clobbered', license: 'CC BY-SA 4.0' });

    // Release has credits_fetched_at stamped, so second run is a no-op
    const second = await creditsBackfillJob(ctx, { libraryId, limit: 25 }, { getProviders: () => fakeProviders });
    expect(second).toEqual({ processed: 0, creditsWritten: 0, skippedRetryable: 0 });

    // Re-upserting identical credits & labels is idempotent (still 3 credit rows, 1 release_label row)
    await upsertReleaseLabels(ctx, releaseId, [{ name: 'Parlophone', catalogNumber: '7243 8 55229 2 5', mbid: labelMbid, country: 'GB' }]);
    await upsertReleaseCredits(ctx, releaseId, [
      {
        entityType: 'release',
        artistMbid: existingArtistMbid,
        creditedName: 'Nigel Godrich',
        role: 'producer',
        roleGroup: 'producer',
        source: 'musicbrainz',
      },
    ]);
    const creditRows = await db.select().from(credits).where(eq(credits.entityId, releaseId));
    expect(creditRows).toHaveLength(3);
    const labelRows = await db.select().from(releaseLabels).where(eq(releaseLabels.releaseId, releaseId));
    expect(labelRows).toHaveLength(1);

    // Cleanup newly inserted artist
    await db.delete(artists).where(eq(artists.mbid, newPersonMbid));
  });
});
