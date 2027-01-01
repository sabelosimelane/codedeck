import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DRIVER_STOP_LABELS, DRIVER_STOP_REASONS, DRIVER_TIMING, INPUT_LEFT_WARNING, textError } from '../../shared/terminal-driver.mjs';
import { cellsKeptInSight, showsLine } from '../terminal-driver/input-readers.js';
import { compareStop, NO_SAMPLES, observeStop, whoHasPane } from '../terminal-driver/stop-detector.js';
import { answeredBy, askAboutChanges, askAboutDecision, askAboutDraft, askAboutInput, askAboutReading, beforeDecision, confirmSent, doubtAboutTyped, inputUnconfirmed, nextPiece, resolveDecision, sessionEnded, stateUnverified, whatDiffered, whatWasRead } from '../terminal-driver/turn.js';
import { agentScreen, observationOf, wrapWords } from './helpers/driver-screens.js';

const driver = (over = {}) => ({ sessionId: 'demo-1', incarnationId: '22222222-2222-4222-8222-222222222222', paneId: '%3', agentCli: 'codex', agentName: 'Reviewer', promptCap: 5, promptsSent: 0, lastSeq: 0, ...over });
const context = (over = {}) => ({ driver: driver(), workflowOwned: false, closing: false, ...over });
const seen = (screen = {}, over = {}) => observationOf(agentScreen('codex', screen), over);
const at = (observation, observedAt) => (observation === null ? null : { ...observation, observedAt });
/** The verdicts of readings five seconds apart. */
function run(readings, over) {
  let state = NO_SAMPLES;
  return readings.map((reading, index) => {
    const step = observeStop(state, at(reading, index * 5_000), context(over));
    state = step.state;
    return step.verdict;
  });
}
const DIALOG = { rows: ['› 1. Yes, proceed (y)', '  2. No', '', '  Press enter to confirm or esc to cancel'], cursorRow: 0, cursorColumn: 2 };

const WAITS = {
  'an unknown status': () => seen({}, { executionStatus: 'unknown', executionReason: 'tmux_lookup_failed', agentCli: null }),
  'a mode': () => seen({}, { inMode: true }),
  'disabled input': () => seen({}, { inputDisabled: true }),
  'a draft': () => seen({ draft: 'Why?' }),
  'an unreadable input': () => seen({}, { input: { kind: 'unreadable' }, around: null }),
  'an empty capture': () => seen({}, { text: '\n\n' }),
  'a stale marker': () => seen({ working: true }, { quietSeconds: 60 }),
  'a background agent': () => seen({}, { backgroundAgents: 1 }),
  'a background shell': () => seen({}, { backgroundShells: 1 }),
  'a background shell the classifier saw': () => seen({ transcript: ['  1 background terminal running · /ps to view · /stop to close'] }),
  work: () => seen({ working: true }),
  'delegated work': () => seen({}, { executionStatus: 'running', executionReason: 'agent_delegated', backgroundAgents: 1 }),
  'a dialog': () => observationOf(DIALOG),
  'an idle screen that needs input': () => seen({}, { needsInput: true }),
  'the agent known only from its screen': () => seen({}, { command: 'node' }),
};
const GONE = {
  'a terminal that is gone': () => null,
  'a dead pane': () => seen({}, { dead: true }),
  'another incarnation': () => seen({}, { incarnationId: '33333333-3333-4333-8333-333333333333' }),
  'no incarnation': () => seen({}, { incarnationId: null }),
  'another main pane': () => seen({}, { paneId: '%4' }),
  'another agent': () => observationOf(agentScreen('claude'), { command: 'claude' }),
};
const OTHER_PROGRAMS = {
  'a shell prompt': () => observationOf({ rows: ['user@host ~/work/demo %'], cursorRow: 0, cursorColumn: 24 }, { command: 'zsh' }),
  'a shell below the old screen': () => seen({}, { command: 'zsh' }),
  'a running command': () => observationOf({ rows: ['building'], cursorRow: 0, cursorColumn: 8 }, { command: 'make' }),
  'a program whose screen looks like another agent': () => observationOf(agentScreen('claude'), { command: 'node' }),
};

describe('3.3 one and two samples', () => {
  it('settles on the second equal safe sample', () => {
    expect(run([seen(), seen(), seen()])).toEqual(['wait', 'settled', 'settled']);
  });

  it('hands over the observation that settled', () => {
    const first = observeStop(NO_SAMPLES, at(seen(), 0), context());
    const second = observeStop(first.state, at(seen(), 5_000), context());
    expect(second.stop.observation).toEqual(at(seen(), 5_000));
    expect(first.stop).toBeNull();
  });

  it('needs five seconds between the two', () => {
    const first = observeStop(NO_SAMPLES, at(seen(), 1_000), context());
    const early = observeStop(first.state, at(seen(), 5_999), context());
    expect(early.verdict).toBe('wait');
    expect(observeStop(early.state, at(seen(), 6_000), context()).verdict).toBe('settled');
  });

  it.each([
    ['new text', () => seen({ transcript: ['Another line'] })], ['the cursor', () => ({ ...seen(), cursorColumn: 3 })], ['the row of the cursor', () => ({ ...seen(), cursorRow: 1 })],
    ['a line far above the visible screen', () => seen({}, { history: ['old line'] })], ['the alternate screen', () => seen({}, { historyOmitted: true })],
  ])('starts again from a sample that differs in %s', (_name, other) => {
    expect(run([seen(), other(), seen(), seen()])).toEqual(['wait', 'wait', 'wait', 'settled']);
    expect(run([seen(), other(), other()])).toEqual(['wait', 'wait', 'settled']);
  });

  it('starts again when the program goes by another of its names', () => {
    const claude = command => observationOf(agentScreen('claude'), { command });
    const of = { driver: driver({ agentCli: 'claude' }) };
    expect(run([claude('claude'), claude('claude')], of)).toEqual(['wait', 'settled']);
    expect(run([claude('claude'), claude('2.1.321')], of)).toEqual(['wait', 'wait']);
  });

  it('does not count the marks or the time as a difference', () => {
    expect(run([seen(), { ...seen(), around: { above: [], below: [] } }])).toEqual(['wait', 'settled']);
  });

  it.each(Object.entries(WAITS))('waits at %s and drops the first sample', (_name, reading) => {
    expect(run([reading(), reading(), reading()])).toEqual(['wait', 'wait', 'wait']);
    expect(run([seen(), reading(), seen(), seen()])).toEqual(['wait', 'wait', 'wait', 'settled']);
  });

  it.each(Object.entries(GONE))('ends at once at %s', (_name, reading) => {
    expect(run([reading()])).toEqual(['gone']);
    expect(run([seen(), reading()])).toEqual(['wait', 'gone']);
  });

  it('ends at once when a workflow claims the terminal', () => {
    expect(run([seen()], { workflowOwned: true })).toEqual(['gone']);
    expect(compareStop({ key: '' }, seen(), context({ workflowOwned: true }))).toBe('gone');
  });

  it.each(Object.entries(OTHER_PROGRAMS))('waits once at %s and ends at the second in a row', (_name, reading) => {
    expect(run([reading(), reading()])).toEqual(['wait', 'gone']);
    expect(run([seen(), reading(), seen(), reading(), reading()])).toEqual(['wait', 'wait', 'wait', 'wait', 'gone']);
  });

  it.each(Object.entries(WAITS))('%s breaks a row of other programs', (_name, reading) => {
    const shell = OTHER_PROGRAMS['a shell prompt'];
    expect(run([shell(), reading(), shell(), shell()])).toEqual(['wait', 'wait', 'wait', 'gone']);
  });

  it('two different other programs in a row still end it', () => {
    expect(run([OTHER_PROGRAMS['a shell prompt'](), OTHER_PROGRAMS['a running command']()])).toEqual(['wait', 'gone']);
  });

  it('ends a Kiro driver at the shell Kiro ran in, which its screen still names', () => {
    const shell = () => observationOf(agentScreen('kiro'), { command: 'zsh' });
    expect(shell().agentCli).toBe('kiro');
    expect(run([shell(), shell()], { driver: driver({ agentCli: 'kiro' }) })).toEqual(['wait', 'gone']);
  });

  it('holds everything while the terminal is being closed, even when it already looks gone', () => {
    expect(run([seen(), seen(), null, OTHER_PROGRAMS['a shell prompt'](), OTHER_PROGRAMS['a shell prompt']()], { closing: true })).toEqual(Array(5).fill('wait'));
    const first = observeStop(NO_SAMPLES, at(seen(), 0), context());
    const held = observeStop(first.state, at(seen(), 5_000), context({ closing: true }));
    expect(observeStop(held.state, at(seen(), 10_000), context()).verdict).toBe('wait');
  });

  it('never takes the published status of a driven terminal for evidence', () => {
    expect(run([seen({}, { executionStatus: 'running', executionReason: 'driver_active' }), seen({}, { executionStatus: 'running', executionReason: 'driver_active' })])).toEqual(['wait', 'wait']);
  });
});

