import { describe, expect, it, vi } from 'vitest';
import { createShutdownHandler } from './shutdown.js';

describe('createShutdownHandler', () => {
  it('stops healer, interrupts repair, stops service, drops idle keep-alive sockets, and exits 0', async () => {
    const order: string[] = [];
    let closeCb: (() => void) | null = null;
    const stop = createShutdownHandler({
      healer: { stop: () => { order.push('healer.stop'); } },
      service: {
        interruptRepair: async () => { order.push('service.interruptRepair'); },
        stop: () => { order.push('service.stop'); },
      },
      server: {
        close: (cb) => { order.push('server.close'); closeCb = cb; },
        closeIdleConnections: () => { order.push('server.closeIdleConnections'); closeCb?.(); },
        closeAllConnections: () => { order.push('server.closeAllConnections'); },
      },
      exit: (code) => { order.push(`exit(${code})`); },
    });

    await stop();
    // Second signal is a no-op
    await stop();

    expect(order).toEqual([
      'healer.stop',
      'service.interruptRepair',
      'service.stop',
      'server.close',
      'server.closeIdleConnections',
      'exit(0)',
    ]);
  });

  it('forces exit after deadline if an active connection prevents server.close from firing', async () => {
    const closeAllConnections = vi.fn();
    const exit = vi.fn();
    const stop = createShutdownHandler({
      healer: { stop: vi.fn() },
      service: {
        interruptRepair: vi.fn(async () => { throw new Error('report failed'); }),
        stop: vi.fn(),
      },
      server: {
        close: vi.fn(), // never invokes callback
        closeIdleConnections: vi.fn(),
        closeAllConnections,
      },
      exit,
      forceExitMs: 40,
    });

    await stop();
    expect(closeAllConnections).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });
});
