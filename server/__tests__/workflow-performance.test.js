import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { scorePerformance, completionEvidence, measuredTime } from '../pipelines/workflow-performance.js';

const workflowId = randomUUID();
const workflow = { id: workflowId, revision: 1, name: 'Build' };
const stamp = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
const row = (i, extra = {}) => ({
  id: randomUUID(),
  workflowId,
  name: 'Build',
  revision: 1,
  purpose: 'work',
  updatedAt: stamp(i),
  status: 'complete',
  stopReason: null,
  quality: 'verified',
  activeMs: 600000,
  waitMs: 0,
  loops: 0,
  issue: null,
  ...extra,
});
const open = (status, stopReason = null) => ({ status, stopReason, quality: 'open' });
const samples = (n, extra) => Array.from({ length: n }, (_, i) => row(i, extra));
const score = (rows) => scorePerformance(rows, [workflow])[0].card;

it('includes unused definitions and separates historical revisions, evals and same-name identities', () => {
  const groups = scorePerformance(
    [row(1, { purpose: 'eval' }), row(2, { revision: 2 }), row(3, { workflowId: randomUUID() })],
    [workflow],
  );
  expect(groups).toHaveLength(4);
  expect(groups.map((g) => g.card.total).sort()).toEqual([0, 1, 1, 1]);
  expect(score([])).toMatchObject({ level: 'learning', settled: 0, medianActiveMs: null, baselineMs: null });
});

it('keeps interventions and work in flight visible without charging them as failures', () => {
  const rows = [
    open('stopped', 'user'),
    open('running'),
    open('pending'),
    open('needs_input'),
    open('awaiting_approval'),
    open('limit_paused'),
    open('interrupted'),
    open('stopped', 'terminal'),
    open('stopped', 'no_progress'),
    open('error'),
  ].map((r, i) => row(i, r));
  expect(score(rows)).toMatchObject({
    total: 10,
    userStops: 1,
    active: 2,
    waiting: 3,
    interrupted: 1,
    settled: 3,
    completed: 0,
    level: 'watch',
  });
  expect(score([row(1, open('interrupted'))]).level).toBe('watch');
  expect(score([row(1, open('stopped', 'no_progress'))]).level).toBe('watch');
  expect(score([row(1, open('error'))]).level).toBe('watch');
});
it('requires five outcomes, acts below 80%, and watches a failure at the floor', () => {
  expect(score(samples(4)).level).toBe('learning');
  expect(score(samples(5)).level).toBe('stable');
  expect(score([...samples(4), row(5, open('error'))]).level).toBe('watch');
  expect(score([...samples(3), row(5, open('error')), row(4, open('error'))])).toMatchObject({
    level: 'action',
    reason: expect.stringContaining('80%'),
  });
});
it('one quality risk takes precedence over speed, unverified is never stable', () => {
  expect(score(samples(6, { quality: 'unknown' }))).toMatchObject({
    level: 'learning',
    verified: 0,
    unknown: 6,
  });
  expect(score([row(1, { quality: 'risk', issue: 'Deferred checks' })])).toMatchObject({
    level: 'action',
    risks: 1,
  });
  expect(score(samples(5, { activeMs: null, waitMs: null }))).toMatchObject({
    timed: 0,
    medianActiveMs: null,
    level: 'learning',
  });
});
it('compares disjoint windows of ten, sorted newest first and retains older evidence', () => {
  const rows = [
    ...samples(16),
    ...samples(5, { activeMs: 900000, waitMs: 30000, loops: 2 }).map((r, i) => ({
      ...r,
      updatedAt: stamp(16 + i),
    })),
    row(25, open('running')),
  ];
  const [{ card, runs }] = scorePerformance(rows, [workflow]);
  expect(card).toMatchObject({
    total: 22,
    settled: 10,
    completed: 10,
    looped: 5,
    medianActiveMs: 900000,
    medianWaitMs: 30000,
    baselineMs: 600000,
    level: 'watch',
    reason: expect.stringContaining('50%'),
  });
  expect(runs.filter((r) => r.window === 'baseline')).toHaveLength(10);
  expect(
    runs
      .filter((r) => r.window === 'other')
      .map((r) => r.id)
      .sort(),
  ).toEqual([rows[0].id, rows.at(-1).id].sort());
  expect(score(samples(9)).baselineMs).toBeNull();
  expect(score(samples(10)).baselineMs).toBe(600000);
  expect(runs.filter((r) => r.timingWindow === 'current')).toHaveLength(5);
  expect(runs.filter((r) => r.timingWindow === 'baseline')).toHaveLength(5);
  expect(runs.filter((r) => r.timingWindow === 'other')).toHaveLength(12);
  expect(score(samples(15)).baselineMs).toBe(600000);
  expect(score(samples(5, { waitMs: 900000 })).level).toBe('watch');
  expect(score(samples(6, { loops: 2 })).level).toBe('stable');
});
it('counts only clocked intervals, including running and waiting tails, and refuses negative spans', () => {
  const events = ['running', 'needs_input', 'awaiting_approval', 'stopped', 'running'].map((status, i) => ({
    status,
    first: i === 0 ? 1 : 0,
    at: stamp(i),
  }));
  expect(measuredTime(events, stamp(7))).toEqual({ activeMs: 4000, waitMs: 2000 });
  expect(measuredTime(events.slice(1), stamp(7))).toEqual({ activeMs: null, waitMs: null });
  expect(() => measuredTime([events[0], events[3], events[2]], stamp(7))).toThrow(/clock/);
});
it('requires a clean matching final closure, and treats exceptions and later escapes as risks', () => {
  const run = { steps: [{ status: 'complete' }], definition: { closureCapability: 'delivery-v1' } };
  const closure = {
    kind: 'closure',
    snapshotId: 'latest',
    body: { status: 'verified', stage: 'completion' },
  };
  const history = { events: [closure], snapshots: [{ id: 'latest' }], corruptRecords: [] };
  const evidence = (h, urgent = []) => completionEvidence(run, { ...history, ...h }, urgent);
  expect(evidence({})).toEqual({ quality: 'verified', issue: null });
  expect(evidence({ snapshots: [{ id: 'next' }] }).quality).toBe('risk');
  expect(evidence({ corruptRecords: [{}] }).quality).toBe('risk');
  expect(evidence({ events: [] }).quality).toBe('risk');
  expect(evidence({}, ['escapedDefect']).issue).toMatch(/escaped/i);
  expect(
    evidence({ events: [{ ...closure, body: { stage: 'completion', status: 'deferred' } }] }).quality,
  ).toBe('risk');
  run.steps[0].status = 'limit_accepted';
  expect(evidence({}).quality).toBe('risk');
  expect(completionEvidence({ steps: [], definition: {} }, { ...history, events: [] }, []).quality).toBe(
    'unknown',
  );
});

