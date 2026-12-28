// A driver that needs its owner stays on, says so, and goes on once its agent is seen working again.
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureDriverSchema } from '../terminal-driver/driver-schema.js';
import { createDriverProjection } from '../terminal-driver/projection.js';
import { DEPLOY_QUESTION, askOwner, done, driverBench, prompt, settle } from './helpers/driver-bench.js';

const QUESTION = 'Which log line shows it?';
const UNCONFIRMED = 'Input could not be confirmed. Inspect the terminal before continuing.';
const UNVERIFIED = 'The driver could not verify terminal or stored state.';

let bench;
let released;
beforeEach(() => { released = []; bench = driverBench({ onReleased: id => released.push(id) }); bench.engine.start(); });
afterEach(async () => { await bench.engine.close(); bench.db.close(); });

const hooks = () => bench.terminals.hooks;
const unanswered = async () => { throw Object.assign(new Error('Private terminal text'), { code: 'TMUX_FAILED' }); };
/** `[state, the open question or null]` */
const standing = id => { const { state, question } = bench.store.get(id); return [state, question?.message ?? null]; };
async function answerCall(number, decision) {
  expect(bench.calls).toHaveLength(number);
  bench.calls[number - 1].answer(decision);
  await settle();
}
/** Drives a terminal until its agent has asked the owner. */
async function blocked(sessionId = 'demo-1', over) {
  const driver = bench.drive(sessionId, over);
  await bench.advance(5_000);
  await answerCall(bench.calls.length, askOwner());
  expect(standing(driver.id)).toEqual(['driving', DEPLOY_QUESTION]);
  return driver;
}
/** The owner sends an answer through CodeDeck and the agent takes it up. */
async function ownerAnswers(sessionId = 'demo-1') {
  for (const typed of ['Yes, go ahead', '\r']) bench.engine.ownerInput(sessionId, typed);
  bench.terminals.get(sessionId).transcript.push('› Yes, go ahead');
  bench.terminals.get(sessionId).working = true;
  await bench.advance(5_000);
}

