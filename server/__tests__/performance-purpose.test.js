import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { scorePerformance } from '../pipelines/workflow-performance.js';
import { validatePerformanceRun, validatePerformanceCard } from '../../shared/workflow-performance.mjs';
import * as monitor from '../pipelines/performance-monitor.js';

const workflow = { id: randomUUID(), name: 'Analysis', revision: 1 };
const row = (extra = {}) => ({
  id: randomUUID(),
  workflowId: workflow.id,
  name: workflow.name,
  revision: 1,
  purpose: 'work',
  stepName: 'Check',
  status: 'complete',
  stopReason: null,
  updatedAt: '2026-12-20T08:40:00.000Z',
  quality: 'verified',
  issue: null,
  loops: 0,
  activeMs: 10,
  waitMs: 0,
  mode: 'delivery',
  reportDelivered: false,
  exceptions: [],
  findings: 0,
  ...extra,
});
const score = (...rows) => scorePerformance(rows, [workflow])[0];
const replay = {
  mode: 'replay',
  purpose: 'eval',
  status: 'stopped',
  stopReason: 'user',
  reportDelivered: true,
};
const exception = { id: 'owner.test', kind: 'owner', state: 'open', label: 'External validation' };
it('keeps successful replay stops in evaluation only, preserving their raw status and excluding real cancellations', () => {
  const groups = scorePerformance(
    [
      ...Array.from({ length: 6 }, () => row(replay)),
      row({ ...replay, reportDelivered: false, quality: 'open' }),
    ],
    [workflow],
  );
  expect(groups).toHaveLength(1);
  const [{ card, runs }] = groups;
  expect(card).toMatchObject({
    level: 'stable',
    mode: 'replay',
    completed: 6,
    verified: 6,
    settled: 6,
    userStops: 1,
    purpose: 'eval',
    incidents: [],
  });
  expect(card.kaizen.bottleneck).not.toMatch(/user stops/i);
  expect(runs.filter((r) => r.reportDelivered)).toHaveLength(6);
  for (const r of runs) {
    expect(r.status).toBe('stopped');
    validatePerformanceRun(r);
  }
});
it('requires a frozen read-only one-round benchmark and matching final report audit', () => {
  const test = {
    readOnly: true,
    prompt: 'Frozen historical benchmark. Test',
    testCapability: 'test-v1',
    repeat: { max: 1 },
  };
  const run = {
    id: randomUUID(),
    definition: { steps: [test] },
    status: 'stopped',
    stopReason: 'user',
    steps: [{ attempt: 2, iteration: 1 }],
    currentStepIndex: 0,
  };
  const data = ['stop', 'limit_reached', 'verification_report', 'signal_accepted'].map((kind, i) => ({
    kind,
    detail: i === 3 ? 'CONTINUE' : 'recorded',
    attempt: 2,
    pass: 1,
  }));
  const audit = { auditPage: () => ({ data }) };
  expect(monitor.isReplay(run.definition.steps)).toBe(true);
  for (const patch of [{ readOnly: false }, { prompt: 'Deliver feature replay' }, { repeat: { max: 2 } }])
    expect(monitor.isReplay([{ ...test, ...patch }])).toBe(false);
  expect(monitor.deliveredReplay(run, audit)).toBe(true);
  data[2].attempt = 1;
  expect(monitor.deliveredReplay(run, audit)).toBe(false);
  data.splice(2, 1);
  expect(monitor.deliveredReplay(run, audit)).toBe(false);
});
it.each([
  ['Individual quota reached', 'provider'],
  ['PROOF evidence must be a safe project-relative file path', 'verification'],
  ['The agent exited during step Test', 'agent'],
  ['Terminal connection failed', 'infrastructure'],
  ['Unexpected step failure', 'workflow'],
])('attributes %s without returning the private error', (message, cause) => {
  const group = score(row({ status: 'error', quality: 'open', error: message + ' PRIVATE' }));
  expect(group.card.incidents[0].cause).toBe(cause);
  expect(JSON.stringify(group)).not.toContain('PRIVATE');
});
it('keeps report findings separate from report reliability and accounts for exceptions', () => {
  const report = score(
    row({ mode: 'report', findings: 3, reportDelivered: true }),
    row({ mode: 'report', findings: 2, quality: 'risk', issue: 'Report mismatch' }),
  );
  expect(report.card).toMatchObject({
    mode: 'report',
    findings: 5,
    verified: 1,
    risks: 1,
    incidents: [{ cause: 'verification', reason: 'Report mismatch' }],
  });
  const { card, runs } = score(
    row({
      exceptions: [exception, { ...exception, id: 'fixed', state: 'resolved' }],
      quality: 'risk',
      issue: 'Deferred checks',
    }),
  );
  expect(card).toMatchObject({ openExceptions: 1, resolvedExceptions: 1, level: 'deferred', incidents: [] });
  expect(runs[0].exceptions).toHaveLength(2);
});
it.each(['mode', 'findings', 'openExceptions', 'resolvedExceptions'])('guards card %s', (key) => {
  expect(() => validatePerformanceCard({ ...score(row()).card, [key]: null })).toThrow(key);
});
it('guards alert cause', () => {
  const { card } = score(row({ status: 'error', error: 'Failed', quality: 'open' }));
  expect(() =>
    validatePerformanceCard({ ...card, incidents: [{ ...card.incidents[0], cause: 'other' }] }),
  ).toThrow('cause');
});
it.each(['reportDelivered', 'exceptions', 'findings'])('guards run %s', (key) => {
  expect(() => validatePerformanceRun({ ...score(row()).runs[0], [key]: null })).toThrow(key);
});
it.each(['id', 'label', 'kind', 'state'])('guards exception %s', (key) => {
  expect(() =>
    validatePerformanceRun({ ...score(row()).runs[0], exceptions: [{ ...exception, [key]: null }] }),
  ).toThrow(key);
});

it('keeps stop history but clears the repeated-stop warning for a proven later retry only', () => {
  const stopped = row({
    taskId: randomUUID(),
    project: 'one',
    inputIdentity: 'abc',
    status: 'stopped',
    stopReason: 'user',
    quality: 'open',
  });
  const other = { ...stopped, id: randomUUID(), taskId: randomUUID() };
  const retry = row({
    taskId: stopped.taskId,
    project: 'one',
    inputIdentity: 'abc',
    createdAt: '2026-12-20T09:00:00Z',
    updatedAt: '2026-12-20T10:00:00Z',
    revision: 2,
  });
  const result = score(stopped, other, retry);
  expect(result.card).toMatchObject({ userStops: 2, incidents: [], level: 'learning' });
  expect(result.card.kaizen.bottleneck).not.toContain('Repeated user stops');
  expect(result.runs.find((r) => r.id === stopped.id).issue).toContain('Later completion');
  for (const change of [
    { quality: 'unknown' },
    { quality: 'risk', issue: 'Missing review' },
    { taskId: null },
    { purpose: 'eval' },
    { project: 'two' },
    { inputIdentity: 'def' },
    { createdAt: '2026-12-20T07:00:00Z' },
  ])
    expect(score(stopped, other, { ...retry, ...change }).card.level).toBe('watch');
});