it('rejects missing monitor dependencies and invalid cache identities', async () => {
  const { createPerformanceMonitor, versionKey } = await import('../pipelines/performance-monitor.js');
  const deps = {
    db: { prepare() {}, transaction() {} },
    runs: { get() {}, quality: { readRunHistory() {} } },
    workflows: { list() {} },
    links: { active() {} },
    now: () => stamp(1),
  };
  for (const key of Object.keys(deps))
    expect(() => createPerformanceMonitor({ ...deps, [key]: null })).toThrow(key);
  const entry = { id: randomUUID(), updated: stamp(1), event: 1, snapshot: 1, outcome: 1 };
  for (const key of Object.keys(entry)) expect(() => versionKey({ ...entry, [key]: -1 })).toThrow(key);
  expect(versionKey({ ...entry, event: null, snapshot: null, outcome: null })).toBeTruthy();
});

it('runs at startup and every 30 seconds, isolates failures and stops cleanly', async () => {
  const { vi } = await import('vitest');
  const { startPerformanceMonitor } = await import('../pipelines/performance-monitor.js');
  vi.useFakeTimers();
  try {
    const refresh = vi.fn().mockImplementationOnce(() => {
      throw new Error('private');
    });
    const warn = vi.fn();
    expect(() => startPerformanceMonitor(null, warn)).toThrow('refresh');
    expect(() => startPerformanceMonitor(refresh, null)).toThrow('warn');
    const stop = startPerformanceMonitor(refresh, warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    vi.advanceTimersByTime(30000);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(30000);
    expect(refresh).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('warns on a long live run or repeated recent user stops without counting either as failed', () => {
  const slow = row(7, { ...open('running'), activeMs: 1200000 });
  const [{ card, runs }] = scorePerformance([...samples(5), slow], [workflow]);
  expect(card).toMatchObject({
    level: 'watch',
    settled: 5,
    completed: 5,
    reason: expect.stringContaining('twice'),
  });
  expect(runs.find((r) => r.id === slow.id).issue).toContain('twice');
  expect(score([...samples(5), { ...slow, activeMs: 1199999 }]).level).toBe('stable');
  const stops = [10, 11].map((i) => row(i, open('stopped', 'user')));
  expect(score([...samples(5), ...stops])).toMatchObject({
    level: 'watch',
    settled: 5,
    reason: expect.stringMatching(/user stop/i),
  });
  expect(score([...samples(5), stops[0]]).level).toBe('stable');
  expect(
    score([...samples(5), ...stops, ...samples(5).map((r, i) => ({ ...r, updatedAt: stamp(i + 12) }))]).level,
  ).toBe('stable');
});

it('keeps a single stalled observation from dominating the median or triggering a speed gain', () => {
  const rows = samples(15);
  rows.at(-1).activeMs = 8000000;
  expect(score(rows)).toMatchObject({ medianActiveMs: 600000, baselineMs: 600000, level: 'stable' });
  expect(score(samples(5, { waitMs: 600000 })).level).toBe('stable');
  expect(
    score([
      ...samples(10),
      ...samples(5, { activeMs: 899999 }).map((r, i) => ({ ...r, updatedAt: stamp(i + 10) })),
    ]).level,
  ).toBe('stable');
});
