import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DRIVER_PAUSES, formatDriverQuestion } from '../../shared/driver-attention.mjs';
import {
  DRIVER_ACTIONS,
  DRIVER_ACTIVITIES,
  DRIVER_STATES,
  DRIVER_STOP_REASONS,
  DRIVER_TURN_STATUSES,
} from '../../shared/terminal-driver.mjs';
import { createAgentStore } from '../pipelines/agent-store.js';
import {
  createDriverStore,
  DriverAlreadyActiveError,
  DriverRecordError,
  ensureDriverSchema,
  hydrateDriver,
  hydrateTurn,
} from '../terminal-driver/driver-store.js';
import { createDriverSettingsStore, DriverSettingsError } from '../terminal-driver/settings-store.js';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const INCARNATION = '22222222-2222-4222-8222-222222222222';
const TABLES = ['terminal_driver_chats', 'terminal_driver_questions', 'terminal_driver_replies', 'terminal_driver_settings', 'terminal_driver_turns', 'terminal_drivers'];
const QUESTION = formatDriverQuestion({ message: 'Publish?', reason: 'Public release', recommendation: 'Wait' });
const INDEXES = ['terminal_driver_chats_pending', 'terminal_drivers_created', 'terminal_drivers_driving', 'terminal_drivers_session'];
const T0 = Date.parse('2026-12-24T10:00:00.000Z');

let db;
let clock;
const now = () => new Date(clock).toISOString();
beforeEach(() => {
  clock = T0;
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
});
afterEach(() => db.close());

const snapshot = (over = {}) => ({
  sessionId: 'demo-1', incarnationId: INCARNATION, paneId: '%3', agentCli: 'codex', objective: 'Find the cause',
  agentId: AGENT_ID, agentName: 'Reviewer', agentRevision: 2, effort: 'high', promptCap: 5, ...over,
});
const names = type => db.prepare("SELECT name FROM sqlite_master WHERE type=? AND name LIKE 'terminal_driver%' ORDER BY name").all(type).map(row => row.name);
const row = id => db.prepare('SELECT * FROM terminal_drivers WHERE id=?').get(id);
const questionRows = id => db.prepare('SELECT * FROM terminal_driver_questions WHERE driver_id=? ORDER BY seq').all(id);
const turnRows = id => db.prepare('SELECT * FROM terminal_driver_turns WHERE driver_id=? ORDER BY seq').all(id);
const store = () => createDriverStore(db, { now });
const begin = (s, over) => s.start(() => snapshot(over));
/** Writes what no store call would, as a damaged file or another program could. */
function corrupt(sql, ...params) {
  db.pragma('ignore_check_constraints = ON');
  db.pragma('foreign_keys = OFF');
  db.prepare(sql).run(...params);
  db.pragma('ignore_check_constraints = OFF');
  db.pragma('foreign_keys = ON');
}
/** A driver with `count` accepted prompts. */
function driven(s, count, over) {
  const driver = begin(s, over);
  for (let seq = 1; seq <= count; seq += 1) {
    clock += 1000;
    expect(s.reserve(driver.id, { lastSeq: seq - 1, prompt: `Question ${seq}`, reason: 'Evidence is missing' }).applied).toBe(true);
    expect(s.accept(driver.id, seq).applied).toBe(true);
  }
  return s.get(driver.id);
}

