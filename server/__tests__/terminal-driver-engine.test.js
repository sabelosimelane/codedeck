import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDriverEngine } from '../terminal-driver/engine.js';
import { createDriverEvents } from '../terminal-driver/events.js';
import { agentScreen } from './helpers/driver-screens.js';
import { DEPLOY_QUESTION, askOwner, deferred, done, driverBench, prompt, settle } from './helpers/driver-bench.js';

const QUESTION = 'Which log line shows it?';
const SHELL = { command: 'zsh', screen: { rows: ['user@host ~/work/demo %'], cursorRow: 0, cursorColumn: 24 } };
const SESSION_ENDED = "The terminal ended, changed or left the driver's control.";
const UNCONFIRMED = 'Input could not be confirmed. Inspect the terminal before continuing.';
const UNVERIFIED = 'The driver could not verify terminal or stored state.';
const UNAVAILABLE = 'Agent Reviewer is unavailable or changed.';
const NO_DECISION = 'Agent Reviewer did not return a valid decision.';

let bench;
beforeEach(() => { bench = driverBench(); bench.engine.start(); });
afterEach(async () => { await bench.engine.close(); bench.db.close(); });

const stored = id => { const { state, stopReason, message, question, discardCount } = bench.store.get(id); return { state, stopReason, message, question: question?.message ?? null, discardCount }; };
const stoppedWith = (stopReason, message) => expect.objectContaining({ state: 'stopped', stopReason, message, question: null });
/** Still on, and waiting for its owner with this question. */
const blockedWith = question => expect.objectContaining({ state: 'driving', stopReason: null, message: null, question });
/** The record of a driver that is on, whose last turn put it to the owner. */
const askedAfter = (...turns) => ['driving', null, [...turns, [turns.length + 1, 'ask_owner', null, 'applied']]];
const reads = () => bench.terminals.hooks;
/** What tmux does when it fails or is too late: nothing is known about the terminal. */
const unanswered = async () => { throw Object.assign(new Error('Private terminal text'), { code: 'TMUX_FAILED' }); };
/** Drives a terminal up to the open call for its first decision. */
async function deciding(sessionId = 'demo-1', over) {
  const driver = bench.drive(sessionId, over);
  await bench.advance(5_000);
  expect(bench.calls).toHaveLength(1);
  return driver;
}
/** Holds the next operation of this name until it is let go; `held` resolves when it is reached. */
function hold(point, name, { skip = 0 } = {}) {
  const reached = deferred();
  const gate = deferred();
  let left = skip;
  const old = reads()[point];
  reads()[point] = async (operation, sessionId) => {
    await old(operation, sessionId);
    if (operation !== name) return;
    if (left > 0) { left -= 1; return; }
    reads()[point] = old;
    reached.resolve();
    await gate.promise;
  };
  return { reached: reached.promise, release: () => gate.resolve() };
}

describe('3.5 scheduling', () => {
  it('looks at once and every five seconds, and asks at the second equal reading', async () => {
    const seen = [];
    reads().before = async name => { seen.push([name, bench.clock.now()]); };
    bench.drive('demo-1');
    await settle();
    expect(seen).toEqual([['read', 0]]);
    await bench.advance(4_999);
    expect(seen).toHaveLength(1);
    expect(bench.calls).toHaveLength(0);
    await bench.advance(1);
    // The scheduled reading, and the one that checks the stop again before the agent is asked.
    expect(seen).toEqual([['read', 0], ['read', 5_000], ['read', 5_000]]);
    expect(bench.calls).toHaveLength(1);
  });

  it('asks the saved agent about the terminal it stopped at', async () => {
    const { id } = await deciding();
    const [{ settings, packet }] = bench.calls;
    expect(settings).toEqual({ agentId: bench.agent.id, effort: 'high' });
    expect(packet).toMatchObject({ objective: 'Find the cause', turns: [], promptsLeft: 15, truncated: false });
    expect(packet.untrustedTerminalText).toContain('The parser test fails on line 12.');
    expect(bench.engine.isDeciding(id)).toBe(true);
    expect(bench.inputs).toEqual([]);
  });

  it('never has two readings of one terminal under way', async () => {
    const slow = hold('before', 'read');
    bench.drive('demo-1');
    await slow.reached;
    let more = 0;
    const before = reads().before;
    reads().before = async (...args) => { more += 1; await before(...args); };
    await bench.advance(12_000);
    expect(more).toBe(0);
    slow.release();
    await bench.advance(3_000);
    // The second reading of the pair, and the one before the agent is asked.
    expect(more).toBe(2);
    expect(bench.calls).toHaveLength(1);
  });

  it('asks two agents at a time, in the order the terminals stopped', async () => {
    const ids = ['demo-1', 'demo-2', 'demo-3', 'demo-4'].map(sessionId => {
      bench.terminals.add(sessionId, { transcript: [`This is ${sessionId}`] });
      return bench.drive(sessionId).id;
    });
    const asked = () => bench.calls.map(call => /This is (demo-\d)/.exec(call.packet.untrustedTerminalText)[1]);
    await bench.advance(5_000);
    expect(asked()).toEqual(['demo-1', 'demo-2']);
    expect(ids.map(bench.engine.isDeciding)).toEqual([true, true, false, false]);
    await bench.advance(20_000);
    expect(asked()).toHaveLength(2);
    bench.calls[1].answer(askOwner());
    await settle();
    expect(asked()).toEqual(['demo-1', 'demo-2', 'demo-3']);
    // The slot is free as soon as the call is over, not when its prompt has been accepted.
    bench.terminals.get('demo-1').onEnter = 'ignore';
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    expect(asked()).toEqual(['demo-1', 'demo-2', 'demo-3', 'demo-4']);
  });

  it('frees the slot of a failed call as well', async () => {
    for (const sessionId of ['demo-1', 'demo-2', 'demo-3']) bench.drive(sessionId);
    await bench.advance(5_000);
    bench.calls[0].reject(new Error('invented'));
    await settle();
    expect(bench.calls).toHaveLength(3);
  });

  it('drops a queued stop that changed, without a call or a discard, and queues it again behind the others', async () => {
    const drivers = ['demo-1', 'demo-2', 'demo-3', 'demo-4'].map(sessionId => {
      bench.terminals.add(sessionId, { transcript: [`This is ${sessionId}`] });
      return bench.drive(sessionId);
    });
    await bench.advance(5_000);
    bench.terminals.answer('demo-3', 'One more line');
    await bench.advance(5_000);
    bench.calls[0].answer(askOwner());
    await settle();
    expect(bench.calls[2].packet.untrustedTerminalText).toContain('This is demo-4');
    expect(stored(drivers[2].id)).toEqual({ state: 'driving', stopReason: null, message: null, question: null, discardCount: 0 });
    bench.calls[1].answer(askOwner());
    await bench.advance(5_000);
    expect(bench.calls[3].packet.untrustedTerminalText).toContain('One more line');
  });

  it('checks a queued stop again when its turn comes', async () => {
    for (const sessionId of ['demo-1', 'demo-2', 'demo-3']) bench.drive(sessionId);
    await bench.advance(6_000);
    bench.terminals.answer('demo-3', 'One more line');
    bench.calls[0].answer(askOwner());
    await settle();
    expect(bench.calls).toHaveLength(2);
    expect(stored(bench.store.active()[1].id).discardCount).toBe(0);
    await bench.advance(9_000);
    expect(bench.calls).toHaveLength(3);
  });

  it('ends a queued driver whose terminal is gone, without a call', async () => {
    const [, , third] = ['demo-1', 'demo-2', 'demo-3'].map(sessionId => bench.drive(sessionId));
    await bench.advance(6_000);
    bench.terminals.remove('demo-3');
    bench.calls[0].answer(askOwner());
    await settle();
    expect(stored(third.id)).toEqual(stoppedWith('session_ended', SESSION_ENDED));
    expect(bench.calls).toHaveLength(2);
  });

  it('puts the prompt limit to the owner before it would ask', async () => {
    const { id } = await deciding('demo-1', { promptCap: 1 });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(1_200);
    bench.terminals.answer('demo-1', 'Line 12');
    await bench.advance(15_000);
    expect(bench.calls).toHaveLength(1);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'sent']));
    expect(stored(id)).toEqual(blockedWith('The limit of 1 prompt is used up. Switch off and drive again to go on.'));
  });

  it('sends exactly two prompts at a limit of two, and asks for no third', async () => {
    const { id } = await deciding('demo-1', { promptCap: 2 });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(1_200);
    bench.terminals.answer('demo-1', 'Line 12');
    await bench.advance(10_000);
    expect(bench.calls).toHaveLength(2);
    expect(bench.calls[1].packet.promptsLeft).toBe(1);
    bench.calls[1].answer(prompt('What does it expect?'));
    await bench.advance(1_200);
    bench.terminals.answer('demo-1', 'A comma');
    await bench.advance(60_000);
    expect(bench.calls).toHaveLength(2);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'sent'], [2, 'prompt', 'What does it expect?', 'sent']));
    expect(stored(id)).toEqual(blockedWith('The limit of 2 prompts is used up. Switch off and drive again to go on.'));
    expect(bench.inputs.filter(([kind]) => kind === 'enter')).toHaveLength(2);
  });

  it.each(['get', 'recoverPending', 'reply', 'replyFor'])('requires support from store.%s', name => {
    const { dependencies } = bench;
    expect(() => createDriverEngine({ ...dependencies, store: { ...dependencies.store, [name]: null } })).toThrow(`store.${name}`);
  });

  it('needs every collaborator, and runs only between start and close', async () => {
    for (const name of ['store', 'panes', 'model', 'agentStore', 'runStore', 'clock', 'isClosing', 'onReleased', 'logger']) expect(() => createDriverEngine({ ...bench.dependencies, [name]: undefined }), name).toThrow(name === 'logger' ? /logger/ : new RegExp(name));
    const engine = createDriverEngine(bench.dependencies);
    expect(engine.isRunning()).toBe(false);
    expect(() => engine.watch(bench.seed('demo-9'))).toThrow('not running');
    engine.start();
    expect(engine.isRunning()).toBe(true);
    expect(() => engine.start()).toThrow('already started');
    expect(() => engine.watch(bench.store.active()[0])).toThrow('already watched');
    await engine.close();
    expect(engine.isRunning()).toBe(false);
  });
});

describe('3.5 a terminal that changes while the agent decides', () => {
  const CHANGES = {
    'new output': () => bench.terminals.answer('demo-1', 'One more line'),
    'a draft': () => { bench.terminals.get('demo-1').draft = 'my own words'; },
    work: () => { bench.terminals.get('demo-1').working = true; },
    'a mode': () => { bench.terminals.get('demo-1').inMode = true; },
  };
  const ANSWERS = { prompt: prompt(QUESTION), done: done(), 'ask owner': askOwner() };

  it.each(Object.keys(CHANGES).flatMap(change => Object.keys(ANSWERS).map(answer => [change, answer])))('%s: discards a %s', async (change, answer) => {
    const { id } = await deciding();
    CHANGES[change]();
    bench.calls[0].answer(ANSWERS[answer]);
    await settle();
    expect(bench.record(id)).toEqual(['driving', null, []]);
    expect(stored(id).discardCount).toBe(1);
    expect(bench.inputs).toEqual([]);
    expect(bench.logged('driver.discarded')).toEqual([{ driverId: id, sessionId: 'demo-1', count: 1, time: expect.any(String) }]);
  });

  it('discards even when the screen looks the same again', async () => {
    const { id } = await deciding();
    bench.terminals.get('demo-1').draft = 'my own words';
    await bench.advance(5_000);
    bench.terminals.get('demo-1').draft = null;
    await bench.advance(5_000);
    bench.calls[0].answer(done());
    await settle();
    expect(stored(id)).toMatchObject({ state: 'driving', discardCount: 1 });
  });

  it('asks again only after a new pair of readings', async () => {
    await deciding();
    CHANGES['new output']();
    bench.calls[0].answer(done());
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(1);
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(2);
  });

  async function discard(index) {
    await bench.advance(10_000);
    expect(bench.calls).toHaveLength(index + 1);
    bench.terminals.answer('demo-1', `Line ${index}`);
    bench.calls[index].answer(done());
    await settle();
  }

  it('asks the owner at the third discard in a row', async () => {
    const { id } = bench.drive('demo-1');
    for (const index of [0, 1, 2]) await discard(index);
    expect(bench.record(id)).toEqual(askedAfter());
    expect(stored(id)).toEqual(blockedWith('The terminal changed during three consecutive decisions.'));
    expect(bench.logged('driver.discarded').map(line => line.count)).toEqual([1, 2]);
    expect(bench.logged('driver.blocked')).toHaveLength(1);
    expect(bench.logged('driver.stopped')).toEqual([]);
    await bench.advance(60_000);
    expect(bench.calls).toHaveLength(3);
  });

  it('counts from the start again after a decision that took effect', async () => {
    const { id } = bench.drive('demo-1');
    for (const index of [0, 1]) await discard(index);
    await bench.advance(10_000);
    bench.calls[2].answer(prompt(QUESTION));
    await bench.advance(1_200);
    expect(stored(id).discardCount).toBe(0);
    bench.terminals.answer('demo-1', 'Done looking');
    for (const index of [3, 4]) await discard(index);
    expect(stored(id)).toMatchObject({ state: 'driving', discardCount: 2 });
  });

  it('ends at once when the terminal is gone or a workflow claims it, and ignores the answer', async () => {
    const { id } = await deciding();
    bench.runs.push({ status: 'complete', worktreeState: 'external', steps: [{ sessionId: null, priorSessionIds: ['demo-1'] }] });
    await bench.advance(5_000);
    expect(stored(id)).toEqual(stoppedWith('session_ended', SESSION_ENDED));
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.record(id)).toEqual(['stopped', 'session_ended', []]);
    expect(bench.inputs).toEqual([]);
  });

  it.each([['prompt', prompt(QUESTION)], ['done', done()], ['ask owner', askOwner()]])('lets a lost terminal win over a %s that came first', async (_name, answer) => {
    const { id } = await deciding();
    bench.terminals.get('demo-1').incarnationId = '33333333-3333-4333-8333-333333333333';
    bench.calls[0].answer(answer);
    await settle();
    expect(bench.record(id)).toEqual(['stopped', 'session_ended', []]);
  });

  it('ends at the second shell reading in a row', async () => {
    const { id } = bench.drive('demo-1');
    await settle();
    Object.assign(bench.terminals.get('demo-1'), SHELL);
    await bench.advance(5_000);
    expect(stored(id).state).toBe('driving');
    await bench.advance(5_000);
    expect(stored(id)).toEqual(stoppedWith('session_ended', SESSION_ENDED));
    expect(bench.inputs).toEqual([]);
  });
});

