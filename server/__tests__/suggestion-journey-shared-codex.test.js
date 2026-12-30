import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

const answer = 'The failing test isolates the problem in resolvePath.';
const time = '2026-01-02T03:04:08.100123Z';
const notices = '\n\n• Model changed to gpt-6.3-astra xhigh for this session only'.repeat(2);
const recap = '\n\n  ↳ Recap: Narrowed down the failure\n           to a path conversion.\n           Next: Check the input format.';
const hookFailure = '\n\n• Hook failed\n  └ hook exited with code 1';
const execBlock = '\n\n▸ npm test\n\n• Ran npm test\n  └ 12 tests passed';
const modelChanges = ['2026-01-02T03:05:04.034Z', '2026-01-02T03:05:18.386Z'];
const delta = text => `${time} TRACE push_delta: ${JSON.stringify(text)}\n`;
const end = `${time} DEBUG ConsolidateAgentMessage: replacing cells [1..4] with AgentMarkdownCell\n`;
const earlier = delta('An earlier answer.') + end;
const idle = `${time} DEBUG connected\n`;
let bench;
afterEach(async () => { await bench?.close(); });

async function shared({
  reply = answer, screen = reply, timestamp = time, duplicate = false, otherReply = reply, onPaneCapture,
  settings = [], updateDelay = 100, nextTask = false, createdAt = Date.parse(time) - 10000,
  otherCount = 1, openedLater = false,
  // What each rendering log of the terminal holds, oldest first; null for one that is gone. It writes to the last.
  logs = rendered => [delta(rendered.slice(0, 12)) + delta(rendered.slice(12)) + end],
} = {}) {
  bench = await createSuggestionBench({ onPaneCapture });
  bench.configure();
  const entry = bench.terminal('app-1', 'codex', 1);
  entry.turn('Locate the failing test', reply);
  entry.terminal.transcript = screen.split('\n');
  const threads = [entry];
  for (let n = 2; n <= otherCount + 1; n++) {
    const other = bench.terminal(`app-${n}`, 'codex', n);
    other.turn('A different task', otherReply);
    threads.push(other);
  }
  const dir = path.join(bench.home, '.codex/log/tui');
  fs.mkdirSync(dir, { recursive: true });
  const files = logs(reply).map((content, index) => {
    const file = path.join(dir, `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.${index + 1}.log`);
    if (content !== null) fs.writeFileSync(file, content);
    return file;
  });
  const log = files.at(-1);
  entry.files = [log];
  const db = new Database(path.join(bench.home, '.codex/state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, source TEXT, archived INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER)');
    for (const thread of threads) {
      const laterUpdate = thread !== entry && !duplicate;
      const laterCreation = laterUpdate && openedLater;
      const rows = fs.readFileSync(thread.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      rows[0].payload.source = 'vscode';
      rows.at(-2).timestamp = laterCreation ? new Date(Date.parse(time) + 60000).toISOString() : timestamp;
      if (!laterUpdate) {
        for (const at of settings) {
          rows.push({ ordinal: rows.length, timestamp: at, type: 'event_msg', payload: { type: 'thread_settings_applied' } });
        }
        if (nextTask) rows.push({ ordinal: rows.length, type: 'event_msg', payload: { type: 'task_started', turn_id: 'next' } });
      }
      fs.writeFileSync(thread.file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      db.prepare('INSERT INTO threads VALUES (?,?,?,0,?,?)').run(thread.id, thread.cwd, 'vscode',
        laterCreation ? Date.parse(time) + 2000 : createdAt, Date.parse(time) + (laterUpdate ? 60000 : updateDelay));
    }
  } finally { db.close(); }
  return log;
}

const shifted = { settings: modelChanges, updateDelay: 70287 };
it.each([
  ['ordinary reply', {}],
  ['reply followed by model changes', { ...shifted, screen: answer + notices }],
])('excludes chats created after the %s from the candidate limit', async (_, options) => {
  await shared({ ...options, otherCount: 2, openedLater: true, otherReply: 'Unrelated reply' });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).toBe('pending');
  await tab.shows('visible');
  expect(bench.requests()).toEqual(['Locate the failing test']);
});

it('waits without a message when the shared terminal has not rendered a reply', async () => {
  await shared({ logs: () => [idle], screen: '› Ask Codex to do anything' });
  const tab = await bench.look('app-1');
  expect(await tab.shows('waiting')).toMatchObject({ state: 'waiting' });
  expect(bench.starts()).toHaveLength(0);
});

it('withholds when three chats could have rendered the reply', async () => {
  await shared({ duplicate: true, otherCount: 2, otherReply: 'Unrelated reply' });
  const tab = await bench.look('app-1');
  expect((await tab.shows('withheld')).reason).toBe('unbound_session');
  expect(bench.starts()).toHaveLength(0);
});

it.each([null, 'bad timestamp', -1, 1.5, Date.parse(time) + 500])('rejects invalid creation time %j', async createdAt => {
  await shared({ createdAt });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.reason).toBe('invalid_data');
  expect(bench.starts()).toHaveLength(0);
});

