import Database from 'better-sqlite3';
import path from 'path';

const DB_PATH = path.join(process.env.HOME || '/root', '.codedeck.db');

const db = new Database(DB_PATH);

// Enable WAL mode for better concurrent read performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// -------------------------------------------------------------------
// Schema migrations
// -------------------------------------------------------------------
db.exec(`
  CREATE TABLE IF NOT EXISTS configs (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS eval_cases (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    project TEXT NOT NULL,
    repository TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    manifest TEXT NOT NULL,
    validation TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS eval_cases_role_name ON eval_cases (role COLLATE NOCASE, name COLLATE NOCASE);
`);

export default db;
