import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { initAuth } from '../middleware/auth.js';
import { sessionWatch } from './streamSession.js';

describe('an event stream checks its session', () => {
  const settled = () => new Promise((r) => setTimeout(r, 0));
  const watch = () => {
    const answers: Array<{ resolve: (rows: unknown[]) => void; reject: (err: Error) => void }> = [];
    initAuth({ sql: () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }) } as never);
    const end = vi.fn();
    const check = sessionWatch({ sessionId: 's1', log: { warn: vi.fn() } } as unknown as FastifyRequest, end);
    return { answers, end, check };
  };

  it('an answer in time keeps it open; a session gone ends it', async () => {
    const { answers, end, check } = watch();
    for (let i = 0; i < 3; i++) {
      check();
      answers[i]!.resolve([{}]);
      await settled();
    }
    expect(end).not.toHaveBeenCalled();
    check();
    answers[3]!.resolve([]);
    await settled();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('a check that fails ends it', async () => {
    const { answers, end, check } = watch();
    check();
    answers[0]!.reject(new Error('pool'));
    await settled();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('a check still unanswered at the next ping ends it, with no second query', async () => {
    const { answers, end, check } = watch();
    check();
    await settled();
    expect(end).not.toHaveBeenCalled();
    check();
    expect(end).toHaveBeenCalledTimes(1);
    expect(answers).toHaveLength(1);
  });
});
