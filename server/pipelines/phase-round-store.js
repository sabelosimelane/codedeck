import { isUuid } from '../../shared/pipeline-definitions.mjs';

const columns = { runId: 'run_id', stepIndex: 'step_index', phaseNumber: 'phase_number', phaseTitle: 'phase_title', rounds: 'rounds' };
const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/;

function badField(record) {
  if (!isUuid(record.runId)) return 'runId';
  if (!Number.isInteger(record.stepIndex) || record.stepIndex < 0 || record.stepIndex > 32) return 'stepIndex';
  // A plan may number a phase 0 and may leave a phase untitled; the title is a heading, at most 120 characters.
  if (!Number.isInteger(record.phaseNumber) || record.phaseNumber < 0) return 'phaseNumber';
  if (typeof record.phaseTitle !== 'string' || record.phaseTitle.length > 120 || /[\r\n]/.test(record.phaseTitle)) return 'phaseTitle';
  if (!Number.isSafeInteger(record.rounds) || record.rounds < 1) return 'rounds';
  return null;
}

function validStamp(value) {
  return typeof value === 'string' && iso.test(value) && !Number.isNaN(Date.parse(value));
}

function hydrate(row) {
  if (!Number.isSafeInteger(row.id) || row.id < 1) throw new Error('pipeline_run_phase_rounds row field id');
  const record = Object.fromEntries(Object.entries(columns).map(([field, column]) => [field, row[column]]));
  const bad = badField(record);
  if (bad) throw new Error(`pipeline_run_phase_rounds row ${row.id} field ${columns[bad]}`);
  if (!validStamp(row.created_at)) throw new Error(`pipeline_run_phase_rounds row ${row.id} field created_at`);
  return { id: row.id, ...record, createdAt: row.created_at };
}

export function createPhaseRoundStore(db, { now = () => new Date().toISOString() } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw new TypeError('db must be a database handle');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_run_phase_rounds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL, step_index INTEGER NOT NULL, phase_number INTEGER NOT NULL,
    phase_title TEXT NOT NULL, rounds INTEGER NOT NULL, created_at TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS pipeline_run_phase_rounds_run ON pipeline_run_phase_rounds (run_id, id);`);
  const insert = db.prepare('INSERT INTO pipeline_run_phase_rounds (run_id, step_index, phase_number, phase_title, rounds, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const byId = db.prepare('SELECT * FROM pipeline_run_phase_rounds WHERE id = ?');
  const byRun = db.prepare('SELECT * FROM pipeline_run_phase_rounds WHERE run_id = ? ORDER BY id ASC');
  return {
    append(record) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('phase round record must be an object');
      for (const key of Object.keys(record)) if (!Object.hasOwn(columns, key)) throw new TypeError(`${key} is an unknown field`);
      const bad = badField(record);
      if (bad) throw new TypeError(`pipeline_run_phase_rounds: ${bad} is invalid`);
      const stamp = now();
      if (!validStamp(stamp)) throw new TypeError('createdAt must be an ISO timestamp');
      const result = insert.run(record.runId, record.stepIndex, record.phaseNumber, record.phaseTitle, record.rounds, stamp);
      return hydrate(byId.get(result.lastInsertRowid));
    },
    listByRun(runId) {
      if (!isUuid(runId)) throw new TypeError('runId must be a UUID');
      return byRun.all(runId).map(hydrate);
    },
  };
}
