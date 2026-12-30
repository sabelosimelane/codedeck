// Specification 11 V4 end to end: what the owner's sockets receive, and how many advisor processes
// really started. See helpers/suggestion-bench.js for what is real here.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimKey } from '../../shared/prompt-suggestions.mjs';
import { agentScreen } from './helpers/driver-screens.js';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 20_000 });

const FIRST = ['Find the leak', 'It is the timer.'];
const SECOND = ['Fix the leak', 'The timer is cleared now.'];
const THIRD = ['Test the fix', 'The test passes.'];
const after = ([request]) => `Go on after: ${request}`;

let bench;
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  bench = await createSuggestionBench();
  bench.configure();
});
afterEach(async () => {
  try {
    // Whatever happened, no log line repeats the conversation.
    const logged = JSON.stringify(Object.values(bench.logger).flatMap(method => method.mock.calls));
    for (const text of [FIRST, SECOND, THIRD].flat()) expect(logged).not.toContain(text);
  } finally {
    await bench.close();
    vi.restoreAllMocks();
  }
});

/** A tab whose suggestion is on the screen. */
async function shown(sessionId = 'app-1') {
  const tab = await bench.look(sessionId);
  await tab.shows('visible');
  return tab;
}
/** A tab whose request runs in an advisor process that does not answer yet. */
async function held(sessionId = 'app-1') {
  bench.advise('hold');
  const tab = await bench.look(sessionId);
  await tab.shows('pending');
  await bench.started(1);
  return { tab, pid: bench.starts()[0].pid };
}

describe('a completed turn in the foreground', () => {
  it('starts one advisor process with the verified conversation, and shows its answer', async () => {
    const codex = bench.terminal('app-1', 'codex', 1, [FIRST]);
    codex.begin(SECOND[0]);
    const tab = await bench.look('app-1');
    await tab.shows('waiting');
    expect(bench.starts()).toEqual([]);
    codex.end(SECOND[1]);
    expect(await tab.shows('visible')).toEqual({ state: 'visible', id: expect.stringMatching(/^[\w-]{1,128}$/), text: after(SECOND) });
    await bench.pass();
    expect(tab.names()).toEqual(['waiting', 'pending', 'visible']);
    const [{ input }, ...more] = bench.starts();
    expect(more).toEqual([]);
    expect(JSON.parse(input).context).toEqual({
      objective: FIRST[0], exchanges: [{ user: FIRST[0], assistant: FIRST[1] }], currentRequest: SECOND[0], latestReply: SECOND[1],
    });
    for (const id of [codex.id, 'app-1', codex.terminal.incarnationId]) expect(input).not.toContain(id);
    expect(bench.writes).toEqual([]);
  });

  it('offers a prompt once when Claude finishes with a background shell still running', async () => {
    const { terminal } = bench.terminal('app-1', 'claude', 1, [FIRST]);
    terminal.screen = agentScreen('claude', { transcript: [FIRST[1]] });
    terminal.screen.rows[terminal.screen.rows.length - 1] = '  ⏵⏵ auto mode on · 1 shell · ← 2 agents · ↓ to manage';
    const { execution } = await bench.terminals.runtime.readDriverPane('app-1');
    expect(execution).toMatchObject({ executionStatus: 'running', executionReason: 'agent_background_shells' });

    const tab = await bench.look('app-1');
    await until(() => tab.last(), 'the first suggestion state');
    expect(tab.names()[0]).toBe('pending');
    expect(await tab.shows('visible')).toMatchObject({ text: after(FIRST) });
    await bench.pass();
    expect(tab.names()).toEqual(['pending', 'visible']);
    expect(bench.requests()).toEqual([FIRST[0]]);
  });

  it('keeps a suggestion insertable when a background shell is reported during and after inference', async () => {
    bench.terminal('app-1', 'claude', 1, [FIRST]);
    const { tab } = await held();
    const reportShell = () => bench.service.activity('app-1', {
      executionStatus: 'running', executionReason: 'agent_background_shells',
    });
    reportShell();
    bench.release();
    await until(() => tab.last().state !== 'pending', 'the advisor result');
    expect(tab.last()).toMatchObject({ state: 'visible', text: after(FIRST) });
    const { id } = tab.last();
    reportShell();
    tab.insert(id);
    await tab.shows('finished');
    expect(tab.frames.filter(frame => frame.type === 'suggestion_insert')).toEqual([
      { type: 'suggestion_insert', id, inputGeneration: tab.generation },
    ]);
    expect(bench.requests()).toEqual([FIRST[0]]);
  });

  it('starts none for Claude while its switch is off, and one after it is switched on', async () => {
    bench.configure({ off: ['claude'] });
    const claude = bench.terminal('app-1', 'claude', 1, [FIRST]);
    const tab = await bench.look('app-1');
    await tab.shows('inactive');
    claude.turn(...SECOND);
    await bench.pass();
    expect(tab.names()).toEqual(['inactive']);
    expect(bench.starts()).toEqual([]);

    bench.configure();
    expect(await tab.shows('visible')).toMatchObject({ text: after(SECOND) });
    await bench.pass();
    expect(bench.requests()).toEqual([SECOND[0]]);
  });

  it('starts none without an advisor', async () => {
    bench.configure({ agentId: null });
    bench.terminal('app-1', 'codex', 1, [FIRST]);
    const tab = await bench.look('app-1');
    await tab.shows('inactive');
    await bench.pass();
    expect(bench.starts()).toEqual([]);
  });

  it('asks once for each new turn, with a new id', async () => {
    const codex = bench.terminal('app-1', 'codex', 1, [FIRST]);
    const tab = await shown();
    const first = tab.last();
    codex.begin(SECOND[0]);
    await tab.shows('waiting');
    codex.end(SECOND[1]);
    const second = await tab.shows('visible');
    expect(second.text).toBe(after(SECOND));
    expect(second.id).not.toBe(first.id);
    expect(bench.requests()).toEqual([FIRST[0], SECOND[0]]);
  });
});

