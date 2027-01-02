import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { statSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { validateProjectConfig } from '../src/config.js';
import { openDatabase } from '../src/board/db.js';
import { insert, readRows } from '../src/board/rows.js';
import { temporaryFolder } from '../test-support/repo.js';
import { validRows } from '../test-support/rows.js';

let folder;
let db;
beforeEach(() => {
  folder = temporaryFolder();
  db = openDatabase(path.join(folder.root, 'crew', 'crew.db'));
});
afterEach(() => { db.close(); folder.remove(); });

const SECRET = 'zz-planted-value';
/** A stored `crew.json` with one field missing or wrong. */
const storedWith = change => JSON.stringify({ ...validateProjectConfig({ version: 1, checks: { piece: ['true'] } }), ...change });

// Every column of every table, with values that must be refused.
const BAD = {
  crew_runs: {
    id: [SECRET], run_worktree: [SECRET], git_dir: [SECRET], round: [0, SECRET], status: [SECRET], phase_source: [`/${SECRET}`, null],
    phase_heading: [null, ''], scope: [SECRET], profile: [SECRET, '[]', '{}', '{"limits":{}}'], project_config: [SECRET, '{}', '{"checks":{"piece":[],"final":["a"]},"sharedPaths":[]}', '{"checks":{"piece":["a"]},"sharedPaths":[]}', '{"checks":{"piece":["a"],"final":["a"]}}', storedWith({ ports: undefined }), storedWith({ setup: [''] }), storedWith({ services: { compose: 'c.yml' } })], last_applied_tree: [SECRET],
    integration_commit: [SECRET], reopened: [3, -1], worked_ms: [-1], created_at: [SECRET], updated_at: ['2026-01-02', null],
  },
  units: { run_id: [SECRET], round: [0], id: [SECRET], text: ['', 'x'.repeat(2001)], line: [0, SECRET], digest: [SECRET, 'b'.repeat(64)], done: [2] },
  members: {
    run_id: [SECRET], id: [SECRET], config: [SECRET, '{}', '{"name":"a","provider":"claude","model":"opus","effort":null,"count":9}'],
    status: [SECRET], worktree: [SECRET], conversation_id: [''], token_hash: [SECRET], recruited_by: [SECRET, null], recruit_reason: [null, ''],
    failed_turns: [-1], created_at: [SECRET], updated_at: [SECRET],
  },
  pieces: {
    run_id: [SECRET], id: [SECRET], round: [0], kind: [SECRET], title: ['', 'two\nlines', 'x'.repeat(121)], goal: ['', 'x'.repeat(4001)],
    covers: [SECRET, '[]', `["${SECRET}"]`], paths: [SECRET, '[]', '["../x"]'], depends_on: [SECRET, '["P1"]', '["P2","P2"]'],
    merge_after: [null, SECRET, 'null', '[1]', '["P01"]', '["P1"]', '["P0"]', '["P2","P2"]'], status: [SECRET, 'claimed'],
    claimed_by: [SECRET, 'm1'], turns_used: [-1], releases: [-1], summary: ['', null], merged_commit: [SECRET, null], created_by: [SECRET],
  },
  notes: {
    run_id: [SECRET], id: [SECRET], kind: [SECRET], body: ['', 'x'.repeat(2001)], paths: [SECRET, '["/etc"]', JSON.stringify(Array(11).fill('a'))],
    author: [SECRET], possibly_outdated_by: [SECRET], revision: [0], created_at: [SECRET], updated_at: [SECRET],
  },
  messages: { id: [-1], run_id: [SECRET], from_member: [SECRET], to_member: [SECRET], body: ['', 'x'.repeat(2001)], delivered_at: [SECRET], created_at: [SECRET], wakes: [2, null] },
  questions: {
    run_id: [SECRET], round: [0], id: [SECRET], asked_by: [SECRET], question: ['', 'x'.repeat(1001)],
    options: [SECRET, '[""]', JSON.stringify(Array(7).fill('a'))], recommended: ['', 'x'.repeat(1001)], answer: ['', null], created_at: [SECRET], answered_at: [SECRET, null],
  },
  turns: {
    run_id: [SECRET], round: [0], member_id: [SECRET], number: [0], started_at: [SECRET], ended_at: [SECRET, null], exit_code: [SECRET],
    outcome: [SECRET, null], input_tokens: [-1, SECRET], output_tokens: [-1], cost_usd: [-1, SECRET],
  },
  service_stacks: { run_id: [SECRET], member_id: [SECRET], compose_project: [SECRET], ports: [SECRET, '{"APP_PORT":70000}'], status: [SECRET] },
  events: { id: [-1], run_id: [SECRET], at: [SECRET], actor: [SECRET], kind: [''], subject: ['x'.repeat(65)], detail: ['x'.repeat(2001), null] },
  counters: { run_id: [SECRET], name: [''], next: [0] },
  provider_cooldowns: { provider: [SECRET, null], until: [SECRET, '2026-01-02'], source_run_id: [SECRET, null], updated_at: [SECRET] },
};

describe('the tables of crew.db', () => {
  const columns = table => db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'crew_settings'").all().map(row => row.name);

  it('are those of the specification, and the test names a bad value for every column', () => {
    // The settings store checks its own singleton and every field in settings.test.js.
    expect(columns('crew_settings')).toEqual(['id', 'settings', 'revision']);
    expect(tables().sort()).toEqual(['counters', 'crew_runs', 'events', 'members', 'messages', 'notes', 'pieces', 'provider_cooldowns', 'questions', 'service_stacks', 'turns', 'units']);
    expect(Object.keys(BAD).sort()).toEqual(tables().sort());
    for (const table of tables()) expect(Object.keys(BAD[table]).sort(), table).toEqual(columns(table).sort());
  });

  it('upgrades legacy pieces once, preserving development dependencies and existing claims', () => {
    const file = path.join(folder.root, 'crew', 'legacy.db');
    const legacy = new Database(file);
    const row = { ...validRows().pieces, status: 'claimed', claimed_by: 'm2', merged_commit: null, summary: null };
    legacy.exec('CREATE TABLE pieces (run_id TEXT, id TEXT, round INTEGER, kind TEXT, title TEXT, goal TEXT, covers TEXT, paths TEXT, depends_on TEXT, status TEXT, claimed_by TEXT, turns_used INTEGER, releases INTEGER, summary TEXT, merged_commit TEXT, created_by TEXT, PRIMARY KEY (run_id,id))');
    insert(legacy, 'pieces', row);
    legacy.close();
    for (let open = 0; open < 2; open++) {
      const upgraded = openDatabase(file);
      try {
        expect(readRows(upgraded, 'pieces')).toMatchObject([{ status: 'claimed', claimed_by: 'm2', depends_on: ['P0'], merge_after: [] }]);
      } finally {
        upgraded.close();
      }
    }
  });

  it('upgrades messages from before they could wake their reader: those wake nobody', () => {
    const file = path.join(folder.root, 'crew', 'legacy.db');
    const legacy = new Database(file);
    const { wakes, ...row } = validRows().messages;
    expect(wakes).toBe(1);
    legacy.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, from_member TEXT, to_member TEXT, body TEXT, delivered_at TEXT, created_at TEXT)');
    insert(legacy, 'messages', row);
    legacy.close();
    for (let open = 0; open < 2; open++) {
      const upgraded = openDatabase(file);
      try {
        expect(readRows(upgraded, 'messages')).toMatchObject([{ body: row.body, wakes: 0 }]);
      } finally {
        upgraded.close();
      }
    }
  });

  it('can be read back', () => {
    for (const [table, row] of Object.entries(validRows())) {
      insert(db, table, row);
      expect(readRows(db, table)).toHaveLength(1);
    }
  });

  const cases = Object.entries(BAD).flatMap(([table, fields]) => Object.entries(fields)
    .flatMap(([field, values]) => values.map((value, index) => [table, field, index, value])));

  it.each(cases)('%s.%s refuses bad value %i, naming table, row and field and not the value', (table, field, _, value) => {
    insert(db, table, validRows()[table]);
    db.prepare(`UPDATE ${table} SET ${field} = ?`).run(value);
    const row = db.prepare(`SELECT rowid FROM ${table}`).pluck().get();
    let message = '';
    try {
      readRows(db, table);
    } catch (error) {
      message = error.message;
    }
    // A rule over two fields names the field that has to change with the other.
    const paired = {
      phase_source: 'phase_heading', recruited_by: 'recruit_reason', ended_at: 'outcome', answered_at: 'answer',
      status: table === 'pieces' && value === 'claimed' ? 'claimed_by' : 'status', text: String(value).length <= 2000 ? 'text|digest' : 'text',
    };
    expect(message).toMatch(new RegExp(`^crew\\.db: ${table} row ${row}: (${field}|${paired[field] ?? field})\\b`));
    if (String(value).includes(SECRET)) expect(message).not.toContain(SECRET);
  });

  it('keeps the database to the owner', () => {
    insert(db, 'counters', validRows().counters);
    for (const suffix of ['', '-wal']) expect(statSync(path.join(folder.root, 'crew', `crew.db${suffix}`)).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(folder.root, 'crew')).mode & 0o777).toBe(0o700);
  });

  it('allows one unfinished run for each run worktree', () => {
    const run = validRows().crew_runs;
    insert(db, 'crew_runs', run);
    expect(() => insert(db, 'crew_runs', { ...run, id: run.id.replace('1a', '2b') })).toThrow(/UNIQUE/);
    insert(db, 'crew_runs', { ...run, id: run.id.replace('1a', '3c'), status: 'finished' });
  });
});
