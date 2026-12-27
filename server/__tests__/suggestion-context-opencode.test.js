import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOpencodeReader } from '../prompt-suggestions/readers/opencode.js';
import { correlateTurns } from '../prompt-suggestions/turns.js';

const cwd = '/projects/worktree';
const conversationId = 'ses_first';
const request = { conversationId, cwd };
const user = '  Exact request 🧪\n' + 'input '.repeat(45);
const answer = '  Exact answer 🧪\n' + 'output '.repeat(45);
const text = (value, extras = {}) => ({ type: 'text', text: value, ...extras });

let home;
let db;
let reader;
let serial;

function session(id, directory = cwd, parent = null) {
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(id, parent, directory, 'Same preview title');
}

function message(id, data, parts, sessionId = conversationId) {
  const order = ++serial;
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, sessionId, order, JSON.stringify(data));
  parts.forEach((part, index) => db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(
    `prt_${order}_${String(index).padStart(3, '0')}`, id, sessionId, JSON.stringify(part),
  ));
}

const sent = { role: 'user' };
const replied = (parentID, finish = 'stop') => ({ role: 'assistant', parentID, finish, time: { completed: 20 } });
const turns = () => correlateTurns(reader.conversation(request));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'suggestions-opencode-'));
  const folder = path.join(home, '.local/share/opencode');
  fs.mkdirSync(folder, { recursive: true });
  db = new Database(path.join(folder, 'opencode.db'));
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
  `);
  serial = 0;
  reader = createOpencodeReader({ home, fs, Database });
  session(conversationId);
});

afterEach(() => {
  db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('OpenCode conversation SQLite reader', () => {
  it('pairs exact long user and final text by parent id, excluding synthetic text and tool steps', () => {
    message('msg_1', sent, [text('> echo', { synthetic: true }), text(user)]);
    message('msg_2', replied('msg_1', 'tool-calls'), [text('progress'), { type: 'tool' }]);
    message('msg_3', sent, [text('Follow-up')]);
    message('msg_4', replied('msg_3'), [text('Follow-up answer')]);
    message('msg_5', replied('msg_1'), [{ type: 'reasoning', text: 'private' }, text(answer), text('redraw', { synthetic: true })]);
    session('ses_other');
    message('msg_6', sent, [text('Independent conversation')], 'ses_other');
    session('ses_child', cwd, conversationId);
    message('msg_7', sent, [text('Child agent injected request')], 'ses_child');

    expect(turns()).toMatchObject({
      conversationId, cwd, fromStart: true, continuous: true,
      turns: [
        { turnId: 'msg_1', user, assistant: answer, status: 'completed' },
        { turnId: 'msg_3', user: 'Follow-up', assistant: 'Follow-up answer', status: 'completed' },
      ],
    });
    expect(correlateTurns(reader.conversation({ conversationId: 'ses_other', cwd })).turns)
      .toEqual([expect.objectContaining({ user: 'Independent conversation' })]);
    expect(reader.conversation({ conversationId: 'ses_child', cwd })).toBeNull();
  });

  it('keeps interrupted turns ineligible and treats a message missing completion time as running', () => {
    message('msg_1', sent, [text('Interrupted')]);
    message('msg_2', { ...replied('msg_1'), error: { name: 'MessageAbortedError' } }, [text('partial')]);
    message('msg_3', sent, [text('Ongoing')]);
    message('msg_4', { ...replied('msg_3'), time: {} }, [text('still streaming')]);
    expect(turns().turns).toMatchObject([
      { turnId: 'msg_1', assistant: null, status: 'aborted' },
      { turnId: 'msg_3', assistant: null, status: 'running' },
    ]);
  });

  it('requires actual history and an exact session id and directory', () => {
    expect(reader.conversation(request)).toBeNull();
    message('msg_1', sent, [text('Exact request')]);
    expect(reader.conversation({ ...request, cwd: '/different/worktree' })).toBeNull();
    expect(reader.conversation({ ...request, conversationId: 'ses_missing' })).toBeNull();
    expect(() => reader.conversation({ ...request, cwd: 'relative' })).toThrow(/invalid cwd/);
    expect(() => reader.conversation({ ...request, conversationId: '../ses_first' })).toThrow(/invalid conversationId/);
  });

  it('withholds an orphan assistant turn even when another turn has a verified pair', () => {
    message('msg_1', sent, [text('Real request')]);
    message('msg_2', replied('msg_1'), [text('Real reply')]);
    message('msg_3', replied('msg_missing'), [text('Orphan answer')]);
    expect(turns()).toMatchObject({ continuous: false, turns: [expect.objectContaining({ assistant: 'Real reply' })] });
  });

  it.each([
    ['parentID', { ...replied('msg_1'), parentID: 42 }, [text('result')], /:msg_2: invalid parentID/],
    ['finish', { ...replied('msg_1'), finish: 42 }, [text('result')], /:msg_2: invalid finish/],
    ['time.completed', { ...replied('msg_1'), time: { completed: 'bad' } }, [text('result')], /:msg_2: invalid time.completed/],
    ['part text', replied('msg_1'), [text({ secret: 'hidden' })], /:prt_2_000: invalid text/],
    ['synthetic', replied('msg_1'), [text('result', { synthetic: 1 })], /:prt_2_000: invalid synthetic/],
  ])('rejects malformed %s at the row boundary', (_field, data, parts, error) => {
    message('msg_1', sent, [text('request')]);
    message('msg_2', data, parts);
    expect(() => reader.conversation(request)).toThrow(error);
  });
});