describe('a driver that needs its owner', () => {
  it('accepts a direct answer once for this question, then rechecks the screen without typing the answer', async () => {
    const { id } = await blocked();
    expect(bench.engine.reply(id, 2, 'Not yet.')).toBe(false);
    expect(bench.engine.reply(id, 1, 'No. Keep this local.')).toBe(true);
    expect(bench.engine.reply(id, 1, 'Yes.')).toBe(false);
    expect(standing(id)).toEqual(['driving', null]);
    await bench.advance(10_000);
    expect(bench.inputs).toEqual([]);
    expect(bench.calls[1].packet).toMatchObject({ promptsLeft: 15, turns: [
      { seq: 1, action: 'ask_owner', message: DEPLOY_QUESTION, ownerReply: 'No. Keep this local.' },
    ] });
    await answerCall(2, prompt(QUESTION));
    await bench.advance(2_000);
    bench.terminals.answer('demo-1', 'Checked.');
    await bench.advance(10_000);
    expect(bench.calls[2].packet.turns[0]).not.toHaveProperty('ownerReply');
    expect(bench.calls[2].packet.turns[0].priorOwnerReply).toBe('No. Keep this local.');
    await answerCall(3, askOwner());
    expect(bench.engine.reply(id, 1, 'Yes.')).toBe(false);
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
  });

  it('remembers delegated decisions across prompts, another answer and a restart without renewing approval', async () => {
    const { id } = await blocked();
    const delegation = 'Approve low-stakes steps for this drill. Keep it local.';
    expect(bench.engine.reply(id, 1, delegation)).toBe(true);
    await bench.advance(10_000);
    await answerCall(2, prompt('Run the local checks.'));
    await bench.advance(2_000);
    bench.terminals.answer('demo-1', 'Checks passed.');
    await bench.advance(10_000);
    await answerCall(3, askOwner('Include the optional report?'));
    expect(bench.engine.reply(id, 3, 'Yes, once.')).toBe(true);
    const { db, terminals, clock } = bench;
    await bench.engine.close();
    bench = driverBench({ db, terminals, clock });
    bench.engine.start();
    await bench.advance(10_000);
    expect(bench.calls[0].packet.turns).toMatchObject([
      { seq: 1, message: DEPLOY_QUESTION, priorOwnerReply: delegation },
      { seq: 2, action: 'prompt' },
      { seq: 3, ownerReply: 'Yes, once.' },
    ]);
    await answerCall(1, prompt('Include the report.'));
    await bench.advance(2_000);
    terminals.answer('demo-1', 'Report ready.');
    await bench.advance(10_000);
    const { turns } = bench.calls[1].packet;
    expect(turns.map(turn => turn.priorOwnerReply)).toEqual([delegation, undefined, 'Yes, once.', undefined]);
    expect(turns.every(turn => !Object.hasOwn(turn, 'ownerReply'))).toBe(true);
    expect(JSON.stringify(bench.store.history(id))).not.toContain(delegation);
    await answerCall(2, done());
    bench.drive('demo-1');
    await bench.advance(10_000);
    expect(bench.calls[2].packet.turns).toEqual([]);
  });

  it.each([false, true])('allows one repeat after a direct reply (restart %s)', async restart => {
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    await answerCall(1, prompt(QUESTION));
    await bench.advance(1_200);
    bench.terminals.answer('demo-1', 'I cannot tell.');
    await bench.advance(10_000);
    await answerCall(2, askOwner());
    const answer = 'Yes, check again.';
    expect(bench.engine.reply(id, 2, answer)).toBe(true);
    expect(bench.logged('driver.resumed')).toEqual([expect.objectContaining({ driverId: id, seq: 2, by: 'reply' })]);
    if (restart) {
      await bench.engine.close();
      const { db, terminals, clock } = bench;
      bench = driverBench({ db, terminals, clock });
      bench.engine.start();
    }
    await bench.advance(10_000);
    expect(bench.calls.at(-1).packet.turns[1].ownerReply).toBe(answer);
    await answerCall(restart ? 1 : 3, prompt(QUESTION));
    await bench.advance(1_200);
    expect(bench.record(id)[2][2]).toEqual([3, 'prompt', QUESTION, 'sent']);
    bench.terminals.answer('demo-1', 'Still unclear.');
    await bench.advance(10_000);
    expect(bench.calls.at(-1).packet.turns[1].priorOwnerReply).toBe(answer);
    await answerCall(restart ? 2 : 4, prompt(QUESTION));
    expect(standing(id)).toEqual(['driving', 'The next prompt repeated the last one.']);
    expect(bench.inputs.filter(([kind]) => kind === 'enter')).toHaveLength(2);
  });

  it('keeps a pending answer through restart and waits for the agent to settle', async () => {
    const { id } = await blocked();
    const { db, terminals, clock } = bench;
    terminals.get('demo-1').working = true;
    expect(bench.engine.reply(id, 1, 'Please wait.')).toBe(true);
    await bench.engine.close();
    bench = driverBench({ db, terminals, clock });
    bench.engine.start();
    await bench.advance(10_000);
    expect(bench.calls).toEqual([]);
    terminals.answer('demo-1', 'Checked.');
    await bench.advance(10_000);
    expect(bench.calls[0].packet.turns[0].ownerReply).toBe('Please wait.');
    await answerCall(1, done());
  });

  it('rejects a reply while closing, after a terminal answer or after switching off', async () => {
    const { id } = await blocked();
    bench.closing.add('demo-1');
    expect(bench.engine.reply(id, 1, 'Yes.')).toBe(false);
    bench.closing.delete('demo-1');
    bench.engine.ownerInput('demo-1', '\r');
    expect(bench.engine.reply(id, 1, 'Yes.')).toBe(false);
    await bench.engine.stopByOwner(id);
    expect(bench.engine.reply(id, 1, 'Yes.')).toBe(false);
    expect(bench.store.replyFor(id, 1)).toBeNull();
  });

  it('stays on with its question, and asks and types nothing while nobody answers', async () => {
    const { id } = await blocked();
    await bench.advance(3_600_000);
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
    expect(bench.calls).toHaveLength(1);
    expect(bench.inputs).toEqual([]);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'ask_owner', null, 'applied']]]);
    expect(bench.logged('driver.blocked')).toEqual([expect.objectContaining({ driverId: id, sessionId: 'demo-1', seq: 1 })]);
    expect(bench.logged('driver.stopped')).toEqual([]);
  });

  it('goes on by itself once its agent works again, and tells the next decision what was asked', async () => {
    const { id } = await blocked();
    await ownerAnswers();
    expect(standing(id)).toEqual(['driving', null]);
    expect(bench.logged('driver.resumed')).toEqual([expect.objectContaining({ driverId: id, sessionId: 'demo-1', seq: 1, by: 'owner' })]);
    bench.terminals.answer('demo-1', 'Deployed.');
    await bench.advance(10_000);
    expect(bench.calls).toHaveLength(2);
    expect(bench.calls[1].packet).toMatchObject({ promptsLeft: 15, turns: [{ seq: 1, action: 'ask_owner', message: DEPLOY_QUESTION, reason: 'It needs the owner' }] });
    expect(bench.calls[1].packet.turns[0]).not.toHaveProperty('ownerReply');
    await answerCall(2, prompt(QUESTION));
    await bench.advance(1_200);
    expect(bench.record(id)).toEqual(['driving', null, [[1, 'ask_owner', null, 'applied'], [2, 'prompt', QUESTION, 'sent']]]);
    bench.terminals.answer('demo-1', 'Line 12.');
    await bench.advance(10_000);
    expect(bench.calls[2].packet.turns[0]).not.toHaveProperty('priorOwnerReply');
    await answerCall(3, done());
    expect(bench.record(id).slice(0, 2)).toEqual(['stopped', 'end_state_reached']);
  });

  it('does not take a draft, a resized pane or another idle screen for an answer', async () => {
    const { id } = await blocked();
    const terminal = bench.terminals.get('demo-1');
    terminal.draft = 'Yes, but fir';
    await bench.advance(20_000);
    terminal.draft = null;
    terminal.transcript = ['• The parser test', '  fails on line 12.'];
    await bench.advance(20_000);
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
    expect(bench.calls).toHaveLength(1);
  });

  it('sees an answer that keeps its agent busy for only two seconds', async () => {
    const { id } = await blocked();
    await bench.advance(6_000);
    bench.engine.ownerInput('demo-1', 'Yes\r');
    bench.terminals.get('demo-1').working = true;
    await bench.advance(2_000);
    bench.terminals.answer('demo-1', 'Noted.');
    expect(standing(id)).toEqual(['driving', null]);
  });

  it('leaves every other driver alone', async () => {
    const first = await blocked('demo-1');
    const second = await blocked('demo-2');
    const third = bench.drive('demo-3');
    await bench.advance(5_000);
    await ownerAnswers('demo-2');
    expect([first, second, third].map(({ id }) => standing(id))).toEqual([['driving', DEPLOY_QUESTION], ['driving', null], ['driving', null]]);
    expect(bench.calls).toHaveLength(3);
  });

  it('is published as idle while blocked, so that the owner is called, and as work again after the answer', async () => {
    await blocked();
    const { reading } = createDriverProjection({ driving: bench.engine.driving });
    const pause = { executionStatus: 'idle', executionReason: 'agent_prompt_idle', agentCli: 'codex', needsInput: false };
    const { incarnationId } = bench.terminals.get('demo-1');
    expect(released).toEqual(['demo-1']);
    expect(reading('demo-1')(incarnationId, pause)).toEqual(pause);
    await ownerAnswers();
    expect(reading('demo-1')(incarnationId, pause)).toMatchObject({ executionStatus: 'running', executionReason: 'driver_active' });
  });

  it('can be switched off, ends with its terminal, and holds the terminal for no second driver', async () => {
    const first = await blocked('demo-1');
    expect(() => bench.seed('demo-1')).toThrow(/already driven/);
    await bench.engine.stopByOwner(first.id);
    expect(bench.record(first.id)).toEqual(['stopped', 'owner', [[1, 'ask_owner', null, 'applied']]]);
    const second = await blocked('demo-2');
    bench.terminals.remove('demo-2');
    await bench.advance(5_000);
    expect(bench.record(second.id).slice(0, 2)).toEqual(['stopped', 'session_ended']);
  });

  it('ends when a workflow takes its terminal over', async () => {
    const { id } = await blocked();
    bench.runs.push({ status: 'running', worktreeState: 'external', steps: [{ sessionId: 'demo-1', priorSessionIds: [] }] });
    await bench.advance(5_000);
    expect(bench.record(id).slice(0, 2)).toEqual(['stopped', 'session_ended']);
  });

  it('keeps its question through a restart, and an answer given then still counts', async () => {
    const { id } = await blocked();
    await bench.engine.close();
    bench.clock.clear();
    const { db, terminals, clock } = bench;
    bench = driverBench({ db, terminals, clock });
    bench.engine.start();
    await bench.advance(20_000);
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
    expect(bench.calls).toHaveLength(0);
    await ownerAnswers();
    expect(standing(id)).toEqual(['driving', null]);
  });

  it('is not ended by a terminal that cannot be read meanwhile, and logs that once', async () => {
    const { id } = await blocked();
    hooks().before = unanswered;
    await bench.advance(120_000);
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
    expect(bench.logged('driver.fault')).toHaveLength(1);
    hooks().before = async () => {};
    await ownerAnswers();
    expect(standing(id)).toEqual(['driving', null]);
  });

  it('waits out a closing of its terminal that failed', async () => {
    const { id } = await blocked();
    bench.closing.add('demo-1');
    bench.engine.ownerInput('demo-1', '\r');
    bench.terminals.get('demo-1').working = true;
    await bench.advance(10_000);
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
    bench.closing.delete('demo-1');
    bench.engine.sessionKept('demo-1');
    await bench.advance(5_000);
    expect(standing(id)).toEqual(['driving', null]);
  });
});