it.each([
  ['two model notices', { screen: answer + notices }],
  ['a wrapped terminal recap', { screen: answer + recap }],
  ['a recap with a wrapped next step and model notices', { screen: answer + recap + '\n           Then rerun the test.' + notices }],
  ['a hook failure before the tip and timer', { screen: answer + hookFailure + '\n  └ Tip: Open the menu.\n\n  Worked for 4s • 03:04' }],
  ['a hook failure without a tip or timer', { screen: answer + hookFailure }],
  ['a finished command block after the reply', { screen: answer + execBlock }],
  ['settings move the thread timestamp', shifted],
  ['both model notices and a later timestamp', { ...shifted, screen: answer + notices }],
])('identifies the shared reply after %s', async (_, options) => {
  await shared(options);
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).toBe('pending');
  await tab.shows('visible');
  expect(bench.requests()).toEqual(['Locate the failing test']);
});

it.each([
  ['unrelated output after a notice', { ...shifted, screen: answer + notices + '\nA different reply' }],
  ['a different reply before the notices', { ...shifted, screen: 'Other task' + notices }],
  ['a notice with additional text', { screen: answer + notices + ' and more' }],
  ['a shifted index without a settings change', { updateDelay: 70287 }],
  ['an index unrelated to the settings change', { ...shifted, updateDelay: 85000 }],
  ['a later task', { ...shifted, nextTask: true }],
  ['an older final answer', { ...shifted, timestamp: '2026-01-02T03:04:05.000Z' }],
  ['two matching conversations', { ...shifted, duplicate: true }],
])('withholds after a model change with %s', async (_, options) => {
  await shared(options);
  const tab = await bench.look('app-1');
  expect((await tab.shows('withheld')).reason).toBe('unbound_session');
  expect(bench.starts()).toHaveLength(0);
});

it.each([
  ['rollout', { ...shifted, settings: ['invalid'] }],
  ['index', { ...shifted, updateDelay: 70287.5 }],
])('reports an invalid model change timestamp in the %s without running the advisor', async (_, options) => {
  await shared(options);
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.reason).toBe('invalid_data');
  expect(bench.starts()).toHaveLength(0);
});

it('identifies the shared reply when an unknown status line sits above the prompt', async () => {
  await shared({ screen: answer + '\n\n• Sandbox: workspace-write' });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).toBe('pending');
  await tab.shows('visible');
  expect(bench.requests()).toEqual(['Locate the failing test']);
});

it.each(['', '\n\n  Worked for 12s • 03:04', '\n\n  └ Tip: Open the command menu.\n\n  Worked for 3s • 03:04'])('offers the correct shared reply with a newer thread in the same folder and footer %j', async footer => {
  await shared({ screen: answer + footer });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'visible', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).not.toBe('withheld');
  await tab.shows('visible');
  expect(bench.requests()).toEqual(['Locate the failing test']);
});

it('matches only the exact reply when two different conversations finish together', async () => {
  await shared({ duplicate: true, otherReply: 'The FIFO queue needs a capacity limit.' });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).toBe('pending');
  await tab.shows('visible');
  expect(bench.requests()).toEqual(['Locate the failing test']);
});

