import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createEvalRunStore } from '../evals/run-store.js';

const databases = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));

function setup() {
  const db = new Database(':memory:');
  databases.push(db);
  return { db, store: createEvalRunStore(db) };
}

const batchId = (n) => `b${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
const runId = (n) => `c${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
const caseId = (n) => `d${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
const agentId = 'e0000001-0000-4000-8000-000000000000';

function batchInput(overrides = {}) {
  return {
    id: batchId(1),
    role: 'Developer',
    agentId,
    agentRevision: 3,
    profile: { provider: 'codex', model: 'm', effort: 'medium' },
    cases: [{ caseId: caseId(1), revision: 2 }],
    runsPerCase: 3,
    ...overrides,
  };
}

function runInput(overrides = {}) {
  return { id: runId(1), batchId: batchId(1), caseId: caseId(1), caseRevision: 2, ordinal: 1, ...overrides };
}

describe('eval_batches (Spec §4.5)', () => {
  it('creates a queued batch with its cases, profile and estimate inputs', () => {
    const { store } = setup();
    const batch = store.createBatch(batchInput());
    expect(batch).toMatchObject({
      id: batchId(1), role: 'Developer', agentId, agentRevision: 3,
      profile: { provider: 'codex', model: 'm', effort: 'medium' },
      cases: [{ caseId: caseId(1), revision: 2 }],
      runsPerCase: 3, state: 'queued', finishedAt: null,
    });
    expect(store.getBatch(batchId(1))).toEqual(batch);
  });

  it('refuses a batch with any one field invalid', () => {
    const { store } = setup();
    expect(() => store.createBatch(batchInput({ role: '' }))).toThrow(/field role/);
    expect(() => store.createBatch(batchInput({ agentId: 'nope' }))).toThrow(/field agent_id/);
    expect(() => store.createBatch(batchInput({ profile: { provider: 'x' } }))).toThrow(/field profile/);
    expect(() => store.createBatch(batchInput({ cases: [] }))).toThrow(/field cases/);
    expect(() => store.createBatch(batchInput({ cases: [{ caseId: 'nope', revision: 1 }] }))).toThrow(/field cases/);
    expect(() => store.createBatch(batchInput({ runsPerCase: 2 }))).toThrow(/field runs_per_case/);
  });

  it('refuses a stored row with an unknown state on read, naming the field and the id', () => {
    const { db, store } = setup();
    store.createBatch(batchInput());
    db.prepare('UPDATE eval_batches SET state = ? WHERE id = ?').run('nope', batchId(1));
    expect(() => store.getBatch(batchId(1))).toThrow(`eval_batches row ${batchId(1)} field state`);
  });

  it('refuses a stored batch with any one field invalid on read', () => {
    const { db, store } = setup();
    const corrupt = [
      ['role', ''],
      ['agent_id', 'nope'],
      ['agent_revision', 0],
      ['profile', '{"provider":1}'],
      ['cases', '[]'],
      ['runs_per_case', 2],
      ['state', 'nope'],
      ['created_at', 'yesterday'],
    ];
    for (const [field, value] of corrupt) {
      db.prepare('DELETE FROM eval_batches').run();
      store.createBatch(batchInput());
      db.prepare(`UPDATE eval_batches SET ${field} = ? WHERE id = ?`).run(value, batchId(1));
      expect(() => store.getBatch(batchId(1))).toThrow(`eval_batches row ${batchId(1)} field ${field}`);
    }
  });
});

describe('eval_runs (Spec §4.6)', () => {
  function withBatch(store, n = 1) {
    return store.createBatch(batchInput({ id: batchId(n) }));
  }

  it('creates a queued run and moves it through scoring to passed with results', () => {
    const { store } = setup();
    withBatch(store);
    const run = store.createRun(runInput());
    expect(run).toMatchObject({ id: runId(1), state: 'queued', reason: null, results: null, pipelineRunId: null, activeMs: null });
    const scoring = store.updateRun(runId(1), { state: 'scoring', startedAt: '2026-11-28T12:00:00.000Z' });
    expect(scoring.state).toBe('scoring');
    const results = { signal: 'COMPLETE', checks: [], ticks: [] };
    const passed = store.updateRun(runId(1), { state: 'passed', results, activeMs: 90000, finishedAt: '2026-11-28T12:01:30.000Z' });
    expect(passed).toMatchObject({ state: 'passed', reason: null, results, activeMs: 90000 });
    expect(store.getRun(runId(1))).toEqual(passed);
  });

  it('stores a failed run with its reason and a retried run with retry_of', () => {
    const { store } = setup();
    withBatch(store);
    store.createRun(runInput());
    const failed = store.updateRun(runId(1), { state: 'failed', reason: 'check_failed', results: { signal: 'COMPLETE', checks: [], ticks: [] }, finishedAt: '2026-11-28T12:01:00.000Z' });
    expect(failed.reason).toBe('check_failed');
    const retry = store.createRun(runInput({ id: runId(2), ordinal: 1, retryOf: runId(1) }));
    expect(retry.retryOf).toBe(runId(1));
  });

  it('refuses a run with any one field invalid, and a reason that does not fit the state', () => {
    const { store } = setup();
    withBatch(store);
    expect(() => store.createRun(runInput({ ordinal: 4 }))).toThrow(/field ordinal/);
    expect(() => store.createRun(runInput({ batchId: 'nope' }))).toThrow(/field batch_id/);
    store.createRun(runInput());
    expect(() => store.updateRun(runId(1), { state: 'failed', reason: null })).toThrow(/field reason/);
    expect(() => store.updateRun(runId(1), { state: 'passed', reason: 'check_failed' })).toThrow(/field reason/);
    expect(() => store.updateRun(runId(1), { state: 'failed', reason: 'setup_failed' })).toThrow(/field reason/);
    expect(() => store.updateRun(runId(1), { state: 'error', reason: 'check_failed' })).toThrow(/field reason/);
    expect(() => store.updateRun(runId(1), { state: 'nope' })).toThrow(/field state/);
  });

  it('refuses a stored row with any one field invalid on read, naming the field and the id', () => {
    const { db, store } = setup();
    withBatch(store);
    store.createRun(runInput());
    db.prepare('UPDATE eval_runs SET ordinal = ? WHERE id = ?').run(9, runId(1));
    expect(() => store.getRun(runId(1))).toThrow(`eval_runs row ${runId(1)} field ordinal`);
  });

  it('refuses a stored run with any other field invalid on read', () => {
    const { db, store } = setup();
    withBatch(store);
    // batch_id is proven on the write path (a non-UUID batch is refused naming the
    // field); corrupting it in place trips the foreign key before the read guard.
    const corrupt = [
      ['case_id', 'nope'],
      ['case_revision', 0],
      ['ordinal', 0],
      ['retry_of', 'nope'],
      ['state', 'nope'],
      ['reason', 'check_failed'],
      ['pipeline_run_id', 'nope'],
      ['active_ms', -1],
      ['results', '{"signal":"DONE"}'],
      ['started_at', 'yesterday'],
      ['finished_at', 'yesterday'],
    ];
    for (const [field, value] of corrupt) {
      db.prepare('DELETE FROM eval_runs').run();
      store.createRun(runInput());
      db.prepare(`UPDATE eval_runs SET ${field} = ? WHERE id = ?`).run(value, runId(1));
      expect(() => store.getRun(runId(1))).toThrow(`eval_runs row ${runId(1)} field ${field}`);
    }
  });

  it('keeps a cancelled queued run without a start, and finishes it (Spec §8.5)', () => {
    const { store } = setup();
    withBatch(store);
    const run = store.createRun(runInput());
    const cancelled = store.updateRun(run.id, { state: 'cancelled', reason: 'cancelled' });
    // The early stop cancels a run it never started: no start time may be invented.
    expect(cancelled.startedAt).toBe(null);
    expect(cancelled.finishedAt).toEqual(expect.any(String));
    // A run that did start keeps the time it started when it is cancelled.
    const started = store.createRun(runInput({ id: runId(2), ordinal: 2 }));
    store.updateRun(started.id, { state: 'running', startedAt: '2026-11-28T12:00:00.000Z' });
    const stopped = store.updateRun(started.id, { state: 'cancelled', reason: 'cancelled' });
    expect(stopped.startedAt).toBe('2026-11-28T12:00:00.000Z');
  });

  it('guards every field of a stored run’s results, naming the field and the id', () => {
    const { db, store } = setup();
    withBatch(store);
    store.createRun(runInput());
    const results = {
      signal: 'COMPLETE',
      checks: [{ checkId: 'c1', expected: 'pass', observed: 'pass', exitCode: 0, ms: 12, timedOut: false, tail: 'ok' }],
      ticks: [{ task: 'Write the test', expected: 'ticked', actual: 'ticked' }],
    };
    store.updateRun(runId(1), { state: 'passed', results });
    // The same guard refuses an unsound result on the write path, before it is stored.
    const unsound = JSON.parse(JSON.stringify(results));
    delete unsound.checks[0].tail;
    expect(() => store.updateRun(runId(1), { results: unsound })).toThrow(/field results\.checks\[0\]/);
    const corruptions = [
      ['checks[0].checkId', (r) => { r.checks[0].checkId = 'x'.repeat(41); }, 'results.checks[0]'],
      ['checks[0].expected', (r) => { r.checks[0].expected = 'maybe'; }, 'results.checks[0]'],
      ['checks[0].observed', (r) => { r.checks[0].observed = null; }, 'results.checks[0]'],
      ['checks[0].exitCode', (r) => { r.checks[0].exitCode = '0'; }, 'results.checks[0]'],
      ['checks[0].ms', (r) => { r.checks[0].ms = -1; }, 'results.checks[0]'],
      ['checks[0].timedOut', (r) => { delete r.checks[0].timedOut; }, 'results.checks[0]'],
      ['checks[0].tail', (r) => { r.checks[0].tail = 7; }, 'results.checks[0]'],
      ['ticks[0].task', (r) => { r.ticks[0].task = ''; }, 'results.ticks[0]'],
      ['ticks[0].expected', (r) => { r.ticks[0].expected = 'done'; }, 'results.ticks[0]'],
      ['ticks[0].actual', (r) => { r.ticks[0].actual = 'done'; }, 'results.ticks[0]'],
    ];
    for (const [label, mutate, field] of corruptions) {
      const corrupted = JSON.parse(JSON.stringify(results));
      mutate(corrupted);
      db.prepare('UPDATE eval_runs SET results = ? WHERE id = ?').run(JSON.stringify(corrupted), runId(1));
      expect(() => store.getRun(runId(1)), label).toThrow(`eval_runs row ${runId(1)} field ${field}`);
    }
  });

  it('counts the runs of a case and lists the runs of a batch', () => {
    const { store } = setup();
    withBatch(store);
    expect(store.countByCase(caseId(1))).toBe(0);
    store.createRun(runInput());
    store.createRun(runInput({ id: runId(2), ordinal: 2 }));
    expect(store.countByCase(caseId(1))).toBe(2);
    expect(store.listRuns({ batchId: batchId(1) })).toHaveLength(2);
    expect(store.listRuns({ batchId: batchId(1), state: 'queued' })).toHaveLength(2);
  });
});
