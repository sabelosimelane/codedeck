import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKiroReader } from '../prompt-suggestions/readers/kiro.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const id = '12345678-1234-4234-8234-123456789abc';
const cwd = '/srv/app';
const objective = '  Find the leak\n\n› and explain it\n' + 'ð'.repeat(230) + ' ';
const answer = '› Find the leak\nᗣ Thinking... (esc to cancel)\n❯ not a prompt\n' + '🐈'.repeat(230) + '\n';

const text = data => ({ kind: 'text', data });
const toolUse = { kind: 'toolUse', data: { toolUseId: 't1', name: 'shell', input: { command: 'ls' } } };
const record = (kind, data) => ({ version: 'v1', kind, data });
const prompt = (messageId, ...content) => record('Prompt', { message_id: messageId, content: content.map(part => (typeof part === 'string' ? text(part) : part)), meta: { timestamp: 1790000000 } });
const assistant = (messageId, ...content) => record('AssistantMessage', { message_id: messageId, content: content.map(part => (typeof part === 'string' ? text(part) : part)) });
const results = messageId => record('ToolResults', { message_id: messageId, content: [{ kind: 'toolResult', data: { toolUseId: 't1', content: [text('tool output')], status: 'success' } }], results: {} });
const ended = (messageIds, endReason = 'UserTurnEnd', extra = {}) => ({ message_ids: messageIds, end_reason: endReason, end_timestamp: '2026-01-01T00:00:00Z', ...extra });

let home, folder, log, sidecar;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-context-'));
  folder = path.join(home, '.kiro/sessions/cli');
  fs.mkdirSync(folder, { recursive: true });
  log = path.join(folder, `${id}.jsonl`);
  sidecar = path.join(folder, `${id}.json`);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function meta(turns, extra = {}) {
  return { session_id: id, cwd, title: 'Title only', parent_session_id: null, session_state: { version: 'v1', conversation_metadata: { user_turn_metadatas: turns } }, ...extra };
}
function write(records, turns, { tail = '', extra } = {}) {
  fs.writeFileSync(log, records.map(row => `${JSON.stringify(row)}\n`).join('') + tail);
  fs.writeFileSync(sidecar, JSON.stringify(meta(turns, extra)));
}
const read = (input = {}) => createKiroReader({ home, fs }).conversation({ conversationId: id, cwd, ...input });
const turnsOf = () => correlateTurns(read()).turns.map(({ user, assistant: reply, status }) => [user, reply, status]);

const FIRST = [
  prompt('p1', objective),
  assistant('a1', { kind: 'thinking', data: { text: 'private' } }, 'Let me look.', toolUse), results('r1'),
  assistant('a2', { kind: 'thinking', data: { text: 'private' } }, answer),
];
const FIRST_END = ended(['p1', 'a1', 'r1', 'a2']);

