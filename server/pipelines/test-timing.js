import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { median } from '../../shared/scoring/engine.mjs';

export const TEST_TIMING_GUIDANCE =
  'For each timed suite, add one standalone line to this pass’s note: TIMING {"test":"repo.suite.profile","durationMs":12345}. Use stable IDs for identical scope and options, letters/digits/._- only, up to 96 characters. Report the latest measured runtime in whole ms, excluding sleep and idle time. Omit unknowns and prior passes.';

function check(valid, field) {
  if (!valid) throw new TypeError('TIMING invalid ' + field);
}
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const name = (value) => typeof value === 'string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value);

function measurement(test, durationMs) {
  check(typeof test === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(test), 'test identifier');
  check(positive(durationMs) && durationMs <= 86400000, 'durationMs (expected 1–86400000)');
}

function identity(row) {
  check(isUuid(row.run), 'run id');
  check(isUuid(row.workflow), 'workflow id');
  check(name(row.project) && row.project.length <= 256, 'project');
  check(name(row.host), 'host');
  check(Number.isSafeInteger(row.step) && row.step >= 0, 'step index');
  check(positive(row.attempt), 'attempt');
  check(positive(row.pass), 'pass');
}

function read(row) {
  check(positive(row.seq), 'observation sequence');
  identity(row);
  measurement(row.test, row.duration);
  return row;
}

export function parseTestTimings(content) {
  check(typeof content === 'string', 'verification note');
  const records = new Map();
  for (const line of content.split(/\r?\n/)) {
    if (!/^\s*TIMING(?:\s|$)/.test(line)) continue;
    let value;
    try {
      value = JSON.parse(line.trim().slice(6));
    } catch {
      throw new TypeError('TIMING expected JSON with test and durationMs');
    }
    check(
      value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2,
      'record',
    );
    measurement(value.test, value.durationMs);
    check(!records.has(value.test), 'duplicate suite in pass');
    check(records.size < 64, 'more than 64 suites in one pass');
    records.set(value.test, value.durationMs);
  }
  return records;
}

// Only compare prior observations, so later runs cannot rewrite an old warning.
// Keep the host and project fixed while allowing comparison across workflow revisions.
export function createTestTiming(db) {
  check(
    ['exec', 'transaction', 'prepare'].every((key) => typeof db?.[key] === 'function'),
    'database',
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_test_timings (
      seq INTEGER PRIMARY KEY, run TEXT NOT NULL, workflow TEXT NOT NULL, project TEXT NOT NULL,
      host TEXT NOT NULL, step INTEGER NOT NULL, attempt INTEGER NOT NULL, pass INTEGER NOT NULL,
      test TEXT NOT NULL, duration INTEGER NOT NULL, UNIQUE(run,step,attempt,pass,test)
    );
    CREATE INDEX IF NOT EXISTS workflow_timing_history ON workflow_test_timings(workflow,project,host,test,seq);
  `);
  const existing = db.prepare(
    'SELECT * FROM workflow_test_timings WHERE run=? AND step=? AND attempt=? AND pass=? AND test=?',
  );
  const insert =
    db.prepare(`INSERT INTO workflow_test_timings(run,workflow,project,host,step,attempt,pass,test,duration)
    VALUES (@run,@workflow,@project,@host,@step,@attempt,@pass,@test,@duration) RETURNING *`);
  const history =
    db.prepare(`SELECT * FROM workflow_test_timings WHERE workflow=? AND project=? AND host=? AND test=?
    AND seq<? ORDER BY seq DESC LIMIT 10`);
  const sharedOrOwn = db.prepare(`SELECT COUNT(DISTINCT run) > 1 OR MAX(run=@run) AS usable FROM workflow_test_timings
    WHERE workflow=@workflow AND project=@project AND host=@host AND test=@test`);
  const byRun = db.prepare('SELECT * FROM workflow_test_timings WHERE run=? ORDER BY seq DESC');

  const latest = db.prepare(`SELECT * FROM workflow_test_timings WHERE seq IN (
    SELECT MAX(seq) FROM workflow_test_timings WHERE workflow=? AND project=? AND host=? GROUP BY test
  ) ORDER BY seq DESC`);

  function warnings(rows) {
    const seen = new Set();
    const results = [];
    for (const row of rows) {
      const { workflow, project, host, test, seq, duration, step, attempt } = read(row);
      if (seen.has(test)) continue;
      seen.add(test);
      const prior = history.all(workflow, project, host, test, seq).map((item) => read(item).duration);
      if (prior.length < 3) continue;
      const baselineMs = median(prior);
      if (duration <= 2 * baselineMs) continue;
      const action =
        'Investigate ' +
        test +
        ' (' +
        duration +
        ' ms vs median ' +
        baselineMs +
        ' ms over ' +
        prior.length +
        '). Isolate setup, waits and execution before repeating. Do not relax acceptance checks.';
      results.push({
        test,
        durationMs: duration,
        baselineMs,
        samples: prior.length,
        stepIndex: step,
        attempt,
        action,
      });
    }
    return results;
  }

  const record = db.transaction((run, step, content) => {
    check(run?.purpose === 'work' || run?.purpose === 'eval', 'run purpose');
    if (run.purpose === 'eval') return [];
    check(Array.isArray(run.steps), 'run steps');
    const key = {
      run: run.id,
      workflow: run.workflowId,
      project: run.project,
      host: run.host,
      step,
      attempt: run.steps[step]?.attempt,
      pass: run.steps[step]?.iteration,
    };
    identity(key);
    const rows = [];
    for (const [test, duration] of parseTestTimings(content)) {
      const prior = existing.get(key.run, step, key.attempt, key.pass, test);
      const data = { ...key, test, duration };
      if (prior) {
        read(prior);
        check(
          Object.keys(data).every((field) => prior[field] === data[field]),
          'observation changed for recorded pass',
        );
      }
      rows.push(prior ?? insert.get(data));
    }
    return warnings(rows);
  });

  function alerts(runId) {
    check(isUuid(runId), 'run id');
    return warnings(byRun.all(runId));
  }
  const guidance = (items) => items.slice(0, 3).map((a) => a.action).join('\n');
  return {
    record: record.immediate,
    alerts,
    guidance: (runId) => guidance(alerts(runId)),
    workflowGuidance(run) {
      check(run?.purpose === 'work' || run?.purpose === 'eval', 'run purpose');
      if (run.purpose === 'eval') return '';
      check(isUuid(run.workflowId), 'workflow id');
      check(name(run.project) && run.project.length <= 256, 'project');
      check(name(run.host), 'host');
      check(isUuid(run.id), 'run id');
      // A suite only one other run has timed may exist on that run's branch alone.
      const rows = latest.all(run.workflowId, run.project, run.host).filter(({ test }) =>
        sharedOrOwn.get({ run: run.id, workflow: run.workflowId, project: run.project, host: run.host, test }).usable === 1);
      return guidance(warnings(rows));
    },
  };
}
