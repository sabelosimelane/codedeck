import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { it, expect, beforeEach, afterEach } from 'vitest';
import { createTestTiming, TEST_TIMING_GUIDANCE } from '../pipelines/test-timing.js';

let db, timing;
const workflowId = randomUUID();
const run = (extra = {}) => ({
  id: randomUUID(),
  purpose: 'work',
  project: 'Lab',
  workflowId,
  host: 'local',
  steps: [{ attempt: 1, iteration: 1 }],
  ...extra,
});
const line = (durationMs, test = 'lab.browser') => 'TIMING ' + JSON.stringify({ test, durationMs });
beforeEach(() => {
  db = new Database(':memory:');
  timing = createTestTiming(db);
});
afterEach(() => db.close());

it('flags strictly over twice the prior median and provides focused investigation evidence', () => {
  expect(TEST_TIMING_GUIDANCE).toContain('TIMING {');
  for (const ms of [40000, 50000, 60000]) expect(timing.record(run(), 0, line(ms))).toEqual([]);
  const r = run();
  const note = ['SUITE Lab | test | exit 0', line(380000), line(1, 'lab.fast')].join('\r\n');
  const alerts = timing.record(r, 0, note);
  expect(alerts).toEqual([
    {
      test: 'lab.browser',
      durationMs: 380000,
      baselineMs: 50000,
      samples: 3,
      stepIndex: 0,
      attempt: 1,
      action: expect.stringMatching(/investigate/i),
    },
  ]);
  const resumed = createTestTiming(db);
  expect(resumed.record(r, 0, note)).toEqual(alerts);
  expect(resumed.alerts(r.id)).toEqual(alerts);
  expect(resumed.guidance(r.id)).toMatch(/lab.browser.*380000.*50000/);
  r.steps[0].iteration++;
  expect(timing.record(r, 0, line(50000))).toEqual([]);
  expect(timing.alerts(r.id)).toEqual([]);
  expect(timing.guidance(r.id)).toBe('');
});

it('isolates host, workflow, project, suite, eval and duplicate captures; supports repeated rounds', () => {
  for (const extra of [
    { host: 'other' },
    { workflowId: randomUUID() },
    { project: 'Other' },
    { purpose: 'eval' },
  ])
    expect(timing.record(run(extra), 0, line(1))).toEqual([]);
  const r = run();
  for (let i = 0; i < 6; i++) timing.record(r, 0, line(10));
  expect(timing.record(run(), 0, line(1000))).toEqual([]);
  r.steps[0].attempt++;
  timing.record(r, 0, line(10));
  expect(timing.record(run(), 0, line(20))).toEqual([]);
  expect(timing.record(run(), 0, line(31))[0].samples).toBe(4);
  expect(timing.record(run(), 0, line(1000, 'other'))).toEqual([]);
  expect(timing.record(run(), 0, 'Legacy note')).toEqual([]);
});

it('bounds history to ten prior samples and never counts duplicate captures', () => {
  for (let i = 0; i < 12; i++) timing.record(run(), 0, line(10));
  const r = run();
  expect(timing.record(r, 0, line(21))[0].samples).toBe(10);
  expect(() => timing.record(r, 0, line(22))).toThrow(/changed/i);
});

it('rejects malformed timing fields atomically without printing note content', () => {
  for (const note of [
    null,
    'TIMING',
    'TIMING secretValue',
    'TIMING null',
    line(0),
    line(1.1),
    line('5'),
    line(-1),
    line(86400001),
    line(1, null),
    line(1, ''),
    line(1, 'a '.repeat(100)),
    line(1, '../file'),
    'TIMING {"test":"x","durationMs":2,"extra":1}',
    line(1) + '\n' + line(2),
  ]) {
    expect(() => timing.record(run(), 0, note)).toThrow(/^TIMING (?!.*secretValue)/);
  }
  expect(db.prepare('SELECT count(*) AS n FROM workflow_test_timings').get().n).toBe(0);
});

it('checks all input identifiers, measurement identity and persisted fields', () => {
  expect(() => createTestTiming(null)).toThrow();
  expect(() => timing.alerts(null)).toThrow();
  for (const extra of [
    { id: 'bad' },
    { purpose: 'other' },
    { project: null },
    { host: '' },
    { workflowId: null },
    { steps: null },
    { steps: [{ attempt: 0, iteration: 1 }] },
    { steps: [{ attempt: 1, iteration: 0 }] },
  ]) {
    expect(() => timing.record(run(extra), 0, line(1))).toThrow();
  }
  expect(() => timing.record(run(), -1, line(1))).toThrow();
  for (const [key, value] of Object.entries({
    project: '',
    workflow: 'bad',
    host: '',
    step: -1,
    attempt: 0,
    pass: 0,
    test: 'invalid name',
    duration: 0,
  })) {
    const r = run({ workflowId: randomUUID() });
    timing.record(r, 0, line(10));
    db.prepare('UPDATE workflow_test_timings SET ' + key + '=? WHERE run=?').run(value, r.id);
    expect(() => timing.alerts(r.id), key).toThrow();
  }
});

it('bounds a single note and the prompt size', () => {
  const note = (n, ms) => Array.from({ length: n }, (_, i) => line(ms, 'suite' + i)).join('\n');
  expect(() => timing.record(run(), 0, note(65, 1))).toThrow();
  for (let i = 0; i < 3; i++) timing.record(run(), 0, note(64, 1));
  const r = run();
  expect(timing.record(r, 0, note(64, 3))).toHaveLength(64);
  expect(timing.guidance(r.id).length).toBeLessThan(1000);
});

it('carries the latest slow suite into the next comparable work run until recovery', () => {
  for (const ms of [10, 11, 12, 23]) timing.record(run(), 0, line(ms));
  expect(timing.workflowGuidance(run())).toContain('Investigate lab.browser');
  for (const other of [{host:'Remote'}, {workflowId:randomUUID()}, {project:'Other'}, {purpose:'eval'}])
    expect(timing.workflowGuidance(run(other))).toBe('');
  for (const bad of [{host:null}, {workflowId:3}, {project:''}, {purpose:'unknown'}])
    expect(() => timing.workflowGuidance(run(bad))).toThrow(/TIMING/);
  timing.record(run(), 0, line(12));
  expect(timing.workflowGuidance(run())).toBe('');
});

it('does not send a run after a suite that only one other run ever timed: it may exist on that branch alone', () => {
  const other = run();
  for (const [i, ms] of [10, 11, 12, 40].entries()) {
    other.steps[0].attempt = i + 1;
    timing.record(other, 0, line(ms));
  }
  expect(timing.workflowGuidance(other)).toContain('Investigate lab.browser');
  expect(timing.workflowGuidance(run())).toBe('');
  // Once a second run has timed it, it is shared.
  const second = run();
  timing.record(second, 0, line(41));
  expect(timing.workflowGuidance(run())).toContain('Investigate lab.browser');
});