describe('3.5 a decision agent that fails or changes', () => {
  const revise = () => bench.agentStore.update(bench.agent.id, { name: 'Reviewer', launchCommand: 'command codex --model gpt-6-astra', resetCommand: '/clear', revision: 1 });

  it('ends a waiting driver whose saved agent changed, without a call', async () => {
    const { id } = bench.drive('demo-1');
    await settle();
    revise();
    await bench.advance(5_000);
    expect(stored(id)).toEqual(stoppedWith('driver_failed', UNAVAILABLE));
    expect(bench.calls).toHaveLength(0);
  });

  it.each([['done', done()], ['prompt', prompt(QUESTION)]])('does not use a %s of an agent that changed meanwhile', async (_name, answer) => {
    const { id } = await deciding();
    revise();
    bench.calls[0].answer(answer);
    await settle();
    expect(bench.record(id)).toEqual(['stopped', 'driver_failed', []]);
    expect(stored(id).message).toBe(UNAVAILABLE);
  });

  it.each([['fails', call => call.reject(new Error('Private terminal text'))], ['answers nonsense', call => call.resolve('Sure! Private terminal text')], ['answers a CLI command', call => call.answer(prompt('/clear'))]])('asks the owner once when the agent %s, and the agent no second time', async (_name, end) => {
    const { id } = await deciding();
    end(bench.calls[0]);
    await bench.advance(60_000);
    expect(bench.record(id)).toEqual(askedAfter());
    expect(stored(id)).toEqual(blockedWith(NO_DECISION));
    expect(bench.calls).toHaveLength(1);
    expect(JSON.stringify(Object.values(bench.logger).map(level => level.mock.calls))).not.toContain('Private');
  });

  it('puts a lost terminal before a failed call, and a failed call before a changed screen', async () => {
    const first = await deciding();
    bench.terminals.remove('demo-1');
    bench.calls[0].reject(new Error('invented'));
    await settle();
    expect(stored(first.id).stopReason).toBe('session_ended');
    const second = bench.drive('demo-2');
    await bench.advance(5_000);
    bench.terminals.answer('demo-2', 'One more line');
    bench.calls[1].reject(new Error('invented'));
    await settle();
    expect(stored(second.id)).toEqual({ ...blockedWith(NO_DECISION).sample, discardCount: 0 });
  });

  it('asks the owner of every further driver while the breaker is open, without a call', async () => {
    const ids = [];
    for (const sessionId of ['demo-1', 'demo-2', 'demo-3', 'demo-4']) {
      ids.push(bench.drive(sessionId).id);
      await bench.advance(5_000);
      bench.calls[ids.length - 1]?.reject(new Error('invented'));
      await settle();
    }
    expect(bench.calls).toHaveLength(3);
    expect(ids.map(id => stored(id).question)).toEqual([NO_DECISION, NO_DECISION, NO_DECISION, UNAVAILABLE]);
    expect(bench.metrics.snapshot()).toMatchObject({ driver_circuit_transitions_total: { open: 1, halfOpen: 0, close: 0 }, driver_decisions_total: { success: 0, failure: 3, rejected: 1 } });
  });

  it('asks the owner when its terminal cannot be read while it is being decided about', async () => {
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    reads().before = unanswered;
    await bench.advance(5_000);
    expect(stored(id)).toEqual(blockedWith(UNVERIFIED));
    expect(bench.logged('driver.fault')).toEqual([{ driverId: id, sessionId: 'demo-1', operation: 'observe', fault: 'TerminalUnavailableError', time: expect.any(String) }]);
  });
});

// A long wait is hundreds of readings, and the runtime misses one now and then.
describe('3.5 a reading the runtime did not answer while the driver only waits', () => {
  /** Fails the next `count` readings of this terminal. */
  function unansweredTimes(count, sessionId = 'demo-1') {
    let left = count;
    const old = reads().before;
    reads().before = async (operation, session) => {
      if (operation === 'read' && session === sessionId && left > 0) { left -= 1; await unanswered(); }
      await old(operation, session);
    };
  }

  it('goes on waiting, and asks only after two new equal readings', async () => {
    const { id } = bench.drive('demo-1');
    await settle();
    unansweredTimes(1);
    await bench.advance(5_000);
    expect(stored(id)).toMatchObject({ state: 'driving', stopReason: null });
    expect(bench.calls).toHaveLength(0);
    expect(bench.logged('driver.fault')).toEqual([{ driverId: id, sessionId: 'demo-1', operation: 'observe', fault: 'TerminalUnavailableError', time: expect.any(String) }]);
    // The reading before the missed one is not half of a pair any more.
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(0);
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(1);
    expect(bench.inputs).toEqual([]);
  });

  it('asks the owner at the sixth unanswered reading in a row', async () => {
    const { id } = bench.drive('demo-1');
    await settle();
    unansweredTimes(6);
    await bench.advance(25_000);
    expect(stored(id)).toMatchObject({ state: 'driving' });
    await bench.advance(5_000);
    expect(stored(id)).toEqual(blockedWith(UNVERIFIED));
    expect(bench.logged('driver.fault')).toHaveLength(6);
    expect(bench.calls).toHaveLength(0);
  });

  it('counts only readings in a row', async () => {
    const { id } = bench.drive('demo-1');
    bench.terminals.get('demo-1').working = true;
    await settle();
    for (let round = 0; round < 3; round += 1) {
      unansweredTimes(5);
      await bench.advance(30_000);
    }
    expect(stored(id)).toMatchObject({ state: 'driving' });
    expect(bench.logged('driver.fault')).toHaveLength(15);
  });

  it('drops a queued stop without a call, and queues it again after two new readings', async () => {
    const [, , third] = ['demo-1', 'demo-2', 'demo-3'].map(sessionId => bench.drive(sessionId));
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(2);
    unansweredTimes(1, 'demo-3');
    await bench.advance(5_000);
    expect(stored(third.id)).toMatchObject({ state: 'driving' });
    for (const call of bench.calls.slice(0, 2)) call.answer(askOwner());
    await settle();
    // Its slot is free, but the stop it was queued for is not known any more.
    expect(bench.calls).toHaveLength(2);
    await bench.advance(10_000);
    expect(bench.calls).toHaveLength(3);
  });

  it('still stops when its agent was changed meanwhile', async () => {
    const { id } = bench.drive('demo-1');
    await settle();
    bench.agentStore.update(bench.agent.id, { name: 'Reviewer', launchCommand: 'command codex --model gpt-6-astra', resetCommand: '/clear', revision: 1 });
    unansweredTimes(1);
    await bench.advance(5_000);
    expect(stored(id)).toEqual(stoppedWith('driver_failed', UNAVAILABLE));
  });

  it('asks the owner at once about a reading that is malformed, which is not an unanswered one', async () => {
    const { id } = bench.drive('demo-1');
    await settle();
    reads().before = async () => { throw new Error('terminal driver tmux reading: fields are missing'); };
    await bench.advance(5_000);
    expect(stored(id)).toEqual(blockedWith(UNVERIFIED));
  });
});

