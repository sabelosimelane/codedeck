import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHistory } from '../agent-history/index.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const id = '12345678-1234-4234-8234-123456789abc';
const cwd = '/repo/demo with spaces';
const first = '  Objective\n' + 'ð'.repeat(215) + '  ';
const final = 'Reply\n' + '🐈'.repeat(225) + '  ';
const requested = (step, content) => row(step, 'USER_INPUT', 'DONE', { source: 'USER_EXPLICIT', content });
function row(step_index, type, status, extras = {}) {
  return { step_index, type, status, source: 'MODEL', created_at: '2026-01-01T00:00:00Z', ...extras };
}
let home, transcript, reader;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-'));
  const cli = path.join(home, '.gemini/antigravity-cli');
  const logs = path.join(cli, `brain/${id}/.system_generated/logs`);
  fs.mkdirSync(logs, { recursive: true });
  transcript = path.join(logs, 'transcript_full.jsonl');
  const db = new Database(path.join(cli, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT, nesting_depth INTEGER)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
      id, 'Title only', '["file:///other","file:///repo/demo%20with%20spaces"]', '2026-01-01T00:00:00Z', 0,
    );
  } finally {
    db.close();
  }
  fs.writeFileSync(path.join(cli, 'history.jsonl'), JSON.stringify({
    conversationId: id, type: 'text', display: 'Display only', timestamp: 10,
  }) + '\n');
  reader = createAgentHistory({ home, fs, Database }).readers.agy;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function write(rows, file = transcript, tail = '') {
  fs.writeFileSync(file, rows.map(value => JSON.stringify(value) + '\n').join('') + tail);
}

