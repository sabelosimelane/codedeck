import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { validateComponentSnapshot } from '../../shared/component-performance.mjs';
import { componentScores } from '../pipelines/component-performance.js';
import { createRunClock } from '../pipelines/run-clock.js';
import { attributedAgent, createTeamAttribution } from '../pipelines/team-attribution.js';
import { measuredTime, scorePerformance } from '../pipelines/workflow-performance.js';

const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const at = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const blue = { id: uuid(1), name: 'Blue', revision: 1 };
const green = { id: uuid(2), name: 'Green', revision: 1 };
const developer = { id: uuid(3), revision: 1, name: 'Developer', resetCommand: '/clear',
  launchCommand: 'node /tool/codedeck-crew.mjs run --profile demo' };
const reviewer = { ...developer, id: uuid(4), name: 'Reviewer', launchCommand: 'codex' };
const owners = [
  attributedAgent(developer, 'team', blue),
  attributedAgent({ ...developer, revision: 2 }, 'team', { ...blue, revision: 2 }),
  attributedAgent(reviewer, 'team', green),
  attributedAgent(reviewer, 'override'),
  null, // Clock present but no journal entry.
];
const endings = [
  { status: 'complete', quality: 'verified' },
  { status: 'complete', quality: 'risk' },
  { status: 'complete', quality: 'unknown' },
  { status: 'error', quality: 'open' },
  { status: 'stopped', stopReason: 'terminal', quality: 'open' },
  { status: 'stopped', stopReason: 'no_progress', quality: 'open' },
  { status: 'stopped', stopReason: 'user', reportDelivered: true, quality: 'verified' },
];

let db, journal, readClock;
beforeEach(() => {
  db = new Database(':memory:');
  db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY, current_step_index INTEGER, steps TEXT, status TEXT, updated_at TEXT)');
  journal = createTeamAttribution(db);
  readClock = createRunClock(db);
});
afterEach(() => db.close());

// Known durations are the oracle. Feed only state transitions to the real SQLite clock.
// Every instance starts at the same time so a join on time alone would cross-charge runs.
function generate(seed, first, retry, last, ending) {
  const id = uuid(seed + 100);
  const parts = [
    { step: 0, attempt: 1, agent: first, active: 10 + seed, wait: 3, error: seed % 2 === 0 },
    { step: 0, attempt: 2, agent: retry, active: 23, wait: seed + 7, error: false },
    { step: 1, attempt: 1, agent: last, active: 35, wait: 0, error: ending.quality === 'open' },
  ];
  const steps = [
    { name: 'Build', role: 'Developer', agent: first ?? owners[0] },
    { name: 'Verify', role: 'Verifier', agent: last ?? owners[2] },
  ];
  const run = { id, definition: { steps }, steps: [{ attempt: 0 }, { attempt: 0 }] };
  db.prepare('INSERT INTO pipeline_runs VALUES(?,0,?,?,?)').run(id, JSON.stringify(run.steps), 'pending', at(0));
  journal.save(id, journal.prepare(run, { team: blue, mixed: true, workload: 'a'.repeat(64) }));
  const update = db.prepare('UPDATE pipeline_runs SET current_step_index=?, steps=?, status=?, updated_at=? WHERE id=?');
  let elapsed = 0;
  for (const p of parts) {
    run.currentStepIndex = p.step;
    run.steps[p.step].attempt = p.attempt;
    const emit = (status, duration) => {
      update.run(p.step, JSON.stringify(run.steps), status, at(elapsed), id);
      elapsed += duration;
    };
    emit('running', p.active - 1);
    if (p.agent) {
      steps[p.step].agent = p.agent;
      journal.recordAttempt(run);
      journal.recordAttempt(run); // Reattachment is idempotent.
    }
    if (p.wait) emit(p.attempt === 1 ? 'needs_input' : 'awaiting_approval', p.wait);
    emit('running', 1);
    if (p.step === 0 && p.error) emit('error', 100);
    if (p.step === 1) emit(ending.status, 0);
  }
  const events = readClock(id);
  const outcome = { id, stopReason: null, reportDelivered: false, ...ending, ...measuredTime(events, at(elapsed)) };
  const record = { outcome, events, steps, history: journal.participation(id) };
  return { parts, record };
}

const sum = (parts, key) => parts.reduce((n, p) => n + p[key], 0);
function evidence(parts) {
  return {
    medianActiveMs: sum(parts, 'active'), medianWaitMs: sum(parts, 'wait'),
    errors: Number(parts.some(p => p.error)), repeated: Number(parts.some(p => p.attempt > 1)),
  };
}