describe('3.3 the same stop, later', () => {
  const settled = () => observeStop(observeStop(NO_SAMPLES, at(seen(), 0), context()).state, at(seen(), 5_000), context()).stop;

  it('is the same only while nothing changed', () => {
    expect(compareStop(settled(), at(seen(), 5_001), context())).toBe('same');
    for (const other of [seen({ transcript: ['Another line'] }), { ...seen(), cursorColumn: 3 }, ...Object.values(WAITS).map(reading => reading()), ...Object.values(OTHER_PROGRAMS).map(reading => reading())]) {
      expect(compareStop(settled(), other, context())).toBe('changed');
    }
    for (const reading of Object.values(GONE)) expect(compareStop(settled(), reading(), context())).toBe('gone');
    expect(compareStop(settled(), seen(), context({ closing: true }))).toBe('changed');
  });
});

const prompt = (text = 'Which log line?') => ({ action: 'prompt', prompt: text, reason: 'No evidence yet' });
const ask = { action: 'ask_owner', message: 'Approve the deploy?', reason: 'It needs the owner' };
const done = { action: 'done', message: 'The cause is a stale index.', reason: 'The test passes' };
const turns = (...prompts) => prompts.map((text, index) => ({ seq: index + 1, action: 'prompt', prompt: text, reason: 'r', status: 'sent' }));

describe('3.4 what a decision does', () => {
  it('asks the owner, not the agent, once the prompt limit is reached', () => {
    expect(beforeDecision(driver({ promptsSent: 4, promptCap: 5 }))).toBeNull();
    expect(beforeDecision(driver({ promptsSent: 5, promptCap: 5 }))).toEqual({ effect: 'ask', message: 'The limit of 5 prompts is used up. Switch off and drive again to go on.', reason: 'The prompt limit is reached', input: null, provenByWork: false });
    expect(beforeDecision(driver({ promptsSent: 1, promptCap: 1 }))).toMatchObject({ effect: 'ask', message: 'The limit of 1 prompt is used up. Switch off and drive again to go on.' });
  });

  it.each([['prompt', prompt()], ['ask_owner', ask], ['done', done], ['a repeated prompt', prompt('Why?')]])('discards a stale %s', (_name, decision) => {
    expect(resolveDecision({ driver: driver({ lastSeq: 1 }), turns: turns('Why?'), decision, stop: 'changed', ownerActed: false })).toEqual({ effect: 'discard', lastSeq: 1 });
  });

  it.each([['prompt', prompt()], ['ask_owner', ask], ['done', done]])('lets a lost terminal win over a %s', (_name, decision) => {
    expect(resolveDecision({ driver: driver(), turns: [], decision, stop: 'gone', ownerActed: false })).toEqual({ effect: 'stop', ...sessionEnded() });
  });

  it('reserves a new prompt after the last turn', () => {
    expect(resolveDecision({ driver: driver({ lastSeq: 2 }), turns: turns('Why?', 'Where?'), decision: prompt(), stop: 'same', ownerActed: false })).toEqual({ effect: 'reserve', lastSeq: 2, prompt: 'Which log line?', reason: 'No evidence yet' });
    expect(resolveDecision({ driver: driver(), turns: [], decision: prompt(), stop: 'same', ownerActed: false }).effect).toBe('reserve');
  });

  it('asks the owner on a handoff and closes on the end state, with their own words', () => {
    expect(resolveDecision({ driver: driver({ lastSeq: 1 }), turns: turns('Why?'), decision: ask, stop: 'same', ownerActed: false })).toEqual({ effect: 'ask', message: 'Approve the deploy?', reason: 'It needs the owner', input: null, provenByWork: false });
    expect(resolveDecision({ driver: driver(), turns: [], decision: done, stop: 'same', ownerActed: false })).toEqual({ effect: 'stop', reason: 'end_state_reached', message: 'The cause is a stale index.', closing: { lastSeq: 0, reason: 'The test passes' } });
  });

  it.each(['Which log line?', 'which LOG line?', 'Which  log \u00a0 line?', 'Which\u3000log\u2003line?', ' Which log line? '])('asks the owner when %j repeats the last prompt', text => {
    expect(resolveDecision({ driver: driver({ lastSeq: 2 }), turns: turns('Why?', 'Which log line?'), decision: prompt(text), stop: 'same', ownerActed: false })).toEqual({ effect: 'ask', message: 'The next prompt repeated the last one.', reason: 'No evidence yet', input: null, provenByWork: false });
  });

  it('folds case without a locale', () => {
    expect(resolveDecision({ driver: driver({ lastSeq: 1 }), turns: turns('LIST ITEMS'), decision: prompt('list items'), stop: 'same', ownerActed: false }).effect).toBe('ask');
  });

  it('does not take a prompt for a repeat when the owner was asked in between', () => {
    const asked = [...turns('Which log line?'), { seq: 2, action: 'ask_owner', message: 'Approve?', reason: 'r' }];
    expect(resolveDecision({ driver: driver({ lastSeq: 2 }), turns: asked, decision: prompt(), stop: 'same', ownerActed: true })).toMatchObject({ effect: 'reserve', lastSeq: 2 });
    expect(resolveDecision({ driver: driver({ lastSeq: 2 }), turns: asked, decision: prompt(), stop: 'same', ownerActed: false })).toMatchObject({ effect: 'ask' });
    expect(() => resolveDecision({ driver: driver({ lastSeq: 2 }), turns: asked, decision: prompt(), stop: 'same' })).toThrow('ownerActed');
  });

  it.each(['Which log line', 'Which log lines?', 'Why?'])('does not take %j for a repeat of the last prompt', text => {
    expect(resolveDecision({ driver: driver({ lastSeq: 2 }), turns: turns('Why?', 'Which log line?'), decision: prompt(text), stop: 'same', ownerActed: false }).effect).toBe('reserve');
  });

  it('refuses a comparison or an action it does not know', () => {
    expect(() => resolveDecision({ driver: driver(), turns: [], decision: prompt(), stop: 'maybe', ownerActed: false })).toThrow('stop');
    expect(() => resolveDecision({ driver: driver(), turns: [], decision: { action: 'wait' }, stop: 'same', ownerActed: false })).toThrow('action');
  });
});

/** What the driver does with a reading after typing: a lost terminal ends it, a doubt keeps it from pressing Enter. */
const showsTypedLine = readings => (whoHasPane(readings.after, readings.context) === 'gone' ? 'gone' : doubtAboutTyped(readings) === null ? 'shown' : 'unproved');