it.each([
  ['unrelated newer text', { screen: answer + '\nA different reply' }],
  ['a different answer before a recap', { screen: 'Another task finished.' + recap }],
  ['new output below a recap', { screen: answer + recap + '\nA different reply' }],
  ['a partial recap', { screen: answer + '\n\n  ↳ Recap: The first test failed.' }],
  ['a recap without a displayed answer', { screen: recap.replace('Check the input format.', answer) }],
  ['a different answer before a hook failure', { screen: 'Another task finished.' + hookFailure }],
  ['a hook failure followed by other output', { screen: answer + hookFailure + '\nOther output.' }],
  ['a background terminal block followed by other output', { screen: answer + execBlock + '\nA different reply' }],
  ['a hook failure with unexpected details', { screen: answer + hookFailure + ' during a new task' }],
  ['wrong screen', { screen: 'An unrelated conversation was opened.' }],
  ['wrong event time', { timestamp: '2026-01-02T03:04:05.000Z' }],
  ['ambiguous threads', { duplicate: true }],
])('withholds shared Codex advice on %s', async (_, options) => {
  await shared(options);
  const tab = await bench.look('app-1');
  expect((await tab.shows('withheld')).reason).toBe('unbound_session');
  expect(bench.starts()).toHaveLength(0);
});

// What `/compact` and `/subagents` leave between the last reply and the prompt.
const ownCommands = '\n\n• Context compacted · 1m 13s\n\n  Worked for 1m 13s • 03:06\n\n/subagents\nSub-agents running\n\n  • No sub-agents running.';

it('stays quiet when only the owner\'s own commands follow a reply it already asked about', async () => {
  await shared();
  const tab = await bench.look('app-1');
  tab.dismiss((await tab.shows('visible')).id);
  await tab.shows('finished');
  const from = tab.states().length;
  bench.terminals.get('app-1').transcript = (answer + ownCommands).split('\n');
  await bench.pass();
  expect(tab.names().slice(from).filter(name => name !== 'finished')).toEqual([]);
  expect(bench.starts()).toHaveLength(1);
});

it('keeps a visible suggestion when the asked reply is no longer on the screen', async () => {
  await shared();
  const tab = await bench.look('app-1');
  const shown = await tab.shows('visible');
  bench.terminals.get('app-1').transcript = ['Earlier output from the same reply.'];
  await bench.pass();
  expect(tab.last()).toEqual(shown);
  expect(bench.starts()).toHaveLength(1);
});

it('keeps a visible suggestion when only the owner\'s own commands follow the asked reply', async () => {
  await shared();
  const tab = await bench.look('app-1');
  const shown = await tab.shows('visible');
  bench.terminals.get('app-1').transcript = (answer + ownCommands).split('\n');
  await bench.pass();
  expect(tab.last()).toEqual(shown);
  expect(bench.starts()).toHaveLength(1);
});

it('still withholds when the terminal rendered another reply after the one it asked about', async () => {
  const log = await shared();
  const tab = await bench.look('app-1');
  tab.dismiss((await tab.shows('visible')).id);
  await tab.shows('finished');
  const later = '2026-01-02T03:09:00.000000Z';
  fs.appendFileSync(log, `${later} TRACE push_delta: ${JSON.stringify('Another answer entirely.')}\n`
    + `${later} DEBUG ConsolidateAgentMessage: replacing cells [5..6] with AgentMarkdownCell\n`);
  bench.terminals.get('app-1').transcript = (answer + ownCommands).split('\n');
  expect((await tab.shows('withheld')).reason).toBe('unbound_session');
  expect(bench.starts()).toHaveLength(1);
});

// Codex starts a new rendering log when one is full, also in the middle of a reply.
it.each([
  ['in the middle of the reply', reply => [earlier + delta(reply.slice(0, 12)), delta(reply.slice(12)) + end]],
  ['before the reply', reply => [earlier, delta(reply) + end]],
  ['after the reply', reply => [earlier + delta(reply) + end, idle]],
])('identifies the shared reply when its rendering log was rotated %s', async (_, logs) => {
  await shared({ logs });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).toBe('pending');
  await tab.shows('visible');
  expect(bench.requests()).toEqual(['Locate the failing test']);
});

