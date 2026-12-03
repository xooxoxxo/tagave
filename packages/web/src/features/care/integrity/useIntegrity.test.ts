import { describe, expect, it } from 'vitest';
import { TAG_PLAN_NAME_MAX, type AlbumIntegrityResponse } from '@tagave/shared';
import { pollDecision, replayGainPlanBody } from './useIntegrity';

const data = (measuring: boolean) => ({ albumId: 'a', tracks: [], ripLogs: [], measuring } as unknown as AlbumIntegrityResponse);

describe('pollDecision', () => {
  const w = { since: 1_000, until: 100_000 };
  it('keeps polling while either job is queued or running, however many files have landed', () => {
    expect(pollDecision(w, { data: data(true), dataUpdatedAt: 5_000 }, 5_000)).toBe('poll');
  });
  it('ignores a response fetched before the request', () => {
    expect(pollDecision(w, { data: data(false), dataUpdatedAt: 500 }, 2_000)).toBe('poll');
  });
  it('is done once a later response says nothing is pending', () => {
    expect(pollDecision(w, { data: data(false), dataUpdatedAt: 5_000 }, 5_000)).toBe('done');
  });
  it('gives up after its window, and polls an album found measuring without a request', () => {
    expect(pollDecision(w, { data: data(true), dataUpdatedAt: 5_000 }, 200_000)).toBe('stop');
    expect(pollDecision(undefined, { data: data(true), dataUpdatedAt: 5_000 }, 5_000)).toBe('poll');
    expect(pollDecision(undefined, { data: data(false), dataUpdatedAt: 5_000 }, 5_000)).toBe('stop');
  });
});

describe('replayGainPlanBody', () => {
  it('keeps the generated name within the plan name limit', () => {
    expect(replayGainPlanBody('a', 'x'.repeat(TAG_PLAN_NAME_MAX)).name).toHaveLength(TAG_PLAN_NAME_MAX);
    expect(replayGainPlanBody('a', 'Moon Safari').name).toBe('ReplayGain 2.0 · Moon Safari');
  });
});
