/**
 * cache.purge against the test database: rows a week past expiry go, fresh
 * and never-expiring rows stay, and MusicBrainz release payloads of releases
 * still in the catalogue stay (tracks.link reads them ignoring expiry).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { makeDb } from '@tagave/db';
import pino from 'pino';
import { cachePurgeJob, pruneLogTables } from './cachePurge.js';
import type { WorkerContext } from '../../lib/context.js';

describe.skipIf(!process.env.TEST_DATABASE_URL)('cache.purge (db)', () => {
  let ctx: WorkerContext;
  let client: any;
  const tag = randomUUID().slice(0, 8);
  const keptMbid = randomUUID();
  const goneMbid = randomUUID();
  const rgId = randomUUID();
  const releaseId = randomUUID();

  const row = (provider: string, key: string, expires: string | null) =>
    client`insert into provider_cache (provider, cache_key, payload, expires_at)
           values (${provider}, ${key}, '{}'::jsonb, ${expires === null ? null : client`now() + ${expires}::interval`})`;

  beforeAll(async () => {
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    client = made.client;
    ctx = { db: made.db, sql: made.client, boss: {} as any, logger: pino({ level: 'silent' }) };
    await client`insert into release_groups (id, mbid, title) values (${rgId}, ${randomUUID()}, 'purge test')`;
    await client`insert into releases (id, release_group_id, mbid, title) values (${releaseId}, ${rgId}, ${keptMbid}, 'purge test')`;
    await row('discogs', `t-${tag}:old`, '-30 days');
    await row('discogs', `t-${tag}:recent`, '-2 days');
    await row('discogs', `t-${tag}:fresh`, '10 days');
    await row('discogs', `t-${tag}:forever`, null);
    await row('musicbrainz', `v2:release:${keptMbid}`, '-60 days');
    await row('musicbrainz', `v2:release:${goneMbid}`, '-60 days');
  });

  afterAll(async () => {
    await client`delete from provider_cache where cache_key like ${`t-${tag}:%`} or cache_key in (${`v2:release:${keptMbid}`}, ${`v2:release:${goneMbid}`})`;
    await client`delete from releases where id = ${releaseId}`;
    await client`delete from release_groups where id = ${rgId}`;
    await client.end({ timeout: 5 });
  });

  it('deletes only rows a week past expiry, keeping catalogue MB releases', async () => {
    const result = await cachePurgeJob(ctx, { batchSize: 1 });
    expect(result.deleted).toBeGreaterThanOrEqual(2);
    const left = (await client`
      select cache_key from provider_cache
       where cache_key like ${`t-${tag}:%`} or cache_key in (${`v2:release:${keptMbid}`}, ${`v2:release:${goneMbid}`})
       order by cache_key`).map((r: { cache_key: string }) => r.cache_key);
    expect(left).toEqual([`t-${tag}:forever`, `t-${tag}:fresh`, `t-${tag}:recent`, `v2:release:${keptMbid}`].sort());
  });

  it('prunes old rows from job_runs, audit_log, player_events, and scans while keeping active/recent/latest rows (O-18)', async () => {
    const userId = randomUUID();
    const libId = randomUUID();
    const rootId = randomUUID();
    const queueId = randomUUID();
    await client`insert into users (id, email, password_hash) values (${userId}, ${`prune-${userId}@test.local`}, 'x')`;
    await client`insert into libraries (id, owner_user_id, name) values (${libId}, ${userId}, 'prune test')`;
    await client`insert into scan_roots (id, library_id, path, display_name) values (${rootId}, ${libId}, ${`/tmp/prune-${rootId}`}, 'Prune')`;

    const oldJob = randomUUID();
    const runningJob = randomUUID();
    const freshJob = randomUUID();
    const oldAudit = randomUUID();
    const freshAudit = randomUUID();
    const oldProcessedEvent = randomUUID();
    const oldUnprocessedEvent = randomUUID();
    const oldScan = randomUUID();
    const latestOldScan = randomUUID();
    const runningScan = randomUUID();

    try {
      await client`insert into job_runs (id, library_id, type, state, created_at) values
        (${oldJob}, ${libId}, 'scan.root', 'completed', now() - interval '60 days'),
        (${runningJob}, ${libId}, 'scan.root', 'running', now() - interval '60 days'),
        (${freshJob}, ${libId}, 'scan.root', 'completed', now() - interval '5 days')`;
      await client`insert into audit_log (id, library_id, action, at) values
        (${oldAudit}, ${libId}, 'test.old', now() - interval '250 days'),
        (${freshAudit}, ${libId}, 'test.fresh', now() - interval '10 days')`;
      await client`insert into player_events (id, user_id, library_id, queue_id, kind, played_ms, position_ms, occurred_at, processed_at) values
        (${oldProcessedEvent}, ${userId}, ${libId}, ${queueId}, 'completed', 1000, 1000, now() - interval '120 days', now() - interval '120 days'),
        (${oldUnprocessedEvent}, ${userId}, ${libId}, ${queueId}, 'completed', 1000, 1000, now() - interval '120 days', null)`;
      await client`insert into scans (id, scan_root_id, started_at, finished_at, status) values
        (${oldScan}, ${rootId}, now() - interval '150 days', now() - interval '150 days', 'completed'),
        (${latestOldScan}, ${rootId}, now() - interval '120 days', now() - interval '120 days', 'completed'),
        (${runningScan}, ${rootId}, now() - interval '140 days', null, 'running')`;

      const pruned = await pruneLogTables(ctx, { batchSize: 10 });
      expect(pruned.jobRuns).toBeGreaterThanOrEqual(1);
      expect(pruned.auditLog).toBeGreaterThanOrEqual(1);
      expect(pruned.playerEvents).toBeGreaterThanOrEqual(1);
      expect(pruned.scans).toBeGreaterThanOrEqual(1);

      const keptJobs = (await client`select id::text as id from job_runs where library_id = ${libId}`).map((r: any) => r.id);
      expect(keptJobs).not.toContain(oldJob);
      expect(keptJobs).toContain(runningJob);
      expect(keptJobs).toContain(freshJob);

      const keptAudit = (await client`select id::text as id from audit_log where library_id = ${libId}`).map((r: any) => r.id);
      expect(keptAudit).not.toContain(oldAudit);
      expect(keptAudit).toContain(freshAudit);

      const keptEvents = (await client`select id::text as id from player_events where library_id = ${libId}`).map((r: any) => r.id);
      expect(keptEvents).not.toContain(oldProcessedEvent);
      expect(keptEvents).toContain(oldUnprocessedEvent);

      const keptScans = (await client`select id::text as id from scans where scan_root_id = ${rootId}`).map((r: any) => r.id);
      expect(keptScans).not.toContain(oldScan);
      expect(keptScans).toContain(latestOldScan); // latest scan per root preserved
      expect(keptScans).toContain(runningScan);   // running scan preserved
    } finally {
      await client`delete from player_events where library_id = ${libId}`;
      await client`delete from audit_log where library_id = ${libId}`;
      await client`delete from job_runs where library_id = ${libId}`;
      await client`delete from scans where scan_root_id = ${rootId}`;
      await client`delete from scan_roots where id = ${rootId}`;
      await client`delete from libraries where id = ${libId}`;
      await client`delete from users where id = ${userId}`;
    }
  });
});