describe('what else keeps a driver from going on puts it to the owner instead of ending it', () => {
  it('a prompt that repeats the last one', async () => {
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    await answerCall(1, prompt(QUESTION));
    await bench.advance(1_200);
    bench.terminals.answer('demo-1', 'I cannot tell.');
    await bench.advance(10_000);
    await answerCall(2, prompt(QUESTION, 'Still missing'));
    expect(standing(id)).toEqual(['driving', 'The next prompt repeated the last one.']);
    expect(bench.record(id)[2]).toEqual([[1, 'prompt', QUESTION, 'sent'], [2, 'ask_owner', null, 'applied']]);
    await ownerAnswers();
    bench.terminals.answer('demo-1', 'Now I can.');
    await bench.advance(10_000);
    await answerCall(3, prompt(QUESTION));
    await bench.advance(1_200);
    // The owner spoke in between, so the same question is not a repetition any more.
    expect(bench.record(id)[2].at(-1)).toEqual([3, 'prompt', QUESTION, 'sent']);
  });

  it('the prompt limit, which it never exceeds', async () => {
    const { id } = bench.drive('demo-1', { promptCap: 1 });
    await bench.advance(5_000);
    await answerCall(1, prompt(QUESTION));
    for (const _round of [1, 2]) {
      await bench.advance(1_200);
      bench.terminals.answer('demo-1', 'Line 12.');
      await bench.advance(10_000);
      expect(standing(id)).toEqual(['driving', 'The limit of 1 prompt is used up. Switch off and drive again to go on.']);
      await ownerAnswers();
    }
    expect(bench.calls).toHaveLength(1);
    expect(bench.store.get(id).promptsSent).toBe(1);
  });

  it('a terminal that changed during three decisions in a row', async () => {
    const { id } = bench.drive('demo-1');
    for (const number of [1, 2, 3]) {
      await bench.advance(10_000);
      bench.terminals.get('demo-1').transcript.push(`• Note ${number}`);
      await answerCall(number, done());
    }
    expect(standing(id)).toEqual(['driving', 'The terminal changed during three consecutive decisions.']);
    expect(bench.store.get(id).discardCount).toBe(0);
  });

  it('an agent that does not decide, which is asked again only after the owner acted', async () => {
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    bench.calls[0].reject(new Error('Private terminal text'));
    await bench.advance(60_000);
    expect(standing(id)).toEqual(['driving', 'Agent Reviewer did not return a valid decision.']);
    expect(bench.calls).toHaveLength(1);
    await ownerAnswers();
    bench.terminals.answer('demo-1', 'Go on.');
    await bench.advance(10_000);
    expect(bench.calls).toHaveLength(2);
  });

  it('a prompt the agent did not take up, until the owner presses Enter', async () => {
    bench.terminals.add('demo-1', { onEnter: 'ignore' });
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    await answerCall(1, prompt(QUESTION));
    await bench.advance(31_000);
    expect(standing(id)).toEqual(['driving', 'No work or dialog was observed within 30 seconds. Check the terminal before continuing.']);
    expect(bench.record(id)[2]).toEqual([[1, 'prompt', QUESTION, 'not_accepted'], [2, 'ask_owner', null, 'applied']]);
    const typed = bench.inputs.length;
    Object.assign(bench.terminals.get('demo-1'), { draft: null });
    await ownerAnswers();
    expect(standing(id)).toEqual(['driving', null]);
    expect(bench.inputs).toHaveLength(typed);
  });

  it('input it cannot confirm, and one that a dead process left', async () => {
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    hooks().before = async name => { if (name === 'literal') throw new Error('Private terminal text'); };
    await answerCall(1, prompt(QUESTION));
    expect(standing(id)).toEqual(['driving', UNCONFIRMED]);
    expect(bench.record(id)[2]).toEqual([[1, 'prompt', QUESTION, 'unconfirmed'], [2, 'ask_owner', null, 'applied']]);
    hooks().before = async () => {};

    const left = bench.seed('demo-2');
    bench.store.reserve(left.id, { lastSeq: 0, prompt: QUESTION, reason: 'why' });
    await bench.engine.close();
    bench.clock.clear();
    const { db, terminals, clock } = bench;
    bench = driverBench({ db, terminals, clock });
    bench.engine.start();
    await bench.advance(20_000);
    expect(standing(left.id)).toEqual(['driving', UNCONFIRMED]);
    expect(bench.inputs).toEqual([]);
  });

  it('a terminal it cannot read', async () => {
    const { id } = bench.drive('demo-1');
    hooks().before = unanswered;
    await bench.advance(30_000);
    expect(standing(id)).toEqual(['driving', UNVERIFIED]);
  });
});