describe('turns in the background', () => {
  it('start none until the terminal is looked at, and then only the latest', async () => {
    bench.terminal('app-1', 'codex', 1, [FIRST]);
    const other = bench.terminal('app-2', 'claude', 2, []);
    const front = await shown('app-1');
    const back = await (await bench.open('app-2')).claim();
    for (const turn of [FIRST, SECOND, THIRD]) { other.turn(...turn); await bench.pass(2); }
    await bench.pass();
    expect(back.states()).toEqual([]);
    expect(bench.requests()).toEqual([FIRST[0]]);

    front.blur();
    back.focus();
    expect(await back.shows('visible')).toMatchObject({ text: after(THIRD) });
    await bench.pass();
    expect(bench.requests()).toEqual([FIRST[0], THIRD[0]]);
  });

  it('keeps pending and visible advice when another client focuses a different terminal', async () => {
    bench.terminal('app-1', 'codex', 1, [FIRST]);
    bench.terminal('app-2', 'codex', 2, [SECOND]);
    const { tab } = await held();
    const other = await bench.look('app-2');
    await other.shows('pending');
    expect(tab.last().state).toBe('pending');
    await bench.started(2);
    bench.release();
    expect(await tab.shows('visible')).toMatchObject({ text: after(FIRST) });
    expect(await other.shows('visible')).toMatchObject({ text: after(SECOND) });

    other.blur();
    other.focus();
    await bench.pass();
    expect(other.names()).toEqual(['pending', 'visible']);
    expect(tab.names()).toEqual(['pending', 'visible']);
    expect(bench.starts()).toHaveLength(2);
  });

  it('are not mixed up between two terminals in one folder', async () => {
    bench.terminal('app-1', 'codex', 1, [FIRST]);
    bench.terminal('app-2', 'codex', 2, [SECOND]);
    expect((await shown('app-1')).last().text).toBe(after(FIRST));
    expect((await shown('app-2')).last().text).toBe(after(SECOND));
    const [one, two] = bench.starts().map(({ input }) => input);
    for (const text of SECOND) expect(one).not.toContain(text);
    for (const text of FIRST) expect(two).not.toContain(text);
  });
});

