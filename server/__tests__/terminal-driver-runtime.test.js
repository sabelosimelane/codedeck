import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { agentScreen, LAYOUT_NAMES } from './helpers/driver-screens.js';

const execFile = vi.fn();
const execFileSync = vi.fn();
// The launches are faked here, so the names stay as they are; executable-path.test.js covers the lookup.
vi.mock('../executable-path.js', () => ({ executablePath: name => name }));
vi.mock('child_process', async original => ({ ...await original(), execFile, execFileSync }));
vi.mock('node-pty', () => ({ spawn: vi.fn(() => ({})) }));

const { createTerminalRuntime } = await import('../terminal-runtime.js');
const { findAgentProfilesByCommand } = await import('../agent-profiles/index.js');
const { draftShows, hasInputReader, readInput, showsLine, showsPrefix, stillDrawing, withoutSuggestion } = await import('../terminal-driver/input-readers.js');
const { createDriverPanes } = await import('../terminal-driver/pane.js');
const { createTerminalTargets, TerminalUnavailableError } = await import('../terminal-driver/targets.js');

const INCARNATION = '22222222-2222-4222-8222-222222222222';
const QUESTION = 'Which log line shows the first failure, and what does the failing test print when you run it alone?';
const cliOf = layout => (layout === 'codexUnruled' ? 'codex' : layout);
const look = (layout, options) => {
  const screen = agentScreen(layout, options);
  return readInput(cliOf(layout), { styled: '', ...screen });
};
const failure = promise => promise.then(() => { throw new Error('expected a failure'); }, error => error);

// ---------------------------------------------------------------------------
// A tmux with invented sessions, answering the way tmux 3.8 was seen to answer.
// ---------------------------------------------------------------------------
let sessions;
let tmuxCalls;
let failNext;
const tmuxError = message => Object.assign(new Error(`Command failed: tmux\n${message}`), { code: 1, stderr: `${message}\n`, stdout: '' });
const allPanes = () => [...sessions].flatMap(([name, session]) => session.panes.map(pane => ({ name, session, pane })));

function expand(format, { name, session, pane }) {
  const values = {
    session_name: name, window_index: pane.window ?? 0, pane_index: pane.index, pane_id: pane.id, pane_height: pane.rows.length, pane_width: pane.width,
    alternate_on: pane.alternate ? 1 : 0, pane_dead: pane.dead ? 1 : 0, pane_in_mode: pane.mode ? 1 : 0, pane_input_off: pane.off ? 1 : 0,
    cursor_x: pane.cursorColumn, cursor_y: pane.cursorRow, window_activity: 1_000, '@codedeck_incarnation': session.incarnation ?? '', pane_current_command: pane.command,
  };
  return format.replace(/#\{([^}]+)\}/g, (_all, key) => {
    if (!Object.hasOwn(values, key)) throw new Error(`unexpected format ${key}`);
    return String(values[key]);
  });
}
function command(args) {
  const target = args.includes('-t') ? args[args.indexOf('-t') + 1] : null;
  if (args[0] === 'display-message') return `${args.at(-1)}\n`;
  if (args[0] === 'list-panes') {
    const format = args[args.indexOf('-F') + 1];
    if (args.includes('-a')) {
      if (sessions.size === 0) throw tmuxError('no server running on /tmp/tmux-1/default');
      return allPanes().map(item => `${expand(format, item)}\n`).join('');
    }
    const [, name, window] = /^=([^:]+):(\d+)$/.exec(target);
    if (!sessions.has(name)) throw tmuxError(`can't find session: ${name}`);
    const found = allPanes().filter(item => item.name === name && String(item.pane.window ?? 0) === window);
    if (found.length === 0) throw tmuxError(`can't find window: ${window}`);
    return found.map(item => `${expand(format, item)}\n`).join('');
  }
  const found = allPanes().find(item => item.pane.id === target);
  if (!found) throw tmuxError(`can't find pane: ${target}`);
  if (args[0] === 'send-keys') return '';
  if (args[0] !== 'capture-pane') throw new Error(`unexpected ${args[0]}`);
  const { pane } = found;
  if (args.includes('-e')) return `${(pane.styled ?? pane.rows).join('\n')}\n`;
  const back = args.includes('-S') ? Number(args[args.indexOf('-S') + 1].slice(1)) : 0;
  return `${[...(back > 0 ? (pane.history ?? []).slice(-back) : []), ...pane.rows].join('\n')}\n`;
}
function answer(args) {
  tmuxCalls.push(args);
  if (failNext) { const error = failNext; failNext = null; throw error; }
  const parts = [[]];
  for (const arg of args[0] === '-u' ? args.slice(1) : args) if (arg === ';') parts.push([]); else parts.at(-1).push(arg);
  return parts.map(command).join('');
}
const pane = (layout, over = {}) => ({ index: 0, id: '%3', command: cliOf(layout), alternate: true, ...agentScreen(layout), ...over });
const session = (...panes) => ({ incarnation: INCARNATION, panes });

beforeEach(() => {
  sessions = new Map([['demo-1', session(pane('codex'))]]);
  tmuxCalls = [];
  failNext = null;
  execFile.mockReset();
  execFile.mockImplementation((file, args, _options, callback) => {
    expect(file).toBe('tmux');
    let stdout;
    try { stdout = answer(args); } catch (error) { callback(error); return; }
    callback(null, { stdout, stderr: '' });
  });
  execFileSync.mockReset();
  execFileSync.mockReturnValue('tmux 3.8');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // One second after the activity every invented pane reports.
  vi.spyOn(Date, 'now').mockReturnValue(1_001_000);
});
const panes = (over = {}) => createDriverPanes({ runtime: createTerminalRuntime('tmux'), hostOf: () => 'local', monotonic: () => 5_000, ...over });

describe('3.1 the agents a foreground command names', () => {
  it.each([
    ['claude', 'claude'], ['2.1.321', 'claude'], ['codex', 'codex'], ['muse', 'muse'], ['muse-bin-1.4.25-R9361.1', 'muse'],
    // tmux on macOS cuts a process name at 15 characters.
    ['muse-bin-1.5.5-', 'muse'], ['muse-bin-1.5.5-R', 'muse'],
    ['grok', 'grok'], ['agent-host', 'grok'], ['agent-host-2.0.', 'grok'], ['agent-host-2.0.31', 'grok'],
    ['kiro', 'kiro'], ['kiro-cli', 'kiro'], ['kiro-cli-chat', 'kiro'], ['agent', 'cursor'], ['cursor-agent', 'cursor'], ['aider', 'aider'], ['agy', 'agy'], ['opencode', 'opencode'],
  ])('%s is %s', (foregroundCommand, id) => {
    expect(findAgentProfilesByCommand(foregroundCommand).map(profile => profile.id)).toEqual([id]);
    expect(hasInputReader(id)).toBe(true);
  });

  it.each(['zsh', 'bash', 'node', 'python3', 'Python', 'bun', 'vim', 'claude-old', 'muse-binary', ''])('%s names none', foregroundCommand => {
    expect(findAgentProfilesByCommand(foregroundCommand)).toEqual([]);
  });

  it('has no reader for an agent without input fixtures', () => {
    expect(hasInputReader('invented')).toBe(false);
    expect(readInput('invented', { styled: '', ...agentScreen('codex') })).toEqual({ input: { kind: 'unreadable' }, around: null });
  });
});

