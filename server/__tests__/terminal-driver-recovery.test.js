import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectDeletionService } from '../project-deletion-service.js';
import { createTerminalSessionDeleter } from '../routes/terminal-delete.js';
import { DEPLOY_QUESTION, askOwner, benchClock, benchTerminals, deferred, done, driverBench, prompt, settle } from './helpers/driver-bench.js';

const QUESTION = 'Which log line shows it?';
const UNCONFIRMED = 'Input could not be confirmed. Inspect the terminal before continuing.';
const UNVERIFIED = 'The driver could not verify terminal or stored state.';
const LITERAL = ['literal', 'demo-1', QUESTION];
const ENTER = ['enter', 'demo-1'];
const LEFT = [[1, 'prompt', QUESTION, 'unconfirmed']];
/** Still on, with the prompt nobody could confirm and the question about it. */
const IN_DOUBT = ['driving', null, [...LEFT, [2, 'ask_owner', null, 'applied']]];
const questionOf = (bench, id) => bench.store.get(id).question?.message ?? null;

let dir;
let file;
let open;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'cd-driver-recovery-'));
  file = path.join(dir, 'deck.db');
  open = [];
});
afterEach(async () => {
  for (const bench of open) { await bench.engine.close(); if (bench.db.open) bench.db.close(); }
  rmSync(dir, { recursive: true, force: true });
});
/** A backend process on the temporary database. `last` is the one before it: same terminals, same clock. */
function newProcess(last = null) {
  const bench = driverBench({ db: new Database(file), terminals: last?.terminals ?? benchTerminals(), clock: last?.clock ?? benchClock() });
  open.push(bench);
  return bench;
}
const forever = () => new Promise(() => {});
/** The process dies here: its database is closed and nothing it still does can be stored. */
function kill(bench) {
  bench.terminals.hooks.before = async () => {};
  bench.terminals.hooks.after = async () => {};
  bench.clock.clear();
  bench.db.close();
}
async function deciding(bench) {
  const driver = bench.drive('demo-1');
  await bench.advance(5_000);
  expect(bench.calls).toHaveLength(1);
  return driver;
}