describe('no second request for the same turn', () => {
  let codex;
  beforeEach(() => { codex = bench.terminal('app-1', 'codex', 1, [FIRST]); });
  const onlyOnce = async () => { await bench.pass(); expect(bench.requests()).toEqual([FIRST[0]]); };

  it('when its completion is reported and written again', async () => {
    const tab = await shown();
    for (let time = 0; time < 3; time += 1) { codex.save(); codex.report('running'); codex.report('idle'); }
    codex.terminal.transcript.push('• Redrawn.');
    await onlyOnce();
    expect(tab.names().filter(name => name === 'pending')).toHaveLength(1);
  });

  it('keeps the same offer when the tab is left and comes back', async () => {
    const tab = await shown();
    const offer = tab.last();
    tab.blur();
    await bench.pass(3);
    expect(tab.last()).toEqual(offer);
    tab.focus();
    await onlyOnce();
    expect(tab.names()).toEqual(['pending', 'visible']);
    expect(tab.last()).toEqual(offer);
  });

  it('when the browser reconnects', async () => {
    await (await shown()).close();
    const again = await bench.look('app-1');
    await again.shows('finished');
    await onlyOnce();
    expect(again.names()).toEqual(['finished']);
  });

  it('when a second browser takes the terminal over', async () => {
    const first = await shown();
    const before = first.states().length;
    const second = await bench.look('app-1');
    await second.shows('finished');
    await onlyOnce();
    expect(first.names().slice(before)).not.toContain('visible');
    expect(second.names()).toEqual(['finished']);
  });

  it('when two browsers and the tab keep changing places', async () => {
    bench.advise('hold');
    const tabs = [await bench.open('app-1'), await bench.open('app-1')];
    for (let time = 0; time < 6; time += 1) {
      const tab = await tabs[time % 2].claim();
      tab.focus();
      tab.blur();
      tab.focus();
    }
    const lateReply = bench.pass(20).then(() => bench.release());
    try {
      const settled = () => ['visible', 'finished'].includes(tabs[1].last()?.state);
      await until(settled, () => `result after switching tabs, got ${JSON.stringify(tabs[1].states())}`);
      // A request that lost its reader before its process started is used up as well.
      expect(bench.starts().length).toBeLessThanOrEqual(1);
    } finally {
      await lateReply;
    }
  });

  it('when the backend starts again', async () => {
    await shown();
    await bench.restart();
    const again = await bench.look('app-1');
    await again.shows('finished');
    await onlyOnce();
    codex.turn(...SECOND);
    expect(await again.shows('visible')).toMatchObject({ text: after(SECOND) });
    expect(bench.requests()).toEqual([FIRST[0], SECOND[0]]);
  });

  it('when the backend stopped during the request, whose process is ended', async () => {
    const { pid } = await held();
    await bench.restart();
    await bench.gone(pid);
    bench.release();
    const again = await bench.look('app-1');
    await again.shows('finished');
    await onlyOnce();
    expect(again.names()).not.toContain('visible');
  });

  it('but the terminal opened next under the same name is another one', async () => {
    await shown();
    bench.service.ended('app-1');
    bench.terminals.remove('app-1');
    expect(bench.db.prepare("SELECT count(*) AS n FROM configs WHERE key LIKE 'promptLastTurn.%'").get().n).toBe(0);
    bench.terminal('app-1', 'codex', 2, [SECOND]);
    await bench.restart();
    expect((await shown()).last().text).toBe(after(SECOND));
    expect(bench.requests()).toEqual([FIRST[0], SECOND[0]]);
  });
});

describe('a turn that was only opened again', () => {
  it('starts none for a resumed conversation until its next turn', async () => {
    const claude = bench.terminal('app-1', 'claude', 1, [FIRST], { resumed: true });
    const tab = await bench.look('app-1');
    await tab.shows('finished');
    await bench.pass();
    expect(bench.starts()).toEqual([]);
    claude.turn(...SECOND);
    expect(await tab.shows('visible')).toMatchObject({ text: after(SECOND) });
    expect(bench.requests()).toEqual([SECOND[0]]);
  });
});