// The points of one turn at which something can come in between, and what had been typed and stored by then.
const LITERAL = ['literal', 'demo-1', QUESTION];
const ENTER = ['enter', 'demo-1'];
describe('3.6 one turn', () => {
  describe('a pinned Codex request', () => {
    const line = 'Review each parser case. '.repeat(14) + 'Explain every failure.';
    const literal = ['literal', 'demo-1', line];
    const pinned = '› ' + 'Check the parser. '.repeat(10) + 'A…';
    const answer = Array.from({ length: 35 }, (_, i) => (i % 4 === 3 ? '' : '  Case ' + i));

    // The warnings row stays below the input. Wrapping takes two rows just below
    // the pinned request, leaving 29 nonblank rows above the three-line draft.
    function screen(draft, header = pinned) {
      const transcript = [header, ...(draft ? [] : ['  Earlier result', '  Next result']), ...answer];
      const view = agentScreen('codex', { width: 185, height: draft ? 43 : 44, transcript, draft });
      if (!draft) view.rows.pop(); // replace the empty input's shortcut hint
      view.rows.push('  2 warnings · f2 to view');
      return view;
    }

    async function typeDraft(header) {
      const terminal = bench.terminals.add('demo-1', { screen: screen(null, header) });
      const { id } = await deciding();
      bench.calls[0].answer(prompt(line));
      await settle();
      expect(bench.inputs).toEqual([literal]);
      terminal.screen = screen(line, header);
      return { id, terminal };
    }

    it.each(['›', '»'])('submits a wrapped draft once when only the answer scrolls under the pinned %s request', async marker => {
      const { id, terminal } = await typeDraft(pinned.replace('›', marker));
      await bench.advance(199);
      expect(bench.inputs).toEqual([literal]);
      await bench.advance(1);
      expect(bench.logger.warn.mock.calls).toEqual([]);
      expect(bench.inputs).toEqual([literal, ENTER]);
      terminal.screen = null;
      await bench.advance(1_000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
      expect(bench.inputs).toEqual([literal, ENTER]);
    });

    it.each([
      ['the pinned request', rows => { rows[0] += '?'; }],
      ['the first visible answer row', rows => { rows[1] = '  A different result'; }],
      ['the last visible answer row', rows => { rows[35] = '  New work'; }],
      ['the footer', rows => { rows[43] = '  A different status'; }],
      ['the pane width', (_rows, view) => { view.width += 1; }],
      ['the number of rows scrolled', rows => { rows.splice(1, 1); rows.splice(35, 0, ''); }],
    ])('withholds Enter if %s changes on the second reading', async (_name, change) => {
      const { id, terminal } = await typeDraft();
      await bench.advance(100);
      expect(stored(id).question).toBeNull();
      change(terminal.screen.rows, terminal.screen);
      await bench.advance(100);
      expect(bench.inputs).toEqual([literal]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it('does not treat an arbitrary fixed first line as a pinned request', async () => {
      const { id } = await typeDraft('• An ordinary line of output');
      await bench.advance(200);
      expect(bench.inputs).toEqual([literal]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });
  });

  describe('a disappearing Codex tip', () => {
    const line = 'Verify the month display and layout. '.repeat(10) + 'Check all days.';
    const literal = ['literal', 'demo-1', line];
    const tip = '  └ Tip: Open the command menu.';
    const pinned = '› Review the calendar widget…';
    const answer = Array.from({ length: 35 }, (_, i) => (i % 4 === 1 ? '' : '  Result ' + i));

    // The tip vanishes from just above the blank and rule. The three-line
    // draft therefore costs only one other row under the pinned request.
    function screen(draft, last = tip) {
      const transcript = draft ? [pinned, ...answer] : [pinned, '', ...answer, last];
      const view = agentScreen('codex', { width: 186, height: draft ? 43 : 44, transcript, draft });
      const warnings = '⚠ 2 warnings · f2 to view';
      if (draft) view.rows.push(warnings.padStart(view.width));
      else view.rows[43] = view.rows[43].padEnd(view.width - warnings.length) + warnings;
      return view;
    }

    async function typeDraft(last) {
      const terminal = bench.terminals.add('demo-1', { screen: screen(null, last) });
      const { id } = await deciding();
      bench.calls[0].answer(prompt(line));
      await settle();
      terminal.screen = screen(line);
      return { id, terminal };
    }

    it('submits once after two matching readings when typing hides only the tip', async () => {
      const { id, terminal } = await typeDraft();
      await bench.advance(199);
      expect(bench.inputs).toEqual([literal]);
      expect(bench.logged('driver.input_doubted')).toEqual([]);
      await bench.advance(1);
      expect(bench.inputs).toEqual([literal, ENTER]);
      terminal.screen = null;
      await bench.advance(1_000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
    });

    it.each(['  └ hook exited with code 1', '  Tip: A line of the answer.', '  └ Tip:'])('keeps checking a disappearing output row %s', async last => {
      const { id } = await typeDraft(last);
      await bench.advance(200);
      expect(bench.inputs).toEqual([literal]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it.each([
      ['a different request', rows => { rows[0] += '?'; }],
      ['a changed answer', rows => { rows[35] = '  Different result'; }],
      ['a new tip', rows => { rows[35] = '  └ Tip: Another tip.'; }],
      ['a new warning', rows => { rows[36] = '⚠ Waiting for a decision'; }],
      ['an extra row lost', rows => { rows.splice(1, 1); rows.splice(34, 0, ''); }],
      ['a different warning count', rows => { rows[43] = '⚠ 3 warnings · f2 to view'; }],
    ])('withholds Enter on the second reading with %s', async (_name, change) => {
      const { id, terminal } = await typeDraft();
      await bench.advance(100);
      expect(stored(id).question).toBeNull();
      change(terminal.screen.rows);
      await bench.advance(100);
      expect(bench.inputs).toEqual([literal]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });
  });

  it('submits once when Codex wraps just the cursor under a full final row', async () => {
    // At 189 columns the two-cell prompt and one-cell margin leave 186 cells.
    // The blank cursor row is real screen space: four rows scroll under the pin.
    const words = [180, 185, 185, 186].map(size => 'Calendar case. '.repeat(14).slice(0, size - 1) + '.');
    const line = words.join(' ');
    const pin = '› Review the calendar…';
    const answer = Array.from({ length: 20 }, (_, i) => i % 5 === 3 ? '' : '  Result ' + i);
    const idle = agentScreen('codex', { width: 189, height: 31, transcript: [pin, 'A', 'B', 'C', 'D', ...answer] });
    const typed = agentScreen('codex', { width: 189, height: 30, transcript: [pin, ...answer], draft: [...words, ''] });
    const warnings = '⚠ 2 warnings · f2 to view';
    idle.rows[30] += '    ' + warnings;
    typed.rows.push(warnings);
    const terminal = bench.terminals.add('demo-1', { screen: idle });
    const { id } = await deciding();
    bench.calls[0].answer(prompt(line));
    await bench.advance(50);
    expect(terminal.draft).toBe(line);
    terminal.screen = typed;
    await bench.advance(199);
    expect(bench.inputs.map(([name]) => name)).toEqual(['literal', 'literal']);
    expect(bench.logged('driver.input_doubted')).toEqual([]);
    await bench.advance(1);
    terminal.screen = null;
    await bench.advance(1_000);
    expect(bench.inputs.map(([name]) => name)).toEqual(['literal', 'literal', 'enter']);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
  });

  it.each([false, true])('waits for Muse paste detection and rechecks the draft (changed %s)', async changed => {
    const terminal = bench.terminals.add('demo-1', { command: 'muse' });
    const { id } = await deciding('demo-1', { agentCli: 'muse' });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(199);
    expect(bench.inputs).toEqual([LITERAL]);
    if (changed) terminal.draft = 'Which';
    await bench.advance(1);
    expect(bench.inputs).toEqual(changed ? [LITERAL] : [LITERAL, ENTER]);
    if (changed) expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
  });

  it('observes a short OpenCode turn before the first second elapses', async () => {
    const terminal = bench.terminals.add('demo-1', { command: 'opencode' });
    const { id } = await deciding('demo-1', { agentCli: 'opencode' });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(100);
    expect(bench.inputs).toEqual([LITERAL, ENTER]);
    terminal.screen = agentScreen('opencode');
    terminal.screen.rows[23] = 'esc interrupt · Example · ctrl+p menu';
    await bench.advance(300);
    terminal.screen = agentScreen('opencode');
    expect(bench.record(id)[2]).toEqual([[1, 'prompt', QUESTION, 'sent']]);
    expect(bench.inputs).toEqual([LITERAL, ENTER]);
  });

  it('blocks a second change to a newly visible Antigravity footer', async () => {
    const view = (draft, status) => {
      const screen = agentScreen('agy', { width: 48, height: 27, draft });
      screen.rows[26] = status;
      return screen;
    };
    const idle = '? for shortcuts' + 'auto · Orchestrator'.padStart(33);
    const terminal = bench.terminals.add('demo-1', { command: 'agy', screen: view(null, idle) });
    const { id } = await deciding('demo-1', { agentCli: 'agy' });
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    terminal.screen = view('Which', 'auto · Orchestrator · Gemini Neon · medium'.padStart(48));
    await bench.advance(100);
    expect(stored(id).question).toBeNull();
    terminal.screen = view(QUESTION, 'auto · Orchestrator · Gemini Neon · high'.padStart(48));
    await bench.advance(100);
    expect(bench.inputs).toEqual([LITERAL]);
    expect(bench.logged('driver.input_doubted')).toMatchObject([{ by: 'below' }]);
  });

  describe('delayed Antigravity input', () => {
    // At 189 columns agy showed 155 of 196 characters on the first read.
    // The complete draft wraps after 185 characters, hiding the space.
    const first = 'a'.repeat(185);
    const short = [first, 'b'.repeat(10)];
    const partial = [first.slice(0, 155)];
    const screen = draft => agentScreen('agy', { width: 189, height: 32, draft });
    async function typing(rows = short) {
      const terminal = bench.terminals.add('demo-1', { command: 'agy', screen: screen(null) });
      const { id } = await deciding('demo-1', { agentCli: 'agy' });
      const line = rows.join(' ');
      bench.calls[0].answer(prompt(line));
      await settle();
      const literal = ['literal', 'demo-1', line];
      expect(bench.inputs).toEqual([literal]);
      terminal.screen = screen(partial);
      return { id, terminal, literal, line };
    }

    it.each([
      [2, partial, short],
      [10, short, [first, 'b'.repeat(94)]],
    ])('presses Enter once when Antigravity finishes drawing on read %i', async (reading, prefix, rows) => {
      const { id, terminal, literal, line } = await typing(rows);
      terminal.screen = screen(prefix);
      await bench.advance((reading - 1) * 100);
      expect(bench.inputs).toEqual([literal]);
      terminal.screen = screen(rows);
      await bench.advance(100);
      expect(bench.inputs).toEqual([literal, ENTER]);
      terminal.screen = agentScreen('agy', { transcript: ['⣻  Generating... 13s'] });
      terminal.screen.rows[terminal.screen.rows.length - 1] = 'esc to cancel     Gemini 3.8 Flash · medium';
      await bench.advance(1_000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
      expect(bench.inputs).toEqual([literal, ENTER]);
    });

    it('logs only counts for a hidden space and the completed delivery, with no extra writes', async () => {
      const rows = ['a'.repeat(171), 'b'.repeat(90)];
      const { terminal, literal } = await typing(rows);
      terminal.screen = screen([rows[0] + ' ']);
      await bench.advance(100);
      expect(bench.inputs).toEqual([literal]);
      terminal.screen = screen(rows);
      await bench.advance(100);
      expect(bench.inputs).toEqual([literal, ENTER]);
      const echoes = bench.logged('driver.echo');
      expect(echoes).toMatchObject([
        { seq: 1, reading: 1, elapsedMs: 100, typed: 262, inputChars: 171, matched: 171, cursorDelta: 1, prefix: 1, exact: 0 },
        { seq: 1, reading: 2, elapsedMs: 200, typed: 262, inputChars: 261, matched: 262, cursorDelta: 0, prefix: 0, exact: 1 },
      ]);
      expect(JSON.stringify(echoes)).not.toMatch(/aaaaaa|bbbbbb|shortcuts|Gemini|parser test/);
    });

    it('distinguishes mismatches and the first changed footer row without including text', async () => {
      const { terminal, literal } = await typing();
      terminal.screen = screen(['aaa private edit']);
      terminal.screen.rows[31] = 'private warning';
      await bench.advance(100);
      const echoes = bench.logged('driver.echo');
      expect(echoes).toMatchObject([{ matched: 3, prefix: 0, exact: 0, footerDiffersAt: 2 }]);
      expect(JSON.stringify(echoes)).not.toContain('private');
      expect(bench.inputs).toEqual([literal]);
    });

    it('reads the two-row intermediate frame of a split 413-character prompt', async () => {
      const line = 'a'.repeat(179) + ' ' + 'b'.repeat(179) + ' ' + 'c'.repeat(53);
      const screen = draft => agentScreen('agy', { width: 186, height: 45, draft });
      const terminal = bench.terminals.add('demo-1', { command: 'agy', screen: screen(null) });
      await deciding('demo-1', { agentCli: 'agy' });
      bench.calls[0].answer(prompt(line));
      await bench.advance(50);
      terminal.screen = screen(['a'.repeat(179), 'b'.repeat(179) + ' ']);
      await bench.advance(100);
      terminal.screen = screen(line);
      await bench.advance(200);
      expect(bench.inputs.map(([name]) => name)).toEqual(['literal', 'literal', 'enter']);
      expect(bench.inputs.slice(0, 2).map(input => input[2]).join('')).toBe(line);
    });

    it('uses whole milliseconds for observations from the production monotonic clock', async () => {
      const { terminal, literal } = await typing();
      const now = bench.clock.now;
      bench.clock.now = () => now() + 0.375;
      await bench.advance(100);
      terminal.screen = screen(short);
      await bench.advance(100);
      expect(bench.logged('driver.echo')).toMatchObject([{ elapsedMs: 100 }, { elapsedMs: 200 }]);
      expect(bench.inputs).toEqual([literal, ENTER]);
    });

    it.each([399, 400, 401, 413])('proves all %i characters across a write boundary without resending any part', async length => {
      const line = 'x'.repeat(length);
      const terminal = bench.terminals.add('demo-1', { command: 'agy', width: 186 });
      await deciding('demo-1', { agentCli: 'agy' });
      bench.calls[0].answer(prompt(line));
      await settle();
      terminal.screen = agentScreen('agy', { width: 186, draft: line.slice(0, length - 2) });
      await bench.advance(length > 400 ? 150 : 100);
      expect(bench.inputs.map(entry => entry[2])).toEqual(length > 400 ? [line.slice(0, 400), line.slice(400)] : [line]);
      terminal.screen = null;
      await bench.advance(100);
      expect(bench.inputs.filter(([name]) => name === 'enter')).toEqual([ENTER]);
    });

    it('records draft shape, shortcut removal and the first footer mismatch without terminal text', async () => {
      const { terminal } = await typing();
      terminal.screen.rows[31] = 'Unexpected warning';
      await bench.advance(100);
      expect(bench.logged('driver.echo')).toMatchObject([{
        inputKind: 'draft', inputRows: 1, lastRowChars: 155, cursorColumn: 157, footerDiffersAt: 2,
        footerBeforeChars: 189, footerAfterChars: 18, hintRemoved: 1, prefix: 1, exact: 0,
      }]);
    });

    it('stops on a shrinking prefix even if later text would have matched', async () => {
      const { id, terminal, literal } = await typing();
      await bench.advance(100);
      terminal.screen = screen([first.slice(0, 150)]);
      await bench.advance(100);
      terminal.screen = screen(short);
      await bench.advance(200);
      expect(bench.inputs).toEqual([literal]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it('blocks a persistent Antigravity prefix on the tenth read without retyping', async () => {
      const { id, literal, line } = await typing();
      await bench.advance(999);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'pending']]]);
      await bench.advance(1);
      expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', line, 'unconfirmed']));
      expect(bench.logged('driver.input_doubted')).toMatchObject([{ by: 'input' }]);
      expect(bench.inputs).toEqual([literal]);
    });

    it.each([
      ['an edit', terminal => { terminal.screen = screen(['different text']); }],
      ['a moved cursor', terminal => { terminal.screen.cursorColumn -= 1; }],
      ['new output', terminal => { terminal.screen.rows[0] = 'New question'; }],
      ['a changed footer', terminal => { terminal.screen.rows[31] = 'Different mode'; }],
      ['owner input', () => { bench.engine.ownerInput('demo-1', 'x'); }],
    ])('stops on %s while Antigravity draws the draft', async (_name, change) => {
      const { id, terminal, literal } = await typing();
      await bench.advance(100);
      expect(stored(id).question).toBeNull();
      change(terminal);
      await bench.advance(100);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
      terminal.screen = screen(short);
      await bench.advance(1_000);
      expect(bench.inputs).toEqual([literal]);
    });
  });

  describe('delayed Codex input', () => {
    const line = 'Check how the parser handles a long line that wraps across two rows and report the result.';
    const literal = ['literal', 'demo-1', line];

    // Codex accepted the literal, but tmux still shows the original empty prompt.
    async function waitingForEcho() {
      const terminal = bench.terminals.add('demo-1', { screen: agentScreen('codex') });
      const { id } = await deciding();
      bench.calls[0].answer(prompt(line));
      await bench.advance(100);
      expect(terminal.draft).toBe(line);
      expect(bench.inputs).toEqual([literal]);
      return { terminal, id };
    }

    it.each([2, 10])('lets a wrapped draft settle before Enter when it appears on reading %i', async reading => {
      const { terminal, id } = await waitingForEcho();
      await bench.advance((reading - 2) * 100);
      expect(bench.inputs).toEqual([literal]);
      terminal.screen = null;
      // Codex can still turn Enter into a newline just after it displays the draft.
      await bench.advance(199);
      expect(bench.inputs).toEqual([literal]);
      await bench.advance(1);
      expect(bench.inputs).toEqual([literal, ENTER]);
      await bench.advance(1_000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
      expect(bench.inputs).toEqual([literal, ENTER]);
    });

    it('presses Enter once when Codex first draws only the start of the line', async () => {
      const { terminal, id } = await waitingForEcho();
      // Live Codex 0.180 draws a long line one character at a time, then the rest.
      terminal.screen = agentScreen('codex', { draft: line[0] });
      await bench.advance(200);
      expect(bench.inputs).toEqual([literal]);
      terminal.screen = null;
      await bench.advance(199);
      expect(bench.inputs).toEqual([literal]);
      await bench.advance(1);
      expect(bench.inputs).toEqual([literal, ENTER]);
      await bench.advance(1_000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
    });

    it.each(['above', 'below', 'settling'])('does not look past a conflicting Codex prefix (%s)', async where => {
      const { terminal, id } = await waitingForEcho();
      if (where === 'settling') {
        terminal.screen = null;
        await bench.advance(100);
      }
      terminal.screen = agentScreen('codex', { draft: 'Check' });
      if (where === 'above') terminal.screen.rows[0] = 'Warning';
      if (where === 'below') terminal.screen.rows[23] = 'Warning';
      await bench.advance(100);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
      terminal.screen = null;
      await bench.advance(300);
      expect(bench.inputs).toEqual([literal]);
    });

    it('stops if an already visible Codex prefix returns to empty', async () => {
      const { terminal, id } = await waitingForEcho();
      terminal.screen = agentScreen('codex', { draft: 'Check' });
      await bench.advance(100);
      terminal.screen = agentScreen('codex');
      await bench.advance(100);
      terminal.screen = null;
      await bench.advance(300);
      expect(bench.inputs).toEqual([literal]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it('blocks when Codex keeps only the start of the line through the last reading', async () => {
      const { terminal, id } = await waitingForEcho();
      terminal.screen = agentScreen('codex', { draft: line[0] });
      await bench.advance(899);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'pending']]]);
      await bench.advance(1);
      expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', line, 'unconfirmed']));
      expect(bench.inputs).toEqual([literal]);
    });

    it('presses Enter once when Codex still shows its placeholder after the line was typed', async () => {
      const { terminal, id } = await waitingForEcho();
      // Live Codex 0.180 can leave "Ask Codex to do anything" on screen while the cursor has already moved.
      const placeholder = agentScreen('codex', { draft: 'Ask Codex to do anything' });
      placeholder.cursorColumn = 53;
      terminal.screen = placeholder;
      await bench.advance(200);
      expect(bench.inputs).toEqual([literal]);
      terminal.screen = null;
      await bench.advance(199);
      expect(bench.inputs).toEqual([literal]);
      await bench.advance(1);
      expect(bench.inputs).toEqual([literal, ENTER]);
      await bench.advance(1_000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
    });

    it('withholds Enter if a verified draft changes while it settles', async () => {
      const { terminal, id } = await waitingForEcho();
      terminal.screen = null;
      await bench.advance(100);
      terminal.draft += 'x';
      await bench.advance(100);
      expect(bench.inputs).toEqual([literal]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it('waits through nine empty readings and blocks on the tenth without retyping', async () => {
      const { terminal, id } = await waitingForEcho();
      await bench.advance(899);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', line, 'pending']]]);
      await bench.advance(1);
      expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', line, 'unconfirmed']));
      terminal.screen = null;
      await bench.advance(2_000);
      expect(bench.inputs).toEqual([literal]);
    });

    it.each([
      ['a different draft', terminal => { terminal.screen = agentScreen('codex', { draft: 'different text' }); }],
      ['new output above the empty input', terminal => { terminal.screen = agentScreen('codex', { transcript: ['• New question'] }); }],
      ['owner input', terminal => { bench.engine.ownerInput('demo-1', 'x'); terminal.screen = null; }],
      ['a cancelled terminal close', async terminal => {
        await bench.deletion.closing('demo-1');
        bench.deletion.kept('demo-1');
        terminal.screen = null;
      }],
    ])('stops on %s even if the expected draft appears later', async (_name, change) => {
      const { terminal, id } = await waitingForEcho();
      expect(stored(id).question).toBeNull();
      await change(terminal);
      await bench.advance(100);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
      terminal.screen = null;
      await bench.advance(2_000);
      expect(bench.inputs).toEqual([literal]);
    });
  });

  describe('a line of more than 400 characters', () => {
    const LONG = 'show each test failing before the fix and passing after '.repeat(17).trim();
    const typed = () => bench.inputs.filter(([name]) => name === 'literal').map(([, , text]) => text);
    const answered = async () => { bench.terminals.add('demo-1'); const { id } = await deciding(); bench.calls[0].answer(prompt(LONG)); await settle(); return id; };

    it('asks before reserving or typing even a prefix of an unsplittable line', async () => {
      bench.terminals.add('demo-1');
      const { id } = await deciding();
      bench.calls[0].answer(prompt('x'.repeat(550) + '/'.repeat(850) + 'b'));
      await settle();
      expect(bench.inputs).toEqual([]);
      expect(stored(id)).toEqual(blockedWith(NO_DECISION));
      expect(bench.store.get(id).promptsSent).toBe(0);
    });

    it('is typed in pieces and sent once', async () => {
      const id = await answered();
      expect(typed()).toHaveLength(1);
      for (let step = 0; step < 4; step += 1) await bench.advance(100);
      expect(typed()).toHaveLength(3);
      expect(typed().join('')).toBe(LONG);
      expect(bench.inputs.filter(([name]) => name === 'enter')).toHaveLength(1);
      expect(stored(id)).toMatchObject({ state: 'driving', question: null });
    });

    const hover = '\x1b[<35;55;8M';
    const colour = '\x1b]11;rgb:ffff/eeee/aaaa\x1b\\';
    const splitPrompt = async data => {
      bench.terminals.add('demo-1');
      const { id } = await deciding();
      bench.calls[0].answer(prompt('a'.repeat(450)));
      await settle();
      expect(typed()).toEqual(['a'.repeat(400)]);
      bench.engine.ownerInput('demo-1', data);
      await bench.advance(1_000);
      return id;
    };

    it.each([hover, colour, '\x1b[I', hover + colour + '\x1b[O'])(
      'finishes a split prompt once when the terminal reports %j between pieces', async data => {
        const id = await splitPrompt(data);
        expect(typed().map(piece => piece.length)).toEqual([400, 50]);
        expect(bench.inputs.filter(([name]) => name === 'enter')).toHaveLength(1);
        expect(stored(id)).toMatchObject({ state: 'driving', question: null });
      });

    it.each([
      'x', '\r', '\x1b[A', '\x1b[200~paste\x1b[201~', hover + 'x', 'x' + hover, colour + '\r',
      '\x1b[<0;55;8M', '\x1b[<0;55;8m', '\x1b[<1;55;8M', '\x1b[<2;55;8M', '\x1b[<32;55;8M',
      '\x1b[<64;55;8M', '\x1b[<35;55;8', '\x1b]11;rgb:ffff/', '\x1b]0;title\x07',
    ])('stops a split prompt on intentional or ambiguous input %j', async data => {
      const id = await splitPrompt(data);
      expect(bench.inputs).toEqual([['literal', 'demo-1', 'a'.repeat(400)]]);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it('stops between two pieces when its owner switches it off', async () => {
      const id = await answered();
      await bench.engine.stopByOwner(id, { traceId: 'trace-1' });
      await bench.advance(40_000);
      expect(typed()).toHaveLength(1);
      expect(bench.inputs.some(([name]) => name === 'enter')).toBe(false);
    });

    it('presses no Enter when a later piece fails', async () => {
      const id = await answered();
      reads().before = async name => { if (name === 'literal') throw new Error('tmux: no server'); };
      await bench.advance(40_000);
      expect(bench.inputs.some(([name]) => name === 'enter')).toBe(false);
      expect(stored(id)).toMatchObject({ state: 'driving', question: UNCONFIRMED });
    });
  });

  // Claude Code shows only some rows of a long draft, so each piece is read back before it scrolls out of sight.
  describe('a line that scrolls in the input of Claude Code', () => {
    const LONG = 'show each test in server/terminal-driver/turn.js failing before the fix and passing after '.repeat(11).trim();
    const typed = () => bench.inputs.filter(([name]) => name === 'literal').map(([, , text]) => text);
    const entered = () => bench.inputs.filter(([name]) => name === 'enter').length;
    const answered = async () => {
      const terminal = bench.terminals.add('demo-1', { command: 'claude', width: 48, inputRows: 3 });
      const { id } = await deciding('demo-1', { agentCli: 'claude' });
      return { terminal, id, answer: async () => { bench.calls[0].answer(prompt(LONG)); await settle(); } };
    };
    /** Runs `act` once, right after this many pieces arrived. */
    const afterPiece = (count, act) => { reads().after = async name => { if (name === 'literal' && typed().length === count) act(); }; };

    it.each(['edit', 'disabled', 'foreign program'])('stops on an intervening %s before typing any further Claude pieces', async kind => {
      const { terminal, id, answer } = await answered();
      await answer();
      if (kind === 'edit') terminal.screen = agentScreen('claude', { width: 48, draft: 'someone else' });
      if (kind === 'disabled') terminal.inMode = true;
      if (kind === 'foreign program') {
        terminal.command = 'zsh';
        terminal.screen = agentScreen('claude', { width: 48, draft: typed()[0] });
      }
      await bench.advance(100);
      terminal.screen = null;
      terminal.command = 'claude';
      terminal.inMode = false;
      await bench.advance(3000);
      expect(typed()).toHaveLength(1);
      expect(entered()).toBe(0);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it.each(['permission', 'conversation'])('stops before the next piece on a transient Claude %s change', async where => {
      const { terminal, id, answer } = await answered();
      await answer();
      terminal.screen = agentScreen('claude', { width: 48, draft: typed()[0] });
      if (where === 'permission') terminal.screen.rows[23] = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
      else terminal.screen.rows[0] = 'Someone else started a task';
      await bench.advance(100);
      terminal.screen = null;
      await bench.advance(5000);
      expect(typed()).toHaveLength(1);
      expect(entered()).toBe(0);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
      expect(bench.logged('driver.input_doubted')).toMatchObject([{ by: where === 'permission' ? 'below' : 'above' }]);
    });

    it('does not retry a regressed Claude draft after the last piece has already been proved', async () => {
      const terminal = bench.terminals.add('demo-1', { command: 'claude' });
      const { id } = await deciding('demo-1', { agentCli: 'claude' });
      bench.calls[0].answer(prompt(QUESTION));
      await bench.advance(100);
      terminal.screen = agentScreen('claude', { draft: 'Which' });
      await bench.advance(100);
      terminal.screen = null;
      await bench.advance(400);
      expect(entered()).toBe(0);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it('is read back piece by piece and sent once', async () => {
      const { id, answer } = await answered();
      await answer();
      await bench.advance(20_000);
      expect(typed().join('')).toBe(LONG);
      expect(typed().length).toBeGreaterThan(10);
      expect(entered()).toBe(1);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', LONG, 'sent']]]);
      expect(bench.logged('driver.input_doubted')).toEqual([]);
    });

    it('is not sent, and typed no further, once something else got in', async () => {
      const { terminal, id, answer } = await answered();
      afterPiece(5, () => { terminal.draft += 'x'; });
      await answer();
      await bench.advance(40_000);
      expect(typed()).toHaveLength(5);
      expect(entered()).toBe(0);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
      // The log says what the last reading showed: the pane, what was typed, and the draft in sight. Numbers only.
      const [{ driverId, sessionId, time, ...logged }] = bench.logged('driver.input_doubted');
      expect({ driverId, sessionId }).toEqual({ driverId: id, sessionId: 'demo-1' });
      expect(logged).toEqual({ seq: 1, by: 'input', columns: 48, rows: 24, typed: typed().join('').length, inputRows: 3, inputChars: expect.any(Number), aboveRows: expect.any(Number) });
      for (const value of [logged.inputChars, logged.aboveRows]) expect(Number.isSafeInteger(value)).toBe(true);
    });

    it('waits for a piece that is drawn late, and no longer than a second', async () => {
      const { terminal, id, answer } = await answered();
      const drawnAfter = ms => { terminal.screen = agentScreen('claude', { transcript: terminal.transcript, width: 48, inputRows: 3, draft: typed().slice(0, -1).join('') }); bench.clock.setTimeout(() => { terminal.screen = null; }, ms); };
      afterPiece(5, () => drawnAfter(850));
      await answer();
      await bench.advance(20_000);
      expect(entered()).toBe(1);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', LONG, 'sent']]]);
    });

    it('allows a matching partial piece that scrolls only previously proved text out of view', async () => {
      const { terminal, id, answer } = await answered();
      afterPiece(12, () => {
        terminal.screen = agentScreen('claude', { width: 48, inputRows: 3, draft: typed().join('').slice(0, -3) });
        bench.clock.setTimeout(() => { terminal.screen = null; }, 150);
      });
      await answer();
      await bench.advance(10000);
      expect(bench.logged('driver.echo')[0]).toMatchObject({ inputKind: 'scrolled', prefix: 1, piece: 1, exact: 0 });
      expect(typed().join('')).toBe(LONG);
      expect(entered()).toBe(1);
      expect(bench.record(id)[2][0][3]).toBe('sent');
    });

    it('is given up when a piece is not drawn at all', async () => {
      const { terminal, id, answer } = await answered();
      afterPiece(5, () => { terminal.screen = agentScreen('claude', { transcript: terminal.transcript, width: 48, inputRows: 3, draft: typed().slice(0, -1).join('') }); });
      await answer();
      await bench.advance(3_000);
      expect(typed()).toHaveLength(5);
      expect(entered()).toBe(0);
      expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    });

    it('stops between two pieces when its owner switches it off here too', async () => {
      const { id, answer } = await answered();
      await answer();
      await bench.advance(250);
      const count = typed().length;
      expect(count).toBeGreaterThan(1);
      await bench.engine.stopByOwner(id, { traceId: 'trace-1' });
      await bench.advance(40_000);
      expect([typed().length, entered()]).toEqual([count, 0]);
    });

    it('ends with its terminal between two pieces', async () => {
      const { id, answer } = await answered();
      afterPiece(3, () => { bench.terminals.remove('demo-1'); });
      await answer();
      await bench.advance(5_000);
      expect([typed().length, entered()]).toEqual([3, 0]);
      expect(stored(id)).toEqual(stoppedWith('session_ended', SESSION_ENDED));
    });
  });

  it('checks a Codex draft twice 100 ms apart, presses Enter once and sees the agent start', async () => {
    const { id } = await deciding();
    const order = [];
    for (const name of ['reserve', 'accept']) bench.faulty[name] = (...args) => { order.push(name); return bench.store[name](...args); };
    reads().before = async name => { order.push(name === 'read' ? 'read' : `${name}@${bench.clock.now()}`); };
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'pending']]]);
    await bench.advance(199);
    expect(bench.inputs).toEqual([LITERAL]);
    await bench.advance(1);
    expect(bench.inputs).toEqual([LITERAL, ENTER]);
    await bench.advance(999);
    expect(bench.store.get(id).pending).toBe(true);
    await bench.advance(1);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'sent']]]);
    expect(order).toEqual(['read', 'reserve', 'read', 'literal@5000', 'read', 'read', 'enter@5200', 'read', 'accept']);
    expect(bench.logged('driver.turn').map(({ seq, action, status }) => [seq, action, status])).toEqual([[1, 'prompt', 'pending'], [1, 'prompt', 'sent']]);
  });

  it.each([[1, 'sent'], [29, 'sent'], [30, 'sent']])('accepts work first seen %i seconds after Enter', async (seconds, status) => {
    const { id } = await deciding();
    bench.terminals.get('demo-1').onEnter = terminal => { terminal.transcript.push('• Queued'); };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(200 + seconds * 1_000 - 1);
    expect(bench.store.get(id).pending).toBe(true);
    bench.terminals.get('demo-1').working = true;
    await bench.advance(1);
    expect(bench.record(id)[2][0][3]).toBe(status);
    expect(bench.inputs).toEqual([LITERAL, ENTER]);
  });

  it.each(['newline', 'shorter', 'edit', 'owner', 'transient', 'extra row', 'cursor', 'delayed work'])(
    'checks the Grok draft after Enter without resubmitting (%s)', async scenario => {
      const lines = ['a'.repeat(169), 'b'.repeat(20) + '.'];
      const line = lines.join(' ');
      const view = (body, working = false) => {
        const hints = working ? 'Ctrl+c:cancel  │  ' : body[0] ? 'Enter:send  │  Opt+Enter:newline  │  ' : '';
        return {
          width: 186, cursorRow: 40, cursorColumn: 6 + body.at(-1).length,
          rows: [
            '', '  [Sidebar] main ~/work/demo    14k / 256k', '', '  Worked for 12s',
            ...Array(36 - body.length).fill(''),
            '  ╭' + '─'.repeat(180) + '╮',
            ...body.map((text, i) => (i ? '  │   ' : '  │ ❯ ') + text.padEnd(177) + '│'),
            '  ╰' + ' Grok 4.7 (medium) · default ─'.padStart(180, '─') + '╯',
            '', ('  ' + hints + 'Shift+Tab:mode  │  Ctrl+x:shortcuts').padEnd(175) + '[unified]', '',
          ],
        };
      };
      const terminal = bench.terminals.add('demo-1', { command: 'agent-host-2.0.', screen: view(['']) });
      const { id } = await deciding('demo-1', { agentCli: 'grok' });
      reads().after = async op => {
        if (op === 'literal') terminal.screen = view(lines);
        if (op !== 'enter') return;
        terminal.screen = view([...lines, '']);
        if (scenario === 'edit') terminal.screen = view([lines[0], 'changed', '']);
        if (scenario === 'shorter') terminal.screen = view([lines[0]]);
        if (scenario === 'extra row') terminal.screen = view([...lines, '', '']);
        if (scenario === 'cursor') terminal.screen.cursorColumn++;
      };
      bench.calls[0].answer(prompt(line));
      await bench.advance(2_000);
      expect(bench.inputs).toEqual([['literal', 'demo-1', line], ENTER]);
      if (scenario === 'owner') bench.engine.ownerInput('demo-1', 'x');
      if (scenario === 'transient') terminal.screen = view(['']);
      await bench.advance(2_000);
      if (scenario === 'transient') terminal.screen = view([...lines, '']);
      await bench.advance(26_099);
      expect(bench.store.get(id).pending).toBe(true);
      if (scenario === 'delayed work') terminal.screen = view([''], true);
      await bench.advance(1);
      if (scenario === 'delayed work') {
        expect(bench.record(id)[2][0][3]).toBe('sent');
        expect(bench.logged('driver.echo')).toEqual([]);
        return;
      }
      const specific = scenario === 'newline';
      expect(stored(id)).toEqual(blockedWith(specific
        ? 'Grok still shows the prompt with a blank line after it. Check the draft before continuing.'
        : 'No work or dialog was observed within 30 seconds. Check the terminal before continuing.'));
      expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', line, 'not_accepted']));
      const echoes = bench.logged('driver.echo');
      expect(echoes).toEqual([expect.objectContaining({
        seq: 1, agentCli: 'grok', afterEnter: 1, reading: 30, elapsedMs: 30_000,
        typed: 191, retainedNewline: Number(specific), ownerTyped: Number(scenario === 'owner'),
      })]);
      if (scenario === 'shorter') expect(echoes[0]).toMatchObject({ matched: 169, prefix: 1, exact: 0 });
      if (specific) expect(echoes[0]).toMatchObject({ inputKind: 'draft', inputRows: 3, lastRowChars: 0, cursorColumn: 6 });
      expect(JSON.stringify(echoes)).not.toContain(lines[0]);
      await bench.advance(60_000);
      expect(bench.inputs).toEqual([['literal', 'demo-1', line], ENTER]);
    },
  );

  it('gives up at thirty seconds, and presses Enter no second time', async () => {
    const { id } = await deciding();
    bench.terminals.get('demo-1').onEnter = 'ignore';
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(30_199);
    expect(bench.store.get(id).pending).toBe(true);
    await bench.advance(1);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'not_accepted']));
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([LITERAL, ENTER]);
    expect(bench.logged('driver.turn').slice(-2)).toEqual([expect.objectContaining({ seq: 1, status: 'not_accepted' }), expect.objectContaining({ seq: 2, action: 'ask_owner', status: 'applied' })]);
  });

  it('takes a dialog for a start and leaves it to the owner', async () => {
    const { id } = await deciding();
    bench.terminals.get('demo-1').onEnter = terminal => { terminal.screen = { rows: ['› 1. Yes, proceed (y)', '  2. No', '', '  Press enter to confirm or esc to cancel'], cursorRow: 0, cursorColumn: 2 }; };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'sent']]]);
    expect(bench.inputs).toEqual([LITERAL, ENTER]);
    expect(bench.calls).toHaveLength(1);
  });

  it('asks the owner instead of repeating the last prompt', async () => {
    const { id } = await deciding();
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(1_200);
    bench.terminals.answer('demo-1', 'Line 12');
    await bench.advance(10_000);
    expect(bench.calls[1].packet.turns).toEqual([{ seq: 1, action: 'prompt', prompt: QUESTION, reason: 'Evidence is missing' }]);
    bench.calls[1].answer(prompt('WHICH log   line shows it?'));
    await settle();
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'sent']));
    expect(stored(id)).toEqual(blockedWith('The next prompt repeated the last one.'));
    expect(bench.inputs).toEqual([LITERAL, ENTER]);
  });

  it('never presses Enter for a prompt the agent collapses, which cannot be proved', async () => {
    const { id } = await deciding();
    reads().after = async name => { if (name === 'literal') bench.terminals.get('demo-1').draft = '[Pasted Content 24 chars]'; };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'unconfirmed']));
    expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    expect(bench.inputs).toEqual([LITERAL]);
  });

  const FOREIGN = {
    'one more key in the input': terminal => { terminal.draft += 'x'; },
    'the owner sent it': terminal => { terminal.draft = null; terminal.working = true; },
    'a dialog': terminal => { terminal.screen = { rows: ['› 1. Yes, proceed (y)', '  2. No', '', '  Press enter to confirm or esc to cancel'], cursorRow: 0, cursorColumn: 2 }; },
    'new output': terminal => { terminal.transcript.push('• A background job ended'); },
    'a mode': terminal => { terminal.inMode = true; },
    'a shell': terminal => { Object.assign(terminal, SHELL); },
    'no echo at all': terminal => { terminal.draft = null; },
  };
  it.each(Object.keys(FOREIGN))('does not press Enter after %s', async name => {
    const { id } = await deciding();
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(50);
    FOREIGN[name](bench.terminals.get('demo-1'));
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([LITERAL]);
    const turns = askedAfter([1, 'prompt', QUESTION, 'unconfirmed'])[2];
    // The owner is asked in every case. A lost agent then ends the driver, and one at work lets it go on.
    if (name === 'a shell') expect([bench.record(id)[2], stored(id)]).toEqual([turns, stoppedWith('session_ended', SESSION_ENDED)]);
    else expect([bench.record(id)[2], stored(id)]).toEqual([turns, blockedWith(name === 'the owner sent it' ? null : UNCONFIRMED)]);
    expect(bench.logged('driver.blocked')).toHaveLength(1);
  });

  it('types nothing when the terminal changed right after the prompt was stored', async () => {
    const { id } = await deciding();
    bench.faulty.reserve = (...args) => { const result = bench.store.reserve(...args); bench.terminals.get('demo-1').draft = 'my own words'; return result; };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([]);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'unconfirmed']));
    expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    expect(bench.terminals.get('demo-1').draft).toBe('my own words');
    expect(bench.store.history(id).turns.at(-1).reason).toBe('The terminal changed before the driver could type this prompt. The driver left the input untouched.');
  });

  it.each([['literal', [LITERAL]], ['enter', [LITERAL, ENTER]]])('leaves a failed %s unconfirmed and types no more', async (name, inputs) => {
    const { id } = await deciding();
    reads().after = async operation => { if (operation === name) throw Object.assign(new Error('invented'), { code: 'TMUX_FAILED' }); };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.inputs).toEqual(inputs);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'unconfirmed']));
    // The Enter arrived although tmux said otherwise, and the agent at work answers the question.
    expect(stored(id)).toEqual(blockedWith(name === 'enter' ? null : UNCONFIRMED));
    expect(bench.store.history(id).turns.at(-1).reason).toBe('The prompt may still stand in the terminal');
  });

  it.each([['the check after typing', 100, [LITERAL]], ['the confirmation', 1_200, [LITERAL, ENTER]]])('leaves the prompt unconfirmed when %s cannot be read, or the terminal ended by then', async (_name, ms, inputs) => {
    const { id } = await deciding();
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(ms - 1);
    reads().before = async () => { throw Object.assign(new Error('invented'), { code: 'TMUX_FAILED' }); };
    await bench.advance(1);
    expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    expect(bench.inputs).toEqual(inputs);
    expect(bench.store.history(id).turns.at(-1).reason).toBe(ms === 100
      ? 'The driver could not read the terminal, so it paused before pressing Enter.'
      : 'The prompt may still stand in the terminal');
    reads().before = async () => {};
    const second = bench.drive('demo-2');
    await bench.advance(5_000);
    bench.calls[1].answer(prompt(QUESTION));
    await bench.advance(ms - 1);
    bench.terminals.remove('demo-2');
    await bench.advance(1);
    expect(bench.record(second.id)).toEqual(['stopped', 'session_ended', [[1, 'prompt', QUESTION, 'unconfirmed']]]);
  });

  it('ignores a scheduled reading that began before the turn and ends after it', async () => {
    const { id } = await deciding();
    const late = deferred();
    reads().before = async () => { reads().before = async () => {}; await late.promise; };
    await bench.advance(5_000);
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(1_200);
    expect(bench.record(id)[2]).toEqual([[1, 'prompt', QUESTION, 'sent']]);
    late.reject(Object.assign(new Error('invented'), { code: 'TMUX_FAILED' }));
    await settle();
    expect(stored(id).state).toBe('driving');
  });

  it('ends at the second shell in a row after Enter', async () => {
    const { id } = await deciding();
    bench.terminals.get('demo-1').onEnter = terminal => { Object.assign(terminal, SHELL); };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(1_200);
    expect(stored(id).state).toBe('driving');
    await bench.advance(1_000);
    expect(bench.record(id)).toEqual(['stopped', 'session_ended', [[1, 'prompt', QUESTION, 'unconfirmed']]]);
  });
});

