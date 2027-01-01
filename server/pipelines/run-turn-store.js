import { isUuid } from '../../shared/pipeline-definitions.mjs';

// Who held the Develop step of a run, turn by turn, and what each check of it covered (spec 4.5, 4.6).
// A turn changes only inside the transaction of the run transition it belongs to: see `update` in run-store.js.

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const whole = (min, max = Number.MAX_SAFE_INTEGER) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const oneOf = (...values) => value => values.includes(value);
const line = max => value => typeof value === 'string' && value.trim() !== '' && value.length <= max && !CONTROL.test(value);
const stamp = value => typeof value === 'string' && ISO.test(value) && !Number.isNaN(Date.parse(value));
const orNull = rule => value => value === null || rule(value);
const exactly = (value, fields) => isObject(value) && Object.keys(value).length === Object.keys(fields).length
  && Object.entries(fields).every(([name, rule]) => Object.hasOwn(value, name) && rule(value[name]));
const listOf = rule => value => Array.isArray(value) && value.every(rule);

// A plan may number a phase 0 and may leave one untitled; a title is one line, as in phase-round-store.js.
const PHASE = { position: whole(1), number: whole(0), title: value => typeof value === 'string' && value.length <= 120 && !/[\r\n]/.test(value) };
const isPhase = value => exactly(value, PHASE);
// The turn answerable for the phase: null for one that was finished before the run.
const isCovered = value => exactly(value, { ...PHASE, turn: orNull(whole(1)) });
const isReopened = value => exactly(value, { ...PHASE, turn: orNull(whole(1)), tasks: whole(1) });

const END_REASONS = ['finished', 'check', 'quota', 'reassigned', 'run_ended'];
const TURN = {
  stepIndex: whole(0, 32), kind: oneOf('build', 'repair', 'repair_and_build'),
  reason: oneOf('start', 'next_phase', 'repair', 'quota', 'reassigned'), phase: orNull(isPhase),
  agentId: isUuid, agentName: line(64), agentRevision: whole(1), agentEffort: orNull(line(64)),
  rotationSize: whole(1, 8), finishedBefore: orNull(listOf(isPhase)),   // null: the plan could not be read when the turn started
};
const TURN_END = { builtPhases: listOf(isPhase), endReason: oneOf(...END_REASONS) };
const CHECK = {
  stepIndex: whole(0, 32), attempt: whole(1), kind: oneOf('planned', 'recheck', 'final'), result: oneOf('passed', 'repairs'),
  covered: listOf(isCovered), reopened: listOf(isReopened),
};
/** The check a step is at (planned-checks.js), kept on its progress until the check ends. */
const STEP_CHECK = { kind: oneOf('planned', 'final'), covered: listOf(isCovered), finished: listOf(isCovered) };
/** The path of the field that is wrong, or null. */
export function stepCheckProblem(value) {
  if (!isObject(value)) return 'check';
  const field = Object.keys(value).find(key => !Object.hasOwn(STEP_CHECK, key)) ?? Object.keys(STEP_CHECK).find(key => !STEP_CHECK[key](value[key]));
  return field === undefined ? null : `check.${field}`;
}
const columnOf = field => field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

function requireFields(table, rules, record) {
  if (!isObject(record)) throw new TypeError(`${table}: an object is required`);
  for (const key of Object.keys(record)) if (!Object.hasOwn(rules, key)) throw new TypeError(`${table}: ${key} is an unknown field`);
  for (const [field, rule] of Object.entries(rules)) if (!rule(record[field])) throw new TypeError(`${table}: ${field} is invalid`);
}

function reader(table, row) {
  const fail = column => { throw new Error(`${table} row ${row.id} field ${column}`); };
  return {
    fail,
    read(field, rule) {
      const column = columnOf(field);
      if (!rule(row[column])) fail(column);
      return row[column];
    },
    list(field, rule) {
      const column = columnOf(field);
      let value;
      try { value = JSON.parse(row[column]); } catch { fail(column); }
      if (!rule(value)) fail(column);
      return value;
    },
  };
}

function hydrateTurn(row) {
  const { read, list, fail } = reader('pipeline_run_turns', row);
  if (!whole(1)(row.id)) fail('id');
  const kind = read('kind', TURN.kind);
  const unphased = row.phase_position === null && row.phase_number === null && row.phase_title === null;
  const phase = unphased ? null
    : { position: read('phasePosition', PHASE.position), number: read('phaseNumber', PHASE.number), title: read('phaseTitle', PHASE.title) };
  if (kind === 'repair' && phase !== null) fail('phase_position');
  const endedAt = read('endedAt', orNull(stamp));
  const endReason = read('endReason', endedAt === null ? value => value === null : TURN_END.endReason);
  const builtPhases = list('builtPhases', TURN_END.builtPhases);
  if (endedAt === null && builtPhases.length > 0) fail('built_phases');
  return {
    id: row.id, runId: read('runId', isUuid), turn: read('turn', whole(1)), stepIndex: read('stepIndex', TURN.stepIndex), kind,
    reason: read('reason', TURN.reason), phase, agentId: read('agentId', TURN.agentId), agentName: read('agentName', TURN.agentName),
    agentRevision: read('agentRevision', TURN.agentRevision), agentEffort: read('agentEffort', TURN.agentEffort),
    rotationSize: read('rotationSize', TURN.rotationSize), finishedBefore: list('finishedBefore', TURN.finishedBefore),
    builtPhases, startedAt: read('startedAt', stamp), endedAt, endReason,
  };
}

