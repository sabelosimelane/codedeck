/** The board and global Crew settings share the machine's private SQLite database. */
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import Database from 'better-sqlite3';
import path from 'node:path';
import { absolute } from '../guard.js';

// profiles.js guards the global settings row. rows.js guards each board row.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS crew_settings (id INTEGER PRIMARY KEY CHECK (id = 1), settings TEXT, revision TEXT);
CREATE TABLE IF NOT EXISTS crew_runs (id TEXT PRIMARY KEY, run_worktree TEXT, git_dir TEXT, round INTEGER, status TEXT,
  phase_source TEXT, phase_heading TEXT, scope TEXT, profile TEXT, project_config TEXT, last_applied_tree TEXT,
  integration_commit TEXT, reopened INTEGER, worked_ms INTEGER, created_at TEXT, updated_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_run ON crew_runs (run_worktree) WHERE status IS NOT 'finished';
CREATE TABLE IF NOT EXISTS units (run_id TEXT, round INTEGER, id TEXT, text TEXT, line INTEGER, digest TEXT, done INTEGER,
  PRIMARY KEY (run_id, round, id));
CREATE TABLE IF NOT EXISTS members (run_id TEXT, id TEXT, config TEXT, status TEXT, worktree TEXT, conversation_id TEXT,
  token_hash TEXT, recruited_by TEXT, recruit_reason TEXT, failed_turns INTEGER, created_at TEXT, updated_at TEXT,
  PRIMARY KEY (run_id, id));
CREATE TABLE IF NOT EXISTS pieces (run_id TEXT, id TEXT, round INTEGER, kind TEXT, title TEXT, goal TEXT, covers TEXT,
  paths TEXT, depends_on TEXT, status TEXT, claimed_by TEXT, turns_used INTEGER, releases INTEGER, summary TEXT,
  merged_commit TEXT, created_by TEXT, merge_after TEXT DEFAULT '[]', PRIMARY KEY (run_id, id));
CREATE TABLE IF NOT EXISTS notes (run_id TEXT, id TEXT, kind TEXT, body TEXT, paths TEXT, author TEXT,
  possibly_outdated_by TEXT, revision INTEGER, created_at TEXT, updated_at TEXT, PRIMARY KEY (run_id, id));
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, from_member TEXT, to_member TEXT,
  body TEXT, delivered_at TEXT, created_at TEXT, wakes INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS questions (run_id TEXT, round INTEGER, id TEXT, asked_by TEXT, question TEXT, options TEXT,
  recommended TEXT, answer TEXT, created_at TEXT, answered_at TEXT, PRIMARY KEY (run_id, id));
CREATE TABLE IF NOT EXISTS turns (run_id TEXT, round INTEGER, member_id TEXT, number INTEGER, started_at TEXT, ended_at TEXT,
  exit_code INTEGER, outcome TEXT, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
  PRIMARY KEY (run_id, round, member_id, number));
CREATE TABLE IF NOT EXISTS service_stacks (run_id TEXT, member_id TEXT, compose_project TEXT, ports TEXT, status TEXT,
  PRIMARY KEY (run_id, member_id));
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, at TEXT, actor TEXT, kind TEXT,
  subject TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS counters (run_id TEXT, name TEXT, next INTEGER, PRIMARY KEY (run_id, name));
CREATE TABLE IF NOT EXISTS provider_cooldowns (provider TEXT PRIMARY KEY, until TEXT NOT NULL, source_run_id TEXT, updated_at TEXT NOT NULL);
`;

/** Adds a column a database from before lacks. Serializes concurrent upgrades. */
function addColumn(db, table, name, type) {
  const has = () => db.pragma(`table_info(${table})`).some(column => column.name === name);
  if (!has()) db.transaction(() => {
    if (!has()) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }).immediate();
}

export function openDatabase(file) {
  absolute(file, 'openDatabase: file');
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(file), 0o700);
  // Created with its mode first: SQLite gives the journal files the same one.
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  // Existing plans keep their original start dependencies, and messages sent before wake nobody.
  addColumn(db, 'pieces', 'merge_after', "TEXT DEFAULT '[]'");
  addColumn(db, 'messages', 'wakes', 'INTEGER DEFAULT 0');
  return db;
}