describe('3.6 what changes between the typed line and Enter', () => {
  const LINE = 'Check this';
  const turnWith = async change => {
    const terminal = bench.terminals.add('demo-1', { transcript: ['• The parser test fails on line 12.', '• It prints 4.'] });
    const { id } = await deciding();
    reads().after = async name => { if (name === 'literal') change(terminal); };
    bench.calls[0].answer(prompt(LINE));
    await settle();
    await bench.advance(100);
    await bench.advance(40_000);
    return { id, terminal };
  };

  it('presses Enter when nothing else did', async () => {
    const { id } = await turnWith(() => {});
    expect(bench.inputs).toEqual([['literal', 'demo-1', LINE], ['enter', 'demo-1']]);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', LINE, 'sent']]]);
  });

  it.each([
    ['a shortened row', terminal => { terminal.transcript[0] = '• The parser test'; }], ['an erased transcript', terminal => { terminal.transcript = []; }], ['one erased row', terminal => { terminal.transcript.pop(); }],
    ['new output', terminal => { terminal.transcript.push('• Another job'); }], ['other output in its place', terminal => { terminal.transcript = ['• Another job']; }],
    ['a trailing space', terminal => { terminal.draft += ' '; }], ['several trailing spaces', terminal => { terminal.draft += '   '; }], ['a trailing no-break space', terminal => { terminal.draft += '\u00a0'; }],
    ['a key', terminal => { terminal.draft += 'x'; }], ['a leading space', terminal => { terminal.draft = [` ${terminal.draft}`]; }], ['a space inside', terminal => { terminal.draft = 'Check  this'; }], ['a deleted character', terminal => { terminal.draft = terminal.draft.slice(0, -1); }],
  ])('leaves the line unconfirmed and never presses Enter after %s', async (name, change) => {
    const { id } = await turnWith(change);
    const by = /row|transcript|output/.test(name) ? 'above' : 'input';
    // Beside the check that failed, the line says what differed between the two readings: in numbers, never in terminal text.
    const [{ time, ...logged }, ...more] = bench.logged('driver.input_doubted');
    const { columnsBefore, columnsAfter, rowsBefore, rowsAfter, aboveBefore, aboveAfter, grown, differsAt, ...identity } = logged;
    expect(more).toEqual([]);
    expect(time).toEqual(expect.any(String));
    expect(identity).toEqual({ driverId: id, sessionId: 'demo-1', seq: 1, by });
    expect({ columnsBefore, columnsAfter, rowsBefore, rowsAfter }).toEqual({ columnsBefore: 80, columnsAfter: 80, rowsBefore: 24, rowsAfter: 24 });
    for (const count of [aboveBefore, aboveAfter, grown]) expect(Number.isSafeInteger(count)).toBe(true);
    expect(differsAt === null || Number.isSafeInteger(differsAt)).toBe(true);
    if (name === 'a shortened row') expect({ aboveBefore, aboveAfter, grown, differsAt }).toEqual({ aboveBefore: 20, aboveAfter: 21, grown: 0, differsAt: 3 });
    expect(bench.store.history(id).turns.at(-1).reason).toBe(by === 'above'
      ? 'The text above the input changed, so the driver paused before pressing Enter.'
      : 'The driver could not verify the draft against the prompt, so it paused before pressing Enter.');
    expect(bench.inputs).toEqual([['literal', 'demo-1', LINE]]);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', LINE, 'unconfirmed']));
    expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
  });
});