describe('3.1 the input of every agent', () => {
  it.each(LAYOUT_NAMES)('%s: an empty input', layout => {
    expect(look(layout).input).toEqual({ kind: 'empty' });
    expect(look(layout, { transcript: [] }).input).toEqual({ kind: 'empty' });
  });

  it.each(LAYOUT_NAMES)('%s: a short draft', layout => {
    expect(look(layout, { draft: 'Why?' }).input).toEqual({ kind: 'draft', text: 'Why?', cursorAtEnd: true });
  });

  it.each(LAYOUT_NAMES)('%s: a wrapped draft shows exactly its own line', layout => {
    const { input } = look(layout, { draft: QUESTION, width: 60 });
    expect(input.kind).toBe('draft');
    expect(input.text.split('\n').length).toBeGreaterThan(1);
    expect(draftShows(input.text, QUESTION)).toBe(true);
    for (const other of [`${QUESTION} now`, QUESTION.slice(0, -1), `x${QUESTION}`, QUESTION.replace('first', 'last'), QUESTION.replace(' ', '')]) expect(draftShows(input.text, other)).toBe(false);
  });

  it.each(LAYOUT_NAMES)('%s: a draft says whether the cursor stands right behind its last visible character', layout => {
    const atEnd = (draft, move = {}) => {
      const screen = agentScreen(layout, { draft, width: 60 });
      const { row = 0, column = 0 } = move;
      return readInput(cliOf(layout), { styled: '', ...screen, cursorRow: screen.cursorRow + row, cursorColumn: screen.cursorColumn + column }).input.cursorAtEnd;
    };
    for (const draft of ['Why?', QUESTION, `Open ${'a'.repeat(130)} and quote it`]) {
      expect(atEnd(draft)).toBe(true);
      // Captured rows have no trailing spaces: only the cursor shows that one was typed.
      expect(atEnd(`${draft} `)).toBe(false);
      expect(atEnd(`${draft}\u00a0`)).toBe(false);
      for (const move of [{ column: 1 }, { column: 2 }, { column: -1 }, { row: 1 }, { row: -1 }]) expect(atEnd(draft, move)).toBe(false);
    }
  });

  it('counts Codex cursor wrapping in cells and waits for an unfinished prefix', () => {
    const line = 'a'.repeat(35) + '界';
    const screen = agentScreen('codex', { width: 40, draft: [line, ''] });
    const input = readInput('codex', { styled: '', ...screen }).input;
    expect(showsLine(input, line, 0)).toBe(true);
    expect(stillDrawing('codex', input, line)).toBe(false);
    expect(showsLine(input, line + ' more', 0)).toBe(false);
    expect(stillDrawing('codex', input, line + ' more')).toBe(true);
    expect(showsLine(input, 'x' + line.slice(1), 0)).toBe(false);
    expect(showsLine(readInput('codex', { styled: '', ...screen, cursorColumn: 3 }).input, line, 0)).toBe(false);
  });

  it('rejects real line breaks, mismatched rules and other agents at the Codex wrap boundary', () => {
    const full = 'a'.repeat(37);
    const read = (draft, layout = 'codex') => look(layout, { width: 40, draft }).input;
    for (const text of [full.slice(1), full + 'a']) expect(showsLine(read([text, '']), text, 0)).toBe(false);
    expect(showsLine(read([full, '', '']), full, 0)).toBe(false);
    expect(showsLine(read(['first', '', full, '']), 'first ' + full, 0)).toBe(false);
    expect(showsLine(read([full, ''], 'claude'), full, 0)).toBe(false);
    const screen = agentScreen('codex', { width: 40, draft: [full, ''] });
    screen.rows[screen.cursorRow + 1] = '─'.repeat(39);
    expect(showsLine(readInput('codex', { styled: '', ...screen }).input, full, 0)).toBe(false);
  });

  it.each([['Prüfe die Datei', 15], ['Cafe\u0301?', 5], ['ログを見て', 10], ['로그 확인', 9], ['Ship it 🚀', 10], ['👩‍💻 ok', 5], ['ﾛｸﾞ', 3], ['（ok）', 6]])('counts the cells of %s, not its characters', (draft, cells) => {
    const screen = agentScreen('codex', { draft: [draft] });
    const atEnd = cursorColumn => readInput('codex', { styled: '', ...screen, cursorColumn }).input.cursorAtEnd;
    expect([atEnd(2 + cells - 1), atEnd(2 + cells), atEnd(2 + cells + 1)]).toEqual([false, true, false]);
  });

  it('a prefix is the start of the line and not the whole line', () => {
    const prefix = look('codex', { draft: 'Check' }).input;
    expect(showsPrefix(prefix, 'Check the parser')).toBe(true);
    expect(showsPrefix(prefix, 'Check')).toBe(false);
    expect(showsPrefix(look('codex', { draft: 'Other' }).input, 'Check the parser')).toBe(false);
    expect(showsPrefix(look('codex', { draft: 'Check the parser' }).input, 'Check the parser')).toBe(false);
    expect(showsLine(look('codex', { draft: 'Check the parser' }).input, 'Check the parser', 0)).toBe(true);
  });

  it('Codex is still drawing while its placeholder or a prefix is on screen', () => {
    const placeholder = look('codex', { draft: 'Ask Codex to do anything' });
    placeholder.input.cursorAtEnd = false;
    expect(stillDrawing('codex', placeholder.input, 'Check the parser')).toBe(true);
    expect(stillDrawing('codex', look('codex', { draft: 'Check' }).input, 'Check the parser')).toBe(true);
    expect(stillDrawing('codex', look('codex', { draft: 'Check the parser' }).input, 'Check the parser')).toBe(false);
    expect(stillDrawing('codex', look('codex', { draft: 'Other text' }).input, 'Check the parser')).toBe(false);
  });

  it('a break in a draft stands for the spaces of the line and for no others', () => {
    for (const draft of ['one\ntwo', 'one\n two', 'on\ne two']) expect(draftShows(draft, 'one two')).toBe(true);
    for (const draft of ['one\n  two', 'on\n e two', 'one\n\ntwo', 'one  two', ' one two']) expect(draftShows(draft, 'one two')).toBe(false);
  });

  it('a break hides only plain spaces, and every other space must be the one of the line', () => {
    for (const space of ['\u00a0', '\u202f', '\u3000', '\u2003', '\ufeff']) {
      for (const draft of [`one\n${space}two`, `one${space}\ntwo`, `one\n ${space}two`, `one ${space}two`]) expect(draftShows(draft, 'one two')).toBe(false);
      for (const draft of [`one\n${space}two`, `one${space}\ntwo`, `one${space}two`]) expect(draftShows(draft, `one${space}two`)).toBe(true);
      for (const draft of ['one\ntwo', 'one\n two']) expect(draftShows(draft, `one${space}two`)).toBe(false);
      expect(draftShows(`one\n${space}two`, `one ${space}two`)).toBe(true);
    }
  });

  it.each(LAYOUT_NAMES)('%s: a space that is not a plain one is kept at the end of a row', layout => {
    for (const space of ['\u00a0', '\u202f', '\u3000']) {
      const { input } = look(layout, { draft: [`Read the first${space}`, 'file'] });
      expect(input).toEqual({ kind: 'draft', text: `Read the first${space}\nfile`, cursorAtEnd: true });
    }
  });

  it.each(LAYOUT_NAMES)('%s: a word cut at the edge still shows its line', layout => {
    const line = `Open ${'a'.repeat(130)} and quote it`;
    const { input } = look(layout, { draft: line, width: 60 });
    expect(draftShows(input.text, line)).toBe(true);
  });

  it.each(LAYOUT_NAMES)('%s: an input the cursor is not at the start of is not empty', layout => {
    const screen = agentScreen(layout);
    for (const cursor of [{ cursorColumn: screen.cursorColumn + 1 }, { cursorColumn: 0 }, { cursorRow: screen.cursorRow - 1 }, { cursorRow: screen.cursorRow + 1 }]) {
      expect(readInput(cliOf(layout), { styled: '', ...screen, ...cursor }).input.kind).not.toBe('empty');
    }
  });

  it.each(LAYOUT_NAMES)('%s: a shell prompt below what is left of the screen makes it unreadable', layout => {
    const screen = agentScreen(layout);
    const rows = [...screen.rows, 'user@host ~/work/demo %'];
    expect(readInput(cliOf(layout), { styled: '', rows, cursorRow: rows.length - 1, cursorColumn: 24 }).input.kind).not.toBe('empty');
  });

  it.each(LAYOUT_NAMES)('%s: a screen without its input is unreadable', layout => {
    expect(readInput(cliOf(layout), { styled: '', rows: ['Reading files', '', ''], cursorRow: 0, cursorColumn: 2 })).toEqual({ input: { kind: 'unreadable' }, around: null });
  });

  it.each([
    ['claude', 'Try "how does <filepath> work?"'], ['agy', 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'], ['cursor', 'Plan, search, build anything'],
    ['opencode', 'Ask anything, / for commands, @ for context…'], ['kiro', 'ask a question, or describe a task ↵'],
  ])('%s: its placeholder is empty, and the same words typed are a draft', (layout, placeholder) => {
    expect(look(layout, { placeholder }).input).toEqual({ kind: 'empty' });
    expect(look(layout, { draft: [placeholder] }).input).toEqual({ kind: 'draft', text: placeholder, cursorAtEnd: true });
  });

  it('claude: a suggestion drawn faint is empty, the same text drawn normally is a draft', () => {
    const screen = agentScreen('claude', { placeholder: 'run the tests' });
    const styledRow = text => screen.rows.map((row, index) => (index === screen.cursorRow ? text : row)).join('\n');
    // The cell under the cursor is drawn inverse, not faint.
    expect(readInput('claude', { ...screen, styled: styledRow('\x1b[39m❯\u00a0\x1b[7mr\x1b[0m\x1b[2mun the tests\x1b[0m') }).input).toEqual({ kind: 'empty' });
    for (const text of ['❯\u00a0run the tests', '❯\u00a0\x1b[2mrun\x1b[22m the tests', '❯\u00a0\x1b[38;2;2;2;2mrun the tests\x1b[0m', '❯\u00a0\x1b[38;5;2mrun the tests\x1b[0m', '\x1b[2mother text\x1b[0m']) {
      expect(readInput('claude', { ...screen, styled: styledRow(text) }).input).toEqual({ kind: 'draft', text: 'run the tests', cursorAtEnd: false, cursorDelta: -13 });
    }
  });

  it('carries a style over from the row before, as tmux writes it', () => {
    const screen = agentScreen('claude', { placeholder: 'run the tests' });
    const styled = screen.rows.map((row, index) => (index === screen.cursorRow - 1 ? `\x1b[2m${row}` : row)).join('\n');
    expect(readInput('claude', { ...screen, styled }).input).toEqual({ kind: 'empty' });
  });

  it.each(['claude', 'codex', 'muse', 'opencode'])('%s: a draft whose first rows are blank is not empty', layout => {
    const screen = agentScreen(layout, { draft: ['', '', 'delete it'] });
    expect(readInput(layout, { styled: '', ...screen, cursorRow: screen.cursorRow - 2, cursorColumn: 2 }).input.kind).toBe('draft');
    const blank = agentScreen(layout, { draft: ['', ''] });
    expect(readInput(layout, { styled: '', ...blank, cursorRow: blank.cursorRow - 1, cursorColumn: 2 }).input.kind).toBe('unreadable');
  });

  it.each(['codexUnruled', 'kiro', 'cursor'])('%s: an input with neither text nor its placeholder is not taken for empty', layout => {
    expect(look(layout, { placeholder: '' }).input).toEqual({ kind: 'unreadable' });
  });

  it.each([['claude', '[Pasted text #1]'], ['codex', '[Pasted Content 1200 chars]'], ['muse', 'Look: [Pasted Content 2867 chars]']])('%s: a collapsed paste hides what was typed', (layout, draft) => {
    expect(look(layout, { draft: [draft] }).input).toEqual({ kind: 'unreadable' });
  });

  describe('claude: a draft that is longer than its box', () => {
    const LONG = `${QUESTION} ${QUESTION} ${QUESTION} ${QUESTION}`;
    const scrolled = over => agentScreen('claude', { draft: LONG, width: 48, inputRows: 3, ...over });
    const read = screen => readInput('claude', { styled: '', ...screen });

    it('is read as the end of a draft, with the box above it as it was', () => {
      const whole = read(scrolled({ inputRows: Infinity }));
      const { input, around } = read(scrolled());
      expect(whole.input.kind).toBe('draft');
      expect(input).toEqual({ kind: 'scrolled', text: whole.input.text.split('\n').slice(-3).join('\n'), cursorAtEnd: true });
      expect(around.above.at(-1)).toBe(whole.around.above.at(-1));
      expect(around.below).toEqual(whole.around.below);
    });

    it('shows its line only when all that is out of sight was read before', () => {
      const { input } = read(scrolled());
      const from = LONG.length - input.text.replaceAll('\n', ' ').length;
      expect(from).toBeGreaterThan(0);
      for (const shown of [from, from + 1, LONG.length]) expect(showsLine(input, LONG, shown)).toBe(true);
      for (const shown of [0, from - 1]) expect(showsLine(input, LONG, shown)).toBe(false);
      for (const other of [`${LONG} now`, LONG.slice(0, -1), LONG.slice(from)]) expect(showsLine(input, other, other.length)).toBe(false);
      expect(showsLine({ ...input, cursorAtEnd: false }, LONG, LONG.length)).toBe(false);
      expect(showsLine(read(scrolled({ inputRows: Infinity })).input, LONG, 0)).toBe(true);
      for (const kind of ['empty', 'unreadable']) expect(showsLine({ kind }, LONG, LONG.length)).toBe(false);
    });

    it('is unreadable while its end is out of sight too', () => {
      const screen = scrolled();
      const end = screen.rows.findLastIndex(row => /^─+$/.test(row));
      expect(read({ ...screen, rows: screen.rows.with(end, '─── ↓ 2 more '.padEnd(48, '─')) }).input).toEqual({ kind: 'unreadable' });
    });

    it('is not a count that stands in the transcript', () => {
      const transcript = ['─── ↑ 2 more '.padEnd(48, '─'), '  rm -rf demo', '⏺ Done.'];
      expect(read(scrolled({ draft: null, transcript })).input).toEqual({ kind: 'empty' });
      expect(read(scrolled({ draft: 'Why?', transcript })).input).toEqual({ kind: 'draft', text: 'Why?', cursorAtEnd: true });
    });

    it('is never empty, whatever its rows show', () => {
      const screen = scrolled({ draft: ['one', '', '', ''] });
      screen.rows.forEach((_row, cursorRow) => expect(read({ ...screen, cursorRow, cursorColumn: 2 }).input.kind).not.toBe('empty'));
    });

    it('is read on a screen of the real CLI', () => {
      const rows = captured('claude/draft-scrolled');
      const cursorRow = rows.findLastIndex(row => /^─+$/.test(row)) - 1;
      const { input } = read({ rows, cursorRow, cursorColumn: rows[cursorRow].length });
      expect(input).toMatchObject({ kind: 'scrolled', cursorAtEnd: true });
      expect(input.text.split('\n')).toHaveLength(8);
      const words = 'show me each test failing before the fix and passing after with the file and line that proves it and say what is missing '.repeat(20);
      expect(showsLine(input, words.slice(0, 1_999).trimEnd().padEnd(2_000, '.'), 2_000)).toBe(true);
    });
  });

  it('claude: earlier prompts in the transcript and a row outside the box are not the input', () => {
    expect(look('claude', { transcript: ['❯ Read the log', '', '⏺ Done.'] }).input).toEqual({ kind: 'empty' });
    const screen = agentScreen('claude', { draft: ['one', 'two'] });
    screen.rows[screen.cursorRow] = 'two';
    expect(readInput('claude', { styled: '', ...screen }).input).toEqual({ kind: 'unreadable' });
  });

  it('gives what is around the input: every row above, and the rows below that are not blank', () => {
    const { around } = look('codex', { transcript: ['one', '', 'two'], width: 20 });
    expect(around.above.slice(0, -5).every(row => row === '')).toBe(true);
    expect({ ...around, above: around.above.slice(-5) }).toEqual({ above: ['one', '', 'two', '', '─'.repeat(20)], below: ['─'.repeat(20), '  demo default · ~/work/demo', '  ← for agents · ? for shortcuts'], free: 0 });
    const { rows, ...screen } = agentScreen('codex');
    expect(readInput('codex', { styled: '', ...screen, rows: [...rows, '', ''] }).around.free).toBe(2);
  });

  // Screens captured from the real CLIs, with the cursor put where their input starts.
  const captured = name => readFileSync(new URL(`./fixtures/agent-screens/${name}.txt`, import.meta.url), 'utf8').replace(/\n$/, '').split('\n').map(row => row.trimEnd());
  it('keeps the Grok local workspace selector unchanged and checks hidden spaces inside its rails', () => {
    const rows = captured('grok/turn-complete');
    const cursorRow = rows.findIndex(row => row.startsWith('  │ ❯ '));
    const bar = '  demo-app ▾  Local ▾                [unified]';
    const read = (draft, status = bar) => readInput('grok', {
      rows: rows.with(cursorRow, '  │ ❯ ' + draft.padEnd(rows[cursorRow].length - 7) + '│').with(cursorRow + 3, status),
      styled: '', cursorRow, cursorColumn: 6 + draft.length,
    });
    expect(read('').input.kind).toBe('empty');
    expect(read('Check ').around.below.at(-1)).toBe(bar);
    expect(showsPrefix(read('Check ').input, 'Check now')).toBe(true);
    expect(showsPrefix(read('Check ').input, 'Checkout')).toBe(false);
    expect(read('Check', bar + ' alert').input.kind).toBe('unreadable');
    expect(read('', bar.replace('Local', 'Unknown')).input.kind).toBe('unreadable');
  });

  it('recognises the full Grok worktree selector and keeps its target and draft intact', () => {
    const rows = captured('grok/turn-complete');
    const cursorRow = rows.findIndex(row => row.startsWith('  │ ❯ '));
    const bar = '  demo-app ▾  task/save-fix-abcd1234 ▾  Worktree ▾                [unified]';
    const read = (status, draft = '') => readInput('grok', {
      rows: rows.with(cursorRow, '  │ ❯ ' + draft.padEnd(rows[cursorRow].length - 7) + '│').with(cursorRow + 3, status),
      styled: '', cursorRow, cursorColumn: 6 + draft.length,
    });
    expect(read(bar).input.kind).toBe('empty');
    expect(read(bar).around.below.at(-1)).toBe(bar);
    expect(read(bar, 'Check').input).toMatchObject({ kind: 'draft', text: 'Check', cursorAtEnd: true });
    for (const invalid of [
      bar.replace('Worktree', 'Remote'), bar.replace('task/save-fix-abcd1234', ''), bar.replace('task/', 'task/…'),
      bar.replace('task/', 'task/...'), bar.replace(' [unified]', ''), bar + ' alert', bar.replace('Worktree', 'Local'),
    ]) expect(read(invalid).input.kind).toBe('unreadable');
  });

  it('accepts a branch Grok shortened only while the header shows the whole of it', () => {
    const rows = captured('grok/turn-complete');
    const cursorRow = rows.findIndex(row => row.startsWith('  │ ❯ '));
    const bar = '  demo-app ▾  task/save-fix-2026-… ▾  Worktree ▾                [unified]';
    const header = '  ⎇ task/save-fix-2026-abcd1234 worktree ~/demo';
    const read = (status = bar, title = header, draft = '') => readInput('grok', {
      rows: rows.with(1, title).with(cursorRow, '  │ ❯ ' + draft.padEnd(rows[cursorRow].length - 7) + '│').with(cursorRow + 3, status),
      styled: '', cursorRow, cursorColumn: 6 + draft.length,
    });
    expect(read().input.kind).toBe('empty');
    expect(read().around.below.at(-1)).toBe(bar);
    expect(read().around.above).toContain(header);
    expect(read(bar, header, 'Check').input).toMatchObject({ kind: 'draft', text: 'Check', cursorAtEnd: true });
    expect(read(bar.replace('save-fix-2026-…', '…')).input.kind).toBe('empty');
    expect(read(bar, header.replace('⎇', '[Sidebar]')).input.kind).toBe('empty');
    for (const title of ['', header.replace('save', 'other'), header.replace('-abcd1234', ''), header.replace('2026-abcd1234', '2026-…'), header.replace(' worktree ', ' ')]) {
      expect(read(bar, title).input.kind).toBe('unreadable');
    }
    for (const status of [bar.replace('…', '…x'), bar.replace('…', '……'), bar.replace('task/save-fix-2026-…', '…'), bar.replace('demo-app', 'demo…'), bar.replace('Worktree', 'Remote')]) {
      expect(read(status).input.kind).toBe('unreadable');
    }
  });

  it('reads only a complete empty Grok box at the insertion point and keeps its rails', () => {
    const rows = captured('grok/turn-complete');
    const cursorRow = rows.findIndex(row => row.startsWith('  │ ❯ '));
    const screen = { rows, styled: '', cursorRow, cursorColumn: 6 };
    const read = over => readInput('grok', { ...screen, ...over });
    expect(read().input).toEqual({ kind: 'empty' });
    expect(withoutSuggestion('grok', screen)).toEqual(rows);
    expect(read({ cursorColumn: 7 }).input.kind).toBe('unreadable');
    expect(read({ cursorRow: cursorRow + 1 }).input.kind).toBe('unreadable');
    for (const [offset, change] of [
      [-1, row => row.slice(1)], [0, row => row.slice(0, -1)], [0, row => row.slice(0, -2) + '│'],
      [0, row => row.replace('❯ ', '❯x')], [0, row => row.replace('❯  ', '❯ \u00a0')],
      [1, row => row.replace('Grok', 'Other')], [3, () => ''],
    ]) {
      const index = cursorRow + offset;
      expect(read({ rows: rows.with(index, change(rows[index])) }).input.kind).not.toBe('empty');
    }
    expect(read({ rows: [...rows, 'Allow once', 'Reject once'] }).input.kind).toBe('unreadable');
  });

  it('requires visible text for the Grok send shortcuts and checks the cursor against that text', () => {
    const rows = captured('grok/turn-complete');
    const cursorRow = rows.findIndex(row => row.startsWith('  │ ❯ '));
    const shortcuts = '  Enter:send  │  Opt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts';
    const read = (text, cursorColumn, hints = shortcuts) => readInput('grok', {
      rows: rows.with(cursorRow, '  │ ❯ ' + text.padEnd(rows[cursorRow].length - 7) + '│').with(cursorRow + 3, hints),
      styled: '', cursorRow, cursorColumn,
    }).input;
    expect(read('', 6).kind).toBe('unreadable');
    expect(read('Why?', 10, shortcuts.replace('Opt+Enter:newline', 'Other')).kind).toBe('unreadable');
    expect(read('Why?', 10, shortcuts + '  │  More').kind).toBe('unreadable');
    expect(showsLine(read('Why?', 9), 'Why?', 0)).toBe(false);
    expect(showsLine(read('Why?', 10), 'Why?', 0)).toBe(true);
  });

  it('proves the Grok draft and cursor without counting box padding as typed text', () => {
    const rows = captured('grok/turn-complete');
    const start = rows.findIndex(row => row.startsWith('  │ ❯ '));
    const read = (contents, cursorColumn, cursorRow = start + contents.length - 1) => {
      const body = contents.map((text, index) => (index ? '  │   ' : '  │ ❯ ') + text.padEnd(rows[start].length - 7) + '│');
      return readInput('grok', { rows: rows.toSpliced(start, 1, ...body), styled: '', cursorRow, cursorColumn }).input;
    };
    expect(read(['Why?'], 10)).toEqual({ kind: 'draft', text: 'Why?', cursorAtEnd: true });
    expect(read(['Why?'], 6).kind).toBe('draft');
    expect(read(['Why? '], 11).cursorAtEnd).toBe(false);
    const wrapped = read(['Explain the', 'failure'], 13);
    expect(showsLine(wrapped, 'Explain the failure', 0)).toBe(true);
    expect(showsLine(wrapped, 'Explain another failure', 0)).toBe(false);
    expect(showsLine(read(['Explain the', 'failure'], 13, start), 'Explain the failure', 0)).toBe(false);
    expect(read(['', ''], 6, start).kind).toBe('unreadable');
    expect(read(['[Pasted text #1]'], 22).kind).toBe('unreadable');
  });

  it.each([
    ['claude', 'claude/idle-fresh', '❯'], ['claude', 'claude/turn-complete', '❯'], ['claude', 'claude/subagent-pane-complete', '❯'], ['codex', 'codex/idle-fresh', '›'], ['codex', 'codex/turn-complete', '›'],
    ['muse', 'muse/idle-fresh', '❯'], ['muse', 'muse/idle-todo-checklist', '❯'], ['agy', 'agy/idle-fresh', '>'], ['agy', 'agy/idle-mode-hint', '>'], ['kiro', 'kiro/idle-fresh', '›'], ['kiro', 'kiro/turn-complete', '›'],
    ['cursor', 'agent/idle-fresh', '  →'], ['cursor', 'agent/turn-complete', '  →'], ['opencode', 'opencode/idle-fresh', '┃'], ['opencode', 'opencode/turn-complete', '┃'],
  ])('%s: reads the captured screen %s as empty', (cli, name, marker) => {
    const rows = captured(name);
    const cursorRow = rows.findLastIndex(row => row.startsWith(marker));
    expect(readInput(cli, { styled: '', rows, cursorRow, cursorColumn: marker.length + 1 }).input).toEqual({ kind: 'empty' });
  });
  it.each([
    ['grok', 'grok/needs-input-trust'], ['grok', 'grok/needs-input-permission'], ['grok', 'grok/needs-input-plan'],
    ['grok', 'grok/idle-draft'], ['grok', 'grok/working'], ['grok', 'grok/idle-sidebar'],
    ['claude', 'claude/needs-input-permission'], ['claude', 'claude/needs-input-trust'], ['claude', 'claude/draft-scrolled'], ['codex', 'codex/needs-input-approval'], ['codex', 'codex/needs-input-trust'], ['muse', 'muse/needs-input-trust'], ['muse', 'muse/draft-scrolled'],
    ['agy', 'agy/needs-input-approval'], ['agy', 'agy/needs-input-trust'], ['kiro', 'kiro/needs-input-permission'], ['kiro', 'kiro/draft-unsent'], ['kiro', 'kiro/working'], ['cursor', 'agent/needs-input-trust'],
    ['cursor', 'agent/idle-typed-input'], ['cursor', 'agent/working'], ['opencode', 'opencode/needs-input-permission'],
  ])('%s: never reads the captured screen %s as empty', (cli, name) => {
    const rows = captured(name);
    rows.forEach((_row, cursorRow) => {
      for (const cursorColumn of cli === 'grok' ? [6, 46] : [2, 4]) expect(readInput(cli, { styled: '', rows, cursorRow, cursorColumn }).input.kind).not.toBe('empty');
    });
  });
});

describe('3.1 pinned observations', () => {
  it('reads the main pane by its ID, everything of one moment in one tmux command', async () => {
    sessions.get('demo-1').panes = [pane('codex', { index: 1, id: '%9', command: 'zsh', rows: ['user@host ~ %'], cursorRow: 0, cursorColumn: 0 }), pane('codex')];
    const seen = await panes().observe('demo-1');
    const { rows, cursorRow, cursorColumn } = agentScreen('codex');
    expect(seen).toEqual({
      sessionId: 'demo-1', incarnationId: INCARNATION, paneId: '%3', observedAt: 5_000, text: `${rows.join('\n').replace('› Ask Codex to do anything', '›')}\n`, historyOmitted: true, cursorRow, cursorColumn,
      inMode: false, inputDisabled: false, dead: false, foregroundCommand: 'codex', agentCli: 'codex', executionStatus: 'idle', executionReason: 'agent_prompt_idle',
      needsInput: false, backgroundAgents: 0, backgroundShells: 0, screenRows: rows.length, screenColumns: 80, input: { kind: 'empty' }, around: expect.any(Object),
    });
    expect(tmuxCalls).toHaveLength(2);
    expect(tmuxCalls[0].slice(0, 4)).toEqual(['-u', 'list-panes', '-t', '=demo-1:0']);
    const captures = tmuxCalls[1].flatMap((arg, index) => (arg === 'capture-pane' ? [tmuxCalls[1].slice(index).slice(0, tmuxCalls[1].slice(index).indexOf(';') === -1 ? undefined : tmuxCalls[1].slice(index).indexOf(';'))] : []));
    expect(captures).toEqual([['capture-pane', '-p', '-t', '%3'], ['capture-pane', '-p', '-e', '-t', '%3'], ['capture-pane', '-p', '-t', '%9']]);
  });

  it('reads the size of the pane with its screen', async () => {
    sessions.get('demo-1').panes = [pane('codex', { ...agentScreen('codex', { width: 132, height: 31 }) })];
    expect(await panes().observe('demo-1')).toMatchObject({ screenRows: 31, screenColumns: 132 });
  });

  it.each([['wide'], [''], ['-1'], ['80.5']])('refuses a pane whose width tmux gives as "%s"', async width => {
    sessions.get('demo-1').panes = [pane('codex', { width })];
    expect((await failure(panes().observe('demo-1'))).message).toBe('terminal driver tmux reading field pane_width: must be a whole number');
  });

  it('asks for a session exactly, by its tmux name', async () => {
    sessions = new Map([['demo_app-1', session(pane('codex'))]]);
    expect(await panes().observe('demo.app-1')).toMatchObject({ sessionId: 'demo.app-1', paneId: '%3' });
    expect(tmuxCalls[0]).toContain('=demo_app-1:0');
  });

  it('gives every tmux command the time that is left of two seconds', async () => {
    await panes().observe('demo-1');
    for (const [, , options] of execFile.mock.calls) {
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(2_000);
      expect(options.killSignal).toBe('SIGKILL');
    }
  });

  it('reads scrollback far enough to see a 401st line, and never the shell behind an alternate screen', async () => {
    const history = Array.from({ length: 900 }, (_, index) => `line ${index + 1}`);
    sessions.set('demo-1', session(pane('codex', { alternate: false, history })));
    const primary = await panes().observe('demo-1');
    expect(primary.text.replace(/\n$/, '').split('\n')).toHaveLength(401);
    expect(primary.text.startsWith('line 524\n')).toBe(true);
    expect(primary.historyOmitted).toBe(false);
    expect(primary.input).toEqual({ kind: 'empty' });
    sessions.set('demo-1', session(pane('codex', { alternate: true, history })));
    const alternate = await panes().observe('demo-1');
    expect(alternate.text).not.toContain('line 900');
    expect(alternate.historyOmitted).toBe(true);
  });

  it('uses the faint marks of the screen it captured', async () => {
    const screen = agentScreen('claude', { placeholder: 'run the tests' });
    const styled = screen.rows.map((row, index) => (index === screen.cursorRow ? '❯\u00a0\x1b[7mr\x1b[0m\x1b[2mun the tests\x1b[0m' : row));
    sessions.set('demo-1', session(pane('claude', { ...screen, styled })));
    expect((await panes().observe('demo-1')).input).toEqual({ kind: 'empty' });
    sessions.set('demo-1', session(pane('claude', screen)));
    expect((await panes().observe('demo-1')).input).toEqual({ kind: 'draft', text: 'run the tests', cursorAtEnd: false, cursorDelta: -13 });
  });

  it('leaves out a suggestion of the CLI, which nobody typed, and keeps a draft', async () => {
    const empty = agentScreen('claude');
    const suggested = agentScreen('claude', { placeholder: 'yes, delete it' });
    const styled = suggested.rows.map((row, index) => (index === suggested.cursorRow ? '❯\u00a0\x1b[7my\x1b[0m\x1b[2mes, delete it\x1b[0m' : row));
    const textOf = async over => { sessions.set('demo-1', session(pane('claude', over))); return (await panes().observe('demo-1')).text; };
    const plain = await textOf(empty);
    expect(await textOf({ ...suggested, styled })).toBe(plain);
    expect(await textOf(suggested)).toContain('yes, delete it');
    expect(await textOf(agentScreen('claude', { draft: 'yes, delete it' }))).toContain('yes, delete it');
  });

  it.each([
    ['a mode', { mode: true }, { inMode: true }], ['disabled input', { off: true }, { inputDisabled: true }],
    ['a dead pane', { dead: true }, { dead: true, executionStatus: 'dead', agentCli: null, input: { kind: 'unreadable' } }],
    ['a shell below an old screen', { command: 'zsh' }, { foregroundCommand: 'zsh', agentCli: null, input: { kind: 'unreadable' } }],
    ['a draft', agentScreen('codex', { draft: QUESTION }), { input: { kind: 'draft', text: expect.stringContaining('Which log line'), cursorAtEnd: true }, executionReason: 'agent_prompt_idle' }],
    ['work', agentScreen('codex', { working: true }), { executionStatus: 'running', executionReason: 'agent_working' }],
    ['a dialog', { rows: ['› 1. Yes, proceed (y)', '  2. No', '', '  Press enter to confirm or esc to cancel'], cursorRow: 0, cursorColumn: 2 }, { needsInput: true, executionReason: 'agent_needs_input' }],
  ])('reports %s', async (_name, over, expected) => {
    sessions.set('demo-1', session(pane('codex', over)));
    expect(await panes().observe('demo-1')).toMatchObject({ paneId: '%3', ...expected });
  });

  it('counts a sub-agent that works in another pane', async () => {
    sessions.set('demo-1', session(pane('codex'), pane('codex', { index: 1, id: '%4', ...agentScreen('codex', { working: true }) })));
    expect(await panes().observe('demo-1')).toMatchObject({ backgroundAgents: 1, executionReason: 'agent_delegated' });
  });

  it('takes the turn an agent reported itself into account', async () => {
    const runtime = createTerminalRuntime('tmux', { programStatus: { status: id => (id === '%3' ? { state: 'working', app: 'codex' } : null), ensure: vi.fn(), agentGone: vi.fn() } });
    expect(await panes({ runtime }).observe('demo-1')).toMatchObject({ executionReason: 'agent_working' });
  });

  it('answers null only when the session or its first window is confirmed gone', async () => {
    expect(await panes().observe('demo-2')).toBeNull();
    sessions.get('demo-1').panes[0].window = 1;
    expect(await panes().observe('demo-1')).toBeNull();
    sessions.clear();
    failNext = tmuxError('error connecting to /tmp/tmux-1/default (No such file or directory)');
    expect(await panes().observe('demo-1')).toBeNull();
  });

  it.each([
    ['a timeout', Object.assign(new Error('Command failed'), { killed: true, code: null })],
    ['a missing tmux', Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' })],
    ['a refusal it does not know', tmuxError('server exited unexpectedly')],
    ['a denied socket', tmuxError('error connecting to /tmp/tmux-1/default (Permission denied)')],
  ])('reports %s as unavailable, not as gone', async (_name, error) => {
    failNext = error;
    expect(await failure(panes().observe('demo-1'))).toBeInstanceOf(TerminalUnavailableError);
  });

  it('retries empty pane lists and reports persistent absence of readings as unavailable', async () => {
    const empty = (_file, _args, _options, callback) => callback(null, { stdout: '', stderr: '' });
    execFile.mockImplementationOnce(empty);
    expect(await panes().observe('demo-1')).toMatchObject({ paneId: '%3' });
    execFile.mockImplementation(empty);
    expect(await failure(panes().observe('demo-1'))).toBeInstanceOf(TerminalUnavailableError);
  });

  it('looks again when the panes change between its two commands, and gives up on the third change', async () => {
    let count = 0;
    let changes = 1;
    let nextId = 10;
    const original = execFile.getMockImplementation();
    execFile.mockImplementation((file, args, options, callback) => {
      original(file, args, options, callback);
      if (!args.includes('capture-pane')) { count += 1; if (count <= changes) { nextId += 1; sessions.get('demo-1').panes[0].id = `%${nextId}`; } }
    });
    expect(await panes().observe('demo-1')).toMatchObject({ paneId: '%11' });
    count = 0; changes = 99;
    expect(await failure(panes().observe('demo-1'))).toBeInstanceOf(TerminalUnavailableError);
  });

  it('gives up at the deadline when tmux never answers', async () => {
    execFile.mockImplementation(() => {});
    expect(await failure(panes({ deadlineMs: 20 }).observe('demo-1'))).toBeInstanceOf(TerminalUnavailableError);
  });

  const good = {
    incarnationId: INCARNATION, paneId: '%3', dead: false, foregroundCommand: 'codex', inMode: false, inputDisabled: false, cursorRow: 1, cursorColumn: 2, historyOmitted: false,
    capture: 'a\nb\n', screenRows: 2, screenColumns: 80, styledScreen: 'a\nb\n',
    execution: { executionStatus: 'idle', executionReason: 'agent_prompt_idle', agentCli: 'codex', needsInput: false, backgroundAgents: 0, backgroundShells: 0 },
  };
  const readingRaw = raw => panes({ runtime: { readDriverPane: async () => raw, identifyDriverPanes: vi.fn(), typeDriverLiteral: vi.fn(), pressDriverEnter: vi.fn() } }).observe('demo-1');
  it.each([
    ['incarnationId', 'x'], ['paneId', '3'], ['paneId', null], ['dead', 0], ['foregroundCommand', ''], ['inMode', null], ['inputDisabled', 'no'], ['cursorRow', -1], ['cursorColumn', 1.5], ['historyOmitted', undefined],
    ['capture', null], ['screenRows', 0], ['screenColumns', 0], ['screenColumns', '80'], ['styledScreen', null],
    ['execution.executionStatus', 'busy'], ['execution.executionReason', ' '], ['execution.agentCli', 'invented'], ['execution.needsInput', null], ['execution.backgroundAgents', -1], ['execution.backgroundShells', '1'],
  ])('refuses a reading with a bad %s', async (field, value) => {
    expect(await readingRaw(good)).toMatchObject({ paneId: '%3' });
    const [name, inner] = field.split('.');
    const raw = inner === undefined ? { ...good, [name]: value } : { ...good, execution: { ...good.execution, [inner]: value } };
    const error = await failure(readingRaw(raw));
    expect(error.message).toContain(`field ${inner ?? (name === 'capture' ? 'text' : name)}`);
    expect(error).not.toBeInstanceOf(TerminalUnavailableError);
  });
  it('accepts an unknown incarnation, foreground and agent as unknown', async () => {
    expect(await readingRaw({ ...good, incarnationId: null, foregroundCommand: null, execution: { ...good.execution, agentCli: null } })).toMatchObject({ incarnationId: null, foregroundCommand: null, agentCli: null, input: { kind: 'unreadable' } });
  });
});

describe('3.1 the port of Start and of the lists', () => {
  const targets = over => createTerminalTargets(panes(over));

  it('gives Start the facts of the pane an observation would pin', async () => {
    sessions.get('demo-1').panes = [pane('codex', { index: 2, id: '%9', command: 'zsh' }), pane('codex', { index: 1 })];
    expect(await targets().inspect('demo-1')).toEqual({ sessionId: 'demo-1', host: 'local', incarnationId: INCARNATION, paneId: '%3', dead: false, foregroundCommand: 'codex', agentCli: 'codex' });
    expect(await targets().inspect('demo-9')).toBeNull();
  });

  it('never asks the local tmux about a remote terminal', async () => {
    const remote = targets({ hostOf: id => (id === 'demo-1' ? 'devbox' : 'local') });
    expect(await remote.inspect('demo-1')).toEqual({ sessionId: 'demo-1', host: 'devbox', incarnationId: null, paneId: null, dead: false, foregroundCommand: null, agentCli: null });
    expect(await remote.identify(['demo-1'])).toEqual(new Map([['demo-1', null]]));
    expect(tmuxCalls).toEqual([]);
    expect(await failure(panes({ hostOf: () => 'devbox' }).observe('demo-1'))).toBeInstanceOf(Error);
    expect(tmuxCalls).toEqual([]);
  });

  it('identifies many terminals with one tmux command', async () => {
    sessions.set('demo-2', session(pane('claude', { index: 4, id: '%8' }), pane('claude', { index: 3, id: '%7' })));
    sessions.set('demo_x-3', { incarnation: null, panes: [pane('codex', { id: '%6' })] });
    sessions.set('demo-4', session(pane('codex', { id: '%5', window: 1 })));
    expect(await targets().identify(['demo-1', 'demo-2', 'demo.x-3', 'demo-4', 'gone-1'])).toEqual(new Map([
      ['demo-1', { incarnationId: INCARNATION, paneId: '%3' }], ['demo-2', { incarnationId: INCARNATION, paneId: '%7' }], ['demo.x-3', null],
      ['demo-4', { incarnationId: INCARNATION, paneId: null }], ['gone-1', null],
    ]));
    expect(tmuxCalls).toHaveLength(1);
  });

  it('answers absent for every terminal when no tmux server runs, and unavailable when tmux fails', async () => {
    sessions.clear();
    expect(await targets().identify(['demo-1'])).toEqual(new Map([['demo-1', null]]));
    failNext = tmuxError('server exited unexpectedly');
    expect(await failure(targets().identify(['demo-1']))).toBeInstanceOf(TerminalUnavailableError);
  });

  it('requires what it is built from', () => {
    const runtime = createTerminalRuntime('tmux');
    expect(() => createDriverPanes({ runtime: {}, hostOf: () => 'local' })).toThrow('readDriverPane');
    expect(() => createDriverPanes({ runtime })).toThrow('hostOf');
  });
});

describe('3.2 two separate writes', () => {
  const sent = () => tmuxCalls.filter(args => args.includes('send-keys'));

  it('types one literal argument into the pinned pane and nothing else', async () => {
    const line = '-X "$(touch x)" `y` \\ #{pane_id} ; q';
    await panes().typeLiteral('%3', line);
    expect(tmuxCalls).toEqual([['send-keys', '-t', '%3', '-l', '--', line]]);
    expect(execFile.mock.calls[0][2]).toMatchObject({ killSignal: 'SIGKILL' });
    expect(execFile.mock.calls[0][2].shell).toBeUndefined();
  });

  it.each([['Why;', 'Why\\;'], ['Why\\;', 'Why\\\\;'], ['Why;;', 'Why;\\;'], ['Why; now', 'Why; now']])('escapes a final semicolon, which tmux would take for the end of the command: %s', async (line, argument) => {
    await panes().typeLiteral('%3', line);
    expect(tmuxCalls[0].at(-1)).toBe(argument);
  });

  it('presses Enter once, as a call of its own', async () => {
    await panes().pressEnter('%3');
    expect(tmuxCalls).toEqual([['send-keys', '-t', '%3', 'Enter']]);
  });

  it.each([
    ['', 'empty'], ['   ', 'blank'], ['a\nb', 'line feed'], ['a\rb', 'return'], ['a\tb', 'tab'], ['a\x1b[31m', 'escape'], ['a\u0085b', 'C1'], ['a\u2028b', 'line separator'], ['/clear', 'slash command'], ['!ls', 'shell command'],
    [' a', 'outer space'], ['a\ud800', 'half a pair'], ['a'.repeat(2_001), 'too long'], [null, 'nothing'], [7, 'a number'],
  ])('refuses %j (%s) before any write', async line => {
    expect((await failure(panes().typeLiteral('%3', line))).message).toMatch(/^terminal driver input field prompt/);
    expect(tmuxCalls).toEqual([]);
  });

  it.each([['demo-1'], ['3'], ['%'], ['%3;kill-server'], [null], [undefined]])('refuses the target %s', async target => {
    for (const write of [() => panes().typeLiteral(target, 'Why?'), () => panes().pressEnter(target)]) expect((await failure(write())).message).toMatch(/field paneId/);
    expect(tmuxCalls).toEqual([]);
  });

  it.each([['typeLiteral', ['%3', 'Private question']], ['pressEnter', ['%3']]])('%s: a failed, refused or unanswered write is an error that quotes nothing', async (name, args) => {
    for (const error of [Object.assign(new Error('Command failed: tmux send-keys Private question'), { killed: true }), tmuxError("can't find pane: %3 Private question"), Object.assign(new Error('spawn Private question'), { code: 'ENOENT' })]) {
      failNext = error;
      const failed = await failure(panes()[name](...args));
      expect(failed).toBeInstanceOf(TerminalUnavailableError);
      expect(`${failed.message} ${failed.stack} ${failed.cause}`).not.toContain('Private');
    }
    execFile.mockImplementation(() => {});
    expect(await failure(panes({ deadlineMs: 20 })[name](...args))).toBeInstanceOf(TerminalUnavailableError);
  });

  it('leaves the workflow helper as it was: literal text and Enter in one call', async () => {
    const original = execFile.getMockImplementation();
    execFile.mockImplementation((file, args, options, callback) => {
      if (args[0] === 'list-panes') { tmuxCalls.push(args); callback(null, { stdout: '0\n', stderr: '' }); return; }
      if (args[0] === 'send-keys') { tmuxCalls.push(args); callback(null, { stdout: '', stderr: '' }); return; }
      original(file, args, options, callback);
    });
    await createTerminalRuntime('tmux').typeLineAsync('demo-1', '/clear');
    expect(sent()).toEqual([['send-keys', '-t', 'demo-1:0.0', '-l', '--', '/clear'], ['send-keys', '-t', 'demo-1:0.0', 'Enter']]);
  });
});

it('only accounts for the space after wrapped words on the same row, in terminal cells', () => {
  const image = agentScreen('agy', { draft: ['Read', '表 '] });
  const read = over => readInput('agy', { ...image, styled: '', ...over }).input;
  const input = read({ cursorColumn: 5 });
  expect(showsPrefix(input, 'Read 表 next')).toBe(true);
  expect(showsPrefix(read({ cursorColumn: 3 }), 'Read 表 next')).toBe(false);
  expect(showsPrefix(read({ cursorRow: image.cursorRow - 1 }), 'Read 表 next')).toBe(false);
  expect(showsPrefix(input, 'Read 表')).toBe(false);
  expect(showsLine(input, 'Read 表', 0)).toBe(false);
});