describe('3.4 the typed line before Enter', () => {
  const LINE = 'Which log line shows the first failure, and what does the failing test print when you run it alone?';
  const before = () => seen({ width: 60 });
  const shows = (after, over) => showsTypedLine({ before: before(), after, line: LINE, context: context(over) });

  it('accepts the expected echo, wrapped, with hints that disappeared', () => {
    expect(shows(seen({ width: 60, draft: LINE }))).toBe('shown');
  });

  it('recognizes only the disappearing Codex welcome logo on the first wrapped prompt', () => {
    const logo = readFileSync(new URL('./fixtures/agent-screens/codex/idle-fresh.txt', import.meta.url), 'utf8')
      .split('\n').filter(row => /[⠀-⣿]/u.test(row));
    const head = ['', '  >_ OpenAI Codex (v0.180.0)', '     ~/work/demo', '  permissions: YOLO mode'];
    const rule = '─'.repeat(120);
    const controls = ['  Local  ⌃x b cycle', '', rule];
    const status = '  GPT-6.3 Astra xhigh · ~/work/demo · Ready · Context 0% used';
    const warnings = '⚠ 13 warnings · f2 to view';
    const input = [...Array(7).fill('example '.repeat(14) + 'ok'), 'Check now'];
    const line = input.join(' ');
    const idle = [...head, '', '', ...logo, '', '', ...controls, '› Ask Codex to do anything',
      rule, status, '  ? for shortcuts'.padEnd(119 - warnings.length) + warnings];
    const typed = [...head, ...Array(14).fill(''), ...controls, ...input.map((row, i) => (i ? '  ' : '› ') + row),
      rule, status, warnings.padStart(119)];
    const read = (rows, cursorColumn) => observationOf({ rows, cursorColumn, cursorRow: 28, width: 120 });
    const before = read(idle, 2);
    const after = read(typed, 11);
    const check = (from, to) => doubtAboutTyped({ before: from, after: to, line, context: context() });
    expect(line).toHaveLength(814);
    expect(showsLine(after.input, line, 0)).toBe(true);
    expect(whatDiffered({ before, after })).toMatchObject({ aboveBefore: 28, aboveAfter: 21, grown: 7, differsAt: 3 });
    expect(check(before, after)).toBeNull();
    expect(check(read(idle.with(10, ''), 2), after)).toBe('above');
    expect(check(read(idle.with(10, '  New output'), 2), after)).toBe('above');
    expect(check(read(idle.with(10, idle[10] + '⠁'), 2), after)).toBe('above');
    expect(check(before, read(typed.with(2, '     ~/work/other'), 11))).toBe('above');
    expect(check(before, read(typed.with(3, '  permissions: read only'), 11))).toBe('above');
    expect(check(before, read(typed.with(8, '  New output'), 11))).toBe('above');
    expect(check(before, read(typed.with(18, '  Remote'), 11))).toBe('above');
    expect(check(before, read(typed.with(31, '  New warning'), 11))).toBe('below');
    expect(check(before, read(typed.with(28, '  Other now'), 11))).toBe('input');
    expect(check(before, { ...after, screenColumns: 121 })).toBe('above');
  });

  it.each(['Why?', LINE])('accepts a disappearing Codex tip without a pinned request for %s', line => {
    const reply = '• The first check passed.';
    const tip = '  └ Tip: Open the command menu.';
    const idle = seen({ width: 60, transcript: [reply, tip] });
    const after = seen({ width: 60, transcript: [reply], draft: line });
    const check = before => doubtAboutTyped({ before, after, line, context: context() });
    expect(check(idle)).toBeNull();
    expect(check(seen({ width: 60, transcript: [tip, reply] }))).toBe('above');
    expect(check(seen({ width: 60, transcript: [reply, tip, ''] }))).toBe('above');
    expect(check(seen({ width: 60, transcript: [reply, '  └ Unrelated output.'] }))).toBe('above');
    expect(check(seen({ width: 61, transcript: [reply, tip] }))).toBe('above');
  });

  it('accepts a hint cut short below the input, as Claude draws it', () => {
    const claude = screen => observationOf(agentScreen('claude', { width: 60, ...screen }), { command: 'claude' });
    expect(showsTypedLine({ before: claude(), after: claude({ draft: LINE }), line: LINE, context: context({ driver: driver({ agentCli: 'claude' }) }) })).toBe('shown');
  });

  it('accepts Aider, whose screen reads as working while a draft stands in it', () => {
    const aider = screen => observationOf(agentScreen('aider', { width: 60, ...screen }), { command: 'aider' });
    expect(aider({ draft: LINE }).executionReason).toBe('agent_working');
    const of = context({ driver: driver({ agentCli: 'aider' }) });
    expect(showsTypedLine({ before: aider(), after: aider({ draft: LINE }), line: LINE, context: of })).toBe('shown');
    expect(showsTypedLine({ before: aider(), after: aider(), line: LINE, context: of })).toBe('unproved');
  });

  describe.each([['codex', 'codex'], ['claude', 'claude']])('%s: what may differ around it', (name, command) => {
    const TRANSCRIPT = ['• The parser test fails on line 12.', '', '  It prints:', '    expected 3, got 4'];
    const drawn = (screen = {}) => agentScreen(name, { width: 60, transcript: TRANSCRIPT, ...screen });
    const reading = (screen, line) => observationOf(typeof line === 'function' ? line(screen) : screen, { command });
    const verdict = ({ line = LINE, height = 24, first = TRANSCRIPT, then = first, edit }) => showsTypedLine({
      before: reading(drawn({ height, transcript: first })), after: reading(drawn({ height, transcript: then, draft: line }), edit), line, context: context({ driver: driver({ agentCli: name }) }),
    });
    const below = change => screen => ({ ...screen, rows: screen.rows.map((row, index) => (index > screen.cursorRow ? change(row) : row)) });

    it('nothing: a short line, a wrapped one, and one that pushes the first rows off the screen', () => {
      for (const line of ['Why?', LINE]) expect(verdict({ line })).toBe('shown');
      const long = Array.from({ length: 10 }, (_, index) => `row ${index}`);
      const height = name === 'codex' ? 16 : 15;
      for (const line of [`${LINE} ${LINE}`, `${LINE} ${LINE} ${LINE}`]) {
        const [was, now] = [null, line].map(draft => drawn({ transcript: long, height, draft }).rows);
        expect(was).toContain('row 0');
        expect(now).not.toContain('row 0');
        expect(verdict({ line, first: long, height })).toBe('shown');
      }
    });

    it.each([
      ['a row cut short', ['• The parser test', ...TRANSCRIPT.slice(1)]], ['a row that lost its start', ['  parser test fails on line 12.', ...TRANSCRIPT.slice(1)]], ['everything gone', []],
      ['the first row gone', TRANSCRIPT.slice(1)], ['the last row gone', TRANSCRIPT.slice(0, -1)], ['a middle row gone', TRANSCRIPT.filter(row => row !== '  It prints:')],
      ['a row blanked', TRANSCRIPT.map(row => (row === '  It prints:' ? '' : row))], ['a row moved to the left', TRANSCRIPT.map(row => row.replace(/^ {4}/, '  '))], ['a new row', [...TRANSCRIPT, '• Another job']], ['a repeated row', [...TRANSCRIPT, TRANSCRIPT.at(-1)]],
      ['rows exchanged', TRANSCRIPT.toReversed()],
    ])('not %s', (_name, then) => {
      for (const line of ['Why?', LINE]) expect(verdict({ line, then })).toBe('unproved');
    });

    it('blank rows, which say nothing: one gone, and one more', () => {
      for (const line of ['Why?', LINE]) for (const then of [TRANSCRIPT.filter(row => row !== ''), [...TRANSCRIPT, '']]) expect(verdict({ line, then })).toBe('shown');
    });

    it('not a first row gone where the screen still had room below, and not more rows than the line took', () => {
      const pulledUp = (screen, by) => ({ rows: [...screen.rows.slice(by), ...Array(by).fill('')], cursorRow: screen.cursorRow - by, cursorColumn: screen.cursorColumn });
      const both = (free, erased) => {
        // The screen starts at the first row of the transcript, with `free` rows left below.
        const onTop = screen => { const lead = screen.rows.findIndex(row => row !== ''); return pulledUp(screen, lead); };
        const was = onTop(drawn({ height: 30 }));
        const now = onTop(drawn({ height: 30, draft: LINE }));
        const used = was.rows.findLastIndex(row => row !== '') + 1;
        const cut = screen => ({ ...screen, rows: screen.rows.slice(0, used + free) });
        return showsTypedLine({ before: reading(cut(was)), after: reading(cut(pulledUp(now, erased))), line: LINE, context: context({ driver: driver({ agentCli: name }) }) });
      };
      expect(both(8, 0)).toBe('shown');
      expect(both(8, 1)).toBe('unproved');
      expect(both(1, 1)).toBe('shown');
      expect(both(1, 2)).toBe('unproved');
    });

    it('not a row that came in at the top, unless it is blank', () => {
      const typed = drawn({ draft: 'Why?', height: 12 });
      const before = drawn({ height: 12 });
      const verdictAt = top => showsTypedLine({
        before: reading({ ...before, rows: before.rows.slice(1), cursorRow: before.cursorRow - 1 }), after: reading({ ...typed, rows: [...top, ...typed.rows.slice(name === 'codex' ? 1 : 0)], cursorRow: typed.cursorRow + top.length - (name === 'codex' ? 1 : 0) }), line: 'Why?', context: context({ driver: driver({ agentCli: name }) }),
      });
      expect(verdictAt([''])).toBe('shown');
      expect(verdictAt(['• Another job'])).toBe('unproved');
    });

    it('not a status below that was cut, changed or removed', () => {
      expect(verdict({ edit: below(row => row) })).toBe('shown');
      for (const change of [row => row.replace(/(demo default|auto mode).*/, '$1'), row => row.replace(/demo default|auto mode/, 'plan mode'), row => (/demo default|auto mode/.test(row) ? '' : row)]) {
        expect(verdict({ edit: below(change) })).toBe('unproved');
      }
    });
  });

  // Both measured on Claude Code 2.1.355 with an input that grew by one row.
  describe('Claude Code with an input that grows', () => {
    const RULE = '─'.repeat(60);
    const claude = (above, input) => observationOf({
      rows: [...above, RULE, ...input, RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'], cursorRow: above.length + input.length, cursorColumn: input.at(-1).length,
    }, { command: 'claude' });
    const [first, second] = wrapWords(LINE, 56);
    const verdict = (above, then) => showsTypedLine({ before: claude(above, ['❯\u00a0']), after: claude(then, [`❯\u00a0${first}`, `  ${second}`]), line: LINE, context: context({ driver: driver({ agentCli: 'claude' }) }) });

    it('takes the free rows between a new conversation and its input', () => {
      expect(verdict([' ▐▛███▛█   Claude Code', '', '⚠ A notice', '', '', '', ''], [' ▐▛███▛█   Claude Code', '', '⚠ A notice', '', '', ''])).toBe('shown');
      expect(verdict([' ▐▛███▛█   Claude Code', '', '⚠ A notice', '', '', '', ''], [' ▐▛███▛█   Claude Code', '', '⚠ Another', '', '', ''])).toBe('unproved');
    });

    it('may blank the row that moved to the top of a full screen, and no other', () => {
      const rows = ['', '❯ Check the parser', '', '⏺ - Point 1', '  - Point 2', '', '✻ Brewed for 4s', ''];
      expect(verdict(rows, ['', '', '⏺ - Point 1', '  - Point 2', '', '✻ Brewed for 4s', ''])).toBe('shown');
      expect(verdict(rows, ['', '', '', '  - Point 2', '', '✻ Brewed for 4s', ''])).toBe('unproved');
      expect(verdict(rows, ['', '', '⏺ - Point 1', '  - Point 2', '', '', ''])).toBe('unproved');
      expect(verdict(rows, ['', '', '⏺ - Point 1', '  - Point 2', '✻ Brewed for 4s', '⏺ Another job ended', ''])).toBe('unproved');
    });

    // Claude keeps the row right above its input for its own short notices, and leaves it blank otherwise.
    it('may show, change or drop a notice right above its input, and nothing above that', () => {
      const talk = ['', '❯ Check the parser', '', '⏺ Shall I go on?'];
      const [one, other] = ['                 new task? /clear to save 90k tokens', '  Update installed'];
      for (const [was, now] of [[one, ''], ['', one], [one, other]]) {
        expect(verdict([...talk, was], [...talk.slice(1), now])).toBe('shown');
        expect(verdict([...talk, was], [...talk.slice(1, -1), '⏺ Another job ended', now])).toBe('unproved');
        expect(verdict([...talk, was, ''], [...talk.slice(1), now, ''])).toBe('unproved');
      }
    });

    // Measured with a plan open beside the conversation: it stays at the top, shows fewer rows and changes its last two.
    describe('beside an open panel', () => {
      const beside = (left, right, column = 40) => left.map((row, index) => `${row.padEnd(column)}│${right[index] === '' ? '' : `   ${right[index]}`}`);
      const talk = ['', '⏺ Both checks passed.', '', '⏺ The plan is ready. Shall I start it?', '', '✻ Worked for 12s', '', ''];
      const plan = ['Parser drill', '', 'Steps', '1. Record the starting point', '2. Run the parser', '↓ 6 more', '', '[ Start ]  enter to start · esc to close'];
      const shorter = ['Parser drill', '', 'Steps', '1. Record the starting point', '↓ 7 more', '', '[ Start ]  clear the prompt to comment'];
      const was = beside(talk, plan);
      it('lets the conversation move up and the panel show less of the same', () => {
        expect(verdict(was, beside(talk.slice(1), shorter))).toBe('shown');
      });
      it('lets a notice come and go beside the panel too', () => {
        expect(verdict(was, beside([...talk.slice(1, -1), '  Update installed'], shorter))).toBe('shown');
        expect(verdict(was, beside([...talk.slice(1, -2), '  Update installed', ''], shorter))).toBe('unproved');
      });
      it('takes a panel that is scrolled and has no button left', () => {
        const [scrolled, then] = [['1. Record the starting point', '2. Run the parser', '3. Compare', '4. Restore', '', '↑ 3 more · ↓ 2 more', '', '→ to comment · esc to close'], ['1. Record the starting point', '2. Run the parser', '3. Compare', '', '↑ 3 more · ↓ 3 more', '', 'clear the prompt to comment']];
        expect(verdict(beside(talk, scrolled), beside(talk.slice(1), then))).toBe('shown');
        expect(verdict(beside(talk, scrolled), beside(talk.slice(1), [...then.slice(0, 2), '3. Delete', ...then.slice(3)]))).toBe('unproved');
        expect(verdict(beside(talk, scrolled), beside(talk.slice(1), [...then.slice(0, -1), '[ Start ]  clear the prompt to comment']))).toBe('unproved');
      });
      it.each([
        ['new output in the conversation', beside([...talk.slice(1, 5), '⏺ Another job ended', '', ''], shorter)],
        ['another text in the panel', beside(talk.slice(1), ['Parser drill', '', 'Steps', '1. Delete the parser', '↓ 7 more', '', '[ Start ]  clear the prompt to comment'])],
        ['another button', beside(talk.slice(1), [...shorter.slice(0, -1), '[ Delete ]  clear the prompt to comment'])],
        ['a panel that says more', beside(talk.slice(1), [...shorter.slice(0, 4), 'The parser drill has started', '', shorter[6]])],
        ['a panel that is wider', beside(talk.slice(1), shorter, 44)],
        ['a panel that closed', talk.slice(1)],
      ])('does not prove it with %s', (_name, then) => {
        expect(verdict(was, then)).toBe('unproved');
      });
      it('does not prove it with a panel that opened', () => {
        expect(verdict(talk, beside(talk.slice(1), shorter))).toBe('unproved');
      });
      it('does not take a bar before every row for a panel', () => {
        for (const indent of ['', '  ']) {
          const bar = rows => rows.map(row => `${indent}│ ${row}`.trimEnd());
          expect(verdict(bar(talk), bar([...talk.slice(1, 5), '⏺ Another job ended', '']))).toBe('unproved');
          expect(verdict(bar(talk), bar(talk.slice(1, 5)))).toBe('unproved');
        }
      });
    });
  });

  describe('Claude redraws between the empty prompt and the final two draft readings', () => {
    const claude = (transcript, draft = null) => observationOf(agentScreen('claude', { transcript, draft }), { command: 'claude' });
    const check = (before, after, echo) => doubtAboutTyped({ before, after, echo, line: LINE, context: context({ driver: driver({ agentCli: 'claude' }) }) });
    const original = claude(['⏺ Old output', '', '  Should I check the logs?']);
    const shifted = claude(['  Should I check the logs?'], LINE);

    it('accepts extra scrolling only with two identical full draft readings', () => {
      expect(check(original, shifted, shifted)).toBeNull();
      for (const echo of [null, { ...shifted, inMode: true }, { ...shifted, needsInput: true },
        { ...shifted, inputDisabled: true }, { ...shifted, paneId: '%10' },
        { ...shifted, input: { ...shifted.input, cursorAtEnd: false } }]) {
        expect(check(original, shifted, echo)).toBe('above');
      }
    });

    it('rejects a changed question even if it is a suffix of the original row', () => {
      const changed = claude(['  check the logs?'], LINE);
      expect(check(original, changed, changed)).toBe('above');
    });

    it('requires two settled full draft readings to allow a Claude footer redraw alone', () => {
      const before = claude(['⏺ Ready']);
      const after = claude(['⏺ Ready'], LINE);
      before.around.below = before.around.below.map(row => row.replace(' (shift+tab to cycle)', ''));
      expect(check(before, after, after)).toBeNull();
      for (const echo of [null, { ...after, text: 'different' }, { ...after, input: { ...after.input, cursorAtEnd: false } },
        { ...after, input: { ...after.input, kind: 'scrolled' } }, { ...after, needsInput: true }]) {
        expect(check(before, after, echo)).toBe('below');
      }
    });

    it('still checks the footer when both draft readings show the new mode', () => {
      const mode = { ...shifted, around: { ...shifted.around, below: [...shifted.around.below, 'plan mode'] } };
      expect(check(original, mode, mode)).toBe('below');
    });
  });

  it('proves a line that scrolled in its box only when all of it was read back while it was typed', () => {
    const long = `${LINE} ${LINE} ${LINE}`;
    const claude = screen => observationOf(agentScreen('claude', { width: 48, inputRows: 3, ...screen }), { command: 'claude' });
    const doubt = (line, over) => doubtAboutTyped({ before: claude(), after: claude({ draft: long }), line, context: context({ driver: driver({ agentCli: 'claude' }) }), ...over });
    expect(claude({ draft: long }).input.kind).toBe('scrolled');
    expect(doubt(long, { shown: long.length })).toBeNull();
    expect(doubt(long)).toBe('input');
    expect(doubt(`${long} now`, { shown: 2_000 })).toBe('input');
    expect(doubt(long, { shown: long.length, after: claude({ draft: long, transcript: ['• Something else happened.'] }) })).toBe('above');
  });

  it('accepts a Claude footer redraw with a scrolled draft only after a complete readback and two stable final views', () => {
    const line = [LINE, LINE, LINE].join(' ');
    const claude = draft => observationOf(agentScreen('claude', { width: 48, inputRows: 3, draft }), { command: 'claude' });
    const before = claude(null);
    before.around.below.push('  ⏺ main', '  ◯ review  Checking the diff');
    const after = claude(line);
    expect(after.input.kind).toBe('scrolled');
    const doubt = over => doubtAboutTyped({ before, after, line, shown: line.length, echo: after, context: context({ driver: driver({ agentCli: 'claude' }) }), ...over });
    expect(doubt({})).toBeNull();
    for (const change of [{ shown: 0 }, { shown: line.length - 1 }, { echo: null }, { echo: { ...after, text: 'new output' } },
      { echo: { ...after, input: { ...after.input, text: 'changed' } } }, { echo: { ...after, inMode: true } },
      { echo: { ...after, paneId: '%99' } }, { echo: { ...after, input: { ...after.input, cursorAtEnd: false } } }]) {
      expect(doubt(change)).not.toBeNull();
    }
  });

  it('takes work for no answer while the end of a long line still stands in the input', () => {
    const working = draft => answeredBy(observationOf(agentScreen('claude', { width: 48, inputRows: 3, working: true, draft }), { command: 'claude' }), { ownerActed: false, provenByWork: true, context: context({ driver: driver({ agentCli: 'claude' }) }) });
    expect([working(null), working(LINE), working(`${LINE} ${LINE} ${LINE}`)]).toEqual(['work', null, null]);
  });

  it('says what it could not prove', () => {
    const doubt = (after, over) => doubtAboutTyped({ before: before(), after, line: LINE, context: context(over) });
    expect(doubt(seen({ width: 60, draft: LINE }))).toBeNull();
    expect(doubt(seen({ width: 60, draft: LINE }), { closing: true })).toBe('pane');
    expect(doubt(seen({ width: 60, draft: LINE, working: true }))).toBe('state');
    expect(doubt(before())).toBe('input');
    expect(doubt(seen({ width: 60, draft: LINE, transcript: ['• The parser test fails on line 12.', '• Something else happened.'] }))).toBe('above');
    const screen = agentScreen('codex', { width: 60, draft: LINE });
    expect(doubt(observationOf({ ...screen, rows: [...screen.rows, '  src/parser.js'] }))).toBe('below');
  });

  it('accepts the hint about running agents going, as Claude shows it beside the mode', () => {
    const claude = (screen, hint) => { const drawn = agentScreen('claude', screen); return observationOf({ ...drawn, rows: drawn.rows.map(row => row.replace(' · ← for agents', '') + (/⏵⏵/.test(row) ? hint : '')) }, { command: 'claude' }); };
    const verdict = (was, now) => showsTypedLine({ before: claude({}, was), after: claude({ draft: 'Why?' }, now), line: 'Why?', context: context({ driver: driver({ agentCli: 'claude' }) }) });
    expect(verdict(' · ← 1 agent', '')).toBe('shown');
    expect(verdict(' · ← 2 agents', ' · ← 2 agents')).toBe('shown');
    expect(verdict(' · ← 1 agent', ' · ← 2 agents')).toBe('unproved');
    expect(verdict('', ' · ← 1 agent')).toBe('unproved');
  });

  it.each([
    ['a space behind it', () => seen({ width: 60, draft: `${LINE} ` })], ['the cursor inside it', () => ({ ...seen({ width: 60, draft: LINE }, { input: { ...seen({ width: 60, draft: LINE }).input, cursorAtEnd: false } }) })],
    ['nothing was echoed', () => before()], ['only part of it', () => seen({ width: 60, draft: LINE.slice(0, -4) })], ['more than it', () => seen({ width: 60, draft: `${LINE} now` })], ['another draft', () => seen({ width: 60, draft: 'Why?' })],
    ['a collapsed paste', () => seen({ width: 60, draft: ['[Pasted Content 1200 chars]'] })], ['a mode', () => seen({ width: 60, draft: LINE }, { inMode: true })], ['disabled input', () => seen({ width: 60, draft: LINE }, { inputDisabled: true })],
    ['work', () => seen({ width: 60, draft: LINE, working: true })], ['a new line above', () => seen({ width: 60, draft: LINE, transcript: ['• The parser test fails on line 12.', '• Something else happened.'] })],
    ['a list of files below', () => { const screen = agentScreen('codex', { width: 60, draft: LINE }); return observationOf({ ...screen, rows: [...screen.rows, '  src/parser.js'] }); }],
    ['a dialog', () => observationOf(DIALOG)], ['a dialog over the draft', () => seen({ width: 60, draft: LINE }, { needsInput: true })], ['a background agent', () => seen({ width: 60, draft: LINE }, { backgroundAgents: 1 })],
    ['a background shell', () => seen({ width: 60, draft: LINE }, { backgroundShells: 1 })], ['an unknown status', () => seen({ width: 60, draft: LINE }, { executionStatus: 'unknown' })], ['a shell', OTHER_PROGRAMS['a shell prompt']],
    ['another name of the program', () => seen({ width: 60, draft: LINE }, { foregroundCommand: 'codex2' })],
  ])('does not prove it with %s', (_name, after) => {
    expect(shows(after())).toBe('unproved');
  });

  it('reports a lost terminal, and proves nothing while it is being closed', () => {
    for (const reading of Object.values(GONE)) expect(shows(reading())).toBe('gone');
    expect(shows(seen({ width: 60, draft: LINE }), { workflowOwned: true })).toBe('gone');
    expect(shows(seen({ width: 60, draft: LINE }), { closing: true })).toBe('unproved');
  });
});

// Claude Code folds more than 800 characters that arrive at once into "[Pasted text #1]".
const piecesOf = (line, cells) => {
  const pieces = [];
  for (let from = 0; from < line.length; from += pieces.at(-1).length) pieces.push(nextPiece(line, from, cells));
  return pieces;
};
describe('3.4 typing a long line in pieces', () => {
  const SHORT = 'Which log line shows it?';
  const WORDS = 'show each test failing before the fix and passing after ';
  it.each([['a short line', SHORT], ['a long line', WORDS.repeat(35).trim()], ['one long word', 'x'.repeat(2000)], ['characters of two units', '😀'.repeat(900)], ['paths and marks', 'Read server/terminal-driver/turn.js! Then /srv/demo !important '.repeat(30).trim()]])('keeps %s whole', (_name, line) => {
    for (const cells of [7, 60, 400]) expect(piecesOf(line, cells).every(piece => textError('prompt', piece) === null)).toBe(true);
    const pieces = piecesOf(line, 400);
    expect(pieces.join('')).toBe(line);
    for (const piece of pieces) {
      // The terminal runtime refuses anything else, such as a piece that begins like a command.
      expect(textError('prompt', piece)).toBeNull();
      expect(piece.isWellFormed()).toBe(true);
      expect(piece.length).toBeLessThanOrEqual(400);
    }
    if (line === SHORT) expect(pieces).toHaveLength(1);
  });

  it.each(['/', '!', ' '])('rejects an unsplittable run of %s before typing', char => {
    expect(nextPiece('a' + char.repeat(850) + 'b', 0, 400)).toBeNull();
    expect(nextPiece('a' + char.repeat(12) + 'b', 0, 8)).toBeNull();
  });

  it('counts the cells of a piece, not its characters', () => {
    expect(nextPiece('ログを見て'.repeat(10), 0, 20)).toBe('ログを見て'.repeat(2));
    expect(nextPiece('Which log line', 0, 7)).toBe('Which l');
  });

  // An input box shows some rows of a long draft and only counts the ones above them.
  it.each([[40, 3], [48, 8], [60, 3], [80, 7], [120, 15], [189, 9]])('keeps the start of every piece in sight, %i wide with %i rows', (width, inputRows) => {
    for (const line of [WORDS.repeat(36).trim(), 'server/terminal-driver/turn.js '.repeat(60).trim()]) {
      const read = draft => observationOf(agentScreen('claude', { width, inputRows, height: 40, draft }), { command: 'claude' });
      let [typed, seen] = [0, read(null)];
      while (typed < line.length) {
        const shown = typed;
        typed += nextPiece(line, typed, cellsKeptInSight(seen)).length;
        seen = read(line.slice(0, typed));
        expect(showsLine(seen.input, line.slice(0, typed), shown)).toBe(true);
      }
      expect(seen.input.kind).toBe('scrolled');
    }
  });
});

describe('3.4 acceptance', () => {
  const LINE = 'Why?';
  const verdict = (observation, elapsedMs = 1_000, over = {}) => confirmSent({ observation, elapsedMs, line: LINE, otherProgram: false, context: context(), ...over }).verdict;

  it.each([['work', () => seen({ working: true })], ['delegated work', WAITS['delegated work']], ['a dialog', WAITS['a dialog']]])('takes %s for a start', (_name, reading) => {
    expect(verdict(reading())).toBe('sent');
    expect(verdict(reading(), DRIVER_TIMING.acceptMs)).toBe('sent');
  });

  it.each([['an unchanged idle screen', () => seen()], ['a draft still there', () => seen({ draft: LINE })], ...['a stale marker', 'a background shell the classifier saw', 'an unknown status', 'a mode'].map(name => [name, WAITS[name]]), ['one shell', OTHER_PROGRAMS['a shell prompt']],
    ['work known only from the screen', () => seen({ working: true }, { command: 'node' })]])('waits at %s, and gives up at thirty seconds', (_name, reading) => {
    expect(verdict(reading())).toBe('wait');
    expect(verdict(reading(), 29_999)).toBe('wait');
    expect(verdict(reading(), 30_000)).toBe('late');
  });

  it('does not take Aider for working while the line is still in its input', () => {
    const aider = screen => observationOf(agentScreen('aider', screen), { command: 'aider' });
    const over = { context: context({ driver: driver({ agentCli: 'aider' }) }) };
    expect(verdict(aider({ draft: LINE }), 1_000, over)).toBe('wait');
    const answering = agentScreen('aider', { draft: LINE });
    expect(verdict(observationOf({ ...answering, rows: [...answering.rows, 'The answer so far'] }, { command: 'aider' }), 1_000, over)).toBe('sent');
  });

  it('ends with a lost terminal and at the second shell in a row', () => {
    for (const reading of Object.values(GONE)) expect(verdict(reading(), 30_000)).toBe('gone');
    const first = confirmSent({ observation: OTHER_PROGRAMS['a shell prompt'](), elapsedMs: 1_000, line: LINE, otherProgram: false, context: context() });
    expect(first).toEqual({ verdict: 'wait', otherProgram: true });
    expect(verdict(OTHER_PROGRAMS['a shell prompt'](), 2_000, { otherProgram: true })).toBe('gone');
    expect(confirmSent({ observation: seen(), elapsedMs: 2_000, line: LINE, otherProgram: true, context: context() }).otherProgram).toBe(false);
  });
});

describe('3.4 closing words', () => {
  it('has a label for every reason to stop', () => {
    expect(DRIVER_STOP_LABELS).toEqual({
      owner: 'Switched off', needs_owner: 'Needs you', end_state_reached: 'End state reached', prompt_cap: 'Prompt limit reached', no_progress: 'Repeated prompt',
      prompt_not_accepted: 'Prompt not accepted', terminal_changing: 'Terminal kept changing', session_ended: 'Terminal no longer eligible', driver_failed: 'Driver failed',
    });
    expect(Object.keys(DRIVER_STOP_LABELS)).toEqual(DRIVER_STOP_REASONS);
  });

  it.each([
    ['pane', 'The driver could no longer verify the active agent, so it paused before pressing Enter.'],
    ['state', 'The terminal was no longer ready for input, so the driver paused before pressing Enter.'],
  ])('explains the failed %s check before Enter', (by, reason) => {
    expect(askAboutDraft(by)).toEqual({ ...askAboutInput(), reason });
  });

  it.each([undefined, null, 'terminal text', 'toString', ['input']])('rejects an unknown draft check at index %#', by => {
    expect(() => askAboutDraft(by)).toThrow(/^terminal driver draft check: expected a known check$/);
  });

  it('has the fixed messages', () => {
    expect(sessionEnded()).toEqual({ reason: 'session_ended', message: "The terminal ended, changed or left the driver's control." });
    expect(inputUnconfirmed()).toEqual({ reason: 'driver_failed', message: 'Input could not be confirmed. Inspect the terminal before continuing.' });
    expect(stateUnverified()).toEqual({ reason: 'driver_failed', message: 'The driver could not verify terminal or stored state.' });
    const question = (message, reason, input) => ({ effect: 'ask', message, reason, input, provenByWork: false });
    const doubt = (...parts) => ({ ...question(...parts), provenByWork: true });
    expect(confirmSent.late).toEqual(doubt('No work or dialog was observed within 30 seconds. Check the terminal before continuing.', 'The agent did not take up the prompt', 'not_accepted'));
    expect(askAboutInput()).toEqual(doubt(inputUnconfirmed().message, 'The prompt may still stand in the terminal', 'unconfirmed'));
    expect(askAboutReading()).toEqual(doubt(stateUnverified().message, 'The terminal could not be read', null));
    expect(askAboutDecision('Agent Reviewer did not return a valid decision.')).toEqual(question('Agent Reviewer did not return a valid decision.', 'There is no decision to go on with', null));
    expect(askAboutChanges()).toEqual(question('The terminal changed during three consecutive decisions.', 'No decision fitted the terminal any more', null));
    for (const { message, reason } of [confirmSent.late, askAboutInput(), askAboutReading(), askAboutChanges(), beforeDecision(driver({ promptsSent: 50, promptCap: 50 }))]) expect([textError('message', message), textError('reason', reason)]).toEqual([null, null]);
    expect(INPUT_LEFT_WARNING).toBe('Input may remain in the terminal. Inspect it before typing.');
    for (const { message } of [sessionEnded(), inputUnconfirmed(), stateUnverified(), confirmSent.late]) expect(textError('message', message)).toBeNull();
  });
});

describe('what a reading showed of a line that could not be read back, for the log', () => {
  const TALK = ['⏺ First answer', '', '⏺ Second answer', '', '⏺ Third answer'];
  const claude = (screen = {}) => observationOf(agentScreen('claude', { transcript: TALK, ...screen }), { command: 'claude' });
  const LINE = 'Check the logs and the failing test, then say what you found';

  it('counts the pane, what was typed, and the rows and characters of the draft in sight', () => {
    const observation = claude({ draft: ['Check the logs', 'and the failing test'] });
    expect(whatWasRead({ observation, line: LINE })).toEqual({ columns: 80, rows: 24, typed: 60, inputRows: 2, inputChars: 34, aboveRows: 20 });
  });

  it('counts a pane of another size', () => {
    const observation = claude({ width: 132, draft: 'Check the logs' });
    expect(whatWasRead({ observation, line: LINE })).toMatchObject({ columns: 132, inputRows: 1, inputChars: 14 });
  });

  it('gives null for an input that holds no draft or cannot be read', () => {
    expect(whatWasRead({ observation: claude(), line: LINE })).toEqual({ columns: 80, rows: 24, typed: 60, inputRows: null, inputChars: null, aboveRows: 21 });
    const unreadable = { ...claude(), input: { kind: 'unreadable' }, around: null };
    expect(whatWasRead({ observation: unreadable, line: LINE })).toEqual({ columns: 80, rows: 24, typed: 60, inputRows: null, inputChars: null, aboveRows: null });
  });

  it('gives whole numbers or null only, never a row of the terminal', () => {
    const counts = whatWasRead({ observation: claude({ draft: ['Check the logs', 'and the failing test'] }), line: LINE });
    for (const value of Object.values(counts)) expect(value === null || Number.isSafeInteger(value)).toBe(true);
  });
});

describe('what differed between the reading before a line was typed and the one after, for the log', () => {
  const TALK = ['⏺ First answer', '', '⏺ Second answer', '', '⏺ Third answer'];
  const claude = (screen = {}) => observationOf(agentScreen('claude', { transcript: TALK, ...screen }), { command: 'claude' });
  const SAME_PANE = { columnsBefore: 80, columnsAfter: 80, rowsBefore: 24, rowsAfter: 24 };

  it('counts the pane, the rows above the input and the rows the input grew by', () => {
    const differed = whatDiffered({ before: claude(), after: claude({ draft: ['Check the logs', 'and the failing test'] }) });
    expect(differed).toEqual({ ...SAME_PANE, aboveBefore: 21, aboveAfter: 20, grown: 1, differsAt: null });
  });

  it('names the first row of text that is not the one from before, counted up from the input', () => {
    const after = claude({ transcript: ['⏺ First answer', '', '⏺ Another answer', '', '⏺ Third answer'], draft: 'Check the logs' });
    // 1 is the rule right above the input, 2 the third answer, 3 the row that changed.
    expect(whatDiffered({ before: claude(), after })).toEqual({ ...SAME_PANE, aboveBefore: 21, aboveAfter: 21, grown: 0, differsAt: 3 });
  });

  it('passes over blank rows and the row a CLI keeps for its notices, as the check does', () => {
    const noticed = agentScreen('claude', { transcript: ['⏺ First answer', '', '', '⏺ Second answer', '', '⏺ Third answer'], draft: 'Check the logs' });
    noticed.rows[noticed.rows.findIndex(row => row.startsWith('❯')) - 2] = '   Approaching the usage limit';
    expect(whatDiffered({ before: claude(), after: observationOf(noticed, { command: 'claude' }) })).toMatchObject({ differsAt: null });
    // The same row counts for a CLI that keeps no such row.
    const codex = screen => observationOf(agentScreen('codex', { transcript: TALK, ...screen }));
    const changed = agentScreen('codex', { transcript: TALK, draft: 'Check the logs' });
    changed.rows[changed.rows.findIndex(row => row.startsWith('›')) - 2] = '   Approaching the usage limit';
    expect(whatDiffered({ before: codex(), after: observationOf(changed) })).toMatchObject({ differsAt: 2 });
  });

  it('shows a pane that changed its size while the line was typed', () => {
    const after = claude({ draft: 'Check the logs', width: 60, height: 20 });
    expect(whatDiffered({ before: claude(), after })).toEqual({ columnsBefore: 80, columnsAfter: 60, rowsBefore: 24, rowsAfter: 20, aboveBefore: 21, aboveAfter: 17, grown: 0, differsAt: 1 });
  });

  it('leaves out what a reading without a readable input cannot say', () => {
    const unreadable = { ...claude(), input: { kind: 'unreadable' }, around: null };
    expect(whatDiffered({ before: unreadable, after: claude({ draft: 'Check the logs' }) })).toEqual({ ...SAME_PANE, aboveBefore: null, aboveAfter: 21, grown: 0, differsAt: null });
    expect(whatDiffered({ before: claude(), after: unreadable })).toEqual({ ...SAME_PANE, aboveBefore: 21, aboveAfter: null, grown: null, differsAt: null });
    expect(whatDiffered({ before: claude(), after: claude() })).toMatchObject({ grown: null, differsAt: null });
  });

  it('gives whole numbers only, whatever stands on the screen', () => {
    const differed = whatDiffered({ before: claude(), after: claude({ transcript: ['⏺ A private line'], draft: 'A private prompt' }) });
    for (const value of Object.values(differed)) expect(value === null || Number.isSafeInteger(value)).toBe(true);
  });
});

describe('reading a partially drawn prompt', () => {
  const check = (agentCli, before, after, line) => doubtAboutTyped({
    before, after, line, context: context({ driver: driver({ agentCli }) }),
  });
  it.each(['claude', 'codex', 'agy', 'muse', 'kiro', 'cursor', 'aider', 'opencode'])('%s waits only for explained cursor advances', agentCli => {
    const command = agentCli === 'cursor' ? 'cursor-agent' : agentCli;
    const read = draft => observationOf(agentScreen(agentCli, { draft }), { command });
    const before = read(null);
    const verdict = (draft, line = 'Read  this') => check(agentCli, before, read([draft]), line);
    expect(verdict('Read')).toBe('prefix');
    expect(verdict('Read ')).toBe('prefix');
    expect(verdict('Read  ')).toBe('prefix');
    expect(verdict('Read  this')).toBeNull();
    for (const draft of ['Read   ', 'Read  this ', 'Rex', 'Read  that']) expect(verdict(draft)).not.toBeOneOf([null, 'prefix']);
    for (const line of ['Read', 'Read ', 'Read\tthis', 'Read\u00a0this', 'Reader']) expect(verdict('Read ', line)).not.toBeOneOf([null, 'prefix']);
  });

  const footer = (draft, status, width = 48) => {
    const screen = agentScreen('agy', { width, height: 27, draft });
    screen.rows[26] = status;
    return observationOf(screen, { command: 'agy' });
  };
  const idle = '? for shortcuts' + 'auto · Orchestrator'.padStart(33);
  const expanded = 'auto · Orchestrator · Gemini Neon · medium'.padStart(48);
  it.each([246, 299])('allows a narrow Antigravity footer to reveal clipped metadata with %i characters', size => {
    const line = ('Read '.repeat(60)).slice(0, size - 1) + 'x';
    const before = footer(null, idle);
    expect(check('agy', before, footer(line.slice(0, 158), expanded), line)).toBe('prefix');
    expect(check('agy', before, footer(line, expanded), line)).toBeNull();
  });
  it('keeps the rule, visible fields, pane size and right alignment mandatory', () => {
    const verify = (row, before = footer(null, idle), after = footer('Read', row)) =>
      check('agy', before, after, 'Read');
    for (const row of [expanded.trim(), expanded.replace('auto', 'yolo'), expanded.replace('Neon', 'oops'),
      expanded.replace('medium', 'failed'), expanded.replace('Orchestrator', 'Other'), expanded + ' warning']) {
      expect(verify(row)).toBe('below');
    }
    expect(verify(expanded, footer(null, idle, 50))).toBeOneOf(['above', 'below']);
    expect(verify(expanded, footer(null, idle.replace('auto', 'plan')))).toBe('below');
    expect(verify(expanded, footer(null, expanded.replace('medium', 'high')))).toBe('below');
    const changed = footer('Read', expanded);
    changed.around.below[0] = '━'.repeat(48);
    expect(verify(expanded, undefined, changed)).toBe('below');
    expect(verify(expanded, undefined, footer('Read', expanded, 49))).toBeOneOf(['above', 'below']);
    expect(verify(expanded.padStart(90), footer(null, '? for shortcuts' + 'auto · Orchestrator'.padStart(75), 90),
      footer('Read', expanded.padStart(90), 90))).toBe('below');
  });
});

it.each([
  ['codex', 'codexUnruled', '› ', '» '],
  ['muse', 'muse', 'alt(option)+v', '⌥ + v'],
])('reads the installed %s prompt and still recognizes active work', (command, layout, old, current) => {
  const view = (draft, working = false) => {
    const screen = agentScreen(layout, { draft, working });
    screen.rows = screen.rows.map(row => row.replace(old, current));
    return observationOf(screen, { command });
  };
  expect(view(null)).toMatchObject({ input: { kind: 'empty' }, executionReason: 'agent_prompt_idle' });
  expect(view(null, true).executionStatus).toBe('running');
  expect(view('Check').input).toMatchObject({ kind: 'draft', text: 'Check', cursorAtEnd: true });
});

it('tracks the latest Grok question as the editor first displaces history, then the answer', () => {
  const history = ['       Older request', '       continued', '', ''];
  const question = ['', '     ❯ Review.     1:14 AM', '', ''];
  const answer = ['     ◆ Thinking', '', '     Summary', '     Continued', '', '     Worked for 12s', '',
    '  ┃  ◆ Recap', '  ┃', '  ┃  First', '  ┃  Last', '', ''];
  const view = (conversation, draft) => {
    const rows = ['', '  [Sidebar] demo', '', ...conversation, '  ╭' + '─'.repeat(182) + '╮',
      ...draft.map((s, i) => (i ? '  │   ' : '  │ ❯ ') + s.padEnd(179) + '│'),
      '  ╰' + ' Grok 4.7 (xhigh) · always-approve ─'.padStart(182, '─') + '╯',
      '', '  demo ▾  task/save ▾  Worktree ▾                [unified]', ''];
    return observationOf({ rows, width: 188, cursorRow: rows.length - 5, cursorColumn: 6 + draft.at(-1).length },
      { command: 'agent-host-2.0.' });
  };
  function check(grown, { older = history, request = question, visible = request, reply = answer, lost = Math.max(0, grown - older.length) } = {}) {
    const before = view([...older, ...request, ...answer], ['']);
    const draft = [...Array(grown).fill('x'.repeat(174)), 'review'];
    const after = view([...older.slice(grown), ...visible, ...reply.slice(lost)], draft);
    expect(after.screenRows).toBe(before.screenRows);
    return doubtAboutTyped({ before, after, line: draft.join(' '), context: context({ driver: driver({ agentCli: 'grok' }) }) });
  }
  for (let grown = 1; grown <= 8; grown++) expect(check(grown), 'growth ' + grown).toBeNull();
  const previous = question.with(1, '     ❯ Review.     1:13 AM');
  expect(check(6, { older: previous })).toBeNull();
  expect(check(6, { older: previous, visible: previous })).toBe('above');
  const wrapped = question.toSpliced(2, 0, '       Same request.');
  expect(check(6, { request: wrapped })).toBeNull();
  expect(check(6, { request: wrapped, visible: wrapped.with(2, '       Changed.') })).toBe('above');
  expect(check(6, { reply: answer.with(3, '     Edited') })).toBe('above');
  expect(check(6, { reply: [...answer, ''], lost: 3 })).toBe('above');
  expect(check(6, { request: question.with(1, '     ❯ Unmarked') })).toBe('above');
});

it.each([
  ['Local', '  [Sidebar] demo', 186, 118],
  ['task/save-fix ▾  Worktree', '  ⎇ task/save-fix worktree ~/demo', 120, 112],
  ['task/save-fix-2026-… ▾  Worktree', '  ⎇ task/save-fix-2026-abcd worktree ~/demo', 120, 112],
])('only lets the complete Grok welcome card disappear inside the same workspace (%s)', (target, title, width, inner) => {
  const labels = ['', 'Grok Build  2.0.31', '', 'Welcome to the new Grok Build!',
    'Check out all the new features in /changelog or https://docs.grok.com/build/whats-new', '',
    'Resume session   ctrl+r', 'New project   ctrl+t', 'New worktree   ctrl+w', 'Changelog', 'Quit   ctrl+q', ''];
  const card = ['╭' + '─'.repeat(inner) + '╮', ...labels.map((text, index) =>
    '│' + ((index > 0 && index <= 7 ? '  ⣿⣿  ' : '  ') + text).padEnd(inner) + '│'), '╰' + '─'.repeat(inner) + '╯']
    .map(row => ' '.repeat((width - inner - 2) / 2) + row);
  const above = ['', title, '', '  Hooks', ...card, '   Tip: Example', '', '  ╭' + '─'.repeat(width - 6) + '╮'];
  const view = (draft, header, project = 'demo', selector = target) => {
    const rows = [...header, '  │ ❯ ' + draft.padEnd(width - 9) + '│', '  ╰' + '─'.repeat(width - 42) + ' Grok 4.7 (high) · always-approve ─╯',
      '', '  ' + project + ' ▾  ' + selector + ' ▾                [unified]'];
    const cursorRow = header.length;
    while (rows.length < 45) rows.push('');
    return observationOf({ rows, cursorRow, cursorColumn: 6 + draft.length, width }, { command: 'agent-host-2.0.' });
  };
  const after = view('Review', above.toSpliced(4, card.length, ...card.map(() => '')));
  const check = (rows, project, selector) => doubtAboutTyped({ before: view('', rows, project, selector), after, line: 'Review',
    context: context({ driver: driver({ agentCli: 'grok' }) }) });
  expect(check(above)).toBeNull();
  const withLabel = version => {
    const visible = view('Review', above.toSpliced(4, card.length, ...card.map(() => '')));
    const footer = visible.around.below[1];
    const label = 'Grok Build  ' + version + ' ';
    visible.around.below[1] = footer.replace('                [unified]', '  ' + label + '[unified]');
    const original = view('', above);
    original.around.below[1] = footer.replace('                [unified]', ' '.repeat(2 + label.length) + '[unified]');
    return doubtAboutTyped({ before: original, after: visible, line: 'Review', context: context({ driver: driver({ agentCli: 'grok' }) }) });
  };
  expect(withLabel('2.0.31')).toBeNull();
  expect(withLabel('2.0.32')).toBe('below');
  expect(check(above.with(3, 'Other hooks'))).toBe('above');
  expect(check(above.with(10, 'Warning'))).toBe('above');
  expect(check(above.with(11, above[11].replace('Resume', 'Remove')))).toBe('above');
  expect(check(above, 'other')).toBe('below');
  expect(check(above, 'demo', 'task/other ▾  Worktree')).toBe('below');
});