describe('3.6 the spaces around a break in the typed line', () => {
  const FIRST = `Inspect ${'a'.repeat(69)}`;
  const turnShowing = async draft => {
    bench.terminals.add('demo-1', {});
    const { id } = await deciding();
    const terminal = bench.terminals.get('demo-1');
    reads().after = async name => {
      if (name === 'literal') terminal.screen = agentScreen('codex', { draft });
      if (name === 'enter') terminal.screen = null;
    };
    bench.calls[0].answer(prompt(`${FIRST} tests`));
    await settle();
    await bench.advance(1_200);
    return id;
  };

  it.each([['is not drawn', [FIRST, 'tests']], ['opens the next row', [FIRST, ' tests']]])('presses Enter when the space %s', async (_name, draft) => {
    const id = await turnShowing(draft);
    expect(bench.inputs.map(([name]) => name)).toEqual(['literal', 'enter']);
    expect(bench.record(id)[2]).toEqual([[1, 'prompt', `${FIRST} tests`, 'sent']]);
  });

  it.each([
    ['a no-break space', '\u00a0'], ['a narrow no-break space', '\u202f'], ['an ideographic space', '\u3000'], ['an em space', '\u2003'], ['a zero-width no-break space', '\ufeff'], ['two spaces', '  '], ['another character', 'x'],
  ].flatMap(([name, gap]) => [
    [`${name} opens the next row`, [FIRST, `${gap}tests`]],
    // Spaces at the end of a row are not captured, so two of them there cannot be seen.
    ...(gap === '  ' ? [] : [[`${name} ends the row`, [FIRST + gap, 'tests']]]),
  ]))('never presses Enter when %s', async (_name, draft) => {
    const id = await turnShowing(draft);
    expect(bench.inputs).toEqual([['literal', 'demo-1', `${FIRST} tests`]]);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', `${FIRST} tests`, 'unconfirmed']));
    expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
  });
});

