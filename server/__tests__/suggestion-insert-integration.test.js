import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 20_000 });

const SESSION = 'app-1';
const FIRST = ['Find the leak', 'It is the timer.'];
const authorization = tab => tab.frames.filter(frame => frame.type === 'suggestion_insert');
const protocolErrors = tab => tab.frames.filter(frame => frame.type === 'protocol_error');
function actionState(tab, state, from = 0) {
  return until(() => {
    expect(protocolErrors(tab)).toEqual([]);
    const states = tab.states();
    return states.slice(from).some(message => message.state === state);
  }, `the action state ${state}`);
}
let bench;
let terminal;
let owner;
let advice;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  bench = await createSuggestionBench();
  bench.configure();
  terminal = bench.terminal(SESSION, 'codex', 1, [FIRST]);
  owner = await bench.look(SESSION);
  advice = await owner.shows('visible');
});

afterEach(async () => {
  try { await bench?.close(); } finally { vi.restoreAllMocks(); }
});

async function accepted(tab = owner, visible = advice) {
  const previous = tab.states().length;
  tab.insert(visible.id);
  await actionState(tab, 'finished', previous);
  expect(authorization(tab).at(-1)).toEqual({
    type: 'suggestion_insert', id: visible.id, inputGeneration: tab.generation,
  });
  return authorization(tab).at(-1);
}

it('consumes duplicate actions once, and only for the controlling window', async () => {
  const observer = await bench.open(SESSION);
  observer.insert(advice.id);
  await actionState(observer, 'inactive');
  const previous = owner.states().length;
  owner.insert(advice.id);
  owner.insert(advice.id);
  await actionState(owner, 'finished', previous);
  const [grant] = authorization(owner);
  expect(authorization(owner)).toEqual([
    { type: 'suggestion_insert', id: advice.id, inputGeneration: owner.generation },
  ]);
  expect(authorization(observer)).toEqual([]);
  expect(bench.writes).toEqual([]);
  expect(owner.paste(grant)).toBe(true);
  expect(owner.paste(grant)).toBe(false);
  owner.send({ type: 'suggestion_action', action: 'insert', id: advice.id });
  await until(() => bench.writes.length, 'the single paste');
  await bench.pass();
  expect(authorization(owner)).toEqual([grant]);
  expect(bench.writes).toEqual([[SESSION, advice.text]]);
});

it('ignores an old id when a new turn has a different suggestion', async () => {
  const beforeTurn = owner.states().length;
  terminal.turn('Check the fix', 'It works.');
  const latest = await owner.shows('visible', beforeTurn);
  expect(latest.id).not.toBe(advice.id);
  owner.send({ type: 'suggestion_action', action: 'insert', id: advice.id });
  await bench.pass();
  expect(owner.last()).toEqual(latest);
  expect(authorization(owner)).toEqual([]);
  const grant = await accepted(owner, latest);
  expect(owner.paste(grant)).toBe(true);
  await until(() => bench.writes.length, 'the current suggestion');
  expect(bench.writes).toEqual([[SESSION, latest.text]]);
});

it('dismisses once and does not authorize subsequent insertion for that id', async () => {
  const previous = owner.states().length;
  owner.dismiss(advice.id);
  owner.send({ type: 'suggestion_action', action: 'insert', id: advice.id });
  await actionState(owner, 'finished', previous);
  await bench.pass();
  expect(authorization(owner)).toEqual([]);
  expect(bench.writes).toEqual([]);
});

async function whilePaneReadIsHeld(interact) {
  let resume;
  const held = new Promise(resolve => { resume = resolve; });
  let reading = false;
  bench.terminals.hooks.after = async operation => {
    if (operation === 'read') {
      reading = true;
      await held;
    }
  };
  owner.insert(advice.id);
  try {
    await until(() => reading, 'the terminal recheck');
    await interact();
  } finally {
    resume();
  }
}

it('does not authorize an insert when ordinary input arrives during the recheck', async () => {
  const previous = owner.states().length;
  await whilePaneReadIsHeld(async () => {
    owner.type('my draft');
    await until(() => bench.writes.length, 'the owner’s draft');
  });
  await actionState(owner, 'finished', previous);
  await bench.pass();
  expect(authorization(owner)).toEqual([]);
  expect(bench.writes).toEqual([[SESSION, 'my draft']]);
  expect(terminal.terminal.draft).toBe('my draft');
});

it('does not replay a click disconnected during its recheck, even after reconnect', async () => {
  await whilePaneReadIsHeld(() => owner.close());
  const reconnect = await bench.look(SESSION);
  reconnect.send({ type: 'suggestion_action', action: 'insert', id: advice.id });
  await bench.pass();
  expect(protocolErrors(reconnect)).toEqual([]);
  expect(authorization(owner)).toEqual([]);
  expect(authorization(reconnect)).toEqual([]);
  expect(reconnect.names()).not.toContain('visible');
  expect(bench.writes).toEqual([]);
});

it('withholds authorization when another window takes control during the recheck', async () => {
  const observer = await bench.open(SESSION);
  await whilePaneReadIsHeld(async () => {
    await observer.claim();
    await until(() => !owner.controls(), 'the first window losing control');
  });
  await bench.pass();
  expect(protocolErrors(owner)).toEqual([]);
  expect(authorization(owner)).toEqual([]);
  expect(authorization(observer)).toEqual([]);
  expect(bench.writes).toEqual([]);
});

it('rejects the authorized input with an obsolete control revision after a transfer', async () => {
  const revision = owner.control.controlRevision;
  const grant = await accepted();
  const other = await (await bench.open(SESSION)).claim();
  expect(other.control.controlRevision).toBeGreaterThan(revision);
  await until(() => !owner.controls(), 'the old tab losing control');
  expect(owner.paste(grant)).toBe(false);
  owner.send({ type: 'input', data: advice.text, controlRevision: revision });
  await until(() => owner.frames.find(frame => frame.type === 'control_error'), 'the obsolete revision being refused');
  expect(bench.writes).toEqual([]);
  other.type('new owner');
  await until(() => bench.writes.length, 'the new owner’s input');
  expect(bench.writes).toEqual([[SESSION, 'new owner']]);
});