it.each([
  ['the log before the rotation is gone', reply => [null, delta(reply.slice(12)) + end]],
  ['the reply began before the earlier log', reply => [null, delta(reply.slice(0, 5)), delta(reply.slice(5)) + end]],
  ['another reply is rendering across the rotation', reply => [delta(reply) + end + delta('A new'), idle]],
])('withholds when %s', async (_, logs) => {
  await shared({ logs });
  const tab = await bench.look('app-1');
  expect((await tab.shows('withheld')).reason).toBe('unbound_session');
  expect(bench.starts()).toHaveLength(0);
});

it('rechecks the terminal stream after the last pane capture before claiming', async () => {
  let captures = 0;
  const log = await shared({ onPaneCapture() {
    if (++captures === 2) fs.appendFileSync(log, delta('A new reply'));
  } });
  const tab = await bench.look('app-1');
  await tab.shows('withheld');
  expect(captures).toBeGreaterThanOrEqual(2);
  expect(bench.starts()).toHaveLength(0);
});

it('refuses Insert when the terminal has begun rendering another answer', async () => {
  const log = await shared();
  const tab = await bench.look('app-1');
  const shown = await tab.shows('visible');
  fs.appendFileSync(log, delta('New output'));
  tab.insert(shown.id);
  await tab.shows('finished');
  expect(tab.frames.filter(frame => frame.type === 'suggestion_insert')).toEqual([]);
  expect(bench.starts()).toHaveLength(1);
});

it.each([
  ['fe0f', '\uFE0F', '"\\u{fe0f}"'],
  ['200c', '\u200C', '"\\u{200c}"'],
  ['feff', '\uFEFF', '"\\u{feff}"'],
])('reads a reply whose Codex log wrote a scalar as a Rust Unicode escape %s', async (_, scalar, payload) => {
  const reply = `${answer}${scalar}`;
  await shared({
    reply,
    screen: reply,
    logs: () => [delta(answer) + `${time} TRACE push_delta: ${payload}\n` + end],
  });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => s.state === 'pending' || s.state === 'withheld'), 'decision');
  expect(state.state, state.reason).toBe('pending');
  await tab.shows('visible');
  expect(bench.requests()).toEqual(['Locate the failing test']);
});

it('matches a fenced code answer when the TUI hides the language tag', async () => {
  const screen = 'function countLines(text)\nCounts lines in the input.';
  const reply = '```javascript\nfunction countLines(text)\n```\n\nCounts lines in the input.';
  await shared({ reply, screen });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => s.state === 'pending' || s.state === 'withheld'), 'decision');
  expect(state.state, state.reason).toBe('pending');
  await tab.shows('visible');
});

it('identifies a short formatted answer when the full line matches', async () => {
  await shared({ reply: '`"Happy Day"` → `2`', screen: '• "Happy Day" → 2' });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => s.state === 'pending' || s.state === 'withheld'), 'decision');
  expect(state.state, state.reason).toBe('pending');
});

it.each([
  ['an exact visible tail', '', 'pending'],
  ['a mismatched line above the same ending', 'wrong screen', 'withheld'],
])('checks a clipped Codex code block with a pinned request and %s', async (_, prefix, expected) => {
  const tail = '  return day <= daysInMonth[month - 1];\n}\nfunction isLeapYear(year) {\n  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);\n}';
  const reply = 'function validDate(year, month, day) {\n  const daysInMonth = [31,28,31,30,31,30,31,31,30,31,30,31];\n' + tail;
  await shared({ reply, screen: '› Locate the failing test\n' + prefix + tail + '\n\n  Worked for 5s • 02:55' });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).toBe(expected);
});

it.each([
  [47, true, 'withheld'], [48, true, 'pending'], [49, true, 'pending'], [48, false, 'withheld'],
])('checks %i clipped characters with pinned request %s', async (length, pinned, expected) => {
  const reply = answer.repeat(4);
  await shared({ reply, screen: (pinned ? '› Locate the failing test\n' : '') + reply.replace(/[^a-z]/gi, '').slice(-length) });
  const tab = await bench.look('app-1');
  const state = await until(() => tab.states().find(s => ['pending', 'withheld', 'failed'].includes(s.state)), 'decision');
  expect(state.state, state.reason).toBe(expected);
});
