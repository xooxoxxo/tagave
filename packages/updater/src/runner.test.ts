import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { dockerRunner } from './runner.js';

describe('dockerRunner timeout escalation', () => {
  it('escalates SIGTERM to SIGKILL when a child ignores SIGTERM', async () => {
    const run = dockerRunner(tmpdir(), {
      binary: process.execPath,
      killGraceMs: 80,
      closeGraceMs: 80,
    });
    const started = Date.now();
    // Trap SIGTERM and stay alive until SIGKILL lands.
    const res = await run(
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { timeoutMs: 80 },
    );
    const elapsed = Date.now() - started;
    expect(res.code).toBe(124);
    expect(res.stderr).toContain('timed out');
    expect(elapsed).toBeLessThan(3000);
  });

  it('resolves with code 124 even if a grandchild keeps stdout open after SIGKILL', async () => {
    const run = dockerRunner(tmpdir(), {
      binary: process.execPath,
      killGraceMs: 60,
      closeGraceMs: 80,
    });
    const started = Date.now();
    // Spawn a short-lived detached grandchild inheriting stdout so close would wait if stdio wasn't destroyed.
    const script = [
      'const { spawn } = require("node:child_process");',
      'process.on("SIGTERM", () => {});',
      'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: ["ignore", 1, 2], detached: true });',
      'g.unref();',
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const res = await run(['-e', script], { timeoutMs: 60 });
    const elapsed = Date.now() - started;
    expect(res.code).toBe(124);
    expect(res.stderr).toContain('timed out');
    expect(elapsed).toBeLessThan(1500);
  });
});