describe('3.7 a process that dies in the middle of a turn', () => {
  // Where it dies: what is set up before the answer, how far the clock goes, and what had been typed.
  const BOUNDARIES = {
    'right after the prompt was stored': [bench => { bench.terminals.hooks.before = async () => { if (bench.store.get(bench.driverId).pending) await forever(); }; }, 0, []],
    'before the line reached tmux': [bench => { bench.terminals.hooks.before = async name => { if (name === 'literal') await forever(); }; }, 0, []],
    'before tmux answered for the line': [bench => { bench.terminals.hooks.after = async name => { if (name === 'literal') await forever(); }; }, 0, [LITERAL]],
    'before the first draft check': [() => {}, 50, [LITERAL]],
    'between the two draft checks': [() => {}, 150, [LITERAL]],
    'before Enter reached tmux': [bench => { bench.terminals.hooks.before = async name => { if (name === 'enter') await forever(); }; }, 200, [LITERAL]],
    'before tmux answered for Enter': [bench => { bench.terminals.hooks.after = async name => { if (name === 'enter') await forever(); }; }, 200, [LITERAL, ENTER]],
    'before the agent was seen to start': [() => {}, 600, [LITERAL, ENTER]],
  };

  it.each(Object.keys(BOUNDARIES))('%s: the next one asks the owner and types nothing', async name => {
    const [prepare, ms, inputs] = BOUNDARIES[name];
    const first = newProcess();
    first.engine.start();
    const { id } = await deciding(first);
    first.driverId = id;
    prepare(first);
    first.calls[0].answer(prompt(QUESTION));
    await first.advance(ms);
    expect(first.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'pending']]]);
    kill(first);

    const second = newProcess(first);
    const pendingAtLook = [];
    second.terminals.hooks.before = async () => { pendingAtLook.push(second.store.get(id).pending); };
    second.engine.start();
    // Settled before anything else happens: no look at a screen can suggest that the prompt arrived.
    expect(pendingAtLook.every(pending => pending === false)).toBe(true);
    expect(second.record(id)).toEqual(IN_DOUBT);
    expect(questionOf(second, id)).toBe(UNCONFIRMED);
    expect(second.logged('driver.blocked')).toEqual([{ driverId: id, sessionId: 'demo-1', seq: 2, time: expect.any(String), traceId: null }]);
    expect(second.logged('driver.turn')).toEqual([expect.objectContaining({ seq: 1, status: 'unconfirmed' }), expect.objectContaining({ seq: 2, action: 'ask_owner' })]);
    await second.advance(60_000);
    // Never sent again. Where Enter had arrived, the agent at work is the answer.
    expect(second.record(id)).toEqual(IN_DOUBT);
    expect(questionOf(second, id)).toBe(inputs.includes(ENTER) ? null : UNCONFIRMED);
    expect(second.inputs).toEqual(inputs);
    expect(second.calls).toHaveLength(0);
    expect(second.logged('driver.stopped')).toEqual([]);
  });

  it.each([['while waiting', 0], ['while deciding', 5_000]])('%s: the next one goes on, after two new readings', async (_name, ms) => {
    const first = newProcess();
    first.engine.start();
    const { id } = first.drive('demo-1');
    await first.advance(ms);
    kill(first);
    const second = newProcess(first);
    second.engine.start();
    await second.advance(4_999);
    expect(second.calls).toHaveLength(0);
    await second.advance(1);
    expect(second.calls).toHaveLength(1);
    second.calls[0].answer(askOwner());
    await settle();
    expect(second.record(id)).toEqual(['driving', null, [[1, 'ask_owner', null, 'applied']]]);
    expect(questionOf(second, id)).toBe(DEPLOY_QUESTION);
    expect(second.inputs).toEqual([]);
  });

  it('after a turn: keeps the turns, the limit and the count of discards', async () => {
    const first = newProcess();
    first.engine.start();
    const { id } = await deciding(first);
    first.calls[0].answer(prompt(QUESTION));
    await first.advance(1_200);
    first.terminals.answer('demo-1', 'Line 12');
    await first.advance(10_000);
    first.terminals.answer('demo-1', 'Line 13');
    first.calls[1].answer(done());
    await settle();
    kill(first);
    const second = newProcess(first);
    second.engine.start();
    expect(second.store.get(id)).toMatchObject({ state: 'driving', promptsSent: 1, promptCap: 15, discardCount: 1 });
    await second.advance(5_000);
    expect(second.calls[0].packet).toMatchObject({ promptsLeft: 14, turns: [{ seq: 1, prompt: QUESTION }] });
  });

  it('checks what became of the terminal, its owner and the saved agent meanwhile', async () => {
    const first = newProcess();
    const ids = ['demo-1', 'demo-2', 'demo-3', 'demo-4'].map(sessionId => first.seed(sessionId).id);
    first.terminals.remove('demo-1');
    first.terminals.get('demo-2').incarnationId = '33333333-3333-4333-8333-333333333333';
    kill(first);
    const second = newProcess(first);
    second.runs.push({ status: 'complete', worktreeState: 'external', steps: [{ sessionId: 'demo-3', priorSessionIds: [] }] });
    second.engine.start();
    await settle();
    expect(ids.map(id => second.record(id)[1])).toEqual(['session_ended', 'session_ended', 'session_ended', null]);
    kill(second);
    const third = newProcess(second);
    third.agentStore.update(third.agent.id, { name: 'Reviewer', launchCommand: 'command codex --model gpt-6-astra', resetCommand: '/clear', revision: 1 });
    third.engine.start();
    await settle();
    expect(third.record(ids[3])).toEqual(['stopped', 'driver_failed', []]);
    expect(third.inputs).toEqual([]);
  });

  it.each([
    ['a driver', "UPDATE terminal_drivers SET agent_cli = 'invented' WHERE session_id = 'demo-2'", 'agent_cli'],
    ['its turns', "UPDATE terminal_driver_turns SET seq = 3", 'seq'],
  ])('does not start driving at all when the record of %s is wrong', async (_name, damage, field) => {
    const first = newProcess();
    const { id } = first.seed('demo-1');
    first.seed('demo-2');
    first.store.reserve(id, { lastSeq: 0, prompt: QUESTION, reason: 'r' });
    first.db.pragma('ignore_check_constraints = ON');
    first.db.exec(damage);
    kill(first);
    const second = newProcess(first);
    expect(() => second.engine.start()).toThrow(field);
    expect(second.engine.isRunning()).toBe(false);
    await second.advance(60_000);
    expect(second.calls).toHaveLength(0);
    expect(second.clock.pending()).toBe(0);
    expect(second.logged('driver.storage_fault')).toEqual([{ driverId: expect.any(String), field: expect.stringContaining(field), time: expect.any(String), traceId: null }]);
  });

  it('rolls back every interrupted prompt when the second question fails, then recovers both from work', async () => {
    const first = newProcess();
    const ids = ['demo-1', 'demo-2'].map(session => {
      const { id } = first.seed(session);
      first.store.reserve(id, { lastSeq: 0, prompt: QUESTION, reason: 'r' });
      first.terminals.get(session).working = true;
      return id;
    });
    kill(first);
    const second = newProcess(first);
    second.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON terminal_driver_questions
      WHEN (SELECT count(*) FROM terminal_driver_questions) = 1
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => second.engine.start()).toThrow('disk full');
    expect(second.engine.isRunning()).toBe(false);
    await second.advance(60_000);
    expect(second.calls).toHaveLength(0);
    expect(second.logged('driver.storage_fault')).toHaveLength(1);
    for (const id of ids) {
      expect(second.store.get(id).pending).toBe(true);
      expect(second.record(id)[2]).toEqual([[1, 'prompt', QUESTION, 'pending']]);
    }
    expect(second.logged('driver.turn')).toEqual([]);
    expect(second.logged('driver.blocked')).toEqual([]);
    kill(second);
    const third = newProcess(second);
    third.engine.start();
    for (const id of ids) expect(third.record(id)).toEqual(IN_DOUBT);
    await third.advance(5_000);
    expect(third.logged('driver.resumed').map(event => event.by)).toEqual(['work', 'work']);
  });

  it('logs the interrupted prompt when the owner switches off after a failed start', async () => {
    const bench = newProcess();
    const { id } = bench.seed('demo-1');
    bench.store.reserve(id, { lastSeq: 0, prompt: QUESTION, reason: 'r' });
    bench.db.exec(`CREATE TEMP TRIGGER fail_question BEFORE INSERT ON terminal_driver_questions
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => bench.engine.start()).toThrow('disk full');
    expect((await bench.engine.stopByOwner(id)).driver).toMatchObject({ state: 'stopped', stopReason: 'owner' });
    expect(bench.logged('driver.turn')).toEqual([expect.objectContaining({ driverId: id, seq: 1, status: 'unconfirmed' })]);
  });

  it('lists the active drivers oldest first, each with its turns', () => {
    const bench = newProcess();
    const ids = ['demo-1', 'demo-2', 'demo-3'].map(sessionId => { return bench.seed(sessionId).id; });
    bench.store.stop(ids[1], { reason: 'owner', message: null });
    bench.store.reserve(ids[2], { lastSeq: 0, prompt: QUESTION, reason: 'r' });
    const active = bench.store.active();
    expect(active.map(driver => driver.id).sort()).toEqual([ids[0], ids[2]].sort());
    expect(active.find(driver => driver.id === ids[2])).toEqual(bench.store.get(ids[2]));
  });
});

describe('3.7 records that cannot be written', () => {
  const fail = () => { throw Object.assign(new Error('Private prompt'), { code: 'SQLITE_FULL' }); };

  it('types nothing when the prompt could not be stored', async () => {
    const bench = newProcess();
    bench.engine.start();
    const { id } = await deciding(bench);
    bench.faulty.reserve = fail;
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([]);
    expect(bench.record(id)).toEqual(['stopped', 'driver_failed', []]);
    expect(bench.store.get(id).message).toBe(UNVERIFIED);
  });

  it.each([['the acceptance', 'accept', prompt(QUESTION), LEFT, UNCONFIRMED], ['the discard', 'discard', done(), [], UNVERIFIED], ['the question', 'ask', askOwner(), [], UNVERIFIED], ['the history', 'history', null, [], UNVERIFIED]])('stops when %s fails', async (_name, method, answer, turns, message) => {
    const bench = newProcess();
    bench.engine.start();
    bench.faulty[method] = fail;
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    if (method === 'discard') bench.terminals.answer('demo-1', 'One more line');
    if (answer !== null) bench.calls[0].answer(answer);
    await bench.advance(5_000);
    expect(bench.record(id)).toEqual(['stopped', 'driver_failed', turns]);
    expect(bench.store.get(id).message).toBe(message);
    expect(bench.logged('driver.fault')).toEqual([expect.objectContaining({ operation: method, fault: 'Error' })]);
    expect(JSON.stringify(Object.values(bench.logger).map(level => level.mock.calls))).not.toContain('Private');
  });

  it('does nothing more for a driver whose stop could not be stored, until it is', async () => {
    const bench = newProcess();
    bench.engine.start();
    const { id } = await deciding(bench);
    bench.faulty.stop = fail;
    bench.calls[0].answer(done());
    await bench.advance(60_000);
    expect(bench.store.get(id).state).toBe('driving');
    expect(bench.calls).toHaveLength(1);
    expect(bench.clock.pending()).toBe(0);
    expect(bench.logged('driver.stopped')).toEqual([]);
    expect(bench.logged('driver.storage_fault')).toEqual([{ driverId: id, field: 'stop', time: expect.any(String), traceId: null }]);
    expect(() => bench.engine.reconcile()).toThrow('Private prompt');
    bench.faulty.stop = bench.store.stop;
    bench.engine.reconcile();
    expect(bench.record(id)).toEqual(['stopped', 'end_state_reached', [[1, 'done', null, 'applied']]]);
    expect(bench.logged('driver.stopped')).toHaveLength(1);
    bench.engine.reconcile();
    expect(bench.logged('driver.stopped')).toHaveLength(1);
  });

  it('never tells the owner of a stop that was not stored, and stores theirs later', async () => {
    const bench = newProcess();
    bench.engine.start();
    const { id } = await deciding(bench);
    bench.faulty.stop = fail;
    await expect(bench.engine.stopByOwner(id)).rejects.toThrow();
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([]);
    bench.faulty.stop = bench.store.stop;
    bench.engine.reconcile();
    expect(bench.record(id)).toEqual(['stopped', 'owner', []]);
  });

  it('leaves the other drivers alone', async () => {
    const bench = newProcess();
    bench.engine.start();
    await deciding(bench);
    bench.drive('demo-2');
    bench.faulty.stop = fail;
    bench.calls[0].answer(done());
    await settle();
    bench.faulty.stop = bench.store.stop;
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(2);
  });
});

describe('3.7 shutting down', () => {
  it('stops the timers and the agents and closes no driver', async () => {
    const bench = newProcess();
    bench.engine.start();
    const deciders = [await deciding(bench), bench.drive('demo-2'), bench.drive('demo-3')];
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(2);
    await bench.engine.close();
    expect(bench.calls.every(call => call.signal.aborted)).toBe(true);
    expect(bench.clock.pending()).toBe(0);
    await bench.advance(60_000);
    expect(bench.calls).toHaveLength(2);
    expect(deciders.map(({ id }) => bench.record(id))).toEqual(Array(3).fill(['driving', null, []]));
    expect(bench.logged('driver.stopped')).toEqual([]);
    expect(() => bench.engine.watch(bench.seed('demo-4'))).toThrow('not running');
  });

  it.each([['literal', 0, [LITERAL]], ['enter', 200, [LITERAL, ENTER]]])('waits for a %s that tmux already has, writes no more, and the next process asks the owner', async (operation, ms, inputs) => {
    const first = newProcess();
    first.engine.start();
    const { id } = await deciding(first);
    const gate = deferred();
    first.terminals.hooks.before = async name => { if (name === operation) await gate.promise; };
    first.calls[0].answer(prompt(QUESTION));
    await first.advance(ms);
    let closed = false;
    const closing = Promise.all([first.engine.close(), first.engine.close()]).then(() => { closed = true; });
    await settle();
    expect(closed).toBe(false);
    gate.resolve();
    await closing;
    await first.advance(60_000);
    expect(first.inputs).toEqual(inputs);
    expect(first.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'pending']]]);
    kill(first);
    const second = newProcess(first);
    second.engine.start();
    await second.advance(60_000);
    expect(second.record(id)).toEqual(IN_DOUBT);
    expect(questionOf(second, id)).toBe(operation === 'enter' ? null : UNCONFIRMED);
    expect(second.inputs).toEqual(inputs);
  });
});

describe('4.3 closing a driven terminal', () => {
  const OTHER = '33333333-3333-4333-8333-333333333333';
  let bench;
  let killed;
  let failing;
  let duringKill;
  let waiting;
  let remove;
  beforeEach(() => {
    bench = newProcess();
    bench.engine.start();
    killed = [];
    failing = new Set();
    duringKill = async () => {};
    waiting = { clear: vi.fn() };
    // The real deleter; only tmux and the other stores are invented.
    remove = createTerminalSessionDeleter({
      sessions: new Map(), deletedSessionIds: new Set(), reservedSessionIds: new Set(), resolveHostRuntime: () => null,
      terminalRuntime: {
        async killAsync(_entry, id) {
          killed.push([id, bench.inputs.length]);
          await duringKill(id);
          if (failing.has(id)) throw new Error('permission denied');
          bench.terminals.remove(id);
        },
      },
      namingService: { remove() {} }, waitingStore: waiting, sessionAttention: { forget() {} }, mobileStore: { retireSession() {} }, statusCache: { invalidateSession() {} },
      driver: bench.deletion,
    });
  });
  const ended = turns => ['stopped', 'session_ended', turns];

  it.each([['waiting', 0], ['deciding', 5_000]])('while %s: ends the driver only when the terminal is confirmed closed', async (_name, ms) => {
    const { id } = bench.drive('demo-1');
    await bench.advance(ms);
    const gate = deferred();
    duringKill = () => gate.promise;
    const removal = remove('demo-1');
    // Long enough for a whole new turn, were the terminal not fenced.
    bench.calls[0]?.answer(prompt(QUESTION));
    await bench.advance(20_000);
    expect(bench.record(id)).toEqual(['driving', null, []]);
    expect(bench.logged('driver.stopped')).toEqual([]);
    expect(waiting.clear).not.toHaveBeenCalled();
    gate.resolve();
    await removal;
    expect(bench.record(id)).toEqual(ended([]));
    expect(waiting.clear).toHaveBeenCalledWith('demo-1');
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([]);
    expect(bench.calls).toHaveLength(ms === 0 ? 0 : 1);
    expect(bench.logged('driver.stopped')).toEqual([{ driverId: id, sessionId: 'demo-1', stopReason: 'session_ended', time: expect.any(String), traceId: null }]);
    expect(bench.clock.pending()).toBe(0);
  });

  it.each([['literal', 0, [LITERAL]], ['enter', 200, [LITERAL, ENTER]]])('lets a %s that tmux already has settle before the kill, and writes no more', async (operation, ms, inputs) => {
    const { id } = await deciding(bench);
    const gate = deferred();
    bench.terminals.hooks.before = async name => { if (name === operation) await gate.promise; };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(ms);
    const removal = remove('demo-1');
    await settle();
    expect(killed).toEqual([]);
    gate.resolve();
    await removal;
    expect(killed).toEqual([['demo-1', inputs.length]]);
    await bench.advance(60_000);
    expect(bench.inputs).toEqual(inputs);
    // The loss of the terminal comes before the doubt about the input; the row says that itself.
    expect(bench.record(id)).toEqual(ended(LEFT));
  });

  it('after a kill that failed: goes on, but only from a new pair of readings', async () => {
    const { id } = bench.drive('demo-1');
    await bench.advance(4_000);
    failing.add('demo-1');
    await expect(remove('demo-1')).rejects.toThrow('permission denied');
    expect(bench.record(id)).toEqual(['driving', null, []]);
    await bench.advance(1_000);
    expect(bench.calls).toHaveLength(0);
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(1);
  });

  it('after a kill that failed: does not use an answer to what was seen before it', async () => {
    const { id } = await deciding(bench);
    failing.add('demo-1');
    await expect(remove('demo-1')).rejects.toThrow('permission denied');
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    expect(bench.inputs).toEqual([]);
    expect(bench.record(id)).toEqual(['driving', null, []]);
    expect(bench.store.get(id).discardCount).toBe(1);
  });

  it('after a kill that failed: asks anew about a stop that was still queued', async () => {
    for (const sessionId of ['demo-1', 'demo-2', 'demo-3']) bench.drive(sessionId);
    await bench.advance(6_000);
    failing.add('demo-3');
    await expect(remove('demo-3')).rejects.toThrow('permission denied');
    bench.calls[0].answer(askOwner());
    await settle();
    expect(bench.calls).toHaveLength(2);
    await bench.advance(9_000);
    expect(bench.calls).toHaveLength(3);
  });

  it.each([['the line', 0, []], ['Enter', 200, [LITERAL]]])('after a kill that failed and held back %s: leaves the prompt unconfirmed', async (_name, ms, inputs) => {
    const { id } = await deciding(bench);
    // The deletion begins while the terminal is read for the last time before the write.
    let reads = 0;
    let removal = null;
    bench.terminals.hooks.after = async name => {
      if (name !== 'read' || !bench.store.get(id).pending) return;
      reads += 1;
      if (reads === (ms === 0 ? 1 : 3)) removal = remove('demo-1').catch(error => error);
    };
    failing.add('demo-1');
    const gate = deferred();
    duringKill = () => gate.promise;
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(ms);
    gate.resolve();
    expect((await removal).message).toBe('permission denied');
    await bench.advance(60_000);
    expect(bench.inputs).toEqual(inputs);
    expect(bench.record(id)).toEqual(IN_DOUBT);
    expect(questionOf(bench, id)).toBe(UNCONFIRMED);
  });

  it('keeps the fence while any one of several deletions is under way', async () => {
    const { id } = await deciding(bench);
    const gates = [deferred(), deferred()];
    let kills = 0;
    duringKill = async () => { const mine = gates[kills]; kills += 1; await mine.promise; };
    const removals = [remove('demo-1'), remove('demo-1')].map(removal => removal.catch(error => error));
    await settle();
    gates[0].reject(new Error('permission denied'));
    await settle();
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(20_000);
    expect(bench.inputs).toEqual([]);
    gates[1].resolve();
    await Promise.all(removals);
    expect(bench.record(id)).toEqual(ended([]));
  });

  it('keeps the owner\'s stop when that came first', async () => {
    const { id } = await deciding(bench);
    const gate = deferred();
    bench.terminals.hooks.before = async name => { if (name === 'literal') await gate.promise; };
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    const stop = bench.engine.stopByOwner(id);
    const removal = remove('demo-1');
    gate.resolve();
    expect((await stop).driver.stopReason).toBe('owner');
    await removal;
    expect(bench.record(id)).toEqual(['stopped', 'owner', LEFT]);
  });

  it('closes the terminal although the end of its driver cannot be stored, and stores that later', async () => {
    const { id } = bench.drive('demo-1');
    await settle();
    bench.faulty.stop = () => { throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' }); };
    await remove('demo-1');
    expect(waiting.clear).toHaveBeenCalled();
    expect(bench.logged('driver.storage_fault')).toHaveLength(1);
    bench.faulty.stop = bench.store.stop;
    bench.engine.reconcile();
    expect(bench.record(id)).toEqual(ended([]));
  });

  it('gives a terminal that reuses the session ID nothing of the old one', async () => {
    const first = await deciding(bench);
    await remove('demo-1');
    bench.terminals.add('demo-1', { incarnationId: OTHER, paneId: '%77' });
    const second = bench.drive('demo-1');
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(4_000);
    expect(bench.inputs).toEqual([]);
    expect(bench.record(first.id)).toEqual(ended([]));
    expect(bench.record(second.id)).toEqual(['driving', null, []]);
    await bench.advance(1_000);
    expect(bench.calls[1].packet.turns).toEqual([]);
    bench.calls[1].answer(done());
    await settle();
    expect(bench.record(second.id)[1]).toBe('end_state_reached');
    expect(bench.record(first.id)).toEqual(ended([]));
  });

  it('with its project: ends the drivers of what was closed and keeps the one that was not', async () => {
    const ids = ['demo-1', 'demo-2', 'other-1'].map(sessionId => bench.drive(sessionId).id);
    await settle();
    failing.add('demo-2');
    const projects = [{ name: 'demo', path: '/work/demo' }, { name: 'other', path: '/work/other' }];
    const saveProjects = vi.fn();
    const removeProject = createProjectDeletionService({ loadProjects: () => projects, saveProjects, sessions: new Map(), listSessionIds: async () => ['demo-1', 'demo-2', 'other-1'], deleteTerminalSession: remove });
    expect(await removeProject('demo')).toMatchObject({ status: 500 });
    expect(ids.map(id => bench.record(id)[1])).toEqual(['session_ended', null, null]);
    expect(saveProjects).not.toHaveBeenCalled();
    failing.clear();
    expect(await removeProject('demo')).toEqual({ ok: true });
    expect(ids.map(id => bench.record(id)[1])).toEqual(['session_ended', 'session_ended', null]);
  });

  it('finds on the next start that a terminal closed before it is gone', async () => {
    const { id } = bench.seed('demo-1');
    kill(bench);
    const next = newProcess(bench);
    next.terminals.remove('demo-1');
    await next.deletion.closing('demo-1');
    next.deletion.closed('demo-1');
    next.engine.start();
    await settle();
    expect(next.record(id)).toEqual(ended([]));
  });
});
