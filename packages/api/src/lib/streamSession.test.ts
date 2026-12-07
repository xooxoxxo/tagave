import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { initAuth } from '../middleware/auth.js';
import { sessionWatch } from './streamSession.js';

describe('an event stream checks its session', () => {
  it('one check at a time: the next ping asks only once the last answer is in', async () => {
    const answers: Array<{ resolve: (rows: unknown[]) => void; reject: (err: Error) => void }> = [];
    initAuth({ sql: () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }) } as never);
    const end = vi.fn();
    const check = sessionWatch({ sessionId: 's1', log: { warn: vi.fn() } } as unknown as FastifyRequest, end);
    const settled = () => new Promise((r) => setTimeout(r, 0));
    check(); check(); check();
    expect(answers).toHaveLength(1);
    answers[0]!.resolve([{}]);
    await settled();
    check(); check();
    expect(answers).toHaveLength(2);
    // a failed check frees the next one too
    answers[1]!.reject(new Error('pool'));
    await settled();
    expect(end).not.toHaveBeenCalled();
    check();
    answers[2]!.resolve([]);
    await settled();
    expect(end).toHaveBeenCalledTimes(1);
  });
});