describe('2.1 schema', () => {
  it('pins the stored vocabularies', () => {
    expect(DRIVER_STATES).toEqual(['driving', 'stopped']);
    expect(DRIVER_ACTIVITIES).toEqual(['waiting_for_agent', 'deciding', 'sending', 'blocked']);
    expect(DRIVER_ACTIONS).toEqual(['prompt', 'ask_owner', 'done']);
    expect(DRIVER_TURN_STATUSES).toEqual(['pending', 'sent', 'unconfirmed', 'not_accepted', 'applied']);
    expect(DRIVER_STOP_REASONS).toEqual(['owner', 'needs_owner', 'end_state_reached', 'prompt_cap', 'no_progress', 'prompt_not_accepted', 'terminal_changing', 'session_ended', 'driver_failed']);
    for (const list of [DRIVER_STATES, DRIVER_ACTIVITIES, DRIVER_ACTIONS, DRIVER_TURN_STATUSES, DRIVER_STOP_REASONS]) expect(Object.isFrozen(list)).toBe(true);
  });

  it('creates the driver tables and their indexes in an empty database', () => {
    store();
    expect(names('table')).toEqual(TABLES);
    expect(names('index')).toEqual(INDEXES);
    expect(db.prepare('PRAGMA table_info(terminal_drivers)').all().map(column => [column.name, column.type, column.notnull])).toEqual([
      ['id', 'TEXT', 1], ['session_id', 'TEXT', 1], ['incarnation_id', 'TEXT', 1], ['pane_id', 'TEXT', 1], ['agent_cli', 'TEXT', 1],
      ['objective', 'TEXT', 1], ['agent_id', 'TEXT', 1], ['agent_name', 'TEXT', 1], ['agent_revision', 'INTEGER', 1], ['effort', 'TEXT', 0],
      ['prompt_cap', 'INTEGER', 1], ['discard_count', 'INTEGER', 1], ['state', 'TEXT', 1], ['stop_reason', 'TEXT', 0], ['message', 'TEXT', 0],
      ['created_at', 'TEXT', 1], ['stopped_at', 'TEXT', 0],
    ]);
    expect(db.prepare('PRAGMA table_info(terminal_driver_turns)').all().map(column => [column.name, column.type, column.notnull, column.pk])).toEqual([
      ['driver_id', 'TEXT', 1, 1], ['seq', 'INTEGER', 1, 2], ['action', 'TEXT', 1, 0], ['prompt', 'TEXT', 0, 0],
      ['reason', 'TEXT', 1, 0], ['status', 'TEXT', 1, 0], ['created_at', 'TEXT', 1, 0],
    ]);
    expect(db.prepare('PRAGMA table_info(terminal_driver_questions)').all().map(column => [column.name, column.type, column.notnull, column.pk])).toEqual([
      ['driver_id', 'TEXT', 1, 1], ['seq', 'INTEGER', 1, 2], ['message', 'TEXT', 1, 0], ['answered_at', 'TEXT', 0, 0],
    ]);
    expect(db.prepare('PRAGMA table_info(terminal_driver_replies)').all().map(column => [column.name, column.type, column.notnull, column.pk])).toEqual([
      ['driver_id', 'TEXT', 1, 1], ['seq', 'INTEGER', 1, 2], ['answer', 'TEXT', 1, 0],
    ]);
  });

  it('adds them to a workspace that already holds other data, and leaves that data alone', () => {
    db.exec("CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO configs VALUES ('defaultPath', '\"/srv/app\"')");
    store();
    expect(names('table')).toEqual(TABLES);
    expect(db.prepare('SELECT * FROM configs').all()).toEqual([{ key: 'defaultPath', value: '"/srv/app"' }]);
  });

  it('keeps its rows when it is initialised again, from a file too', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-store-'));
    const file = path.join(folder, 'deck.db');
    const open = () => { const handle = new Database(file); handle.pragma('foreign_keys = ON'); return handle; };
    let handle = open();
    try {
      const s = createDriverStore(handle, { now });
      const { id } = begin(s);
      s.ask(id, { lastSeq: 0, message: QUESTION, reason: 'Public release' });
      const { driver } = s.reply(id, 1, 'Wait until Friday.');
      createDriverSettingsStore(handle, { agentStore: { get: () => null } });
      handle.close();
      handle = open();
      const reopened = createDriverStore(handle, { now });
      expect(reopened.get(id)).toEqual(driver);
      expect(reopened.replyFor(id, 1)).toBe('Wait until Friday.');
    } finally {
      handle.close();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each([
    ['a missing column', 'CREATE TABLE terminal_drivers (id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL)'],
    ['one table without the others', 'CREATE TABLE terminal_driver_settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)'],
  ])('refuses %s, and creates nothing', (_name, sql) => {
    db.exec(sql);
    const before = db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all();
    expect(() => store()).toThrow(/terminal driver schema: .* does not match/);
    expect(db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()).toEqual(before);
  });

  it.each([...TABLES.filter(name => !['terminal_driver_chats', 'terminal_driver_replies'].includes(name)).map(name => ['table', name]), ...INDEXES.map(name => ['index', name])])('refuses a schema whose %s %s is gone', (type, name) => {
    store();
    db.pragma('foreign_keys = OFF');
    db.exec(`DROP ${type} ${name}`);
    db.pragma('foreign_keys = ON');
    expect(() => store()).toThrow(new RegExp(`terminal driver schema: ${name} does not match`));
  });

  it.each(['terminal_driver_chats', 'terminal_driver_questions', 'terminal_driver_replies'])('refuses a malformed %s', name => {
    store();
    db.exec(`DROP TABLE ${name}; CREATE TABLE ${name} (driver_id TEXT NOT NULL, seq INTEGER NOT NULL, message TEXT)`);
    expect(() => store()).toThrow(new RegExp(`${name} does not match`));
  });

  it('adds replies without changing an existing open question', () => {
    const s = store();
    const { id } = begin(s);
    s.ask(id, { lastSeq: 0, message: QUESTION, reason: 'Public release' });
    const before = s.history(id);
    db.exec('DROP TABLE terminal_driver_replies');
    const upgraded = store();
    expect(upgraded.history(id)).toEqual(before);
    expect(upgraded.replyFor(id, 1)).toBeNull();
    expect(upgraded.reply(id, 1, 'Wait').applied).toBe(true);
  });

  it('SQLite refuses a question without its turn, a second one and one without words, and removes it with its driver', () => {
    const s = store();
    const { id } = begin(s);
    const insert = (seq, message) => db.prepare('INSERT INTO terminal_driver_questions VALUES (?,?,?,NULL)').run(id, seq, message);
    expect(() => insert(1, 'Approve?')).toThrow(/FOREIGN KEY constraint/);
    s.ask(id, { lastSeq: 0, message: 'Approve?', reason: 'why' });
    expect(questionRows(id)).toEqual([{ driver_id: id, seq: 1, message: 'Approve?', answered_at: null }]);
    expect(() => insert(1, 'Again?')).toThrow(/UNIQUE constraint/);
    expect(() => db.prepare('UPDATE terminal_driver_questions SET message=NULL').run()).toThrow(/NOT NULL constraint/);
    db.prepare('DELETE FROM terminal_drivers WHERE id=?').run(id);
    expect(questionRows(id)).toEqual([]);
  });

  it('refuses a driving index that is not limited to active drivers', () => {
    store();
    db.exec('DROP INDEX terminal_drivers_driving; CREATE UNIQUE INDEX terminal_drivers_driving ON terminal_drivers (session_id)');
    expect(() => store()).toThrow(/terminal_drivers_driving does not match/);
  });

  it('refuses a table without its checks', () => {
    store();
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='terminal_drivers'").get().sql;
    db.pragma('foreign_keys = OFF');
    db.exec('DROP TABLE terminal_drivers');
    const loosened = sql.replace('prompt_cap BETWEEN 1 AND 50', 'prompt_cap BETWEEN 1 AND 500');
    expect(loosened).not.toBe(sql);
    db.exec(loosened);
    db.pragma('foreign_keys = ON');
    expect(() => store()).toThrow(/terminal_drivers does not match/);
  });

  it('refuses a connection that does not enforce foreign keys', () => {
    db.pragma('foreign_keys = OFF');
    expect(() => ensureDriverSchema(db)).toThrow(/foreign keys/);
    expect(names('table')).toEqual([]);
  });

  it.each([null, {}])('requires a database handle (%s)', handle => {
    expect(() => createDriverStore(handle)).toThrow(/database handle/);
    expect(() => ensureDriverSchema(handle)).toThrow(/database handle/);
  });

  it.each([
    ['state', 'paused'], ['prompt_cap', 0], ['prompt_cap', 51], ['prompt_cap', 'many'], ['discard_count', -1], ['discard_count', 3], ['discard_count', 4],
    ['stop_reason', 'owner'], ['message', 'text'], ['stopped_at', '2026-12-24T10:00:00.000Z'], ['state', 'stopped'],
  ])('SQLite itself refuses %s = %s on an active driver', (column, value) => {
    const created = begin(store());
    expect(() => db.prepare(`UPDATE terminal_drivers SET ${column}=? WHERE id=?`).run(value, created.id)).toThrow(/CHECK constraint/);
  });

  it.each(['id', 'session_id', 'incarnation_id', 'pane_id', 'agent_cli', 'objective', 'agent_id', 'agent_name', 'agent_revision', 'prompt_cap', 'discard_count', 'state', 'created_at'])('SQLite refuses a null %s', column => {
    const created = begin(store());
    expect(() => db.prepare(`UPDATE terminal_drivers SET ${column}=NULL WHERE id=?`).run(created.id)).toThrow(/NOT NULL constraint/);
  });

  it('SQLite refuses an unknown stop reason, and a message that does not belong to the reason', () => {
    const s = store();
    const created = begin(s);
    s.stop(created.id, { reason: 'owner', message: null });
    const set = (column, value) => () => db.prepare(`UPDATE terminal_drivers SET ${column}=? WHERE id=?`).run(value, created.id);
    expect(set('stop_reason', 'tired')).toThrow(/CHECK constraint/);
    expect(set('stop_reason', 'driver_failed')).toThrow(/CHECK constraint/);
    expect(set('message', 'text')).toThrow(/CHECK constraint/);
  });

  it.each([
    ['prompt', 'Next', 'applied'], ['prompt', null, 'pending'], ['done', null, 'sent'], ['done', 'Next', 'applied'], ['ask_owner', null, 'pending'], ['type', 'Next', 'sent'], ['prompt', 'Next', 'lost'],
  ])('SQLite refuses a turn %s / %s / %s', (action, prompt, status) => {
    const created = begin(store());
    expect(() => db.prepare('INSERT INTO terminal_driver_turns VALUES (?,1,?,?,?,?,?)').run(created.id, action, prompt, 'why', status, now())).toThrow(/CHECK constraint/);
  });

  it('SQLite refuses a turn numbered 0, a repeated number and a turn without its driver, and removes turns with their driver', () => {
    const created = begin(store());
    const insert = (id, seq) => db.prepare("INSERT INTO terminal_driver_turns VALUES (?,?,'prompt','Next','why','sent',?)").run(id, seq, now());
    expect(() => insert(created.id, 0)).toThrow(/CHECK constraint/);
    insert(created.id, 1);
    expect(() => insert(created.id, 1)).toThrow(/UNIQUE constraint/);
    expect(() => insert(randomUUID(), 1)).toThrow(/FOREIGN KEY constraint/);
    db.prepare('DELETE FROM terminal_drivers WHERE id=?').run(created.id);
    expect(turnRows(created.id)).toEqual([]);
  });

  it('SQLite allows one active driver per terminal and any number of stopped ones', () => {
    const s = store();
    const first = begin(s);
    expect(() => begin(s)).toThrow(DriverAlreadyActiveError);
    expect(db.prepare('SELECT count(*) AS n FROM terminal_drivers').get().n).toBe(1);
    s.stop(first.id, { reason: 'owner', message: null });
    const second = begin(s);
    s.stop(second.id, { reason: 'owner', message: null });
    expect(begin(s).id).not.toBe(second.id);
    expect(begin(s, { sessionId: 'demo-2' }).state).toBe('driving');
  });

  it('SQLite holds the settings to one row', () => {
    store();
    expect(() => db.prepare("INSERT INTO terminal_driver_settings VALUES (2, '{}')").run()).toThrow(/CHECK constraint/);
    expect(() => db.prepare('INSERT INTO terminal_driver_settings VALUES (1, NULL)').run()).toThrow(/NOT NULL constraint/);
  });

  it('is what the proposed schema document describes', () => {
    store();
    const document = fs.readFileSync(new URL('../../docs/schemas/schema.dbml', import.meta.url), 'utf8');
    for (const table of TABLES) {
      const block = document.slice(document.indexOf(`Table ${table} {`));
      expect(block.length, table).toBeGreaterThan(1);
      const body = block.slice(0, block.indexOf('\n}\n'));
      const documented = [...body.matchAll(/^ {2}([a-z_]+) (text|integer)( \[.*\])?$/gm)].map(match => match[1]);
      expect(documented, table).toEqual(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
    }
    for (const index of INDEXES) expect(document).toContain(index);
  });
});

describe('owner replies', () => {
  const ask = (s, message = QUESTION) => {
    const { id } = begin(s);
    s.ask(id, { lastSeq: 0, message, reason: 'Public release' });
    return id;
  };

  it('accepts only the exact open question once, without changing history or using a prompt', () => {
    const s = store();
    const id = ask(s);
    const { turns } = s.history(id);
    const answer = 'Wait.\nCheck the tests first.';
    clock += 1000;
    expect(s.reply(id, 2, answer).applied).toBe(false);
    expect(s.reply(id, 1, answer)).toMatchObject({ applied: true, driver: { lastSeq: 1, promptsSent: 0, question: null } });
    expect(s.reply(id, 1, 'Publish').applied).toBe(false);
    expect(s.resume(id, 1).applied).toBe(false);
    expect(s.replyFor(id, 1)).toBe(answer);
    expect(s.replyFor(id, 2)).toBeNull();
    expect(questionRows(id)[0].answered_at).toBe(now());
    expect(s.history(id).turns).toEqual(turns);
    expect(() => db.prepare('INSERT INTO terminal_driver_replies VALUES (?,?,?)').run(id, 1, answer)).toThrow(/UNIQUE constraint/);
    expect(() => db.prepare('INSERT INTO terminal_driver_replies VALUES (?,?,?)').run(id, 2, answer)).toThrow(/FOREIGN KEY constraint/);
  });

  it.each([DRIVER_PAUSES.unconfirmed, DRIVER_PAUSES.notAccepted, DRIVER_PAUSES.changing, 'Legacy question?'])('refuses a reply to %s', message => {
    const s = store();
    const id = ask(s, message);
    expect(s.reply(id, 1, 'Wait').applied).toBe(false);
    expect(s.replyFor(id, 1)).toBeNull();
    expect(s.get(id).question).toEqual({ seq: 1, message });
  });

  it.each(['stop', 'resume'])('rejects a reply after %s', action => {
    const s = store();
    const id = ask(s);
    if (action === 'stop') s.stop(id, { reason: 'owner', message: null });
    else s.resume(id, 1);
    expect(s.reply(id, 1, 'Wait').applied).toBe(false);
    expect(s.replyFor(id, 1)).toBeNull();
  });

  it('guards identity on read and write and rejects noncanonical or sensitive replies', () => {
    const s = store();
    const id = ask(s);
    for (const method of [s.reply, s.replyFor]) {
      expect(() => method('bad', 1, 'Wait')).toThrow(/id/);
      expect(() => method(id, 0, 'Wait')).toThrow(/seq/);
    }
    for (const answer of [null, '', ' Wait', 'Wait\r\nplease', 'a'.repeat(1001), 'secret: abcdefgh']) {
      expect(() => s.reply(id, 1, answer)).toThrow(expect.objectContaining({ entity: 'terminal_driver_replies', field: 'answer' }));
    }
    expect(s.get(id).question.seq).toBe(1);
    expect(s.reply(id, 1, 'a'.repeat(1000)).applied).toBe(true);
  });

  it('rolls back both the answer and the timestamp when a write cannot be read back exactly', () => {
    const s = store();
    const id = ask(s);
    db.exec("CREATE TRIGGER changed AFTER INSERT ON terminal_driver_replies BEGIN UPDATE terminal_driver_replies SET answer='Changed'; END");
    expect(() => s.reply(id, 1, 'Wait')).toThrow(DriverRecordError);
    expect(questionRows(id)[0].answered_at).toBeNull();
    expect(s.replyFor(id, 1)).toBeNull();
  });

  it.each([
    "UPDATE terminal_driver_replies SET answer=' secret'",
    "UPDATE terminal_driver_replies SET answer='secret: abcdefgh'",
    "UPDATE terminal_driver_questions SET message='Legacy'",
    'UPDATE terminal_driver_questions SET answered_at=NULL',
    "UPDATE terminal_driver_questions SET answered_at='bad'",
    'UPDATE terminal_driver_questions SET seq=2',
  ])('rejects corrupt stored replies after %s', sql => {
    const s = store();
    const id = ask(s);
    s.reply(id, 1, 'Wait');
    corrupt(sql);
    expect(() => s.replyFor(id, 1)).toThrow(DriverRecordError);
  });
});

describe('2.2 guarded reads', () => {
  const record = (over = {}) => ({
    id: '33333333-3333-4333-8333-333333333333', session_id: 'demo-1', incarnation_id: INCARNATION, pane_id: '%3', agent_cli: 'codex',
    objective: 'Find the cause', agent_id: AGENT_ID, agent_name: 'Reviewer', agent_revision: 2, effort: 'high', prompt_cap: 5, discard_count: 0,
    state: 'driving', stop_reason: null, message: null, created_at: '2026-12-24T10:00:00.000Z', stopped_at: null, ...over,
  });
  const turn = (over = {}) => ({ driver_id: record().id, seq: 1, action: 'prompt', prompt: 'Next', reason: 'why', status: 'sent', created_at: '2026-12-24T10:00:01.000Z', message: null, answered_at: null, ...over });

  it('maps a valid row, field by field', () => {
    expect(hydrateDriver(record())).toEqual({
      id: record().id, sessionId: 'demo-1', incarnationId: INCARNATION, paneId: '%3', agentCli: 'codex', objective: 'Find the cause',
      agentId: AGENT_ID, agentName: 'Reviewer', agentRevision: 2, effort: 'high', promptCap: 5, discardCount: 0, state: 'driving',
      stopReason: null, message: null, createdAt: '2026-12-24T10:00:00.000Z', stoppedAt: null,
    });
    expect(hydrateTurn(turn())).toEqual({ driverId: record().id, seq: 1, action: 'prompt', prompt: 'Next', message: null, reason: 'why', status: 'sent', createdAt: '2026-12-24T10:00:01.000Z' });
    const question = { action: 'ask_owner', prompt: null, status: 'applied', message: 'Approve?' };
    for (const answered_at of [null, '2026-12-24T10:00:01.000Z']) expect(hydrateTurn(turn({ ...question, answered_at }))).toMatchObject({ action: 'ask_owner', prompt: null, message: 'Approve?', status: 'applied' });
    // From before drivers stayed on: the question is the message of the driver it stopped.
    expect(hydrateTurn(turn({ ...question, message: null })).message).toBeNull();
    expect(hydrateDriver(record({ effort: null })).effort).toBeNull();
  });

  it.each([
    ['id', [null, 'x', 5]], ['session_id', [null, '', ' demo-1', 'a\nb', 'a'.repeat(257), 7]], ['incarnation_id', [null, 'x', `${INCARNATION}\n`]],
    ['pane_id', [null, '3', '%', '%3x', '%3\n', 3]], ['agent_cli', [null, '', 'vim', 4]],
    ['objective', [null, '', ' padded', 'a\r\nb', 'a'.repeat(2001), 'bell\u0007', '\ud800']], ['agent_id', [null, 'x', 1]],
    ['agent_name', [null, '', 'a'.repeat(65), 'two\nlines']], ['agent_revision', [null, 0, 1.5, '2', -1]], ['effort', ['', 'huge', 3]],
    ['prompt_cap', [null, 0, 51, 1.5, '5']], ['discard_count', [null, -1, 4, 1.5, '0']], ['state', [null, 'paused', 1]],
    ['stop_reason', ['owner', 'tired', 1]], ['message', ['text', 1]],
    ['created_at', [null, '2026-12-24', '2026-02-30T10:00:00.000Z', '2026-12-24T10:00:00Z', 1]], ['stopped_at', ['2026-12-24T10:00:00.000Z', 1]],
  ])('refuses a driver row with a bad %s, naming the field and not the value', (column, values) => {
    for (const value of values) {
      let error;
      try { hydrateDriver(record({ [column]: value })); } catch (caught) { error = caught; }
      expect(error, `${column} = ${JSON.stringify(value)}`).toBeInstanceOf(DriverRecordError);
      expect(error.field).toBe(column);
      expect(error.entity).toBe('terminal_drivers');
      expect(error.driverId).toBe(column === 'id' ? null : record().id);
      if (typeof value === 'string' && value.length > 3 && column !== 'agent_cli') expect(error.message).not.toContain(value);
    }
    const missing = record();
    delete missing[column];
    expect(() => hydrateDriver(missing)).toThrow(DriverRecordError);
  });

  it.each([
    ['an active driver with three discards', { discard_count: 3 }, 'discard_count'],
    ['a stop without a reason', { state: 'stopped', stopped_at: '2026-12-24T10:01:00.000Z' }, 'stop_reason'],
    ['a stop without a time', { state: 'stopped', stop_reason: 'owner' }, 'stopped_at'],
    ['a stop before its start', { state: 'stopped', stop_reason: 'owner', stopped_at: '2026-12-24T09:59:59.999Z' }, 'stopped_at'],
    ['an owner stop with a message', { state: 'stopped', stop_reason: 'owner', message: 'text', stopped_at: '2026-12-24T10:01:00.000Z' }, 'message'],
    ['a failure without a message', { state: 'stopped', stop_reason: 'driver_failed', stopped_at: '2026-12-24T10:01:00.000Z' }, 'message'],
    ['a message that is too long', { state: 'stopped', stop_reason: 'driver_failed', message: 'a'.repeat(4001), stopped_at: '2026-12-24T10:01:00.000Z' }, 'message'],
    ['a changing terminal with two discards', { state: 'stopped', stop_reason: 'terminal_changing', message: 'text', discard_count: 2, stopped_at: '2026-12-24T10:01:00.000Z' }, 'discard_count'],
    ['three discards under another reason', { state: 'stopped', stop_reason: 'driver_failed', message: 'text', discard_count: 3, stopped_at: '2026-12-24T10:01:00.000Z' }, 'discard_count'],
  ])('refuses %s', (_name, over, field) => {
    expect(() => hydrateDriver(record(over))).toThrow(expect.objectContaining({ field }));
  });

  it.each([
    ['driver_id', [null, 'x', 1]], ['seq', [null, 0, 1.5, '1']], ['action', [null, 'type', 1]], ['prompt', [null, '', '/clear', ' x', 'a\nb', 'a'.repeat(2001), 1]],
    ['reason', [null, '', ' x', 'a'.repeat(1001), 1]], ['status', [null, 'lost', 'applied', 1]], ['created_at', [null, 'soon', 1]],
  ])('refuses a turn row with a bad %s', (column, values) => {
    for (const value of values) {
      expect(() => hydrateTurn(turn({ [column]: value })), `${column} = ${JSON.stringify(value)}`).toThrow(expect.objectContaining({ name: 'DriverRecordError', entity: 'terminal_driver_turns', field: column }));
    }
    const missing = turn();
    delete missing[column];
    expect(() => hydrateTurn(missing)).toThrow(DriverRecordError);
  });

  it.each([[{ action: 'done', prompt: 'Next', status: 'applied' }, 'prompt'], [{ action: 'done', prompt: null, status: 'sent' }, 'status'], [{ action: 'ask_owner', prompt: null, status: 'pending' }, 'status']])('refuses the closing turn %o', (over, field) => {
    expect(() => hydrateTurn(turn(over))).toThrow(expect.objectContaining({ field }));
  });

  it('refuses every column of a stored row that was damaged in the file', () => {
    const s = store();
    const { id } = driven(s, 1);
    const original = row(id);
    const damage = { incarnation_id: 'x', pane_id: 'x', agent_cli: 'x', objective: ' ', agent_id: 'x', agent_name: '', agent_revision: 0, effort: 'x', prompt_cap: 99, discard_count: 9, state: 'x', stop_reason: 'x', message: 'x', created_at: 'x', stopped_at: 'x', session_id: '' };
    for (const [column, value] of Object.entries(damage)) {
      corrupt(`UPDATE terminal_drivers SET ${column}=? WHERE id=?`, value, id);
      expect(() => s.get(id), column).toThrow(expect.objectContaining({ field: column, driverId: id }));
      corrupt(`UPDATE terminal_drivers SET ${column}=? WHERE id=?`, original[column], id);
    }
    expect(s.get(id).promptsSent).toBe(1);
  });

  // Each row is valid alone; together they contradict each other.
  const crossRow = [
    ['a gap in the sequence', 3, id => corrupt('DELETE FROM terminal_driver_turns WHERE driver_id=? AND seq=2', id), 'seq'],
    ['a sequence that starts at 2', 2, id => corrupt('DELETE FROM terminal_driver_turns WHERE driver_id=? AND seq=1', id), 'seq'],
    ['more prompts than the cap', 3, id => corrupt('UPDATE terminal_drivers SET prompt_cap=2 WHERE id=?', id), 'action'],
    ['a pending turn before the last', 2, id => corrupt("UPDATE terminal_driver_turns SET status='pending' WHERE driver_id=? AND seq=1", id), 'status'],
    ['an unconfirmed turn on an active driver', 2, id => corrupt("UPDATE terminal_driver_turns SET status='unconfirmed' WHERE driver_id=? AND seq=2", id), 'status'],
    ['a refused turn on an active driver', 2, id => corrupt("UPDATE terminal_driver_turns SET status='not_accepted' WHERE driver_id=? AND seq=2", id), 'status'],
    ['a closing turn on an active driver', 2, id => corrupt("UPDATE terminal_driver_turns SET action='done', prompt=NULL, status='applied' WHERE driver_id=? AND seq=2", id), 'action'],
    ['a turn older than its driver', 1, id => corrupt("UPDATE terminal_driver_turns SET created_at='2026-12-24T09:00:00.000Z' WHERE driver_id=?", id), 'created_at'],
  ];
  it.each(crossRow)('refuses %s wherever the driver is read', (_name, count, damage, field) => {
    const s = store();
    const { id } = driven(s, count);
    damage(id);
    const query = { page: 0, size: 20, field: 'createdAt', direction: 'desc', filters: {} };
    const live = new Map([['demo-1', null]]);
    const failure = expect.objectContaining({ name: 'DriverRecordError', field, driverId: id });
    expect(() => s.get(id)).toThrow(failure);
    expect(() => s.history(id)).toThrow(failure);
    expect(() => s.page(query, live)).toThrow(failure);
    expect(() => s.turns(id, { page: 0, size: 20, direction: 'asc', filters: {} })).toThrow(failure);
  });

  it('refuses turns whose times go backwards', () => {
    const s = store();
    const { id } = driven(s, 3);
    corrupt("UPDATE terminal_driver_turns SET created_at='2026-12-24T10:00:00.500Z' WHERE driver_id=? AND seq=2", id);
    expect(() => s.history(id)).toThrow(expect.objectContaining({ field: 'created_at' }));
  });

  it('refuses a stop that contradicts its turns', () => {
    const s = store();
    const stopped = (reason, message, count = 1) => {
      const driver = driven(s, count, { sessionId: `demo-${randomUUID()}` });
      s.stop(driver.id, { reason: 'driver_failed', message: 'text' });
      corrupt('UPDATE terminal_drivers SET stop_reason=?, message=? WHERE id=?', reason, message, driver.id);
      return driver.id;
    };
    for (const reason of ['needs_owner', 'end_state_reached', 'prompt_not_accepted', 'prompt_cap']) {
      const id = stopped(reason, 'text');
      expect(() => s.get(id), reason).toThrow(expect.objectContaining({ field: 'stop_reason' }));
    }
    const none = stopped('no_progress', 'text', 0);
    expect(() => s.get(none)).toThrow(expect.objectContaining({ field: 'stop_reason' }));
    const pending = stopped('driver_failed', 'text');
    corrupt("UPDATE terminal_driver_turns SET status='pending' WHERE driver_id=?", pending);
    expect(() => s.get(pending)).toThrow(expect.objectContaining({ field: 'status' }));
    const refused = stopped('driver_failed', 'text');
    corrupt("UPDATE terminal_driver_turns SET status='not_accepted' WHERE driver_id=?", refused);
    expect(() => s.get(refused)).toThrow(expect.objectContaining({ field: 'stop_reason' }));
    const repeated = stopped('no_progress', 'text');
    corrupt("UPDATE terminal_driver_turns SET status='unconfirmed' WHERE driver_id=?", repeated);
    expect(() => s.get(repeated)).toThrow(expect.objectContaining({ field: 'stop_reason' }));
    const late = stopped('driver_failed', 'text');
    corrupt("UPDATE terminal_driver_turns SET created_at='2027-01-01T00:00:00.000Z' WHERE driver_id=?", late);
    expect(() => s.get(late)).toThrow(expect.objectContaining({ field: 'created_at' }));
  });

  it('reports an unknown driver as absent and refuses an ID that is not one', () => {
    const s = store();
    expect(s.get(randomUUID())).toBeNull();
    expect(s.history(randomUUID())).toBeNull();
    expect(s.turns(randomUUID(), { page: 0, size: 20, direction: 'asc', filters: {} })).toBeNull();
    expect(() => s.get('x')).toThrow(/id/);
  });
});

describe('2.2 atomic commits', () => {
  it.each(['message', 'reason', 'input'])('rejects an invalid recovery %s even before any driver is active', field => {
    const s = store();
    expect(() => s.recoverPending({ message: DRIVER_PAUSES.unconfirmed, reason: 'Interrupted', input: 'unconfirmed', [field]: null })).toThrow(field);
  });

  it('starts one driver from the snapshot prepared inside the transaction', () => {
    const s = store();
    const created = s.start(({ isDriven }) => {
      expect(db.inTransaction).toBe(true);
      expect(isDriven('demo-1')).toBe(false);
      return snapshot();
    });
    expect(created).toEqual({ ...hydrateDriver(row(created.id)), promptsSent: 0, lastSeq: 0, pending: false, question: null });
    expect(created).toMatchObject({ state: 'driving', discardCount: 0, createdAt: now(), stoppedAt: null, sessionId: 'demo-1' });
    expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    s.start(({ isDriven }) => { expect(isDriven('demo-1')).toBe(true); return snapshot({ sessionId: 'demo-2' }); });
  });

  it('writes nothing when preparing refuses, and nothing for a snapshot with a bad field', () => {
    const s = store();
    expect(() => s.start(() => { throw new Error('refused'); })).toThrow('refused');
    const bad = { sessionId: '', incarnationId: 'x', paneId: '3', agentCli: 'vim', objective: ' ', agentId: 'x', agentName: '', agentRevision: 0, effort: 'x', promptCap: 0 };
    for (const [field, value] of Object.entries(bad)) expect(() => begin(s, { [field]: value }), field).toThrow(DriverRecordError);
    expect(() => begin(s, { objective: 'password=hunter2hunter2' })).toThrow(expect.objectContaining({ field: 'objective' }));
    expect(() => begin(s, { agentName: 'secret=abcdefgh' })).toThrow(expect.objectContaining({ field: 'agent_name' }));
    expect(() => begin(s, { surplus: 1 })).toThrow(/exactly/);
    expect(db.prepare('SELECT count(*) AS n FROM terminal_drivers').get().n).toBe(0);
  });

  it('reserves a pending prompt, clears the discards and refuses a second one', () => {
    const s = store();
    const { id } = begin(s);
    expect(s.discard(id, { lastSeq: 0 })).toMatchObject({ applied: true, driver: { discardCount: 1, state: 'driving' } });
    const reserved = s.reserve(id, { lastSeq: 0, prompt: 'Next', reason: 'why' });
    expect(reserved).toMatchObject({ applied: true, driver: { discardCount: 0, promptsSent: 1, lastSeq: 1, pending: true } });
    expect(turnRows(id)).toEqual([{ driver_id: id, seq: 1, action: 'prompt', prompt: 'Next', reason: 'why', status: 'pending', created_at: now() }]);
    expect(s.reserve(id, { lastSeq: 1, prompt: 'Again', reason: 'why' }).applied).toBe(false);
    expect(s.discard(id, { lastSeq: 1 }).applied).toBe(false);
    expect(turnRows(id)).toHaveLength(1);
  });

  it('refuses a reservation from an old sequence, at the cap and after a stop', () => {
    const s = store();
    const { id } = driven(s, 2, { promptCap: 2 });
    expect(s.reserve(id, { lastSeq: 1, prompt: 'Next', reason: 'why' }).applied).toBe(false);
    expect(s.reserve(id, { lastSeq: 2, prompt: 'Next', reason: 'why' }).applied).toBe(false);
    s.stop(id, { reason: 'owner', message: null });
    expect(s.reserve(id, { lastSeq: 2, prompt: 'Next', reason: 'why' })).toMatchObject({ applied: false, driver: { state: 'stopped' } });
    expect(turnRows(id)).toHaveLength(2);
  });

  it('refuses unsafe text before it writes', () => {
    const s = store();
    const { id } = begin(s);
    for (const [field, input] of [['prompt', { prompt: '/clear', reason: 'why' }], ['prompt', { prompt: 'password=hunter2hunter2', reason: 'why' }], ['reason', { prompt: 'Next', reason: '' }], ['reason', { prompt: 'Next', reason: 'secret: abcdefgh' }]]) {
      expect(() => s.reserve(id, { lastSeq: 0, ...input })).toThrow(expect.objectContaining({ field }));
    }
    expect(() => s.stop(id, { reason: 'driver_failed', message: 'password=hunter2hunter2' })).toThrow(expect.objectContaining({ field: 'message' }));
    expect(() => s.reserve(id, { lastSeq: -1, prompt: 'Next', reason: 'why' })).toThrow(/lastSeq/);
    expect(turnRows(id)).toEqual([]);
    expect(s.get(id).state).toBe('driving');
  });

  it('accepts only the pending row it was asked about, once', () => {
    const s = store();
    const { id } = begin(s);
    expect(s.accept(id, 1).applied).toBe(false);
    s.reserve(id, { lastSeq: 0, prompt: 'Next', reason: 'why' });
    expect(s.accept(id, 2).applied).toBe(false);
    expect(s.accept(id, 1)).toMatchObject({ applied: true, driver: { pending: false } });
    expect(s.accept(id, 1).applied).toBe(false);
    expect(turnRows(id)[0].status).toBe('sent');
  });

  it('counts no third discard in a row: the owner is asked, and that clears the count', () => {
    const s = store();
    const { id } = begin(s);
    expect(s.discard(id, { lastSeq: 0 }).driver.discardCount).toBe(1);
    expect(s.discard(id, { lastSeq: 1 }).applied).toBe(false);
    expect(s.discard(id, { lastSeq: 0 }).driver.discardCount).toBe(2);
    expect(s.discard(id, { lastSeq: 0 })).toMatchObject({ applied: false, driver: { state: 'driving', discardCount: 2 } });
    expect(s.ask(id, { lastSeq: 0, message: 'It keeps changing.', reason: 'why' })).toMatchObject({ applied: true, driver: { state: 'driving', discardCount: 0, question: { seq: 1, message: 'It keeps changing.' } } });
  });

  it.each([['needs_owner', 'ask_owner'], ['end_state_reached', 'done']])('closes for %s with its final turn', (reason, action) => {
    const s = store();
    const { id } = driven(s, 1);
    s.discard(id, { lastSeq: 1 });
    clock += 5;
    const closed = s.stop(id, { reason, message: 'What was found', closing: { lastSeq: 1, reason: 'It is evidenced' } });
    expect(closed).toMatchObject({ applied: true, driver: { state: 'stopped', stopReason: reason, message: 'What was found', promptsSent: 1, lastSeq: 2, discardCount: 0 } });
    expect(turnRows(id)[1]).toEqual({ driver_id: id, seq: 2, action, prompt: null, reason: 'It is evidenced', status: 'applied', created_at: now() });
    expect(s.history(id).turns.map(item => item.seq)).toEqual([1, 2]);
  });

  it('refuses a closing answer from an old sequence or over a pending prompt', () => {
    const s = store();
    const { id } = driven(s, 1);
    const close = lastSeq => s.stop(id, { reason: 'end_state_reached', message: 'text', closing: { lastSeq, reason: 'why' } });
    expect(close(0).applied).toBe(false);
    s.reserve(id, { lastSeq: 1, prompt: 'Next', reason: 'why' });
    expect(close(2).applied).toBe(false);
    expect(s.get(id).state).toBe('driving');
  });

  it('requires the final turn for the two reasons that have one and refuses it for the rest', () => {
    const s = store();
    const { id } = begin(s);
    expect(() => s.stop(id, { reason: 'needs_owner', message: 'text' })).toThrow(/closing/);
    expect(() => s.stop(id, { reason: 'owner', message: null, closing: { lastSeq: 0, reason: 'why' } })).toThrow(/closing/);
    expect(() => s.stop(id, { reason: 'tired', message: 'text' })).toThrow(/stop_reason/);
    expect(s.get(id).state).toBe('driving');
  });

  it.each([['owner', null, 'unconfirmed'], ['session_ended', 'text', 'unconfirmed'], ['driver_failed', 'text', 'unconfirmed'], ['prompt_not_accepted', 'text', 'not_accepted']])('a stop for %s over a pending prompt leaves it %s → %s', (reason, message, status) => {
    const s = store();
    const { id } = driven(s, 1);
    s.reserve(id, { lastSeq: 1, prompt: 'Next', reason: 'why' });
    expect(s.stop(id, { reason, message })).toMatchObject({ applied: true, driver: { stopReason: reason, pending: false } });
    expect(turnRows(id).map(item => item.status)).toEqual(['sent', status]);
  });

  it('rolls back a stop its own turns contradict', () => {
    const s = store();
    const { id } = driven(s, 1);
    expect(() => s.stop(id, { reason: 'prompt_not_accepted', message: 'text' })).toThrow(expect.objectContaining({ field: 'stop_reason' }));
    expect(() => s.stop(id, { reason: 'prompt_cap', message: 'text' })).toThrow(expect.objectContaining({ field: 'stop_reason' }));
    s.reserve(id, { lastSeq: 1, prompt: 'Next', reason: 'why' });
    expect(() => s.stop(id, { reason: 'no_progress', message: 'text' })).toThrow(expect.objectContaining({ field: 'stop_reason' }));
    expect(s.get(id)).toMatchObject({ state: 'driving', pending: true });
  });

  it('the first stop wins and later ones read it back', () => {
    const s = store();
    const { id } = begin(s);
    const first = s.stop(id, { reason: 'driver_failed', message: 'text' });
    clock += 1000;
    expect(s.stop(id, { reason: 'owner', message: null })).toEqual({ applied: false, driver: first.driver });
    expect(s.accept(id, 1).applied).toBe(false);
  });

  it('answers an unknown driver with nothing', () => {
    const s = store();
    const id = randomUUID();
    const none = { applied: false, driver: null };
    expect(s.stop(id, { reason: 'owner', message: null })).toEqual(none);
    expect(s.reserve(id, { lastSeq: 0, prompt: 'Next', reason: 'why' })).toEqual(none);
    expect(s.accept(id, 1)).toEqual(none);
    expect(s.discard(id, { lastSeq: 0 })).toEqual(none);
  });

  it('keeps times in order when the clock is set back', () => {
    const s = store();
    const { id, createdAt } = begin(s);
    clock -= 60_000;
    s.reserve(id, { lastSeq: 0, prompt: 'Next', reason: 'why' });
    expect(turnRows(id)[0].created_at).toBe(createdAt);
    expect(s.stop(id, { reason: 'owner', message: null }).driver.stoppedAt).toBe(createdAt);
  });
});

describe('2.3 settings', () => {
  const presets = { claude: 'command claude --model opus', codex: 'command codex', custom: 'command claude --verbose', muse: 'command muse' };
  let agents;
  let settings;
  const agent = kind => agents.create({ name: `Agent ${kind}`, launchCommand: presets[kind], resetCommand: '/clear' });
  const put = value => db.prepare('INSERT INTO terminal_driver_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(value);
  const stored = () => db.prepare('SELECT value FROM terminal_driver_settings').all();
  beforeEach(() => {
    agents = createAgentStore(db);
    settings = createDriverSettingsStore(db, { agentStore: agents });
  });

  it('answers the defaults only while no row exists, and writes none by reading', () => {
    expect(settings.get()).toEqual({ agentId: '', effort: null, promptCap: 15 });
    expect(stored()).toEqual([]);
  });

  it.each(['', 'null', '[]', '5', '{', '{}', '{"agentId":"","effort":null}', '{"agentId":"","effort":null,"promptCap":15,"extra":1}'])('does not take corrupt JSON for the defaults: %s', value => {
    put(value);
    expect(() => settings.get()).toThrow(expect.objectContaining({ name: 'DriverRecordError', entity: 'terminal_driver_settings' }));
  });

  it.each([
    ['agentId', [null, 'x', 5, ' ']], ['effort', ['', 'huge', 1]], ['promptCap', [null, 0, 51, 1.5, '15']],
  ])('refuses a stored %s that is wrong', (field, values) => {
    for (const value of values) {
      put(JSON.stringify({ agentId: AGENT_ID, effort: 'high', promptCap: 15, [field]: value }));
      expect(() => settings.get(), JSON.stringify(value)).toThrow(expect.objectContaining({ field }));
    }
  });

  it('refuses a stored effort without an agent', () => {
    put(JSON.stringify({ agentId: '', effort: 'high', promptCap: 15 }));
    expect(() => settings.get()).toThrow(expect.objectContaining({ field: 'effort' }));
  });

  it('saves an eligible agent, its effort and the cap, and a cap without an agent', () => {
    const claude = agent('claude');
    const value = { agentId: claude.id, effort: 'max', promptCap: 50 };
    expect(settings.save(value)).toEqual(value);
    expect(settings.get()).toEqual(value);
    expect(settings.save(value)).toEqual(value);
    expect(settings.save({ agentId: '', effort: null, promptCap: 1 })).toEqual({ agentId: '', effort: null, promptCap: 1 });
    expect(settings.get().promptCap).toBe(1);
    expect(stored()).toHaveLength(1);
  });

  it('refuses an agent that cannot decide and an effort it does not take, and keeps what was saved', () => {
    const codex = agent('codex');
    const saved = settings.save({ agentId: codex.id, effort: 'xhigh', promptCap: 9 });
    const refused = value => {
      let error;
      try { settings.save(value); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(DriverSettingsError);
      return error.errors.map(item => item.field);
    };
    expect(refused({ ...saved, agentId: AGENT_ID })).toEqual(['agentId']);
    expect(refused({ ...saved, agentId: agent('custom').id })).toEqual(['agentId']);
    expect(refused({ ...saved, agentId: agent('muse').id })).toEqual(['agentId']);
    expect(refused({ ...saved, effort: 'max' })).toEqual(['effort']);
    expect(refused({ agentId: '', effort: 'high', promptCap: 9 })).toEqual(['effort']);
    expect(refused({ agentId: 'x', effort: 1, promptCap: 0, more: 1 })).toEqual(['agentId', 'effort', 'promptCap', 'more']);
    expect(refused({ agentId: AGENT_ID, effort: 1, promptCap: 0 })).toEqual(['effort', 'promptCap', 'agentId']);
    expect(refused({ ...saved, agentId: agents.create({ name: 'secret=abcdefgh', launchCommand: presets.codex, resetCommand: '/clear' }).id })).toEqual(['agentId']);
    expect(refused(null)).toEqual(['body']);
    expect(settings.get()).toEqual(saved);
  });

  it('keeps a reference to an agent that was deleted or changed, until someone corrects it', () => {
    const claude = agent('claude');
    const saved = settings.save({ agentId: claude.id, effort: 'max', promptCap: 15 });
    agents.update(claude.id, { name: claude.name, launchCommand: presets.codex, resetCommand: '/clear', revision: 1 });
    expect(settings.get()).toEqual(saved);
    agents.remove(claude.id);
    expect(settings.get()).toEqual(saved);
    expect(() => settings.save(saved)).toThrow(DriverSettingsError);
    expect(settings.save({ agentId: '', effort: null, promptCap: 15 }).agentId).toBe('');
  });

  it('the last of two competing writes stands whole, across connections', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-settings-'));
    const open = () => { const handle = new Database(path.join(folder, 'deck.db')); handle.pragma('foreign_keys = ON'); return handle; };
    const [one, two] = [open(), open()];
    try {
      const [a, b] = [one, two].map(handle => createDriverSettingsStore(handle, { agentStore: createAgentStore(handle) }));
      const { id } = createAgentStore(one).create({ name: 'Decider', launchCommand: presets.codex, resetCommand: '/clear' });
      a.save({ agentId: id, effort: 'low', promptCap: 3 });
      b.save({ agentId: '', effort: null, promptCap: 7 });
      expect(a.get()).toEqual({ agentId: '', effort: null, promptCap: 7 });
      expect(b.get()).toEqual(a.get());
    } finally {
      one.close();
      two.close();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('leaves the cap of an active driver as it was started', () => {
    const drivers = store();
    settings.save({ agentId: '', effort: null, promptCap: 5 });
    const { id } = begin(drivers, { promptCap: settings.get().promptCap });
    settings.save({ agentId: '', effort: null, promptCap: 40 });
    expect(drivers.get(id).promptCap).toBe(5);
    expect(settings.get().promptCap).toBe(40);
  });

  it('requires its database and an agent store', () => {
    expect(() => createDriverSettingsStore(null, { agentStore: agents })).toThrow(/database handle/);
    expect(() => createDriverSettingsStore(db, {})).toThrow(/agent store/);
  });
});