describe('3.3 Claude at its prompt with work in the background', () => {
  const FOOTER = /⏵⏵/;
  const screenWith = (above, footer) => {
    const screen = agentScreen('claude', { transcript: ['⏺ Done', ...(above === '' ? [] : [above])] });
    return { ...screen, rows: screen.rows.map(row => (FOOTER.test(row) ? row + footer : row)) };
  };
  const drive = async (above, footer) => {
    bench.terminals.add('demo-1', { command: 'claude', screen: screenWith(above, footer), quietSeconds: 600 });
    const driver = bench.drive('demo-1', { agentCli: 'claude' });
    await bench.advance(30_000);
    return driver;
  };

  it.each([
    ['one agent', 'Waiting for 1 background agent', ''], ['two agents', 'Waiting for 2 background agents', ''], ['one agent, as the CLI ends its turn', '✻ Waiting for 1 background agent to finish', ''],
    ['both', '✻ Waiting for 2 background agents to finish', ' · 3 background tasks'],
  ])('neither asks nor types while there is %s, and asks once it is gone', async (_name, above, footer) => {
    const { id } = await drive(above, footer);
    expect(bench.calls).toHaveLength(0);
    expect(bench.inputs).toEqual([]);
    expect(bench.record(id)).toEqual(['driving', null, []]);
    bench.terminals.get('demo-1').screen = screenWith('', '');
    await bench.advance(10_000);
    expect(bench.calls).toHaveLength(1);
  });

  // Claude keeps the task count while typing, but hides its shortcuts.
  const atQuestion = (tasks, over = {}) => {
    const terminal = bench.terminals.add('demo-1', { command: 'claude', transcript: ['⏺ Should I check the logs?'], tasks, ...over });
    reads().before = async name => {
      if (name !== 'read') return;
      const { transcript, draft, working } = terminal;
      terminal.screen = agentScreen('claude', { transcript, draft, working });
      const shortcuts = draft === null ? ' · ← 2 agents · ↓ to manage' : '';
      terminal.screen.rows[terminal.screen.rows.length - 1] = `  ⏵⏵ auto mode on · ${terminal.tasks}${shortcuts}`;
      if (terminal.agentRow) terminal.screen.rows.push('', '  ⏺ main', terminal.agentRow);
    };
    return terminal;
  };

  const reviewer = seconds => `  ◯ review  Checking the diff${(`22h 32m ${seconds}s`).padStart(40)}`;
  it('ignores only the elapsed time of an idle Claude teammate after a day', async () => {
    const teammate = minutes => `  ◯ review  Checking the diff                  1d 0h ${minutes}m`;
    const terminal = atQuestion('2 background tasks', { agentRow: teammate(4) });
    await deciding('demo-1', { agentCli: 'claude' });
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    terminal.agentRow = teammate(5);
    await bench.advance(200);
    expect(bench.inputs).toEqual([['literal', 'demo-1', QUESTION], ['enter', 'demo-1']]);
  });

  it('ignores the ticking Claude agent-list clock through sampling, decision and Enter', async () => {
    const terminal = atQuestion('2 background tasks', { agentRow: reviewer(8) });
    bench.drive('demo-1', { agentCli: 'claude' });
    await settle();
    terminal.agentRow = reviewer(13);
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(1);
    terminal.agentRow = reviewer(14);
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    terminal.agentRow = reviewer(15);
    await bench.advance(200);
    expect(bench.inputs).toEqual([['literal', 'demo-1', QUESTION], ['enter', 'demo-1']]);
  });

  it.each([
    ['agent name', reviewer(14).replace('review', 'build')],
    ['agent status', reviewer(14).replace('◯', '⏺')],
    ['agent description', reviewer(14).replace('diff', 'logs')],
    ['agent row removed', null],
  ])('discards the decision when the Claude agent list changes: %s', async (_name, row) => {
    const terminal = atQuestion('2 background tasks', { agentRow: reviewer(8) });
    const { id } = await deciding('demo-1', { agentCli: 'claude' });
    terminal.agentRow = row;
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    expect(bench.inputs).toEqual([]);
    expect(stored(id).discardCount).toBe(1);
  });

  it('still compares elapsed times in the conversation above the Claude input', async () => {
    const terminal = atQuestion('2 background tasks', { transcript: ['  ⏺ main', reviewer(8)], agentRow: reviewer(8) });
    const { id } = await deciding('demo-1', { agentCli: 'claude' });
    terminal.transcript = ['  ⏺ main', reviewer(13)];
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    expect(stored(id).discardCount).toBe(1);
  });

  it.each(['1 background task', '2 background tasks', '1 shell', '2 shells'])('drives at the empty prompt with %s and confirms only fresh work', async tasks => {
    const terminal = atQuestion(tasks, { onEnter: () => {} });
    const { id } = await deciding('demo-1', { agentCli: 'claude' });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(1_100);
    expect(bench.inputs).toEqual([['literal', 'demo-1', QUESTION], ['enter', 'demo-1']]);
    expect(bench.store.get(id).pending).toBe(true);
    terminal.working = true;
    await bench.advance(1_000);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'sent']]]);
  });

  const wrapped = 'Check the failing job on the local branch and report which test failed. '.repeat(4).trim();
  describe('Claude footer on a short terminal', () => {
    const cycle = ' (shift+tab to cycle)';
    const status = '  dev ~/work/demo Opus 5.6 | ctx: 73% used';
    const mode = '  ⏵⏵ auto mode on';
    const idle = [status, mode + ' · ← 1 agent', '', '  ⏺ main', reviewer(8)];
    const typed = [status, mode + cycle, '', '  ⏺ main'];
    async function sendWithFooter(emptyRows, draftRows, line = wrapped, inputRows = Infinity) {
      const terminal = bench.terminals.add('demo-1', { command: 'claude' });
      reads().before = async name => {
        if (name !== 'read') return;
        const { transcript, draft, working } = terminal;
        const footer = draft === null ? emptyRows : draftRows;
        terminal.screen = agentScreen('claude', { transcript, draft, working, height: 24 - footer.length, inputRows });
        terminal.screen.rows.pop();
        terminal.screen.rows.push(...footer);
      };
      const { id } = await deciding('demo-1', { agentCli: 'claude' });
      bench.calls[0].answer(prompt(line));
      await bench.advance(5_000);
      return { record: bench.record(id), enters: bench.inputs.filter(([name]) => name === 'enter') };
    }

    const sixLines = Array(6).fill('Check each requirement locally and show the test that proves it works.').join(' ');
    const team = [status, mode + cycle + ' · ← 2 agents · ↓ to manage', '', '  ⏺ main', '  ◯ review  Checking the diff                  1d 0h 9m'];
    const bottom = [status, mode + cycle];

    it('presses Enter once after reading all seven lines piecewise when Claude shows only six and clips the list', async () => {
      const line = sixLines + ' Show the full test result and commands for review before any release.';
      const { record, enters } = await sendWithFooter(team, bottom, line, 6);
      expect(enters).toEqual([['enter', 'demo-1']]);
      expect(record).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
    });

    it('presses Enter once when a six-line draft clips the entire idle list including main', async () => {
      const { record, enters } = await sendWithFooter(team, bottom, sixLines);
      expect(enters).toEqual([['enter', 'demo-1']]);
      expect(record).toEqual(['driving', null, [[1, 'prompt', sixLines, 'sent']]]);
    });

    it('presses Enter once when a five-line draft leaves just the separator above the idle list', async () => {
      const line = Array(5).fill('Check each requirement locally and show the test that proves it works.').join(' ');
      const { record, enters } = await sendWithFooter(team, [...bottom, ''], line);
      expect(enters).toEqual([['enter', 'demo-1']]);
      expect(record).toEqual(['driving', null, [[1, 'prompt', line, 'sent']]]);
    });

    it.each([
      ['a running teammate', [...team.slice(0, -1), '  ⏺ review  Working'], bottom],
      ['an unrelated message', [...team, '  Confirm this change?'], bottom],
      ['a hidden permission mode', team, [status]],
      ['space beyond the separator', team, [...bottom, '', '']],
      ['a blank row without a prior separator', team.filter(Boolean), [...bottom, '']],
      ['a mode change', team, [status, '  ⏵⏵ bypass permissions on' + cycle]],
      ['more team rows than the draft displaced', [...team, ...Array(5).fill(reviewer(8))], bottom],
    ])('does not treat %s as clipping the idle list', async (_name, before, after) => {
      expect((await sendWithFooter(before, after, sixLines)).enters).toEqual([]);
    });

    it.each([
      ['mode shortcut replaced', idle.slice(0, -1), typed],
      ['idle teammate clipped at the bottom', [status, mode + cycle, '', '  ⏺ main', reviewer(8)], typed],
      ['context gauge refreshed', [status.replace('73%', '72%'), mode + cycle, '', '  ⏺ main'], typed],
      ['context gauge refreshed with space below an intact list', [status.replace('73%', '72%'), ...team.slice(1)], [...bottom, ...team.slice(2), '']],
      ['a 23-row screen with the day-old idle teammate pushed below main',
        [status, mode + cycle + ' · ← 2 agents · ↓ to manage', '', '  ⏺ main', '  ◯ review  Checking the diff                  1d 0h 4m'], typed],
      ['all three redraws', [status.replace('73%', '72%'), ...idle.slice(1)], typed],
    ])('submits the matching wrapped draft once with %s', async (_name, before, after) => {
      const { record, enters } = await sendWithFooter(before, after);
      expect(enters).toEqual([['enter', 'demo-1']]);
      expect(record).toEqual(['driving', null, [[1, 'prompt', wrapped, 'sent']]]);
    });

    it.each([
      ['permissions changed', [status, '  ⏵⏵ bypass permissions on' + cycle, '', '  ⏺ main']],
      ['project changed', [status.replace('demo', 'different'), ...typed.slice(1)]],
      ['new instruction', [...typed, '  Confirm permission?']],
      ['teammate replaced', [...typed, reviewer(9).replace('review', 'other')]],
      ['room below the teammate list', [...typed, '']],
    ])('withholds Enter with a matching draft but %s', async (_name, after) => {
      expect((await sendWithFooter(idle, after)).enters).toEqual([]);
    });
  });

  const redraw = async () => {
    const terminal = atQuestion('2 background tasks', {
      transcript: ['⏺ The build took 12 seconds.', '', '  Should I check the logs?'], agentRow: reviewer(8),
    });
    const { id } = await deciding('demo-1', { agentCli: 'claude' });
    bench.calls[0].answer(prompt(wrapped));
    await settle();
    terminal.transcript = ['⏺ The build took', '  12 seconds.', '', '  Should I check the logs?'];
    for (let piece = 0; piece < 20 && terminal.draft !== wrapped; piece += 1) await bench.advance(100);
    expect(terminal.draft).toBe(wrapped);
    await bench.advance(100); // last piece read back
    terminal.agentRow = reviewer(9);
    return { id, terminal };
  };

  it('presses Enter once for an exact, settled wrapped Claude draft after a transcript redraw', async () => {
    const { id } = await redraw();
    await bench.advance(5_000);
    expect(bench.inputs.filter(([name]) => name === 'literal').map(([, , piece]) => piece).join('')).toBe(wrapped);
    expect(bench.inputs.filter(([name]) => name === 'enter')).toEqual([['enter', 'demo-1']]);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', wrapped, 'sent']]]);
  });

  it.each([
    ['draft edited', terminal => { terminal.draft += 'x'; }],
    ['screen still changing', terminal => { terminal.transcript[0] = '⏺ A different build took'; }],
    ['tasks changed', terminal => { terminal.tasks = '1 background task'; }],
    ['agent working', terminal => { terminal.working = true; }],
    ['owner intervened', () => { bench.engine.ownerInput('demo-1', 'x'); }],
  ])('does not submit a redrawn Claude draft when the %s between reads', async (_name, change) => {
    const { terminal } = await redraw();
    change(terminal);
    await bench.advance(1_100);
    expect(bench.inputs.every(([name]) => name === 'literal')).toBe(true);
  });

  it('does not answer a new Claude question even if the draft matches twice', async () => {
    const terminal = atQuestion('2 background tasks');
    await deciding('demo-1', { agentCli: 'claude' });
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    terminal.transcript.push('⏺ Should I deploy?');
    await bench.advance(1_100);
    expect(bench.inputs).toEqual([['literal', 'demo-1', QUESTION]]);
  });

  it('does not press Enter when the owner intervenes even if the screen stays identical', async () => {
    atQuestion('2 background tasks');
    const { id } = await deciding('demo-1', { agentCli: 'claude' });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(100);
    bench.engine.ownerInput('demo-1', 'x');
    await bench.advance(100);
    expect(bench.inputs).toEqual([['literal', 'demo-1', QUESTION]]);
    expect(bench.store.history(id).turns.at(-1).reason).toMatch(/owner/i);
  });

  it('withholds Enter if the task count changes while typing', async () => {
    const terminal = atQuestion('2 background tasks');
    const { id } = await deciding('demo-1', { agentCli: 'claude' });
    bench.calls[0].answer(prompt(QUESTION));
    await settle();
    terminal.tasks = '1 background task';
    await bench.advance(200); // Claude reads back each piece, then checks the whole draft before Enter.
    expect(bench.inputs).toEqual([['literal', 'demo-1', QUESTION]]);
    expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
    expect(bench.store.history(id).turns.at(-1).reason).toBe('The text below the input changed, so the driver paused before pressing Enter.');
  });

  it.each([
    ['working', { working: true }], ['a stale spinner', { working: true, quietSeconds: 600 }], ['a draft', { draft: 'Wait' }],
  ])('keeps waiting with background tasks and %s', async (_name, over) => {
    atQuestion('2 background tasks', over);
    bench.drive('demo-1', { agentCli: 'claude' });
    await bench.advance(10_000);
    expect(bench.calls).toHaveLength(0);
    expect(bench.inputs).toEqual([]);
  });

  it.each([
    ['idle', [], []], ['single', ['✻ Waiting for 1 background agent to finish'], []], ['suffix', ['✻ Waiting for 1 background agent', 'to finish'], []],
    ['plural', ['✻ Waiting for 2 background', 'agents to finish'], []], ['footer', [], ['  ⏵⏵ auto mode on · 1 background task']], ['continued', [], ['  ⏵⏵ auto mode on', '  · 1 background task']],
    ['a working line', ['✽ Reading the parser', 'module… (3s · ↓ 88 tokens)'], []],
  ])('reads its status across rows: %s', async (name, above, footer) => {
    const screen = agentScreen('claude', { transcript: ['⏺ Done', ...above], width: 44 });
    if (footer.length > 0) screen.rows.splice(-1, 1, ...footer);
    bench.terminals.add('demo-1', { command: 'claude', screen });
    const { id } = bench.drive('demo-1', { agentCli: 'claude' });
    await bench.advance(5_000);
    bench.calls[0]?.answer(prompt('Check this'));
    await settle();
    expect([bench.calls.length, bench.inputs]).toEqual(above.length === 0 ? [1, [['literal', 'demo-1', 'Check this']]] : [0, []]);
    if (above.length > 0) expect(bench.record(id)).toEqual(['driving', null, []]);
  });

  // The same line in more and more rows: no number of them may hide it.
  const WAITING_IN_ROWS = {
    seven: ['✻ Waiting', 'for', '2', 'background', 'agents', 'to', 'finish'],
    eight: ['✻ Waiting', 'for', '2', 'back', 'ground', 'agents', 'to', 'finish'],
    nine: ['✻ Waiting', 'for', '2', 'back', 'grou', 'nd', 'agents', 'to', 'finish'],
    eighteen: ['✻', 'Wai', 'ti', 'ng', 'f', 'or', '1', '2', 'ba', 'ck', 'gro', 'und', 'age', 'nts', 't', 'o', 'fin', 'ish'],
  };
  it.each(Object.keys(WAITING_IN_ROWS).flatMap(rows => [[rows, false], [rows, true]]))('neither asks nor types while the waiting line takes %s rows, in copy mode: %s', async (rows, inMode) => {
    const screen = agentScreen('claude', { transcript: ['⏺ Done', '', ...WAITING_IN_ROWS[rows]], width: 20, height: 30 });
    bench.terminals.add('demo-1', { command: 'claude', screen, inMode });
    const { id } = bench.drive('demo-1', { agentCli: 'claude' });
    expect(await bench.panes.observe('demo-1')).toMatchObject({ executionReason: 'agent_delegated', backgroundAgents: rows === 'eighteen' ? 12 : 2 });
    await bench.advance(5_000);
    bench.calls[0]?.answer(prompt('Check this'));
    await settle();
    expect([bench.calls.length, bench.inputs]).toEqual([0, []]);
    expect(bench.record(id)).toEqual(['driving', null, []]);
  });

  const WORKING_IN_ROWS = {
    two: ['✽ Reading', 'the parser module… (3s · ↓ 88 tokens)'],
    three: ['✽ Reading', 'the', 'parser module… (3s · ↓ 88 tokens)'],
    four: ['✽ Reading', 'the', 'parser', 'module… (3s · ↓ 88 tokens)'],
    five: ['✽ Reading', 'the', 'parser', 'module…', '(3s · ↓ 88 tokens)'],
    six: ['✽ Reading', 'the', 'parser', 'module…', '(3s ·', '↓ 88 tokens)'],
    'twelve-column': ['✽ Reading th', 'e parser mod', 'ule… (3s · ↓', ' 88 tokens)'],
    'task-list': ['✽ Reading the', 'parser module…', '(3s · ↓ 88 tokens)', '  ⎿  ✔ Read the lexer', '     ◼ Read the parser'],
  };
  it.each(Object.keys(WORKING_IN_ROWS).flatMap(rows => [[rows, false], [rows, true]]))('neither asks nor types while the working line takes %s rows, in copy mode: %s', async (rows, inMode) => {
    const screen = agentScreen('claude', { transcript: ['⏺ Done', '', ...WORKING_IN_ROWS[rows]], width: rows === 'twelve-column' ? 12 : 20, height: 30 });
    bench.terminals.add('demo-1', { command: 'claude', screen, inMode });
    const { id } = bench.drive('demo-1', { agentCli: 'claude' });
    expect(await bench.panes.observe('demo-1')).toMatchObject({ executionReason: 'agent_working' });
    await bench.advance(5_000);
    bench.calls[0]?.answer(prompt('Check this'));
    await settle();
    expect([bench.calls.length, bench.inputs]).toEqual([0, []]);
    expect(bench.record(id)).toEqual(['driving', null, []]);
  });

  it('asks and types below an old working line in rows', async () => {
    const screen = agentScreen('claude', { transcript: [...WORKING_IN_ROWS.six, '', '⏺ Done', '', '✻ Baked for 24s · done 22:05'], width: 20, height: 30 });
    bench.terminals.add('demo-1', { command: 'claude', screen });
    bench.drive('demo-1', { agentCli: 'claude' });
    await bench.advance(5_000);
    bench.calls[0].answer(prompt('Why?'));
    await settle();
    expect(bench.inputs).toEqual([['literal', 'demo-1', 'Why?']]);
  });

  // A working line that a finished turn has replaced, with the task list still drawn between them.
  it.each(['·', '*', '✻', '✽', '✢', '✳', '✶', '✼', '✱'])('asks and types once below a turn that ended with %s after an old working line and its list', async glyph => {
    const screen = agentScreen('claude', { transcript: [...WORKING_IN_ROWS.six, '  ⎿  ✔ Read the parser', `${glyph} Baked for 24s · done 22:05`], width: 20, height: 30 });
    bench.terminals.add('demo-1', { command: 'claude', screen });
    bench.drive('demo-1', { agentCli: 'claude' });
    expect(await bench.panes.observe('demo-1')).toMatchObject({ executionReason: 'agent_prompt_idle' });
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(1);
    bench.calls[0].answer(prompt('Why?'));
    await settle();
    expect(bench.inputs).toEqual([['literal', 'demo-1', 'Why?']]);
  });

  it.each([
    ['· and * in a task', ['  ⎿  ✔ Read · and *', '     ◼ Keep 2 * 3 · 4']],
    ['a task that quotes a finished turn', ['  ⎿  ◼ Match * Baked for 24s · done 22:05']],
    ...['✻', '✽', '✢', '✳', '·', '*', '✶', '✼', '✱', '⏺'].map(glyph => [`a task in rows, one of them like a turn that ended with ${glyph}`, ['  ⎿  ◼ Match the line', `       ${glyph} Baked for 24s · done 22:05`]]),
  ])('neither asks nor types while the list under the working line holds %s', async (_name, list) => {
    const screen = agentScreen('claude', { transcript: ['⏺ Done', '', ...WORKING_IN_ROWS.six, ...list], width: 44, height: 30 });
    bench.terminals.add('demo-1', { command: 'claude', screen });
    const { id } = bench.drive('demo-1', { agentCli: 'claude' });
    expect(await bench.panes.observe('demo-1')).toMatchObject({ executionReason: 'agent_working' });
    await bench.advance(5_000);
    bench.calls[0]?.answer(prompt('Check this'));
    await settle();
    expect([bench.calls.length, bench.inputs]).toEqual([0, []]);
    expect(bench.record(id)).toEqual(['driving', null, []]);
  });

  it('asks and types at a prompt without any', async () => {
    await drive('', '');
    bench.calls[0].answer(prompt('Check this'));
    await settle();
    expect(bench.inputs).toEqual([['literal', 'demo-1', 'Check this']]);
  });

  it('types nothing when an agent starts in the background while the answer is awaited', async () => {
    await drive('', '');
    bench.terminals.get('demo-1').screen = screenWith('Waiting for 1 background agent', '');
    bench.calls[0].answer(prompt('Check this'));
    await settle();
    expect(bench.inputs).toEqual([]);
  });
});