describe('Antigravity conversation replay', () => {
  it('reads exact full turns with progress, interruptions and an unfinished turn', () => {
    write([requested(0, 'From preview')], path.join(path.dirname(transcript), 'transcript.jsonl'));
    write([
      requested(0, 'Context <USER_REQUEST>' + first + '</USER_REQUEST> suffix'),
      row(1, 'PLANNER_RESPONSE', 'DONE', { tool_calls: [{ name: 'file' }], content: 'progress', thinking: 'private' }),
      row(2, 'GENERIC', 'DONE', { content: 'tool output' }),
      row(3, 'SYSTEM_MESSAGE', 'DONE', { content: 'injected' }),
      row(4, 'PLANNER_RESPONSE', 'DONE', { content: final }),
      requested(5, 'Interrupted'), row(6, 'PLANNER_RESPONSE', 'ERROR'),
      requested(7, 'Without reply'), requested(8, 'Next'),
      row(9, 'PLANNER_RESPONSE', 'DONE', { content: 'Next answer' }),
      requested(10, 'In progress'), row(11, 'PLANNER_RESPONSE', 'RUNNING', { content: 'draft' }),
    ], transcript, '{unfinished');
    const conversation = reader.conversation({ conversationId: id, cwd });
    expect(conversation).toMatchObject({ conversationId: id, cwd, fromStart: true });
    const { continuous, turns } = correlateTurns(conversation);
    expect(continuous).toBe(true);
    expect(turns.map(({ user, assistant, status }) => ({ user, assistant, status }))).toEqual([
      { user: first, assistant: final, status: 'completed' },
      { user: 'Interrupted', assistant: null, status: 'aborted' },
      { user: 'Without reply', assistant: null, status: 'aborted' },
      { user: 'Next', assistant: 'Next answer', status: 'completed' },
      { user: 'In progress', assistant: null, status: 'running' },
    ]);
    expect(turns[0].turnId).toBe(id + ':0');
  });

  it('marks missing start and truncation in the alternate transcript', () => {
    write([
      requested(4, 'Truncated prompt'),
      row(5, 'PLANNER_RESPONSE', 'DONE', { content: 'Truncated reply', truncated_fields: ['content'] }),
    ], path.join(path.dirname(transcript), 'transcript.jsonl'));
    const conversation = reader.conversation({ conversationId: id, cwd });
    expect(conversation.fromStart).toBe(false);
    expect(conversation.events.filter(e => e.kind === 'gap')).toHaveLength(2);
    expect(correlateTurns(conversation).turns.some(turn => turn.status === 'completed')).toBe(false);
  });

  it('uses one completion at the later reply when background work wakes an answered turn', () => {
    const records = [
      requested(0, 'Original request'),
      row(1, 'PLANNER_RESPONSE', 'DONE', { content: 'Initial answer' }),
      row(2, 'SYSTEM', 'DONE', { content: 'Internal wake' }),
      row(3, 'SYSTEM_MESSAGE', 'DONE', { content: 'Background result' }),
      row(4, 'EPHEMERAL_MESSAGE', 'DONE', { content: 'Internal message' }),
      row(5, 'CHECKPOINT', 'DONE', { content: 'Private checkpoint' }),
      row(6, 'CONVERSATION_HISTORY', 'DONE', { content: 'Private summary' }),
      row(7, 'PLANNER_RESPONSE', 'RUNNING', { content: 'Draft' }),
    ];
    const read = () => reader.conversation({ conversationId: id, cwd });
    write(records.slice(0, 2));
    const initial = correlateTurns(read()).turns[0];
    expect(initial).toMatchObject({ assistant: 'Initial answer', status: 'completed' });
    write(records);
    expect(correlateTurns(read())).toMatchObject({ continuous: true, turns: [
      { turnId: id + ':0', ordinal: 1, user: 'Original request', assistant: null, status: 'running' },
    ] });
    write([...records, row(8, 'PLANNER_RESPONSE', 'DONE', { content: 'Updated final answer' })]);
    expect(read().events.filter(event => event.kind === 'completed')).toHaveLength(1);
    expect(correlateTurns(read())).toMatchObject({ continuous: true, turns: [
      { turnId: id + ':0', ordinal: 26, user: 'Original request', assistant: 'Updated final answer', status: 'completed' },
    ] });
    expect(correlateTurns(read()).turns[0].ordinal).toBeGreaterThan(initial.ordinal);
  });

  it('continues after tool and diagnostic errors and uses the last state of an out-of-order step', () => {
    write([
      requested(0, 'Use a tool'),
      row(1, 'PLANNER_RESPONSE', 'RUNNING', { content: 'Draft tool plan' }),
      row(3, 'ERROR_MESSAGE', 'DONE', { content: 'Diagnostic' }),
      row(2, 'GENERIC', 'ERROR', { content: 'Failed tool' }),
      row(1, 'PLANNER_RESPONSE', 'DONE', { tool_calls: [{ name: 'test-tool' }], content: 'Progress' }),
      row(4, 'PLANNER_RESPONSE', 'RUNNING', { content: 'Recovery draft' }),
      requested(5, 'Another request'),
      row(6, 'PLANNER_RESPONSE', 'ERROR'),
      row(4, 'PLANNER_RESPONSE', 'DONE', { content: 'Recovered answer' }),
    ]);
    expect(correlateTurns(reader.conversation({ conversationId: id, cwd }))).toMatchObject({
      continuous: true,
      turns: [
        { turnId: id + ':0', ordinal: 14, user: 'Use a tool', assistant: 'Recovered answer', status: 'completed' },
        { turnId: id + ':5', ordinal: 16, user: 'Another request', assistant: null, status: 'aborted' },
      ],
    });
  });

  it('keeps a gap for a missing step after sorting', () => {
    write([
      requested(0, 'Start'), row(3, 'PLANNER_RESPONSE', 'DONE', { content: 'Visible reply' }),
      row(1, 'GENERIC', 'DONE'),
    ]);
    expect(correlateTurns(reader.conversation({ conversationId: id, cwd }))).toMatchObject({
      continuous: false,
      turns: [{ user: 'Start', assistant: 'Visible reply', status: 'completed', ordinal: 8 }],
    });
  });

  it('rejects conflicting types at the same index with the conflicting line', () => {
    write([requested(0, 'Start'), row(1, 'GENERIC', 'RUNNING'), row(1, 'PLANNER_RESPONSE', 'DONE')]);
    expect(() => reader.conversation({ conversationId: id, cwd })).toThrow(transcript + ':3: invalid type');
  });

  it('withholds title-only, unknown and wrong workspace matches', () => {
    expect(reader.conversation({ conversationId: id, cwd })).toBeNull();
    write([requested(0, 'Actual prompt')]);
    expect(reader.conversation({ conversationId: id.replace('a', 'b'), cwd })).toBeNull();
    expect(reader.conversation({ conversationId: id, cwd: '/wrong' })).toBeNull();
  });

  it.each([
    [null, 'row'], [{ step_index: -1 }, 'step_index'], [row(1, null, 'DONE'), 'type'],
    [row(1, 'GENERIC', null), 'status'], [row(1, 'GENERIC', 'DONE', { source: null }), 'source'],
    [row(1, 'GENERIC', 'DONE', { created_at: null }), 'created_at'], [requested(1, 42), 'content'],
    [row(1, 'GENERIC', 'DONE', { thinking: 42 }), 'thinking'],
    [row(1, 'GENERIC', 'DONE', { tool_calls: 'bad' }), 'tool_calls'],
    [row(1, 'GENERIC', 'DONE', { truncated_fields: [null] }), 'truncated_fields'],
  ])('reports malformed rows with the source line and field (%j)', (value, field) => {
    write([requested(0, 'First'), value]);
    expect(() => reader.conversation({ conversationId: id, cwd })).toThrow(transcript + ':2: invalid ' + field);
  });

  it('throws for invalid JSON in a complete line', () => {
    write([requested(0, 'First')], transcript, 'not JSON\n');
    expect(() => reader.conversation({ conversationId: id, cwd })).toThrow(transcript + ':2: invalid JSON');
  });
});
