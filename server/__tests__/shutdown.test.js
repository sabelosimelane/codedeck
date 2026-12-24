import { describe, expect, it, vi } from 'vitest';
import { createShutdown } from '../shutdown.js';

/** A stand-in for the timer, fired by hand. */
function timers() {
  const state = { fire: null, cleared: false, ms: null };
  return {
    state,
    setTimer: (fn, ms) => { state.fire = fn; state.ms = ms; return 'timer'; },
    clearTimer: (id) => { if (id === 'timer') state.cleared = true; },
  };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('createShutdown', () => {
  it('keeps the process alive until work in progress is finished, then exits cleanly', async () => {
    let finish;
    const pending = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const exit = vi.fn();
    const log = vi.fn();
    const clock = timers();
    const shutdown = createShutdown({ pending, timeoutMs: 60000, exit, log, ...clock });
    shutdown('SIGTERM');
    await settle();
    expect(pending).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    expect(clock.state.ms).toBe(60000);
    finish();
    await settle();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(clock.state.cleared).toBe(true);
    expect(log).toHaveBeenCalledWith('[shutdown] SIGTERM: finishing work in progress before exiting');
  });

  it('exits with a failure, and says so, when the work is still going at the limit', async () => {
    const exit = vi.fn();
    const log = vi.fn();
    const clock = timers();
    const shutdown = createShutdown({ pending: () => new Promise(() => {}), timeoutMs: 5000, exit, log, ...clock });
    shutdown('SIGTERM');
    await settle();
    clock.state.fire();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith('[shutdown] work in progress did not finish within 5000 ms; exiting with it unfinished');
  });

  it('exits with a failure when waiting for the work throws', async () => {
    const exit = vi.fn();
    const log = vi.fn();
    const shutdown = createShutdown({ pending: async () => { throw new Error('queue broke'); }, timeoutMs: 5000, exit, log, ...timers() });
    shutdown('SIGINT');
    await settle();
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith('[shutdown] could not wait for work in progress: queue broke');
  });

  it('acts on the first signal only', async () => {
    let finish;
    const pending = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const exit = vi.fn();
    const shutdown = createShutdown({ pending, timeoutMs: 5000, exit, log: vi.fn(), ...timers() });
    shutdown('SIGTERM');
    shutdown('SIGTERM');
    shutdown('SIGINT');
    await settle();
    finish();
    await settle();
    expect(pending).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  describe('work that is stopped, not finished', () => {
    /** Both kinds of work, with their ends outside. */
    function both() {
      const order = [];
      const ends = {};
      const open = name => () => { order.push(name); return new Promise((resolve, reject) => { ends[name] = { resolve, reject }; }); };
      const exit = vi.fn(code => order.push(`exit ${code}`));
      const log = vi.fn(message => order.push(message.split(':')[0]));
      const clock = timers();
      const shutdown = createShutdown({ pending: open('pending'), stopWork: open('stop'), timeoutMs: 5000, exit, log, ...clock });
      return { order, ends, exit, log, clock, shutdown };
    }

    it('is stopped in the same step as the signal, before anything is waited for', async () => {
      const state = both();
      state.shutdown('SIGTERM');
      expect(state.order).toEqual(['[shutdown] SIGTERM', 'stop']);
      await settle();
      expect(state.order).toEqual(['[shutdown] SIGTERM', 'stop', 'pending']);
    });

    it.each([['pending', 'stop'], ['stop', 'pending']])('exits only when both are over, %s first', async (first, second) => {
      const { ends, exit, shutdown } = both();
      shutdown('SIGTERM');
      await settle();
      ends[first].resolve();
      await settle();
      expect(exit).not.toHaveBeenCalled();
      ends[second].resolve();
      await settle();
      expect(exit.mock.calls).toEqual([[0]]);
    });

    it('is stopped once, however many signals come', async () => {
      const { order, shutdown } = both();
      shutdown('SIGINT');
      shutdown('SIGTERM');
      await settle();
      expect(order.filter(name => name === 'stop')).toHaveLength(1);
    });

    it('does not cut the other work short when stopping it fails', async () => {
      const { ends, exit, log, shutdown } = both();
      shutdown('SIGTERM');
      await settle();
      ends.stop.reject(new Error('driver broke'));
      await settle();
      expect(exit).not.toHaveBeenCalled();
      ends.pending.resolve();
      await settle();
      expect(exit.mock.calls).toEqual([[1]]);
      expect(log).toHaveBeenCalledWith('[shutdown] could not wait for work in progress: driver broke');
    });

    it('waits for the other work even when stopping throws at once', async () => {
      let finish;
      const exit = vi.fn();
      const pending = vi.fn(() => new Promise(resolve => { finish = resolve; }));
      const shutdown = createShutdown({ pending, stopWork: () => { throw new Error('at once'); }, timeoutMs: 5000, exit, log: vi.fn(), ...timers() });
      shutdown('SIGTERM');
      await settle();
      expect(exit).not.toHaveBeenCalled();
      finish();
      await settle();
      expect(exit.mock.calls).toEqual([[1]]);
    });

    it('is held to the same limit', async () => {
      const { ends, exit, clock, shutdown } = both();
      shutdown('SIGTERM');
      await settle();
      ends.pending.resolve();
      await settle();
      clock.state.fire();
      expect(exit.mock.calls).toEqual([[1]]);
    });
  });

  it.each([
    ['pending', { pending: 'x' }],
    ['stopWork', { stopWork: 'x' }],
    ['timeoutMs', { timeoutMs: 0 }],
    ['timeoutMs', { timeoutMs: 1.5 }],
    ['exit', { exit: null }],
    ['log', { log: undefined }],
    ['setTimer', { setTimer: 1 }],
    ['clearTimer', { clearTimer: 1 }],
  ])('refuses a bad %s', (name, bad) => {
    const good = { pending: async () => {}, timeoutMs: 1000, exit: () => {}, log: () => {}, setTimer: () => 1, clearTimer: () => {} };
    expect(() => createShutdown({ ...good, ...bad })).toThrow(new RegExp(name));
  });

  it('refuses a signal it was not given by name', () => {
    const shutdown = createShutdown({ pending: async () => {}, timeoutMs: 1000, exit: () => {}, log: () => {}, ...timers() });
    expect(() => shutdown()).toThrow(/signal/);
    expect(() => shutdown('')).toThrow(/signal/);
  });
});