function hydrateCheck(row) {
  const { read, list, fail } = reader('pipeline_run_checks', row);
  if (!whole(1)(row.id)) fail('id');
  return {
    id: row.id, runId: read('runId', isUuid), stepIndex: read('stepIndex', CHECK.stepIndex), attempt: read('attempt', CHECK.attempt),
    kind: read('kind', CHECK.kind), result: read('result', CHECK.result), covered: list('covered', CHECK.covered),
    reopened: list('reopened', CHECK.reopened), createdAt: read('createdAt', stamp),
  };
}

/** The tables reference `pipeline_runs`, so this is made by the run store, after that table. */
export function createRunTurnStore(db, { now = () => new Date().toISOString() } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw new TypeError('db must be a database handle');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_run_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
    turn INTEGER NOT NULL CHECK (turn >= 1),
    step_index INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('build','repair','repair_and_build')),
    reason TEXT NOT NULL CHECK (reason IN ('start','next_phase','repair','quota','reassigned')),
    phase_position INTEGER, phase_number INTEGER, phase_title TEXT,
    agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, agent_revision INTEGER NOT NULL, agent_effort TEXT,
    rotation_size INTEGER NOT NULL CHECK (rotation_size BETWEEN 1 AND 8),
    finished_before TEXT NOT NULL DEFAULT '[]',
    built_phases TEXT NOT NULL DEFAULT '[]',
    started_at TEXT NOT NULL, ended_at TEXT,
    end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('finished','check','quota','reassigned','run_ended')),
    CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
    UNIQUE (run_id, turn)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS pipeline_run_turns_open ON pipeline_run_turns (run_id) WHERE ended_at IS NULL;
  CREATE INDEX IF NOT EXISTS pipeline_run_turns_agent ON pipeline_run_turns (agent_id, started_at);
  CREATE TABLE IF NOT EXISTS pipeline_run_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
    step_index INTEGER NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    kind TEXT NOT NULL CHECK (kind IN ('planned','recheck','final')),
    result TEXT NOT NULL CHECK (result IN ('passed','repairs')),
    covered TEXT NOT NULL, reopened TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE (run_id, step_index, attempt)
  );
  CREATE INDEX IF NOT EXISTS pipeline_run_checks_created ON pipeline_run_checks (created_at, id);`);

  const turnsOf = db.prepare('SELECT * FROM pipeline_run_turns WHERE run_id = ? ORDER BY turn');
  const turnById = db.prepare('SELECT * FROM pipeline_run_turns WHERE id = ?');
  const openTurn = db.prepare('SELECT * FROM pipeline_run_turns WHERE run_id = ? AND ended_at IS NULL');
  const lastTurn = db.prepare('SELECT max(turn) AS turn FROM pipeline_run_turns WHERE run_id = ?');
  const insertTurn = db.prepare(`INSERT INTO pipeline_run_turns (run_id, turn, step_index, kind, reason, phase_position, phase_number, phase_title,
    agent_id, agent_name, agent_revision, agent_effort, rotation_size, finished_before, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const endTurn = db.prepare('UPDATE pipeline_run_turns SET built_phases = ?, ended_at = ?, end_reason = ? WHERE id = ?');
  const checksOf = db.prepare('SELECT * FROM pipeline_run_checks WHERE run_id = ? ORDER BY id');
  const checkById = db.prepare('SELECT * FROM pipeline_run_checks WHERE id = ?');
  const insertCheck = db.prepare(`INSERT INTO pipeline_run_checks (run_id, step_index, attempt, kind, result, covered, reopened, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

  const requireRun = (runId) => { if (!isUuid(runId)) throw new TypeError('runId must be a UUID'); };
  const time = () => {
    const value = now();
    if (!stamp(value)) throw new TypeError('now must give an ISO timestamp');
    return value;
  };
  const current = (runId) => {
    requireRun(runId);
    const row = openTurn.get(runId);
    return row ? hydrateTurn(row) : null;
  };

  return {
    current,
    list(runId) {
      requireRun(runId);
      return turnsOf.all(runId).map(hydrateTurn);
    },
    open(runId, record) {
      if (current(runId)) throw new Error(`pipeline_run_turns: run ${runId} already has an open turn`);
      requireFields('pipeline_run_turns', TURN, record);
      if (record.kind === 'repair' && record.phase !== null) throw new TypeError('pipeline_run_turns: phase must be null for a repair');
      const { phase } = record;
      const { lastInsertRowid } = insertTurn.run(runId, (lastTurn.get(runId).turn ?? 0) + 1, record.stepIndex, record.kind, record.reason,
        phase?.position ?? null, phase?.number ?? null, phase?.title ?? null, record.agentId, record.agentName, record.agentRevision,
        record.agentEffort, record.rotationSize, JSON.stringify(record.finishedBefore), time());
      return hydrateTurn(turnById.get(lastInsertRowid));
    },
    end(runId, record) {
      const open = current(runId);
      if (!open) throw new Error(`pipeline_run_turns: run ${runId} has no open turn`);
      requireFields('pipeline_run_turns', TURN_END, record);
      endTurn.run(JSON.stringify(record.builtPhases), time(), record.endReason, open.id);
      return hydrateTurn(turnById.get(open.id));
    },
    appendCheck(runId, record) {
      requireRun(runId);
      requireFields('pipeline_run_checks', CHECK, record);
      const { lastInsertRowid } = insertCheck.run(runId, record.stepIndex, record.attempt, record.kind, record.result,
        JSON.stringify(record.covered), JSON.stringify(record.reopened), time());
      return hydrateCheck(checkById.get(lastInsertRowid));
    },
    listChecks(runId) {
      requireRun(runId);
      return checksOf.all(runId).map(hydrateCheck);
    },
  };
}