it.each(endings)('conserves time and isolates failures across assignments ending in $status / $quality', ending => {
  let seed = 0;
  for (const first of owners) for (const retry of owners) for (const last of owners) {
    const { record, parts } = generate(seed++, first, retry, last, ending);
    const data = componentScores('Delivery', [record]);
    validateComponentSnapshot({ asOf: at(1000), data });
    const expected = new Map([['0', parts], ['6:' + record.outcome.id, parts],
      ['1:00', parts.slice(0, 2)], ['1:01', parts.slice(2)]]);
    for (const p of parts) {
      const a = p.agent?.assignment;
      const ids = [a ? '2:' + p.agent.id + ':' + a.agentRevision : '4'];
      if (a?.teamId) ids.push('3:' + a.teamId + ':' + a.teamRevision);
      for (const key of ids) {
        if (!expected.has(key)) expected.set(key, []);
        expected.get(key).push(p);
      }
    }
    expect(data.map(row => row.id).sort()).toEqual([...expected.keys()].sort());
    for (const row of data) {
      expect(row, 'scenario ' + seed + ' / ' + row.id).toMatchObject({
        ...evidence(expected.get(row.id)), timed: 1, settled: 1, runIds: [record.outcome.id],
        completed: Number(ending.quality !== 'open'), verified: Number(ending.quality === 'verified'),
        risks: Number(ending.quality === 'risk'), unknown: Number(ending.quality === 'unknown'),
      });
    }
    expect(journal.get(record.outcome.id).attempts.map(a => a.activeMs))
      .toEqual(parts.filter(p => p.agent).map(p => p.active));
  }
});

it('takes medians of instance totals across overlapping runs and excludes missing clocks from timing alone', () => {
  const records = [0, 10, 20].map(seed => generate(seed, owners[0], owners[0], owners[0], endings[0]).record);
  records[2].events = [];
  Object.assign(records[2].outcome, measuredTime([], at(1000)));
  const data = componentScores('Delivery', records);
  for (const kind of ['workflow', 'team', 'crew']) {
    expect(data.find(row => row.kind === kind)).toMatchObject({
      settled: 3, repeated: 3, verified: 3, timed: 2, medianActiveMs: 73, medianWaitMs: 15,
    });
  }
  for (const record of records) {
    const selected = componentScores('Delivery', records, record.outcome.id);
    expect(selected.every(row => row.settled === 1 && row.runIds[0] === record.outcome.id)).toBe(true);
    expect(selected.find(row => row.kind === 'team')).toMatchObject({
      medianActiveMs: record.outcome.activeMs, medianWaitMs: record.outcome.waitMs,
    });
  }
});

it('counts two handoff timeouts only at Verify in the latest ten settled outcomes', () => {
  const workflow = { id: uuid(30), name: 'Delivery', revision: 1 };
  const scenarios = [
    ...Array(10).fill(endings[0]), endings[3], endings[3],
    { status: 'stopped', stopReason: 'user' }, { status: 'interrupted' },
    { status: 'running' }, { status: 'needs_input' },
  ];
  const records = scenarios.map((ending, i) => {
    // Odd seeds have no recovered Build error.
    const { record } = generate(2 * i + 1, owners[0], owners[0], owners[2], ending);
    Object.assign(record.outcome, {
      workflowId: workflow.id, name: workflow.name, stepName: 'Verify', revision: 1, purpose: 'work',
      mode: 'delivery', updatedAt: at(1000 + i), exceptions: [], findings: 0, loops: 0, issue: null,
      error: ending.status === 'error' ? 'Handoff timed out' : null,
    });
    return record;
  });
  const [group] = scorePerformance(records.map(r => r.outcome), [workflow]);
  const expected = records.slice(2, 12).reverse().map(r => r.outcome.id);
  expect(group.card).toMatchObject({
    settled: 10, completed: 8, verified: 8, interrupted: 1, userStops: 1, active: 1, waiting: 1,
  });
  expect(group.card.incidents.filter(i => i.cause === 'agent').map(i => i.runId)).toEqual(expected.slice(0, 2));
  const selected = group.runs.filter(r => r.window === 'current').map(outcome => ({
    ...records.find(r => r.outcome.id === outcome.id), outcome,
  }));
  const data = componentScores(workflow.name, selected);
  validateComponentSnapshot({ asOf: at(2000), data });
  for (const [id, errors] of [
    ['0', 2], ['1:00', 0], ['1:01', 2], ['2:' + developer.id + ':1', 0],
    ['2:' + reviewer.id + ':1', 2], ['3:' + blue.id + ':1', 0], ['3:' + green.id + ':1', 2],
  ]) {
    expect(data.find(row => row.id === id)).toMatchObject({
      settled: 10, completed: 8, verified: 8, errors, runIds: expected,
    });
  }
});

it.each([
  ['agentId', attributedAgent(reviewer, 'team', blue)],
  ['agentRevision', attributedAgent({ ...developer, revision: 2 }, 'team', blue)],
  ['teamId', attributedAgent(developer, 'team', green)],
  ['teamRevision', attributedAgent(developer, 'team', { ...blue, revision: 2 })],
])('rejects a conflicting %s on an occupied attempt instead of charging the previous assignment', (field, agent) => {
  const { record } = generate(0, owners[0], owners[1], owners[2], endings[0]);
  const id = record.outcome.id;
  const run = { id, currentStepIndex: 0, steps: [{ attempt: 1 }],
    definition: { steps: [{ name: 'Build', role: 'Developer', agent }] } };
  expect(() => journal.recordAttempt(run)).toThrow(new RegExp(id + '.*attempt.*' + field));
  expect(journal.participation(id)).toEqual(record.history);
});
