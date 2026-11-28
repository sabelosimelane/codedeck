/**
 * Eval batches and runs (`eval_batches`, `eval_runs`, Spec §4.5–§4.6).
 * A batch is one role, one agent and one effort; a run is one case scored once.
 * Every field of every row read is guarded, naming the field and the row id.
 */

import { randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/pipeline-definitions.mjs';

export const EVAL_BATCH_STATES = ['queued', 'running', 'done', 'cancelled'];
export const EVAL_RUN_STATES = ['queued', 'running', 'scoring', 'passed', 'failed', 'error', 'cancelled'];
// A run that left `queued` for one of these has started; `cancelled` may never have started.
const RUN_STARTED_STATES = ['running', 'scoring', 'passed', 'failed', 'error'];
export const EVAL_FAILED_REASONS = ['check_failed', 'tick_mismatch', 'signal_mismatch', 'time_limit', 'asked_owner', 'agent_failed'];
export const EVAL_ERROR_REASONS = ['setup_failed', 'agent_dialog', 'agent_unavailable', 'case_unreadable', 'scoring_failed', 'interrupted'];
export const EVAL_RUN_REASONS = [...EVAL_FAILED_REASONS, ...EVAL_ERROR_REASONS, 'cancelled'];

const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHECK_ID = /^[A-Za-z0-9_-]{1,40}$/;
const isId = (value) => typeof value === 'string' && UUID_V4.test(value);

const batchError = (id, field, message) => { throw new Error(`eval_batches row ${id ?? 'unknown'} field ${field}: ${message}`); };
const runError = (id, field, message) => { throw new Error(`eval_runs row ${id ?? 'unknown'} field ${field}: ${message}`); };

const isIso = (value) => typeof value === 'string' && ISO_STAMP.test(value) && !Number.isNaN(Date.parse(value));
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkProfile(id, profile) {
  if (!isPlainObject(profile)) batchError(id, 'profile', 'must be { provider, model, effort }');
  for (const field of ['provider', 'model', 'effort']) {
    if (profile[field] !== null && typeof profile[field] !== 'string') batchError(id, 'profile', `${field} must be a string or null`);
  }
  return { provider: profile.provider, model: profile.model, effort: profile.effort };
}

function checkCases(id, cases) {
  if (!Array.isArray(cases) || cases.length === 0) batchError(id, 'cases', 'must hold at least one case');
  return cases.map((entry, index) => {
    if (!isPlainObject(entry) || !isId(entry.caseId)) batchError(id, 'cases', `entry ${index} must name a case`);
    if (!Number.isInteger(entry.revision) || entry.revision < 1) batchError(id, 'cases', `entry ${index} revision must be an integer ≥ 1`);
    return { caseId: entry.caseId, revision: entry.revision };
  });
}

function checkResults(id, results) {
  if (!isPlainObject(results)) runError(id, 'results', 'must be an object');
  if (results.signal !== null && results.signal !== 'COMPLETE' && results.signal !== 'CONTINUE') {
    runError(id, 'results', 'signal must be COMPLETE, CONTINUE or null');
  }
  if (!Array.isArray(results.checks)) runError(id, 'results', 'checks must be a list');
  for (const [index, check] of results.checks.entries()) {
    const at = `results.checks[${index}]`;
    if (!isPlainObject(check)) runError(id, at, 'must be an object');
    if (typeof check.checkId !== 'string' || !CHECK_ID.test(check.checkId)) runError(id, at, 'must name its check');
    if (check.expected !== 'pass' && check.expected !== 'fail') runError(id, at, 'expected must be pass or fail');
    if (check.observed !== 'pass' && check.observed !== 'fail') runError(id, at, 'observed must be pass or fail');
    if (check.exitCode !== null && !Number.isInteger(check.exitCode)) runError(id, at, 'exitCode must be an integer or null');
    if (!Number.isInteger(check.ms) || check.ms < 0) runError(id, at, 'ms must be an integer ≥ 0');
    if (typeof check.timedOut !== 'boolean') runError(id, at, 'timedOut must be true or false');
    if (typeof check.tail !== 'string') runError(id, at, 'tail must be a string');
  }
  if (!Array.isArray(results.ticks)) runError(id, 'results', 'ticks must be a list');
  for (const [index, tick] of results.ticks.entries()) {
    const at = `results.ticks[${index}]`;
    if (!isPlainObject(tick)) runError(id, at, 'must be an object');
    if (typeof tick.task !== 'string' || !tick.task) runError(id, at, 'must name its task');
    if (tick.expected !== 'ticked' && tick.expected !== 'unticked') runError(id, at, 'expected must be ticked or unticked');
    if (tick.actual !== null && tick.actual !== 'ticked' && tick.actual !== 'unticked') {
      runError(id, at, 'actual must be ticked, unticked or null');
    }
  }
  return results;
}

function checkReasonFor(id, state, reason) {
  if (state === 'failed') {
    if (!EVAL_FAILED_REASONS.includes(reason)) runError(id, 'reason', `must be one of ${EVAL_FAILED_REASONS.join(', ')} when failed`);
  } else if (state === 'error') {
    if (!EVAL_ERROR_REASONS.includes(reason)) runError(id, 'reason', `must be one of ${EVAL_ERROR_REASONS.join(', ')} when in error`);
  } else if (state === 'cancelled') {
    if (reason !== 'cancelled') runError(id, 'reason', 'must be cancelled when cancelled');
  } else if (reason !== null) {
    runError(id, 'reason', `must be null while ${state}`);
  }
  return reason;
}

function hydrateBatch(row) {
  const id = row.id;
  if (!isId(id)) batchError(id, 'id', 'must be a UUID v4');
  if (typeof row.role !== 'string' || row.role.length < 1 || row.role.length > 32) batchError(id, 'role', 'must be 1–32 characters');
  if (!isUuid(row.agent_id)) batchError(id, 'agent_id', 'must be a UUID');
  if (!Number.isInteger(row.agent_revision) || row.agent_revision < 1) batchError(id, 'agent_revision', 'must be an integer ≥ 1');
  let profile;
  try {
    profile = checkProfile(id, JSON.parse(row.profile));
  } catch (error) {
    if (/field profile/.test(error.message)) throw error;
    batchError(id, 'profile', 'must be a sound profile');
  }
  let cases;
  try {
    cases = checkCases(id, JSON.parse(row.cases));
  } catch (error) {
    if (/field cases/.test(error.message)) throw error;
    batchError(id, 'cases', 'must be a sound case list');
  }
  if (!Number.isInteger(row.runs_per_case) || row.runs_per_case !== 3) batchError(id, 'runs_per_case', 'must be 3');
  if (!EVAL_BATCH_STATES.includes(row.state)) batchError(id, 'state', `must be one of ${EVAL_BATCH_STATES.join(', ')}`);
  if (!isIso(row.created_at)) batchError(id, 'created_at', 'must be an ISO-8601 timestamp');
  if (row.finished_at !== null && row.finished_at !== undefined && !isIso(row.finished_at)) {
    batchError(id, 'finished_at', 'must be an ISO-8601 timestamp or null');
  }
  return {
    id,
    role: row.role,
    agentId: row.agent_id,
    agentRevision: row.agent_revision,
    profile,
    cases,
    runsPerCase: row.runs_per_case,
    state: row.state,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
  };
}

function hydrateRun(row) {
  const id = row.id;
  if (!isId(id)) runError(id, 'id', 'must be a UUID v4');
  if (!isUuid(row.batch_id)) runError(id, 'batch_id', 'must be a UUID');
  if (!isId(row.case_id)) runError(id, 'case_id', 'must be a UUID v4');
  if (!Number.isInteger(row.case_revision) || row.case_revision < 1) runError(id, 'case_revision', 'must be an integer ≥ 1');
  if (!Number.isInteger(row.ordinal) || row.ordinal < 1 || row.ordinal > 3) runError(id, 'ordinal', 'must be 1–3');
  if (row.retry_of !== null && row.retry_of !== undefined && !isId(row.retry_of)) runError(id, 'retry_of', 'must be a UUID v4 or null');
  if (!EVAL_RUN_STATES.includes(row.state)) runError(id, 'state', `must be one of ${EVAL_RUN_STATES.join(', ')}`);
  const reason = row.reason ?? null;
  if (reason !== null && typeof reason !== 'string') runError(id, 'reason', 'must be a string or null');
  checkReasonFor(id, row.state, reason);
  if (row.pipeline_run_id !== null && row.pipeline_run_id !== undefined && !isUuid(row.pipeline_run_id)) {
    runError(id, 'pipeline_run_id', 'must be a UUID or null');
  }
  if (row.active_ms !== null && row.active_ms !== undefined && (!Number.isInteger(row.active_ms) || row.active_ms < 0)) {
    runError(id, 'active_ms', 'must be an integer ≥ 0 or null');
  }
  let results = null;
  if (row.results !== null && row.results !== undefined) {
    try {
      results = checkResults(id, JSON.parse(row.results));
    } catch (error) {
      if (/field results/.test(error.message)) throw error;
      runError(id, 'results', 'must be sound results or null');
    }
  }
  if (row.started_at !== null && row.started_at !== undefined && !isIso(row.started_at)) {
    runError(id, 'started_at', 'must be an ISO-8601 timestamp or null');
  }
  if (row.finished_at !== null && row.finished_at !== undefined && !isIso(row.finished_at)) {
    runError(id, 'finished_at', 'must be an ISO-8601 timestamp or null');
  }
  return {
    id,
    batchId: row.batch_id,
    caseId: row.case_id,
    caseRevision: row.case_revision,
    ordinal: row.ordinal,
    retryOf: row.retry_of ?? null,
    state: row.state,
    reason,
    pipelineRunId: row.pipeline_run_id ?? null,
    activeMs: row.active_ms ?? null,
    results,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
  };
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS eval_batches (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_revision INTEGER NOT NULL,
    profile TEXT NOT NULL,
    cases TEXT NOT NULL,
    runs_per_case INTEGER NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE TABLE IF NOT EXISTS eval_runs (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES eval_batches(id) ON DELETE CASCADE,
    case_id TEXT NOT NULL,
    case_revision INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    retry_of TEXT,
    state TEXT NOT NULL,
    reason TEXT,
    pipeline_run_id TEXT,
    active_ms INTEGER,
    results TEXT,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS eval_runs_batch ON eval_runs (batch_id);
  CREATE INDEX IF NOT EXISTS eval_runs_case ON eval_runs (case_id);
`;

export function createEvalRunStore(db, { now = () => new Date().toISOString(), newId = randomUUID } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') throw new Error('evals: a database handle is required');
  db.exec(SCHEMA);

  const readBatches = db.prepare('SELECT * FROM eval_batches ORDER BY created_at, rowid');
  const readOldestWorking = db.prepare("SELECT * FROM eval_batches WHERE state IN ('queued', 'running') ORDER BY created_at, rowid LIMIT 1");
  const writeBatch = db.prepare('UPDATE eval_batches SET state = ?, finished_at = ? WHERE id = ?');
  const readBatch = db.prepare('SELECT * FROM eval_batches WHERE id = ?');
  const insertBatch = db.prepare(`
    INSERT INTO eval_batches (id, role, agent_id, agent_revision, profile, cases, runs_per_case, state, created_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL)
  `);
  const readRun = db.prepare('SELECT * FROM eval_runs WHERE id = ?');
  const readRunsByBatch = db.prepare('SELECT * FROM eval_runs WHERE batch_id = ? ORDER BY case_id, ordinal, id');
  const readWorkingRun = db.prepare("SELECT 1 FROM eval_runs WHERE state IN ('running', 'scoring') LIMIT 1");
  const readRecoverableRuns = db.prepare(`SELECT * FROM eval_runs WHERE state IN ('running', 'scoring')
    OR (state = 'cancelled' AND started_at IS NOT NULL)`);
  const countRunsByCase = db.prepare('SELECT COUNT(*) AS n FROM eval_runs WHERE case_id = ?');
  const insertRun = db.prepare(`
    INSERT INTO eval_runs (id, batch_id, case_id, case_revision, ordinal, retry_of, state, reason, pipeline_run_id, active_ms, results, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, NULL, NULL, NULL)
  `);

  const getBatch = (id) => {
    if (!isUuid(id)) throw new Error(`eval_batches row ${id}: not found`);
    const row = readBatch.get(id);
    return row ? hydrateBatch(row) : null;
  };

  const getRun = (id) => {
    if (!isUuid(id)) throw new Error(`eval_runs row ${id}: not found`);
    const row = readRun.get(id);
    return row ? hydrateRun(row) : null;
  };

  return {
    getBatch,
    getRun,
    atomic: (fn) => db.transaction(fn).immediate(),
    listBatches() {
      return readBatches.all().map(hydrateBatch);
    },
    oldestWorkingBatch() {
      const row = readOldestWorking.get();
      return row ? hydrateBatch(row) : null;
    },
    hasWorkingRun() {
      return readWorkingRun.get() !== undefined;
    },
    recoverableRuns() {
      return readRecoverableRuns.all().map(hydrateRun);
    },
    updateBatch(id, state) {
      const current = getBatch(id);
      if (!current) batchError(id, 'id', 'must name an existing batch');
      if (!EVAL_BATCH_STATES.includes(state)) batchError(id, 'state', 'must be a batch state');
      if (current.state === state) return current;
      const finishedAt = ['done', 'cancelled'].includes(state) ? now() : null;
      if (finishedAt !== null && !isIso(finishedAt)) batchError(id, 'finished_at', 'must be an ISO-8601 timestamp');
      writeBatch.run(state, finishedAt, id);
      return getBatch(id);
    },
    createBatch({ id, role, agentId, agentRevision, profile, cases, runsPerCase = 3 } = {}) {
      if (id === undefined) id = newId();
      if (!isId(id)) throw new Error('evals: a batch id must be a UUID v4');
      const stamp = now();
      // Guard every field before anything is written.
      hydrateBatch({
        id, role, agent_id: agentId, agent_revision: agentRevision,
        profile: JSON.stringify(profile ?? null), cases: JSON.stringify(cases ?? null),
        runs_per_case: runsPerCase, state: 'queued', created_at: stamp, finished_at: null,
      });
      insertBatch.run(id, role, agentId, agentRevision, JSON.stringify(checkProfile(id, profile)), JSON.stringify(checkCases(id, cases)), runsPerCase, stamp);
      return getBatch(id);
    },
    createRun({ id, batchId, caseId, caseRevision, ordinal, retryOf = null } = {}) {
      if (id === undefined) id = newId();
      if (!isId(id)) throw new Error('evals: a run id must be a UUID v4');
      // Guard every field before anything is written.
      hydrateRun({
        id, batch_id: batchId, case_id: caseId, case_revision: caseRevision, ordinal,
        retry_of: retryOf, state: 'queued', reason: null, pipeline_run_id: null, active_ms: null,
        results: null, started_at: null, finished_at: null,
      });
      if (!getBatch(batchId)) throw new Error(`eval_runs: batch ${batchId} does not exist`);
      if (retryOf !== null && !getRun(retryOf)) throw new Error(`eval_runs: retried run ${retryOf} does not exist`);
      insertRun.run(id, batchId, caseId, caseRevision, ordinal, retryOf);
      return getRun(id);
    },
    updateRun(id, patch = {}) {
      const current = getRun(id);
      if (!current) throw new Error(`eval_runs row ${id}: not found`);
      const next = {
        id: current.id,
        batch_id: current.batchId,
        case_id: current.caseId,
        case_revision: current.caseRevision,
        ordinal: current.ordinal,
        retry_of: current.retryOf,
        state: patch.state ?? current.state,
        reason: patch.reason !== undefined ? patch.reason : current.reason,
        pipeline_run_id: patch.pipelineRunId !== undefined ? patch.pipelineRunId : current.pipelineRunId,
        active_ms: patch.activeMs !== undefined ? patch.activeMs : current.activeMs,
        results: patch.results !== undefined ? patch.results : current.results,
        started_at: patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
        finished_at: patch.finishedAt !== undefined ? patch.finishedAt : current.finishedAt,
      };
      // A finished run keeps when it ended; a run that starts records when it did. A
      // queued run cancelled before it started (early stop, Spec §8.5) keeps null.
      if (RUN_STARTED_STATES.includes(next.state) && next.started_at === null) next.started_at = now();
      if (['passed', 'failed', 'error', 'cancelled'].includes(next.state) && next.finished_at === null) next.finished_at = now();
      hydrateRun({
        id: next.id, batch_id: next.batch_id, case_id: next.case_id, case_revision: next.case_revision,
        ordinal: next.ordinal, retry_of: next.retry_of, state: next.state, reason: next.reason,
        pipeline_run_id: next.pipeline_run_id, active_ms: next.active_ms,
        results: next.results === null ? null : JSON.stringify(next.results),
        started_at: next.started_at, finished_at: next.finished_at,
      });
      db.prepare(`UPDATE eval_runs SET state = ?, reason = ?, pipeline_run_id = ?, active_ms = ?,
        results = ?, started_at = ?, finished_at = ? WHERE id = ?`).run(
        next.state, next.reason, next.pipeline_run_id, next.active_ms,
        next.results === null ? null : JSON.stringify(next.results),
        next.started_at, next.finished_at, id,
      );
      return getRun(id);
    },
    listRuns({ batchId, state } = {}) {
      let rows = batchId === undefined
        ? db.prepare('SELECT * FROM eval_runs ORDER BY started_at, id').all()
        : readRunsByBatch.all(batchId);
      if (state !== undefined) rows = rows.filter((row) => row.state === state);
      return rows.map(hydrateRun);
    },
    countByCase(caseId) {
      return countRunsByCase.get(caseId).n;
    },
  };
}
