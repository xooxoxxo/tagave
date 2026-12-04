/**
 * Quiet Listener Home (GET /api/v1/libraries/:libraryId/home) integration tests:
 *   - Strict per-user isolation on jumpBackIn (player_listens, listens, player_plays)
 *     and fromTheVault unplayed checks (user A's listens never bleed into user B's).
 *   - newFromFollowed respects 120-day window, artist follow rules (include_primary,
 *     exclude_secondary), local ownership, and Lidarr request state.
 *   - recentlyAdded returns live non-ignored albums newest first (max 6).
 *   - fromTheVault surfaces "On this day" anniversaries (added & released) with quiet
 *     captions, padded with deterministic daily-seeded unplayed additions >30d old.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import postgres from 'postgres';
import type { AuthHandle } from '@tagave/auth';
import { syncInstalledModules } from '@tagave/db';
import { ledgerEntries } from '@tagave/core/facets';
import { registerApiRoutes } from '../../app.js';
import { initAuth } from '../../middleware/auth.js';
import { createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { createTestUser, type TestUser } from '../../testkit/users.js';
import { initDb } from '../../db.js';

const adminUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!adminUrl)('quiet listener home: GET /api/v1/libraries/:libraryId/home (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let sql: postgres.Sql;
  let app: FastifyInstance;
  let alice: TestUser;
  let bob: TestUser;
  let libraryId: string;

  const getHome = (u: TestUser, lib = libraryId) =>
    app.inject({ method: 'GET', url: `/api/v1/libraries/${lib}/home`, headers: { cookie: u.cookie } });

  beforeAll(async () => {
    admin = postgres(adminUrl!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(adminUrl!, admin);
    await migrateAll(db.url);
    await initDb(db.url);
    handle = testAuth(db.url);
    initAuth(handle);
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await syncInstalledModules(sql, ledgerEntries());
    alice = await createTestUser(handle, { role: 'owner' });
    bob = await createTestUser(handle, { role: 'listener' });
    const [lib] = await sql<Array<{ id: string }>>`
      insert into libraries (owner_user_id, name, settings)
      values (${alice.userId}, 'Music', '{}'::jsonb)
      returning id::text as id`;
    libraryId = lib!.id;
    app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    await registerApiRoutes(app, { backupService: { dir: '/nonexistent' } as never });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await handle?.close();
    await sql?.end({ timeout: 2 });
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
  });

  it('hasListening is false for a person with no plays, album listens or logged records', async () => {
    const carol = await createTestUser(handle, { role: 'listener' });
    const res = await getHome(carol);
    expect(res.statusCode).toBe(200);
    expect(res.json().hasListening).toBe(false);
  });

  it('returns 404 for unknown or malformed libraryId', async () => {
    expect((await getHome(alice, 'not-a-uuid')).statusCode).toBe(404);
    expect((await getHome(alice, randomUUID())).statusCode).toBe(404);
  });

  it('enforces strict per-user isolation on jumpBackIn and fromTheVault unplayed checks', async () => {
    const artistA = randomUUID();
    const rgPlayedByAlice = randomUUID();
    const rgManualByAlice = randomUUID();
    const rgPlayedByBob = randomUUID();
    const albumAlice1 = randomUUID();
    const albumAlice2 = randomUUID();
    const albumBob1 = randomUUID();
    const albumOldUnplayed = randomUUID();
    const albumIgnored = randomUUID();

    await sql`insert into artists (id, mbid, name) values (${artistA}, ${randomUUID()}, 'Brian Eno')`;
    await sql`insert into release_groups (id, mbid, title, first_release_date) values
      (${rgPlayedByAlice}, ${randomUUID()}, 'Music for Airports', '1978-03-01'),
      (${rgManualByAlice}, ${randomUUID()}, 'Discreet Music', '1975-12-01'),
      (${rgPlayedByBob}, ${randomUUID()}, 'Another Green World', '1975-09-01')`;
    await sql`insert into release_group_artists (release_group_id, artist_id, position) values
      (${rgPlayedByAlice}, ${artistA}, 0),
      (${rgManualByAlice}, ${artistA}, 0),
      (${rgPlayedByBob}, ${artistA}, 0)`;

    const fortyDaysAgo = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const fiftyDaysAgo = new Date(Date.now() - 50 * 86_400_000).toISOString();
    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, year_guess, state, release_group_id, created_at) values
      (${albumAlice1}, ${libraryId}, 'k-a1', 'Music for Airports', 'Brian Eno', 1978, 'matched', ${rgPlayedByAlice}, ${fiftyDaysAgo}),
      (${albumAlice2}, ${libraryId}, 'k-a2', 'Discreet Music', 'Brian Eno', 1975, 'matched', ${rgManualByAlice}, ${fiftyDaysAgo}),
      (${albumBob1}, ${libraryId}, 'k-b1', 'Another Green World', 'Brian Eno', 1975, 'matched', ${rgPlayedByBob}, ${fiftyDaysAgo}),
      (${albumOldUnplayed}, ${libraryId}, 'k-old', 'Before and After Science', 'Brian Eno', 1977, 'matched', null, ${fortyDaysAgo}),
      (${albumIgnored}, ${libraryId}, 'k-ign', 'Ignored Album', 'Brian Eno', 1999, 'ignored', null, now())`;

    // Alice played albumAlice1 (player_listens) and logged albumAlice2 (listens)
    await sql`insert into player_listens (user_id, library_id, local_album_id, release_group_id, started_at, ended_at, tracks_heard, tracks_total)
              values (${alice.userId}, ${libraryId}, ${albumAlice1}, ${rgPlayedByAlice}, now() - interval '2 hours', now() - interval '1 hour', 4, 4)`;
    await sql`insert into listens (user_id, library_id, release_group_id, listened_at, source)
              values (${alice.userId}, ${libraryId}, ${rgManualByAlice}, now() - interval '3 days', 'manual')`;

    // Bob only has a player_plays row for albumBob1
    await sql`insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, title, started_at, heard, scrobbles)
              values (${bob.userId}, ${libraryId}, ${`bob-${randomUUID()}`}, 'web', ${albumBob1}, 'St. Elmo’s Fire', now() - interval '30 minutes', true, false)`;

    const aliceRes = await getHome(alice);
    expect(aliceRes.statusCode).toBe(200);
    const aliceHome = aliceRes.json();
    expect(aliceHome.jumpBackIn.map((a: { id: string }) => a.id)).toEqual([albumAlice1, albumAlice2]);
    // Alice's vault must NOT include albumAlice1 or albumAlice2 as unplayed, and MUST include albumBob1 & albumOldUnplayed
    const aliceVaultIds = aliceHome.fromTheVault.map((a: { id: string }) => a.id);
    expect(aliceVaultIds).not.toContain(albumAlice1);
    expect(aliceVaultIds).not.toContain(albumAlice2);
    expect(aliceVaultIds).toContain(albumBob1);
    expect(aliceVaultIds).toContain(albumOldUnplayed);
    // Ignored albums never appear anywhere
    expect(aliceHome.recentlyAdded.map((a: { id: string }) => a.id)).not.toContain(albumIgnored);
    expect(aliceVaultIds).not.toContain(albumIgnored);

    // Bob sees ONLY albumBob1 in jumpBackIn, never Alice's listens!
    const bobRes = await getHome(bob);
    expect(bobRes.statusCode).toBe(200);
    const bobHome = bobRes.json();
    expect(bobHome.jumpBackIn.map((a: { id: string }) => a.id)).toEqual([albumBob1]);
    // both have listening history: Home links their ledgers
    expect(aliceHome.hasListening).toBe(true);
    expect(bobHome.hasListening).toBe(true);
    // Bob's vault includes albumAlice1 & albumAlice2 (unplayed by Bob!) and NOT albumBob1
    const bobVaultIds = bobHome.fromTheVault.map((a: { id: string }) => a.id);
    expect(bobVaultIds).toContain(albumAlice1);
    expect(bobVaultIds).toContain(albumAlice2);
    expect(bobVaultIds).not.toContain(albumBob1);
  });

  it('surfaces On this day anniversaries with quiet captions and deterministic order', async () => {
    const now = new Date();
    const twoYearsAgo = new Date(Date.UTC(now.getUTCFullYear() - 2, now.getUTCMonth(), now.getUTCDate(), 12, 0, 0));
    const releaseAnnivDate = `${now.getUTCFullYear() - 50}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;

    const rgAnniv = randomUUID();
    const albumAddedAnniv = randomUUID();
    const albumReleasedAnniv = randomUUID();
    await sql`insert into release_groups (id, mbid, title, first_release_date)
              values (${rgAnniv}, ${randomUUID()}, 'Anniversary Release', ${releaseAnnivDate})`;
    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, state, created_at)
              values (${albumAddedAnniv}, ${libraryId}, 'k-add-anniv', 'Added On This Day', 'Nick Drake', 'matched', ${twoYearsAgo.toISOString()})`;
    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, state, release_group_id, created_at)
              values (${albumReleasedAnniv}, ${libraryId}, 'k-rel-anniv', 'Anniversary Release', 'Van Morrison', 'matched', ${rgAnniv}, now())`;

    const first = (await getHome(alice)).json();
    const second = (await getHome(alice)).json();
    expect(first.fromTheVault.map((v: { id: string }) => v.id)).toEqual(second.fromTheVault.map((v: { id: string }) => v.id));

    const addedPick = first.fromTheVault.find((v: { id: string }) => v.id === albumAddedAnniv);
    expect(addedPick).toMatchObject({ reason: 'added_anniversary', caption: 'Added 2 years ago' });
    const releasedPick = first.fromTheVault.find((v: { id: string }) => v.id === albumReleasedAnniv);
    expect(releasedPick).toMatchObject({ reason: 'released_anniversary', caption: `Released ${now.getUTCFullYear() - 50}` });
  });

  it('returns newFromFollowed within 120 days matching artist follow rules, enriched with local ownership and Lidarr status', async () => {
    const artistFollowed = randomUUID();
    const artistUnfollowed = randomUUID();
    const rgRecentMissing = randomUUID();
    const rgRecentOwned = randomUUID();
    const rgExcludedLive = randomUUID();
    const rgTooOld = randomUUID();
    const rgUnfollowed = randomUUID();
    const localOwnedId = randomUUID();

    await sql`insert into artists (id, mbid, name) values
      (${artistFollowed}, ${randomUUID()}, 'Nils Frahm'),
      (${artistUnfollowed}, ${randomUUID()}, 'Other Artist')`;
    await sql`insert into followed_artists (library_id, artist_id, include_primary, exclude_secondary)
              values (${libraryId}, ${artistFollowed}, ${['Album']}, ${['Live', 'Compilation']})`;

    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    await sql`insert into release_groups (id, mbid, title, primary_type, secondary_types, first_release_date) values
      (${rgRecentMissing}, ${randomUUID()}, 'Clear Language', 'Album', ${[]}, ${daysAgo(10)}),
      (${rgRecentOwned}, ${randomUUID()}, 'Blue Hour', 'Album', ${[]}, ${daysAgo(20)}),
      (${rgExcludedLive}, ${randomUUID()}, 'Live at Funkhaus', 'Album', ${['Live']}, ${daysAgo(5)}),
      (${rgTooOld}, ${randomUUID()}, 'Old Album', 'Album', ${[]}, ${daysAgo(200)}),
      (${rgUnfollowed}, ${randomUUID()}, 'Not Followed Release', 'Album', ${[]}, ${daysAgo(3)})`;
    await sql`insert into release_group_artists (release_group_id, artist_id, position) values
      (${rgRecentMissing}, ${artistFollowed}, 0),
      (${rgRecentOwned}, ${artistFollowed}, 0),
      (${rgExcludedLive}, ${artistFollowed}, 0),
      (${rgTooOld}, ${artistFollowed}, 0),
      (${rgUnfollowed}, ${artistUnfollowed}, 0)`;

    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, state, release_group_id)
              values (${localOwnedId}, ${libraryId}, 'k-owned-new', 'Blue Hour', 'Nils Frahm', 'matched', ${rgRecentOwned})`;
    await sql`insert into lidarr_requests (library_id, release_group_id, state, progress)
              values (${libraryId}, ${rgRecentMissing}, 'downloading', 35)`;

    const home = (await getHome(alice)).json();
    expect(home.newFromFollowed.map((r: { releaseGroupId: string }) => r.releaseGroupId)).toEqual([rgRecentMissing, rgRecentOwned]);
    expect(home.newFromFollowed[0]).toMatchObject({
      releaseGroupId: rgRecentMissing,
      artistId: artistFollowed,
      artistName: 'Nils Frahm',
      localAlbumId: null,
      lidarrState: 'downloading',
      lidarrProgress: 35,
    });
    expect(home.newFromFollowed[1]).toMatchObject({
      releaseGroupId: rgRecentOwned,
      localAlbumId: localOwnedId,
      lidarrState: null,
    });
  });
});