describe('3.6 switching off at every point of a turn', () => {
  const off = driver => bench.engine.stopByOwner(driver.id, { traceId: 'trace-1' });

  it.each([
    // The operation it is stopped before (or after its effect), how many to let pass first, and what had been typed and stored.
    ['before the answer is checked', 'before', 'read', 0, [], []], ['after the answer is checked', 'after', 'read', 0, [], []],
    ['before the terminal is checked again', 'before', 'read', 1, [], ['unconfirmed']], ['after it is checked again', 'after', 'read', 1, [], ['unconfirmed']],
    ['before the echo is read', 'before', 'read', 2, [LITERAL], ['unconfirmed']], ['after the echo is read', 'after', 'read', 2, [LITERAL], ['unconfirmed']],
    ['before the second draft check', 'before', 'read', 3, [LITERAL], ['unconfirmed']], ['after the second draft check', 'after', 'read', 3, [LITERAL], ['unconfirmed']],
    ['before the agent is seen to start', 'before', 'read', 4, [LITERAL, ENTER], ['unconfirmed']], ['after it is seen to start', 'after', 'read', 4, [LITERAL, ENTER], ['unconfirmed']],
  ])('%s: sends nothing more', async (_name, point, operation, skip, inputs, statuses) => {
    const driver = await deciding();
    const held = hold(point, operation, { skip });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(1_200);
    await held.reached;
    const stopped = await off(driver);
    expect(stopped).toMatchObject({ applied: true, driver: { state: 'stopped', stopReason: 'owner', message: null } });
    held.release();
    await bench.advance(60_000);
    expect(bench.inputs).toEqual(inputs);
    expect(bench.record(driver.id)).toEqual(['stopped', 'owner', statuses.map(status => [1, 'prompt', QUESTION, status])]);
  });

  it.each([['literal', 0, [LITERAL]], ['enter', 200, [LITERAL, ENTER]]])('waits for a %s that tmux already has, and only then stores the stop', async (operation, ms, inputs) => {
    const driver = await deciding();
    const held = hold('before', operation);
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(ms);
    await held.reached;
    let answered = false;
    const stopping = off(driver).then(result => { answered = true; return result; });
    await settle();
    expect(answered).toBe(false);
    expect(bench.store.get(driver.id).state).toBe('driving');
    held.release();
    expect((await stopping).applied).toBe(true);
    await bench.advance(60_000);
    expect(bench.inputs).toEqual(inputs);
    expect(bench.record(driver.id)).toEqual(['stopped', 'owner', [[1, 'prompt', QUESTION, 'unconfirmed']]]);
    expect(bench.logged('driver.turn').at(-1)).toEqual({ driverId: driver.id, sessionId: 'demo-1', seq: 1, action: 'prompt', status: 'unconfirmed', time: expect.any(String), traceId: 'trace-1' });
  });

  it('the second stop after a write retries a failed stop, logs it once and clears the fault', async () => {
    const driver = await deciding();
    const held = hold('before', 'literal');
    bench.calls[0].answer(prompt(QUESTION));
    await held.reached;
    const stop = vi.fn(bench.store.stop).mockImplementationOnce(() => { throw new Error('busy'); });
    bench.faulty.stop = stop;
    const both = Promise.allSettled([off(driver), off(driver)]);
    held.release();
    expect(await both).toMatchObject([{ status: 'rejected', reason: new Error('busy') }, { status: 'fulfilled', value: { applied: true } }]);
    expect(bench.record(driver.id)).toEqual(['stopped', 'owner', [[1, 'prompt', QUESTION, 'unconfirmed']]]);
    bench.engine.reconcile();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(bench.logged('driver.turn').filter(event => event.status === 'unconfirmed')).toEqual([
      expect.objectContaining({ driverId: driver.id, seq: 1, traceId: 'trace-1' }),
    ]);
  });

  it('stops between the two writes', async () => {
    const driver = await deciding();
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(99);
    await off(driver);
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([LITERAL]);
    expect(bench.clock.pending()).toBe(0);
  });

  it.each([['waiting', 0], ['deciding', 5_000]])('while %s: leaves nothing behind, and a late answer does nothing to a driver that follows', async (_name, ms) => {
    const driver = bench.drive('demo-1');
    await bench.advance(ms);
    expect((await off(driver)).applied).toBe(true);
    expect(bench.clock.pending()).toBe(0);
    const next = bench.drive('demo-1');
    bench.calls[0]?.answer(prompt('Late?'));
    await settle();
    expect(bench.inputs).toEqual([]);
    expect(bench.record(driver.id)).toEqual(['stopped', 'owner', []]);
    expect(bench.record(next.id)).toEqual(['driving', null, []]);
    expect(stored(next.id).discardCount).toBe(0);
  });

  it('answers every one of several stops with the one that was first', async () => {
    const driver = await deciding();
    const held = hold('before', 'literal');
    bench.calls[0].answer(prompt(QUESTION));
    await held.reached;
    const both = Promise.all([off(driver), off(driver)]);
    held.release();
    const results = await both;
    expect(results.map(({ applied }) => applied).sort()).toEqual([false, true]);
    expect(new Set(results.map(result => result.driver.stoppedAt)).size).toBe(1);
    expect((await off(driver)).applied).toBe(false);
    expect((await bench.engine.stopByOwner('99999999-9999-4999-8999-999999999999')).driver).toBeNull();
  });

  it('keeps the stop of the driver itself when that was stored first', async () => {
    const driver = await deciding();
    bench.calls[0].answer(done());
    await settle();
    expect(await off(driver)).toMatchObject({ applied: false, driver: { stopReason: 'end_state_reached', message: 'The cause is a stale index.' } });
  });

  it('drops out when a stop was stored behind its back', async () => {
    const driver = await deciding();
    bench.store.stop(driver.id, { reason: 'owner', message: null });
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(60_000);
    expect(bench.inputs).toEqual([]);
    expect(bench.record(driver.id)).toEqual(['stopped', 'owner', []]);
    expect(bench.clock.pending()).toBe(0);
  });
});