describe('a terminal the owner is not free to type in', () => {
  const approval = { rows: ['› 1. Yes, proceed (y)', '  2. No', '', '  Press enter to confirm or esc to cancel'], cursorRow: 0, cursorColumn: 2 };
  const shell = { rows: [...agentScreen('codex').rows.slice(1), 'dev@example ~/work/demo %'], cursorRow: 23, cursorColumn: 26 };

  it.each([
    ['an approval', { screen: approval }, 'waiting'],
    ['a draft', { draft: 'Compare the' }, 'waiting'],
    ['copy mode', { inMode: true }, 'waiting'],
    ['a shell below the old screen', { screen: shell, command: 'zsh' }, 'inactive'],
  ])('starts none at %s, and one once that is over', async (_name, over, state) => {
    const { terminal } = bench.terminal('app-1', 'codex', 1, [FIRST]);
    const usual = { ...terminal };
    Object.assign(terminal, over);
    const tab = await bench.look('app-1');
    await tab.shows(state);
    await bench.pass();
    expect(tab.names()).toEqual([state]);
    expect(bench.starts()).toEqual([]);
    Object.assign(terminal, usual);
    await tab.shows('visible');
    expect(bench.requests()).toEqual([FIRST[0]]);
  });

  it('starts none while a workflow or a driver has the terminal', async () => {
    const codex = bench.terminal('app-1', 'codex', 1, [FIRST]);
    bench.automated.add('app-1');
    const tab = await bench.look('app-1');
    await tab.shows('inactive');
    codex.turn(...SECOND);
    await bench.pass();
    expect(tab.names()).toEqual(['inactive']);
    expect(bench.starts()).toEqual([]);
  });

  it('starts none for who only watches, by browser or phone, and sends nothing to who never asked', async () => {
    const { terminal } = bench.terminal('app-1', 'codex', 1, [FIRST]);
    const silent = await (await bench.open('app-1')).claim();
    const observer = await bench.open('app-1');
    const phone = await bench.open('app-1', { companion: terminal.incarnationId });
    for (const tab of [observer, phone]) tab.focus();
    for (const tab of [observer, phone]) await tab.shows('inactive');
    await bench.pass();
    expect([silent, observer, phone].map(tab => tab.names())).toEqual([[], ['inactive'], ['inactive']]);
    expect(bench.starts()).toEqual([]);
  });
});

describe('evidence, answers and failures are told apart', () => {
  it('withholds without a call, and asks once when valid evidence has come', async () => {
    const codex = bench.terminal('app-1', 'codex', 1, [FIRST, SECOND]);
    const whole = fs.readFileSync(codex.file, 'utf8').split('\n');
    // The first reply is missing from the record.
    fs.writeFileSync(codex.file, whole.filter((_, index) => index !== 3).join('\n'));
    const tab = await bench.look('app-1');
    expect(await tab.shows('withheld')).toEqual({ state: 'withheld', reason: 'incomplete_history' });
    await bench.pass(25);
    expect(tab.names()).toEqual(['withheld']);
    expect(bench.starts()).toEqual([]);

    codex.save();
    expect(await tab.shows('visible')).toMatchObject({ text: after(SECOND) });
    await bench.pass();
    expect(bench.requests()).toEqual([SECOND[0]]);
  });

  it('withholds a terminal whose conversation is not known', async () => {
    const claude = bench.terminal('app-1', 'claude', 1, [FIRST]);
    fs.rmSync(`${bench.home}/.claude/sessions/${claude.pid}.json`);
    const tab = await bench.look('app-1');
    expect(await tab.shows('withheld')).toEqual({ state: 'withheld', reason: 'unbound_session' });
    await bench.pass();
    expect(bench.starts()).toEqual([]);
  });

  it('waits at a turn that has not ended', async () => {
    const codex = bench.terminal('app-1', 'codex', 1, [FIRST]);
    // The screen is back at the prompt, but the record does not say the turn is over.
    codex.begin(SECOND[0]);
    codex.terminal.working = false;
    const tab = await bench.look('app-1');
    await tab.shows('waiting');
    await bench.pass();
    expect(tab.names()).toEqual(['waiting']);
    expect(bench.starts()).toEqual([]);
  });

  it('says invalid data for a malformed record, without a call', async () => {
    const codex = bench.terminal('app-1', 'codex', 1, [FIRST]);
    fs.appendFileSync(codex.file, 'timer, not JSON\n');
    const tab = await bench.look('app-1');
    expect(await tab.shows('failed')).toEqual({ state: 'failed', reason: 'invalid_data' });
    await bench.pass();
    expect(bench.starts()).toEqual([]);
  });

  it('says invalid data for a damaged claim, without a call or a repair', async () => {
    const { terminal } = bench.terminal('app-1', 'codex', 1, [FIRST]);
    const key = claimKey({ hostId: 'local', sessionId: 'app-1', paneId: terminal.paneId });
    bench.db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run(key, '{"ordinal":0}');
    const tab = await bench.look('app-1');
    expect(await tab.shows('failed')).toEqual({ state: 'failed', reason: 'invalid_data' });
    await bench.pass();
    expect(bench.starts()).toEqual([]);
    expect(bench.db.prepare('SELECT value FROM configs WHERE key = ?').get(key).value).toBe('{"ordinal":0}');
  });

  it.each([
    ['none', { state: 'declined' }],
    ['crash', { state: 'failed', reason: 'execution_failed' }],
    ['chatter', { state: 'failed', reason: 'invalid_reply' }],
  ])('ends the turn after one call that answers with %s', async (mode, expected) => {
    bench.advise(mode);
    const codex = bench.terminal('app-1', 'codex', 1, [FIRST]);
    const tab = await bench.look('app-1');
    expect(await tab.shows(expected.state)).toEqual(expected);
    expect(tab.names()).toEqual(['pending', expected.state]);
    bench.advise('suggest');
    tab.blur();
    tab.focus();
    await bench.pass();
    expect(tab.names()).not.toContain('visible');
    expect(bench.requests()).toEqual([FIRST[0]]);

    codex.turn(...SECOND);
    expect(await tab.shows('visible')).toMatchObject({ text: after(SECOND) });
    expect(bench.requests()).toEqual([FIRST[0], SECOND[0]]);
  });
});

