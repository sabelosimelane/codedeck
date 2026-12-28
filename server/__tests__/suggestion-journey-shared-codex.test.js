import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { createSuggestionBench, until } from './helpers/suggestion-bench.js';

const answer = 'The failing test isolates the problem in resolvePath.';
const time = '2026-01-02T03:04:08.100123Z';
const delta = text => `${time} TRACE push_delta: ${JSON.stringify(text)}\n`;
let bench;
afterEach(async () => { await bench?.close(); });

async function shared({ reply = answer, screen = reply, timestamp = time, duplicate = false, otherReply = reply, onPaneCapture } = {}) {
  bench = await createSuggestionBench({ onPaneCapture });
  bench.configure();
  const entry = bench.terminal('app-1', 'codex', 1);
  entry.turn('Locate the failing test', reply);
  entry.terminal.transcript = screen.split('\n');
  const other = bench.terminal('app-2', 'codex', 2);
  other.turn('A different task', otherReply);
  const dir = path.join(bench.home, '.codex/log/tui');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.1.log');
  fs.writeFileSync(log, delta(reply.slice(0, 12)) + delta(reply.slice(12))
    + `${time} DEBUG ConsolidateAgentMessage: replacing cells [1..4] with AgentMarkdownCell\n`);
  entry.files = [log];
  const db = new Database(path.join(bench.home, '.codex/state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER)');
    for (const thread of [entry, other]) {
      const rows = fs.readFileSync(thread.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      rows[0].payload.source = 'vscode';
      rows.at(-2).timestamp = timestamp;
      fs.writeFileSync(thread.file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
      db.prepare('INSERT INTO threads VALUES (?,?,?,0,?)').run(thread.id, thread.cwd, 'vscode',
        Date.parse(time) + (thread === entry || duplicate ? 100 : 60000));
    }
  } finally { db.close(); }
  return log;
}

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
  ['wrong screen', { screen: 'An unrelated conversation was opened.' }],
  ['wrong event time', { timestamp: '2026-01-02T03:04:05.000Z' }],
  ['ambiguous threads', { duplicate: true }],
])('withholds shared Codex advice on %s', async (_, options) => {
  await shared(options);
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