describe('3.6 a terminal that is being closed', () => {
  it('is neither asked about nor typed into, and an answer is dropped without a discard', async () => {
    const { id } = await deciding();
    bench.closing.add('demo-1');
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(20_000);
    expect(bench.record(id)).toEqual(['driving', null, []]);
    expect(stored(id).discardCount).toBe(0);
    expect(bench.inputs).toEqual([]);
    expect(bench.calls).toHaveLength(1);
    bench.closing.delete('demo-1');
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(1);
    await bench.advance(5_000);
    expect(bench.calls).toHaveLength(2);
  });

  it('keeps a failed call in mind, so that no second one follows', async () => {
    const { id } = await deciding();
    bench.closing.add('demo-1');
    bench.calls[0].reject(new Error('invented'));
    await bench.advance(10_000);
    expect(stored(id).state).toBe('driving');
    bench.closing.delete('demo-1');
    await bench.advance(5_000);
    expect(stored(id)).toEqual(blockedWith(NO_DECISION));
    expect(bench.calls).toHaveLength(1);
  });

  it.each([['before typing', 0, []], ['before Enter', 199, [LITERAL]]])('%s: types no more, and says so whether or not it closes', async (_name, ms, inputs) => {
    for (const [sessionId, ends] of [['demo-1', false], ['demo-2', true]]) {
      const { id } = bench.drive(sessionId);
      await bench.advance(5_000);
      if (ms === 0) bench.faulty.reserve = (...args) => { bench.closing.add(sessionId); return bench.store.reserve(...args); };
      bench.calls.at(-1).answer(prompt(QUESTION));
      await bench.advance(ms);
      bench.closing.add(sessionId);
      await bench.advance(20_000);
      expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'pending']]]);
      if (ends) bench.terminals.remove(sessionId);
      bench.closing.delete(sessionId);
      await bench.advance(5_000);
      expect(bench.record(id)).toEqual(ends ? ['stopped', 'session_ended', [[1, 'prompt', QUESTION, 'unconfirmed']]] : askedAfter([1, 'prompt', QUESTION, 'unconfirmed']));
      expect(bench.inputs.filter(input => input[1] === sessionId).map(input => input[0])).toEqual(inputs.map(input => input[0]));
    }
  });

  it.each([['literal', 0, []], ['enter', 200, [LITERAL]]])('holds back a %s when the closing began after the last look', async (name, ms, inputs) => {
    const { id } = await deciding();
    const has = bench.closing.has.bind(bench.closing);
    let looks = 0;
    // The look says no, and the very next question, right before the write, says yes.
    bench.closing.has = sessionId => {
      if (!bench.store.get(id).pending) return has(sessionId);
      looks += 1;
      if (looks === (name === 'literal' ? 2 : 5)) bench.closing.add(sessionId);
      return has(sessionId);
    };
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(ms);
    await bench.advance(10_000);
    expect(bench.inputs).toEqual(inputs);
    bench.closing.delete('demo-1');
    await bench.advance(5_000);
    expect(bench.record(id)).toEqual(askedAfter([1, 'prompt', QUESTION, 'unconfirmed']));
    expect(stored(id)).toEqual(blockedWith(UNCONFIRMED));
  });

  it('after Enter: a closing that failed leaves the start to be seen', async () => {
    const { id } = await deciding();
    bench.calls[0].answer(prompt(QUESTION));
    await bench.advance(500);
    bench.closing.add('demo-1');
    await bench.advance(40_000);
    expect(bench.store.get(id).pending).toBe(true);
    bench.closing.delete('demo-1');
    await bench.advance(1_000);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'prompt', QUESTION, 'sent']]]);
  });
});

describe('3.6 the last turn', () => {
  it('reports the end and closes, and hands back without closing', async () => {
    const finished = bench.drive('demo-1');
    await bench.advance(5_000);
    bench.calls[0].answer(done());
    await settle();
    expect(bench.record(finished.id)).toEqual(['stopped', 'end_state_reached', [[1, 'done', null, 'applied']]]);
    expect(stored(finished.id).message).toBe(done().message);
    expect(bench.logged('driver.turn').at(-1)).toMatchObject({ driverId: finished.id, seq: 1, action: 'done', status: 'applied' });
    expect(bench.logged('driver.stopped')).toEqual([expect.objectContaining({ driverId: finished.id, stopReason: 'end_state_reached', traceId: null })]);

    const asking = bench.drive('demo-2');
    await bench.advance(5_000);
    bench.calls[1].answer(askOwner());
    await settle();
    expect(bench.record(asking.id)).toEqual(askedAfter());
    expect(stored(asking.id)).toEqual(blockedWith(DEPLOY_QUESTION));
    expect(bench.logged('driver.turn').at(-1)).toMatchObject({ driverId: asking.id, seq: 1, action: 'ask_owner', status: 'applied' });
    expect(bench.logged('driver.blocked')).toEqual([expect.objectContaining({ driverId: asking.id, seq: 1 })]);
    expect(bench.logged('driver.stopped')).toHaveLength(1);
    expect(bench.inputs).toEqual([]);
  });
});

describe('the log line of a doubted input', () => {
  const lines = [];
  const logger = { info: () => {}, warn: (name, fields) => lines.push([name, fields]), error: () => {} };
  const driver = { id: 'd1', sessionId: 'demo-1' };
  const differed = { columnsBefore: 80, columnsAfter: 60, rowsBefore: 24, rowsAfter: 20, aboveBefore: 21, aboveAfter: null, grown: null, differsAt: 1 };

  it('carries what differed beside the check that failed, and nothing more without it', () => {
    const events = createDriverEvents(logger);
    events.doubted(driver, 1, 'above', differed);
    events.doubted(driver, 2, 'reading');
    expect(lines).toEqual([
      ['driver.input_doubted', { driverId: 'd1', sessionId: 'demo-1', seq: 1, by: 'above', ...differed, time: expect.any(String) }],
      ['driver.input_doubted', { driverId: 'd1', sessionId: 'demo-1', seq: 2, by: 'reading', time: expect.any(String) }],
    ]);
  });

  it.each([['a row of the terminal', '⏺ A private line'], ['a number as text', '80'], ['a fraction', 1.5], ['nothing', undefined]])('refuses %s among the counts', (_name, value) => {
    const events = createDriverEvents(logger);
    expect(() => events.doubted(driver, 1, 'above', { ...differed, differsAt: value })).toThrow('terminal driver events field differsAt: must be a whole number or null');
  });
});

it.each(['private draft', null, undefined])('refuses an unrecognized echo input kind (%s)', inputKind => {
  const events = createDriverEvents(bench.logger);
  expect(() => events.echo({ id: 'd1', sessionId: 'demo-1', lastSeq: 1, agentCli: 'agy' }, { inputKind })).toThrow(/inputKind/);
  expect(bench.logged('driver.echo')).toEqual([]);
});