describe('an agent that works without its owner', () => {
  /** Its background task ends, and it goes on and stops by itself. */
  async function worksAlone(sessionId = 'demo-1') {
    const terminal = bench.terminals.get(sessionId);
    terminal.working = true;
    await bench.advance(6_000);
    bench.terminals.answer(sessionId, 'The background task ended.');
    await bench.advance(20_000);
  }

  it('does not answer a question to the owner', async () => {
    const { id } = await blocked();
    await worksAlone();
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
    expect(bench.calls).toHaveLength(1);
    expect(bench.logged('driver.resumed')).toEqual([]);
    await ownerAnswers();
    expect(standing(id)).toEqual(['driving', null]);
  });

  it('does not lift the prompt limit, a repetition or a failed decision', async () => {
    const capped = bench.drive('demo-1', { promptCap: 1 });
    await bench.advance(5_000);
    await answerCall(1, prompt(QUESTION));
    await bench.advance(1_200);
    bench.terminals.answer('demo-1', 'Line 12.');
    await bench.advance(10_000);
    const undecided = bench.drive('demo-2');
    await bench.advance(5_000);
    bench.calls[1].reject(new Error('Private terminal text'));
    const repeating = bench.drive('demo-3');
    await bench.advance(5_000);
    await answerCall(3, prompt(QUESTION));
    await bench.advance(1_200);
    bench.terminals.answer('demo-3', 'I cannot tell.');
    await bench.advance(10_000);
    await answerCall(4, prompt(QUESTION));
    const before = [capped, undecided, repeating].map(({ id }) => standing(id));
    expect(before.map(([, question]) => question)).toEqual([expect.stringContaining('limit of 1'), expect.stringContaining('valid decision'), expect.stringContaining('repeated')]);
    for (const sessionId of ['demo-1', 'demo-2', 'demo-3']) await worksAlone(sessionId);
    expect([capped, undecided, repeating].map(({ id }) => standing(id))).toEqual(before);
    expect(bench.calls).toHaveLength(4);
  });

  it.each([
    ['text that was not sent', 'Yes, go ahead'], ['a focus report', '\x1b[I'], ['a line break in the input', '\x1b\r'], ['pasted lines', '\x1b[200~one\rtwo\r\x1b[201~'],
  ])('is not taken for an answer after %s', async (_name, data) => {
    const { id } = await blocked();
    bench.engine.ownerInput('demo-1', data);
    await worksAlone();
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
  });

  it('is taken for one after pasted lines that were sent', async () => {
    const { id } = await blocked();
    bench.engine.ownerInput('demo-1', '\x1b[200~one\rtwo\x1b[201~\r');
    await worksAlone();
    expect(bench.logged('driver.resumed')).toEqual([expect.objectContaining({ driverId: id, by: 'owner' })]);
  });

  it('is not taken for one because of what was sent before the question or to another terminal', async () => {
    const { id } = bench.drive('demo-1');
    bench.terminals.add('demo-2');
    bench.engine.ownerInput('demo-1', 'Find the cause\r');
    await bench.advance(5_000);
    await answerCall(1, askOwner());
    bench.engine.ownerInput('demo-2', 'Yes\r');
    await worksAlone();
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
  });

  it('needs the owner again after a restart', async () => {
    const { id } = await blocked();
    bench.engine.ownerInput('demo-1', 'Yes\r');
    await bench.engine.close();
    bench.clock.clear();
    const { db, terminals, clock } = bench;
    bench = driverBench({ db, terminals, clock });
    bench.engine.start();
    await worksAlone();
    expect(standing(id)).toEqual(['driving', DEPLOY_QUESTION]);
  });

  it('shows by itself that a late prompt was taken up, but not while text stands in the input', async () => {
    for (const [sessionId, draft, question] of [['demo-1', null, null], ['demo-2', QUESTION, expect.stringContaining('within 30 seconds')]]) {
      bench.terminals.add(sessionId, { onEnter: 'ignore' });
      const { id } = bench.drive(sessionId);
      await bench.advance(5_000);
      await answerCall(bench.calls.length, prompt(QUESTION));
      await bench.advance(31_000);
      expect(standing(id)).toEqual(['driving', expect.stringContaining('within 30 seconds')]);
      Object.assign(bench.terminals.get(sessionId), { draft, working: true });
      await bench.advance(4_000);
      expect(standing(id)).toEqual(['driving', question]);
    }
    expect(bench.logged('driver.resumed')).toEqual([expect.objectContaining({ sessionId: 'demo-1', by: 'work' })]);
  });

  it('shows by itself that a terminal can be read again', async () => {
    const { id } = bench.drive('demo-1');
    hooks().before = unanswered;
    await bench.advance(30_000);
    hooks().before = async () => {};
    expect(standing(id)).toEqual(['driving', UNVERIFIED]);
    bench.terminals.get('demo-1').working = true;
    await bench.advance(5_000);
    expect(standing(id)).toEqual(['driving', null]);
  });

  it('leaves the last prompt a repetition when nobody spoke in between', async () => {
    bench.terminals.add('demo-1', { onEnter: 'ignore' });
    const { id } = bench.drive('demo-1');
    await bench.advance(5_000);
    await answerCall(1, prompt(QUESTION));
    await bench.advance(31_000);
    Object.assign(bench.terminals.get('demo-1'), { draft: null, working: true });
    await bench.advance(4_000);
    bench.terminals.answer('demo-1', 'I cannot tell.');
    await bench.advance(10_000);
    await answerCall(2, prompt(QUESTION));
    expect(standing(id)).toEqual(['driving', 'The next prompt repeated the last one.']);
  });
});

