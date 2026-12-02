/**
 * Verify all long-running write/sync queues are registered in LONG_JOB_QUEUES (B-13).
 */
import { describe, it, expect } from 'vitest';
import { LONG_JOB_QUEUES } from './queueSetup.js';

describe('LONG_JOB_QUEUES coverage (B-13)', () => {
  const requiredLongQueues = [
    'tags.apply',
    'tags.revert',
    'files.upgrade',
    'files.embedCover',
    'files.trash',
    'collection.sync',
    'fingerprint.album',
  ] as const;

  const nonIdempotentFileMutationQueues = [
    'tags.apply',
    'tags.revert',
    'files.upgrade',
    'files.embedCover',
    'files.trash',
  ] as const;

  it('gives all long-running write/sync queues an expiry >= 2 hours', () => {
    for (const q of requiredLongQueues) {
      const cfg = LONG_JOB_QUEUES[q];
      expect(cfg, `${q} missing from LONG_JOB_QUEUES`).toBeDefined();
      expect(cfg!.expireInSeconds).toBeGreaterThanOrEqual(2 * 3600);
      expect(cfg!.expireInSeconds).toBeLessThan(24 * 3600); // pg-boss asserts < 24 h
    }
  });

  it('sets retryLimit: 0 on user-initiated file mutation queues', () => {
    for (const q of nonIdempotentFileMutationQueues) {
      expect(LONG_JOB_QUEUES[q]?.retryLimit).toBe(0);
    }
  });
});