describe('a request that is overtaken', () => {
  let codex;
  beforeEach(() => { codex = bench.terminal('app-1', 'codex', 1, [FIRST]); });

  const rename = () => {
    const { name, launchCommand, resetCommand, revision } = bench.agents.get(bench.agent.id);
    bench.agents.update(bench.agent.id, { name: `${name} 2`, launchCommand, resetCommand, revision });
  };
  it.each([
    ['the owner types', ({ tab }) => tab.type('x'), ['finished', 'waiting']],
    ['a draft appears on the screen', () => { codex.terminal.draft = 'Compare'; }, ['finished', 'waiting']],
    ['the tab is left', ({ tab }) => tab.blur(), null],
    ['the browser disconnects', ({ tab }) => tab.close(), null],
    ['another browser takes over', async () => { await (await bench.open('app-1')).claim(); }, null],
    ['the provider is switched off', () => bench.configure({ off: ['codex'] }), ['finished', 'inactive']],
    ['the advisor is cleared', () => bench.configure({ agentId: null }), ['finished', 'inactive']],
    ['the agent is edited', rename, ['finished']],
    ['a driver starts', () => bench.automated.add('app-1'), ['finished', 'inactive']],
    ['the session ends', () => { bench.service.ended('app-1'); bench.terminals.remove('app-1'); }, null],
  ])('is ended and never shown when %s', async (_name, overtake, ends) => {
    const { tab, pid } = await held();
    await overtake({ tab });
    // Its process ends although nobody let it answer.
    await bench.gone(pid);
    bench.release();
    await bench.pass();
    expect(tab.names()).not.toContain('visible');
    if (ends) expect(ends).toContain(tab.last().state);
    expect(bench.starts()).toHaveLength(1);
  });

  it('is not shown to the browser that took over, nor asked again for it', async () => {
    const { tab, pid } = await held();
    const other = await bench.look('app-1');
    await bench.gone(pid);
    bench.release();
    await other.shows('finished');
    await bench.pass();
    expect([...tab.names(), ...other.names()]).not.toContain('visible');
    expect(bench.starts()).toHaveLength(1);
  });

  it('is not shown after leaving and coming back while it ran', async () => {
    const { tab } = await held();
    tab.blur();
    tab.focus();
    bench.release();
    await bench.pass();
    expect(tab.names()).not.toContain('visible');
    expect(tab.last().state).toBe('finished');
    expect(bench.starts()).toHaveLength(1);
  });

  it('does not keep a key from the terminal, nor add one', async () => {
    const { tab } = await held();
    for (const key of ['l', 's']) tab.type(key);
    // Nothing has let the advisor answer yet.
    await vi.waitFor(() => expect(bench.writes).toEqual([['app-1', 'l'], ['app-1', 's']]));
    bench.release();
    await bench.pass();
    expect(bench.writes).toHaveLength(2);
  });

  it('takes a visible suggestion back when the owner types', async () => {
    const tab = await shown();
    tab.type('l');
    await vi.waitFor(() => expect(tab.names().slice(0, 3)).toEqual(['pending', 'visible', 'finished']));
    await bench.pass();
    // What stands in the input now may make it wait; the advice does not come back.
    expect(tab.names().slice(3)).not.toContain('visible');
    expect(bench.writes).toEqual([['app-1', 'l']]);
    expect(bench.requests()).toEqual([FIRST[0]]);
  });
});
