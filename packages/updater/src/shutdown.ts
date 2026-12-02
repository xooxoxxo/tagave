/**
 * Graceful shutdown for the updater daemon (main.ts): stops the self-heal
 * timer, interrupts any running repair (matching cli.ts), stops service
 * watchers, closes the HTTP server while dropping idle keep-alive sockets, and
 * enforces a hard deadline so a stuck connection never blocks container exit.
 */
export interface ShutdownDeps {
  healer: { stop(): void };
  service: { interruptRepair(): Promise<void>; stop(): void };
  server: {
    close(cb: () => void): void;
    closeIdleConnections?: () => void;
    closeAllConnections?: () => void;
  };
  exit?: (code: number) => void;
  /** Forced-exit deadline after server.close() starts (default 5 s). */
  forceExitMs?: number;
}

export function createShutdownHandler(deps: ShutdownDeps): () => Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const forceExitMs = deps.forceExitMs ?? 5_000;
  let running: Promise<void> | null = null;

  return () => {
    if (running) return running;
    running = (async () => {
      deps.healer.stop();
      await deps.service.interruptRepair().catch(() => undefined);
      deps.service.stop();
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(forceTimer);
          exit(0);
          resolve();
        };
        const forceTimer = setTimeout(() => {
          deps.server.closeAllConnections?.();
          finish();
        }, forceExitMs);
        forceTimer.unref();
        deps.server.close(finish);
        deps.server.closeIdleConnections?.();
      });
    })();
    return running;
  };
}
