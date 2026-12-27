import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentHistory } from '../agent-history/index.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const id = '12345678-1234-4234-8234-123456789abc';
const cwd = '/repo/demo';
const first = '  Compare the output.\n' + '🐈'.repeat(215) + '\nKeep spacing.  ';
const final = '  Exact reply\n' + 'λ'.repeat(225) + '  ';
const user = text => ({ role: 'user', message: { content: [{ type: 'text', text }] } });
const assistant = (...content) => ({ role: 'assistant', message: { content } });
const text = value => ({ type: 'text', text: value });
const ended = status => ({ type: 'turn_ended', status });
let home, transcript, meta, reader;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-context-'));
  transcript = path.join(home, `.cursor/projects/repo-demo/agent-transcripts/${id}/${id}.jsonl`);
  meta = path.join(home, `.cursor/chats/folder/${id}/meta.json`);
  for (const file of [transcript, meta]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(meta, JSON.stringify({ cwd, title: 'Title only', updatedAtMs: 1, hasConversation: true, isSubagent: false }));
  reader = createAgentHistory({ home, fs, Database }).readers.cursor;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function write(rows, tail = '') {
  fs.writeFileSync(transcript, rows.map(row => JSON.stringify(row) + '\n').join('') + tail);
}

describe('Cursor conversation replay', () => {
  it('pairs the exact full prompt with the final eligible reply across turns', () => {
    write([
      user('Context only <user_query>' + first + '</user_query>Ignore this'),
      assistant(text('progress'), { type: 'tool_use', id: 'tool' }),
      user('tool output or system context'),
      assistant(text('Intermediate text')),
      assistant(text(final)), ended('success'),
      user('<user_query>Follow up</user_query>'), assistant(text('Full follow up answer')), ended('success'),
      user('<user_query>Interrupted</user_query>'), assistant(text('Draft text')), ended('error'),
      user('<user_query>In progress</user_query>'), assistant(text('Never finalized yet')),
    ], '{unfinished');
    const conversation = reader.conversation({ conversationId: id, cwd });
    expect(conversation).toMatchObject({ conversationId: id, cwd, fromStart: true });
    const { turns, continuous } = correlateTurns(conversation);
    expect(continuous).toBe(true);
    expect(turns.map(({ user, assistant, status }) => ({ user, assistant, status }))).toEqual([
      { user: first, assistant: final, status: 'completed' },
      { user: 'Follow up', assistant: 'Full follow up answer', status: 'completed' },
      { user: 'Interrupted', assistant: null, status: 'aborted' },
      { user: 'In progress', assistant: null, status: 'running' },
    ]);
    expect(turns[0].turnId).toBe(id + ':1');
    expect(reader.list().records[0].firstPrompt).not.toBe(first);
  });

  it('withholds title-only, unknown, wrong workspace and subagent records', () => {
    expect(reader.conversation({ conversationId: id, cwd })).toBeNull();
    write([user('<user_query>Raw prompt</user_query>')]);
    expect(reader.conversation({ conversationId: id.replace('a', 'b'), cwd })).toBeNull();
    expect(reader.conversation({ conversationId: id, cwd: '/wrong' })).toBeNull();
    fs.writeFileSync(meta, JSON.stringify({ cwd, isSubagent: true, hasConversation: true }));
    expect(reader.conversation({ conversationId: id, cwd })).toBeNull();
  });

  it.each([
    [null, 'row'], [{ role: null }, 'role'], [{ role: 'user', message: null }, 'message'],
    [{ role: 'assistant', message: { content: [] } }, 'message.content'],
    [user(42), 'message.content.0.text'], [assistant({}), 'message.content.0.type'],
    [ended(null), 'status'],
  ])('reports malformed rows with their source line and field (%j)', (row, field) => {
    write([user('<user_query>First</user_query>'), row]);
    expect(() => reader.conversation({ conversationId: id, cwd })).toThrow(transcript + ':2: invalid ' + field);
  });

  it('throws on malformed complete JSON', () => {
    write([user('<user_query>First</user_query>')], 'invalid\n');
    expect(() => reader.conversation({ conversationId: id, cwd })).toThrow(transcript + ':2: invalid JSON');
  });
});
