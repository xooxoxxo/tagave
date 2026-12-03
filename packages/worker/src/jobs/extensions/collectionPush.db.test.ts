/**
 * collection.push / collection.remove against a real database with Discogs
 * mocked at the providers boundary: a push adds one Discogs instance and
 * never a second, an Undo that lands while Discogs is answering takes the new
 * instance back off, and a failed removal is marked so Retry removes again.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { collectionItems, collectionSources, libraries, users, makeDb } from '@tagave/db';
import pino from 'pino';
import type { WorkerContext } from '../../lib/context.js';
import { collectionPushJob, collectionRemoveJob, collectionSyncJob } from './collectionSync.js';

const discogs = vi.hoisted(() => ({
  getIdentity: vi.fn(async () => ({ username: 'owner' })),
  getCollectionFields: vi.fn(async () => []),
  addToCollection: vi.fn(async (): Promise<{ instanceId: number }> => ({ instanceId: 2189264288 })),
  removeFromCollection: vi.fn(async () => undefined),
  getRelease: vi.fn(async () => { throw new Error('not needed here'); }),
  setCollectionField: vi.fn(),
  setCollectionRating: vi.fn(),
  listCollectionFolders: vi.fn(async () => [{ id: 1, name: 'Uncategorized', count: 1 }]),
  listCollectionPage: vi.fn(),
}));

vi.mock('../../lib/providers.js', () => ({
  libraryProviderSettings: vi.fn(async () => ({ contactString: 'test@example.com', discogsToken: 'mock' })),
  getProviders: vi.fn(() => ({ discogs })),
  discogsCall: vi.fn((_ctx: unknown, _p: unknown, fn: () => Promise<unknown>) => fn()),
  mbCall: vi.fn((_ctx: unknown, fn: () => Promise<unknown>) => fn()),
}));

describe.skipIf(!process.env.TEST_DATABASE_URL)('collection push and remove (db)', () => {
  let ctx: WorkerContext;
  let db: any;
  let client: any;
  const userId = randomUUID();
  const libraryId = randomUUID();
  let sourceId: string;

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL not set — these suites delete rows and must never run against DATABASE_URL');
    const made = await makeDb(databaseUrl);
    db = made.db;
    client = made.client;
    ctx = { db: made.db, sql: made.client, boss: null as any, logger: pino({ level: 'silent' }) };
    await db.insert(users).values({ id: userId, email: `push-${userId}@test.com`, passwordHash: 'x' });
    // a sealed token is all collection.sync checks before asking the (mocked) providers
    await db.insert(libraries).values({ id: libraryId, name: 'Push test', ownerUserId: userId, settings: { discogsToken: 'sealed' } });
    const [src] = await db.insert(collectionSources).values({ libraryId, provider: 'discogs', fields: [] }).returning();
    sourceId = src.id;
  });

  afterAll(async () => {
    if (db) {
      await db.delete(libraries).where(eq(libraries.id, libraryId));
      await db.delete(users).where(eq(users.id, userId));
    }
    await client?.end();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await db.delete(collectionItems).where(eq(collectionItems.libraryId, libraryId));
    await db.delete(collectionSources).where(and(eq(collectionSources.libraryId, libraryId), eq(collectionSources.provider, 'tagave')));
  });

  const seed = async (extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await db.insert(collectionItems).values({
      id, libraryId, collectionSourceId: sourceId, discogsReleaseId: 3717454, folderId: 1, mappingState: 'manual', pushState: 'pending', ...extra,
    });
    return id;
  };
  const row = async (id: string) => (await db.select().from(collectionItems).where(eq(collectionItems.id, id)))[0];

  it('adds the record to Discogs once and keeps the instance id', async () => {
    const id = await seed();
    await collectionPushJob(ctx, { libraryId, itemId: id });
    expect(discogs.addToCollection).toHaveBeenCalledTimes(1);
    expect(await row(id)).toMatchObject({ providerItemId: '2189264288', pushState: 'synced' });
  });

  it('never adds a second Discogs instance for an item that already has one', async () => {
    const id = await seed({ providerItemId: '2189264288', pushState: 'failed', pushError: 'Failed to set notes' });
    await collectionPushJob(ctx, { libraryId, itemId: id });
    expect(discogs.addToCollection).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ providerItemId: '2189264288', pushState: 'synced', pushError: null });
  });

  it('takes the instance back off Discogs when the owner undid the add mid-push', async () => {
    const id = await seed();
    discogs.addToCollection.mockImplementationOnce(async () => {
      await db.delete(collectionItems).where(eq(collectionItems.id, id));
      return { instanceId: 555 };
    });
    await collectionPushJob(ctx, { libraryId, itemId: id });
    expect(discogs.removeFromCollection).toHaveBeenCalledWith('owner', 1, 3717454, 555, expect.anything());
  });

  it('removes an instance from Discogs and marks the item removed', async () => {
    const id = await seed({ providerItemId: '2189264320', pushState: 'removing' });
    await collectionRemoveJob(ctx, { libraryId, itemId: id });
    expect(discogs.removeFromCollection).toHaveBeenCalledWith('owner', 1, 3717454, 2189264320, expect.anything());
    const r = await row(id);
    expect(r.removedAt).not.toBeNull();
    expect(r.pushState).toBe('synced');
  });

  it('marks a failed removal so Retry removes again instead of adding', async () => {
    const id = await seed({ providerItemId: '2189264320', pushState: 'removing' });
    discogs.removeFromCollection.mockRejectedValueOnce(Object.assign(new Error('Discogs 500'), { status: 500 }));
    await collectionRemoveJob(ctx, { libraryId, itemId: id });
    const r = await row(id);
    expect(r.pushState).toBe('failed');
    expect(r.pushError).toMatch(/^Removing from Discogs failed: Discogs 500/);
    expect(r.removedAt).toBeNull();
  });

  describe('Record Store Mode edits (Codex review)', () => {
    const fields = [{ id: 1, name: 'Media Condition', type: 'dropdown', options: ['Mint (M)', 'Good (G)'] }, { id: 3, name: 'Notes', type: 'textarea' }];

    it('never sends a copy kept in tagave alone to Discogs, whatever queued it (P1)', async () => {
      const [local] = await db.insert(collectionSources).values({ libraryId, provider: 'tagave', status: 'local' }).returning();
      const id = await seed({ collectionSourceId: local.id, pushState: 'failed' });
      await collectionPushJob(ctx, { libraryId, itemId: id });
      expect(discogs.addToCollection).not.toHaveBeenCalled();
      expect(discogs.getIdentity).not.toHaveBeenCalled();
      expect(await row(id)).toMatchObject({ providerItemId: null, pushState: 'failed' });
    });

    const sentFields = () => (discogs.setCollectionField.mock.calls as unknown as unknown[][]).map((c) => [c[4], c[5]]);
    const page = (notes: Array<{ fieldId: number; value: string }>, instanceId = 88) => ({
      pages: 1,
      items: [{
        instanceId, releaseId: 3717454, folderId: 1, rating: 0, dateAdded: '2019-05-01T00:00:00Z',
        title: 'T', artists: ['A'], labels: [], formats: [], genres: [], styles: [], notes,
      }],
    });

    it('an edit sends only the fields the owner changed, a cleared one as empty, and keeps the date added (round 2 P1)', async () => {
      discogs.getCollectionFields.mockResolvedValueOnce(fields as never);
      const added = new Date('2019-05-01T00:00:00Z');
      const id = await seed({ providerItemId: '77', pushState: 'pending', notes: null, mediaCondition: 'Good (G)', rating: 4, dateAdded: added, pendingFields: ['notes'] });
      await collectionPushJob(ctx, { libraryId, itemId: id });
      expect(discogs.addToCollection).not.toHaveBeenCalled();
      expect(discogs.setCollectionRating).not.toHaveBeenCalled();
      // the grade is not sent: someone may have changed it on Discogs
      expect(sentFields()).toEqual([[3, '']]);
      const r = await row(id);
      expect(r).toMatchObject({ pushState: 'synced', pendingFields: [] });
      expect(r.dateAdded.toISOString()).toBe(added.toISOString());
    });

    it('an edit saved while the copy is still being added waits, then edits that one instance (round 2 P1)', async () => {
      discogs.getCollectionFields.mockResolvedValue(fields as never);
      const id = await seed({ notes: 'first' });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      discogs.addToCollection.mockImplementationOnce(async () => { await gate; return { instanceId: 901 }; });
      const adding = collectionPushJob(ctx, { libraryId, itemId: id });
      await new Promise((r) => setTimeout(r, 200));
      // the owner's PATCH meanwhile: a new value and its name in pending_fields, then a second job
      await db.update(collectionItems).set({ notes: 'second', pendingFields: ['notes'], pushState: 'pending' }).where(eq(collectionItems.id, id));
      const editing = collectionPushJob(ctx, { libraryId, itemId: id });
      await new Promise((r) => setTimeout(r, 200));
      release();
      await Promise.all([adding, editing]);
      expect(discogs.addToCollection).toHaveBeenCalledTimes(1);
      // the add sent what it read; the waiting edit sent the newer note to the same instance
      expect((discogs.setCollectionField.mock.calls as unknown as unknown[][]).map((c) => [c[3], c[5]])).toEqual([[901, 'first'], [901, 'second']]);
      expect(await row(id)).toMatchObject({ providerItemId: '901', pushState: 'synced', pendingFields: [] });
      discogs.getCollectionFields.mockResolvedValue([]);
    });

    it('keeps a cleared field pending when Discogs refuses it, so Retry clears it (round 2 P2)', async () => {
      discogs.getCollectionFields.mockResolvedValue(fields as never);
      const id = await seed({ providerItemId: '78', pushState: 'pending', notes: null, pendingFields: ['notes'] });
      discogs.setCollectionField.mockRejectedValueOnce(new Error('Discogs 500'));
      await collectionPushJob(ctx, { libraryId, itemId: id });
      expect(await row(id)).toMatchObject({ pushState: 'failed', pendingFields: ['notes'] });
      // Retry queues the job with no field names: pending_fields still says what to send
      await collectionPushJob(ctx, { libraryId, itemId: id });
      expect(sentFields()).toEqual([[3, ''], [3, '']]);
      expect(await row(id)).toMatchObject({ pushState: 'synced', pendingFields: [] });
      discogs.getCollectionFields.mockResolvedValue([]);
    });

    it('a pull keeps the fields waiting for their push and takes the rest from Discogs (P1, round 2 P2)', async () => {
      discogs.getCollectionFields.mockResolvedValue(fields as never);
      const id = await seed({ providerItemId: '88', pushState: 'pending', notes: 'signed sleeve', mediaCondition: 'Mint (M)', pendingFields: ['notes'] });
      discogs.listCollectionPage.mockResolvedValueOnce(page([{ fieldId: 1, value: 'Good (G)' }, { fieldId: 3, value: 'old note' }]) as never);
      await collectionSyncJob(ctx, { libraryId });
      // notes waits for its push; the grade nobody edited here follows Discogs
      expect(await row(id)).toMatchObject({ notes: 'signed sleeve', mediaCondition: 'Good (G)', pushState: 'pending', removedAt: null });
      await collectionPushJob(ctx, { libraryId, itemId: id });
      expect(sentFields()).toEqual([[3, 'signed sleeve']]);
      discogs.getCollectionFields.mockResolvedValue([]);
    });
  });
});