describe('Kiro conversation replay', () => {
  it('pairs exact prompts with final answers, whatever prompt markers an answer repeats', () => {
    write([...FIRST, prompt('p2', 'Fix it'), assistant('a3', 'Fixed.')], [FIRST_END, ended(['p2', 'a3'])]);
    const conversation = read();
    expect(conversation).toMatchObject({ conversationId: id, cwd, fromStart: true });
    const correlated = correlateTurns(conversation);
    expect(correlated.continuous).toBe(true);
    expect(correlated.turns).toEqual([
      { turnId: `${id}:p1`, ordinal: expect.any(Number), user: objective, assistant: answer, status: 'completed' },
      { turnId: `${id}:p2`, ordinal: expect.any(Number), user: 'Fix it', assistant: 'Fixed.', status: 'completed' },
    ]);
    expect(JSON.stringify(conversation)).not.toMatch(/private|tool output|Let me look/);
  });

  it('leaves a turn running until its end is recorded, and keeps the finished ones unchanged', () => {
    write([...FIRST], [FIRST_END]);
    const [before] = correlateTurns(read()).turns;
    write([...FIRST, prompt('p2', 'Fix it'), assistant('a3', 'Fixed, I think.')], [FIRST_END], { tail: '{"version":"v1","ki' });
    const { turns, continuous } = correlateTurns(read());
    expect(continuous).toBe(true);
    expect(turns).toEqual([before, expect.objectContaining({ user: 'Fix it', assistant: null, status: 'running' })]);
  });

  it('waits for a last answer that is still being written', () => {
    write([prompt('p1', 'Hi')], [ended(['p1', 'a1'])], { tail: JSON.stringify(assistant('a1', 'Hello')) });
    expect(turnsOf()).toEqual([['Hi', null, 'running']]);
    expect(correlateTurns(read()).continuous).toBe(true);
  });

  it.each([
    ['Cancelled', ['p1', null]], ['ToolUseRejected', ['p1', 'a1']], ['Error', ['p1', 'a1']], ['SomethingNew', ['p1', 'a1']],
  ])('takes a turn that ended as %s for an interrupted one', (reason, ids) => {
    write([prompt('p1', 'Hi'), assistant('a1', 'Response was interrupted by the user'), prompt('p2', 'Again'), assistant('a2', 'Hello')], [ended(ids, reason), ended(['p2', 'a2'])]);
    expect(turnsOf()).toEqual([['Hi', null, 'aborted'], ['Again', 'Hello', 'completed']]);
  });

  it('takes a turn whose result is an error, or that a CancelledPrompt follows, for an interrupted one', () => {
    write([prompt('p1', 'Hi'), assistant('a1', 'partial')], [ended(['p1', 'a1'], 'UserTurnEnd', { result: { Err: 'x' } })]);
    expect(turnsOf()).toEqual([['Hi', null, 'aborted']]);
    write([prompt('p1', 'Hi'), record('CancelledPrompt', {}), prompt('p2', 'Again')], []);
    expect(turnsOf()).toEqual([['Hi', null, 'aborted'], ['Again', null, 'running']]);
  });

  it('gives no reply when the last message asked for a tool or has no text', () => {
    for (const last of [assistant('a1', 'Calling', toolUse), assistant('a1', ' ')]) {
      write([prompt('p1', 'Hi'), last], [ended(['p1', 'a1'])]);
      expect(turnsOf()).toEqual([['Hi', null, 'completed']]);
    }
  });

  it('joins a prompt sent while the agent works to the same turn', () => {
    write([prompt('p1', 'Find it'), assistant('a1', 'Looking', toolUse), prompt('p2', 'Only in src'), assistant('a2', 'Found.')], [ended(['p1', 'a1', 'p2', 'a2'])]);
    expect(turnsOf()).toEqual([['Find it\n\nOnly in src', 'Found.', 'completed']]);
  });

  it('starts over after /clear', () => {
    write([...FIRST, record('Clear', {}), prompt('p2', 'New'), assistant('a3', 'Ok')], [FIRST_END, ended(['p2', 'a3'])]);
    expect(turnsOf()).toEqual([['New', 'Ok', 'completed']]);
  });

  it('keeps the turns before a compaction, and the first end when a later one repeats their ids', () => {
    write([...FIRST, record('Compaction', { summary: 'A summary' })], [FIRST_END, ended(['p1', 'a2'], 'Cancelled')]);
    expect(turnsOf()).toEqual([[objective, answer, 'completed']]);
    expect(correlateTurns(read()).continuous).toBe(true);
  });

  it.each([
    ['a turn nothing says the end of', [prompt('p1', 'Hi'), assistant('a1', 'Hello'), prompt('p2', 'Again')], []],
    ['an answer without its prompt', [assistant('a1', 'Hello'), prompt('p2', 'Again')], []],
    ['a rewind', [...FIRST, record('ResetTo', { target_index: 1 })], [FIRST_END]],
    ['a record of an unknown kind', [...FIRST, record('Steer', {})], [FIRST_END]],
    ['a message the log does not have', [prompt('p1', 'Hi'), assistant('a2', 'Hello')], [ended(['p1', 'a1', 'a2'])]],
    ['an answer the end does not name', [prompt('p1', 'Hi'), assistant('a1', 'Hello'), assistant('a2', 'More')], [ended(['p1', 'a1'])]],
    ['a repeated message id', [...FIRST, prompt('p1', 'Other')], [FIRST_END]],
  ])('marks %s as a gap', (_name, records, turns) => {
    write(records, turns);
    expect(correlateTurns(read()).continuous).toBe(false);
  });

  it('does not claim the beginning for a session that came from another one or lacks its first prompt', () => {
    write(FIRST, [FIRST_END], { extra: { parent_session_id: id.replace('1', '2') } });
    expect(read().fromStart).toBe(false);
    write(FIRST.slice(1), []);
    expect(read().fromStart).toBe(false);
  });

  it('gives nothing for a title only, another folder or another id', () => {
    fs.writeFileSync(sidecar, JSON.stringify(meta([])));
    expect(read()).toBeNull();
    write(FIRST, [FIRST_END]);
    expect(read({ cwd: '/srv/other' })).toBeNull();
    expect(read({ conversationId: id.replace('a', 'b') })).toBeNull();
    fs.rmSync(sidecar);
    expect(read()).toBeNull();
  });

  it.each([['conversationId', '../escape'], ['conversationId', null], ['cwd', 'relative'], ['cwd', '/a\0b']])('refuses a bad %s', (field, value) => {
    expect(() => read({ [field]: value })).toThrow(`invalid ${field}`);
  });

  const withData = (row, change) => ({ ...row, data: { ...row.data, ...change } });
  it.each([
    ['row', []], ['version', { ...prompt('p1', 'x'), version: 'v9' }], ['kind', { ...prompt('p1', 'x'), kind: 7 }], ['data', record('Prompt', null)],
    ['message_id', prompt('', 'SECRET')], ['content', withData(prompt('p1', 'x'), { content: 'SECRET' })],
    ['content.0', prompt('p1', null)], ['content.0.kind', prompt('p1', { data: 'SECRET' })],
    ['content.0.data', assistant('a1', { kind: 'text', data: 7 })], ['content.0.data', prompt('p1', '\ud800')],
    ['message_id', withData(results('r1'), { message_id: 5 })],
  ])('refuses a record with a bad %s, without quoting it', (field, row) => {
    write([prompt('p0', 'Hi'), row], []);
    let message;
    try { read(); } catch (error) { ({ message } = error); }
    expect(message).toBe(`${log}:2: invalid ${field}`);
  });

  it('refuses a complete line that is not JSON', () => {
    write([], [], { tail: '{"SECRET\n' });
    expect(() => read()).toThrow(`${log}:1: invalid JSON`);
  });

  it.each([
    ['session_id', { session_id: 'other' }], ['cwd', { cwd: 'relative' }], ['parent_session_id', { parent_session_id: 5 }],
    ['session_state', { session_state: 5 }], ['conversation_metadata', { session_state: { conversation_metadata: 5 } }],
    ['user_turn_metadatas', { session_state: { conversation_metadata: { user_turn_metadatas: {} } } }],
  ])('refuses a session file with a bad %s', (field, extra) => {
    write(FIRST, [FIRST_END], { extra });
    expect(() => read()).toThrow(`${sidecar}:1: invalid ${field}`);
  });

  it.each([
    ['user_turn_metadatas.0', null], ['user_turn_metadatas.0.message_ids', ended([5])],
    ['user_turn_metadatas.0.end_reason', ended(['p1'], '')], ['user_turn_metadatas.0.result', ended(['p1'], 'UserTurnEnd', { result: 5 })],
  ])('refuses a session file with a bad %s', (field, turn) => {
    write(FIRST, [turn]);
    expect(() => read()).toThrow(`${sidecar}:1: invalid ${field}`);
  });

  it('reads a live session whose file has no turns recorded yet', () => {
    write([prompt('p1', 'Hi')], [], { extra: { session_state: undefined } });
    expect(turnsOf()).toEqual([['Hi', null, 'running']]);
  });
});