describe('a decision that comes after the owner was asked', () => {
  const LATE = { prompt: call => call.answer(prompt(QUESTION)), done: call => call.answer(done()), failure: call => call.reject(new Error('Private terminal text')) };
  it.each(Object.keys(LATE))('a late %s does nothing, before and after the owner acted', async name => {
    for (const [index, resumed] of [false, true].entries()) {
      const sessionId = `demo-${index}`;
      const { id } = bench.drive(sessionId);
      await bench.advance(5_000);
      const call = bench.calls.at(-1);
      hooks().before = unanswered;
      await bench.advance(5_000);
      hooks().before = async () => {};
      expect(standing(id)).toEqual(['driving', UNVERIFIED]);
      if (resumed) await ownerAnswers(sessionId);
      const before = bench.record(id);
      LATE[name](call);
      await settle();
      expect(bench.record(id)).toEqual(before);
      expect(standing(id)).toEqual(['driving', resumed ? null : UNVERIFIED]);
      await bench.advance(2_000);
      expect(bench.record(id)).toEqual(before);
      await bench.engine.stopByOwner(id);
    }
    expect(bench.inputs).toEqual([]);
    expect(bench.logged('driver.stopped')).toEqual([]);
  });
});

describe('the record of a question', () => {
  const ask = (id, over = {}) => bench.store.ask(id, { lastSeq: 0, message: 'Approve?', reason: 'why', ...over });

  it('is written with its turn, once, and holds back everything else until it is answered', () => {
    const { id } = bench.seed('demo-1');
    expect(ask(id)).toMatchObject({ applied: true, driver: { state: 'driving', lastSeq: 1, question: { seq: 1, message: 'Approve?' } } });
    expect(ask(id, { lastSeq: 1 }).applied).toBe(false);
    expect(bench.store.reserve(id, { lastSeq: 1, prompt: 'Next', reason: 'why' }).applied).toBe(false);
    expect(bench.store.discard(id, { lastSeq: 1 }).applied).toBe(false);
    expect(bench.store.resume(id, 2).applied).toBe(false);
    expect(bench.store.resume(id, 1)).toMatchObject({ applied: true, driver: { question: null } });
    expect(bench.store.resume(id, 1).applied).toBe(false);
    expect(bench.store.reserve(id, { lastSeq: 1, prompt: 'Next', reason: 'why' }).applied).toBe(true);
    expect(bench.store.history(id).turns.map(turn => [turn.action, turn.message])).toEqual([['ask_owner', 'Approve?'], ['prompt', null]]);
  });

  it('settles a pending prompt only in the words it is given, and refuses unsafe text', () => {
    const { id } = bench.seed('demo-1');
    bench.store.reserve(id, { lastSeq: 0, prompt: 'Next', reason: 'why' });
    expect(ask(id, { lastSeq: 1 }).applied).toBe(false);
    expect(() => ask(id, { lastSeq: 1, input: 'sent' })).toThrow(/input/);
    for (const [field, over] of [['message', { message: '' }], ['message', { message: 'password=hunter2hunter2' }], ['reason', { reason: '' }]]) {
      expect(() => ask(id, { lastSeq: 1, input: 'unconfirmed', ...over })).toThrow(expect.objectContaining({ field }));
    }
    expect(ask(id, { lastSeq: 1, input: 'unconfirmed' }).applied).toBe(true);
  });

  it.each([
    ['message', ''], ['answered_at', 'soon'], ['answered_at', '2026-12-24T09:00:00.000Z'],
  ])('is refused when its %s was damaged to "%s"', (column, value) => {
    const { id } = bench.seed('demo-1');
    ask(id);
    bench.db.prepare(`UPDATE terminal_driver_questions SET ${column}=? WHERE driver_id=?`).run(value, id);
    expect(() => bench.store.history(id)).toThrow(expect.objectContaining({ name: 'DriverRecordError', entity: 'terminal_driver_questions', field: column, driverId: id }));
    expect(() => bench.store.active()).toThrow(expect.objectContaining({ field: column }));
  });

  it('is refused when it belongs to a prompt, or when the driver went on without an answer', () => {
    const { id } = bench.seed('demo-1');
    ask(id);
    bench.store.resume(id, 1);
    bench.store.reserve(id, { lastSeq: 1, prompt: 'Next', reason: 'why' });
    bench.store.accept(id, 2);
    bench.db.prepare('UPDATE terminal_driver_questions SET answered_at=NULL WHERE driver_id=?').run(id);
    expect(() => bench.store.get(id)).toThrow(expect.objectContaining({ name: 'DriverRecordError' }));
    bench.db.prepare('UPDATE terminal_driver_questions SET seq=2 WHERE driver_id=?').run(id);
    expect(() => bench.store.get(id)).toThrow(expect.objectContaining({ name: 'DriverRecordError' }));
  });

  it('gets its table in a database from before it, with every old record kept', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    const old = driverBench({ db });
    const { id } = old.seed('demo-1');
    old.store.stop(id, { reason: 'needs_owner', message: 'Approve?', closing: { lastSeq: 0, reason: 'why' } });
    db.exec('DROP TABLE terminal_driver_replies; DROP TABLE terminal_driver_questions');
    ensureDriverSchema(db);
    expect(old.store.get(id)).toMatchObject({ state: 'stopped', stopReason: 'needs_owner', message: 'Approve?', question: null });
    expect(db.prepare('SELECT count(*) AS n FROM terminal_driver_questions').get().n).toBe(0);
    db.close();
  });
});
