import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { scorePerformance, scorePeriod, completionEvidence, measuredTime } from '../pipelines/workflow-performance.js';
import { validatePerformanceCard, validatePerformanceRun } from '../../shared/workflow-performance.mjs';

const workflowId = randomUUID();
const workflow = { id: workflowId, revision: 1, name: 'Build' };
const stamp = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
const row = (i, extra = {}) => ({
  id: randomUUID(),
  workflowId,
  name: 'Build',
  stepName: 'Develop',
  revision: 1,
  purpose: 'work',
  updatedAt: stamp(i),
  mode: 'delivery',
  reportDelivered: false,
  exceptions: [],
  findings: 0,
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

it('scores every settled run in the period with inclusive start and exclusive end', () => {
  const rows = samples(38);
  const period = { from: stamp(0), to: stamp(38) };
  const [group] = scorePeriod(rows, [workflow], period);
  expect(group.card).toMatchObject({ total: 38, settled: 38, completed: 38, timed: 38, baselineMs: null });
  expect(group.runs.every((run) => run.window === 'current' && run.timingWindow === 'current')).toBe(true);
  for (const key of ['bottleneck', 'hypothesis', 'target', 'followUp'])
    expect(group.card.kaizen[key]).not.toMatch(/38\/10/);
  expect(score(rows).settled).toBe(10);
  expect(scorePeriod(rows, [workflow], { from: stamp(1), to: stamp(2) })[0].runs.map((r) => r.updatedAt)).toEqual([stamp(1)]);
  expect(scorePeriod(rows, [workflow], { from: null, to: stamp(1) })[0].card.total).toBe(1);
  expect(scorePeriod(rows, [workflow], { from: stamp(37), to: null })[0].card.total).toBe(1);
  expect(() => scorePeriod(rows, [workflow], { from: null, to: null })).toThrow(/from/);
  expect(() => scorePeriod(rows, [workflow], { from: 'bad', to: null })).toThrow(/from/);
});

it('compares whole revisions in a period and keeps the targets on their latest ten', () => {
  // The earlier revision failed at times, so its target counts verified outcomes out of ten.
  const earlier = [...samples(6), ...samples(3, open('error'))].map((r) => ({ ...r, updatedAt: stamp(1) }));
  const later = samples(38).map((r, i) => ({ ...r, revision: 2, updatedAt: stamp(i + 10) }));
  const period = (from) => scorePeriod([...earlier, ...later], [workflow], { from, to: null });
  const { kaizen } = period(stamp(0)).find((g) => g.card.revision === 2).card;
  expect(kaizen).toMatchObject({ previousRevision: 1, verdict: 'improved' });
  expect(kaizen.assessment).toContain('Completed 6/9 → 38/38');
  expect(kaizen.followUp).toContain('10/10 outcomes verified');

  // Without the earlier revision's runs in the period there is nothing to compare with.
  const alone = period(stamp(10));
  expect(alone.find((g) => g.card.revision === 1).card.total).toBe(0);
  expect(alone.find((g) => g.card.revision === 2).card.kaizen).toMatchObject({
    previousRevision: null,
    verdict: 'baseline',
    assessment: 'No earlier revision with runs in this time frame.',
  });
});

it('recognizes a recovered stop using a completion after the period', () => {
  const identity = { taskId: 'sample-task', project: 'sample-project', inputIdentity: 'sample-input' };
  const stopped = row(1, { ...identity, status: 'stopped', stopReason: 'user', quality: 'open' });
  const completed = row(3, { ...identity, createdAt: stamp(2) });
  const [group] = scorePeriod([stopped, completed], [workflow], { from: stamp(0), to: stamp(2) });
  expect(group.card.total).toBe(1);
  expect(group.runs[0].issue).toBe('Later completion on the same task');
});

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
  expect(score([row(1, { quality: 'risk', issue: 'Missing review' })])).toMatchObject({
    level: 'action',
    risks: 1,
  });
  expect(score(samples(5, { activeMs: null, waitMs: null }))).toMatchObject({
    timed: 0,
    medianActiveMs: null,
    level: 'learning',
  });
});
it('distinguishes accepted deferrals in the current window without counting them as verified', () => {
  const deferred = row(3, { quality: 'risk', issue: 'Deferred checks' });
  const card = score([deferred, row(4, open('running')), ...samples(2, open('stopped', 'user'))]);
  expect(card).toMatchObject({
    level: 'deferred',
    risks: 1,
    completed: 1,
    verified: 0,
    reason: expect.stringMatching(/left for the owner/i),
  });
  expect(validatePerformanceCard(card)).toBe(card);
  const other = row(0, { quality: 'risk', issue: 'Missing review' });
  const newer = Array.from({ length: 10 }, (_, i) =>
    row(i + 1, { quality: 'risk', issue: 'Deferred checks' }),
  );
  expect(score([other, ...newer]).level).toBe('deferred');
  expect(score([deferred, row(5)]).level).toBe('deferred');
  expect(score([deferred, other]).level).toBe('action');
  expect(score([deferred, row(5, { quality: 'unknown' })]).level).toBe('action');
  for (const status of ['error', 'interrupted', 'needs_input'])
    expect(score([deferred, row(5, open(status))]).level).toBe('action');
  expect(score([deferred, ...samples(2), ...samples(2, open('error'))])).toMatchObject({
    level: 'action',
    reason: expect.stringContaining('80%'),
  });
});

it('keeps independent risks visible even on a deferred closure', () => {
  const run = { steps: [], definition: { closureCapability: 'delivery-v1' } };
  const closure = {
    kind: 'closure',
    snapshotId: 'latest',
    body: { status: 'deferred', stage: 'completion', deferrals: ['paired'] },
  };
  const level = (event, urgent = []) => {
    const history = { events: [event], snapshots: [{ id: 'latest' }], corruptRecords: [] };
    return score([row(1, completionEvidence(run, history, urgent))]).level;
  };
  expect(level(closure)).toBe('deferred');
  expect(level({ ...closure, snapshotId: 'older' })).toBe('action');
  expect(level({ ...closure, body: { ...closure.body, stage: 'test' } })).toBe('action');
  for (const urgent of ['proofGap', 'highRisk', 'missedReview', 'escapedDefect'])
    expect(level(closure, [urgent])).toBe('action');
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
    health: () => ({ stalled: false, noProgress: false }),
    now: () => stamp(1),
  };
  for (const key of Object.keys(deps))
    expect(() => createPerformanceMonitor({ ...deps, [key]: null })).toThrow(key);
  const entry = { id: randomUUID(), updated: stamp(1), event: 1, snapshot: 1, outcome: 1, note: 1 };
  for (const key of Object.keys(entry)) expect(() => versionKey({ ...entry, [key]: -1 })).toThrow(key);
  expect(versionKey({ ...entry, event: null, snapshot: null, outcome: null })).toBeTruthy();
});

it('runs at startup and every 10 seconds, isolates failures and stops cleanly', async () => {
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
    vi.advanceTimersByTime(10000);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(10000);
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

const change = (prior, current) =>
  scorePerformance([...current.map((r) => ({ ...r, revision: 4 })), ...prior], [])[0].card.kaizen;

it('links only preceding observed revisions in the same workflow and purpose, even out of order', () => {
  const groups = scorePerformance(
    [
      row(5, { revision: 6 }),
      row(2, { revision: 2 }),
      row(4, { revision: 4, purpose: 'eval' }),
      row(1),
      row(3, { revision: 3, workflowId: randomUUID() }),
    ],
    [{ ...workflow, revision: 5 }],
  );
  expect(groups.map((g) => g.card.kaizen.previousRevision)).toEqual([2, 2, 1, null, null, null]);
  expect(score([]).kaizen).toMatchObject({ previousRevision: null, verdict: 'baseline' });
  for (const { card } of groups) {
    for (const field of ['bottleneck', 'hypothesis', 'target', 'assessment']) {
      expect(card.kaizen[field]).toMatch(/\S/);
    }
  }
});

it('proposes a measurable stop experiment even when the only prior outcomes were cancellations', () => {
  const stops = samples(2, open('stopped', 'user'));
  const advice = change(stops, [...stops, row(3, open('running'))]);
  expect(advice).toMatchObject({
    verdict: 'learning',
    previousRevision: 1,
    bottleneck: /user stop/i,
    target: /5/,
  });
  expect(advice.hypothesis).toMatch(/launch/i);
});

it('counts escapes and loop rounds outside recent outcomes and blocks a speed win with escapes', () => {
  const history = [
    row(-1, { quality: 'risk', issue: 'Confirmed escaped defect', loops: 3 }),
    ...samples(10, { loops: 2, activeMs: 420000 }),
  ];
  expect(change(samples(5), history)).toMatchObject({
    escapes: 1,
    loopRounds: 23,
    verdict: 'mixed',
    bottleneck: /escape/i,
  });
});

it('uses five settled outcomes per side and ten percentage points, excluding manual stops', () => {
  const failed = row(10, open('error'));
  expect(change(samples(4), samples(5)).verdict).toBe('learning');
  expect(change(samples(5), samples(4)).verdict).toBe('learning');
  expect(change([...samples(9), failed], samples(5)).verdict).toBe('improved');
  expect(change(samples(5), [...samples(9), failed]).verdict).toBe('regressed');
  expect(change(samples(5), [...samples(5), row(9, open('stopped', 'user'))]).verdict).toBe('steady');
});

it('requires five timed completions per side and a 20 percent change for speed comparisons', () => {
  for (const [activeMs, expected] of [
    [480000, 'improved'],
    [480001, 'steady'],
    [719999, 'steady'],
    [720000, 'regressed'],
  ]) {
    expect(change(samples(5), samples(5, { activeMs })).verdict).toBe(expected);
  }
  const sparse = [...samples(4), row(5, { activeMs: null, waitMs: null })];
  expect(change(sparse, samples(5, { activeMs: 200000 })).verdict).toBe('steady');
  expect(change(samples(5, { activeMs: 200000 }), sparse).verdict).toBe('steady');
  expect(change(samples(5, { activeMs: 0 }), samples(5)).verdict).toBe('steady');
});

it('exposes a speed and verification tradeoff and withholds wins on incomplete evidence', () => {
  const fast = samples(5, { activeMs: 420000 });
  fast[0].quality = 'risk';
  expect(change(samples(5), fast).verdict).toBe('mixed');
  fast[0].quality = 'unknown';
  expect(change(samples(5, { quality: 'unknown' }), fast).verdict).toBe('mixed');
  expect(change(samples(5), samples(5, { quality: 'unknown' })).verdict).toBe('regressed');
});

it('checks the previous stop target over the latest updated runs independently of the verdict', () => {
  const stops = samples(2, open('stopped', 'user'));
  expect(score(stops).kaizen.followUp).toMatch(/No prior target/);
  expect(change(stops, samples(4)).followUp).toMatch(/Pending.*4\/5/);
  expect(change(stops, [...samples(4), row(8, open('running'))]).followUp).toMatch(/Pending/);
  const gain = change(stops, [...stops, ...samples(5).map((r, i) => ({ ...r, updatedAt: stamp(i + 3) }))]);
  expect(gain.verdict).toBe('learning');
  expect(gain.followUp).toMatch(/Target met.*0 user stops.*adoption unconfirmed/i);
  expect(change(stops, [...stops, ...samples(3)]).followUp).toMatch(/Target missed.*2 user stops/);
});

it('measures the selected quality target against the correct evidence window', () => {
  const escape = row(20, { quality: 'risk', issue: 'Confirmed escaped defect' });
  const risk = row(21, { quality: 'risk', issue: 'Deferred checks' });
  const failure = row(22, open('error'));
  expect(change([escape], samples(5)).followUp).toMatch(/Target met.*0 escapes/);
  expect(change([escape], [...samples(5), escape]).followUp).toMatch(/Target missed.*1 escape/);
  expect(change([risk], samples(9)).followUp).toMatch(/Pending.*9\/10/);
  expect(change([risk], [...samples(9), risk]).followUp).toMatch(/Target missed/);
  expect(change([failure], [...samples(8), failure, row(23, open('error'))]).followUp).toMatch(
    /Target met.*8\/10/,
  );
  expect(change(samples(5, { quality: 'unknown' }), samples(5)).followUp).toMatch(/Target met.*5\/5/);
  expect(
    change([row(1, open('interrupted'))], [...samples(4), row(8, open('interrupted'))]).followUp,
  ).toMatch(/Target missed/);
});

it('checks clock coverage, owner wait and relative execution against verification guardrails', () => {
  expect(change(samples(1), samples(5)).followUp).toMatch(/Target met.*5\/5/);
  expect(change(samples(1), samples(5, { quality: 'unknown' })).followUp).toMatch(/Target missed/);
  const waiting = samples(5, { waitMs: 700000 });
  expect(change(waiting, samples(5, { waitMs: 600000 })).followUp).toMatch(/Target met.*wait/);
  expect(change(waiting, waiting).followUp).toMatch(/Target missed/);
  expect(change(samples(5), samples(5, { activeMs: 480000 })).followUp).toMatch(/Target met/);
  expect(change(samples(5), samples(5, { activeMs: 480001 })).followUp).toMatch(/Target missed/);
  expect(change(samples(5), samples(5, { activeMs: 480000, quality: 'unknown' })).followUp).toMatch(
    /Target missed/,
  );
  expect(change(samples(5, { activeMs: 0 }), samples(5)).followUp).toMatch(/Pending/);
});

it('surfaces actionable live incidents even with no baseline and keeps history distinct', () => {
  const base = row(3, { ...open('running'), stepName: 'Verify', revision: 2 });
  for (const [details, reason] of [
    [{ activeMs: 7200000 }, /2 hours/],
    [{ stalled: true }, /screen/],
    [{ noProgress: true }, /progress/],
    [{ consecutiveAttempts: 3 }, /attempts/],
  ]) {
    const c = scorePerformance([{ ...base, ...details }], [workflow]).find((g) => g.card.revision === 2).card;
    expect(c).toMatchObject({
      currentRevision: false,
      level: 'watch',
      incidents: [
        {
          runId: base.id,
          step: 'Verify',
          reason: expect.stringMatching(reason),
          action: expect.any(String),
          live: true,
        },
      ],
    });
    expect(validatePerformanceCard(c)).toBe(c);
  }
  expect(
    score([{ ...base, revision: 1, activeMs: 7199999, consecutiveAttempts: 2, loops: 12 }]),
  ).toMatchObject({ currentRevision: true, level: 'learning', incidents: [] });
});

it('reports an active time budget pause as a budget incident', () => {
  const [{ card, runs }] = scorePerformance([row(1, open('stopped', 'active_time_budget'))], [workflow]);
  expect(validatePerformanceRun(runs[0])).toBe(runs[0]);
  expect(card.incidents).toMatchObject([{ reason: 'Active time budget reached' }]);
  expect(validatePerformanceCard(card)).toBe(card);
});

it('keeps multi-cause incidents, repeated failures and confirmed no-progress stops explicit', () => {
  const failures = samples(2, { ...open('error'), stepName: 'Develop' });
  const card = score([
    ...failures,
    row(4, { ...open('stopped', 'no_progress'), stepName: 'Verify' }),
    row(5, { ...open('needs_input'), stepName: 'Test' }),
    row(6, { quality: 'risk', issue: 'Deferred checks' }),
  ]);
  expect(card.incidents).toHaveLength(4);
  // A repeat must not create a second notification for the original error.
  expect(card.incidents.find((i) => i.runId === failures[0].id).reason).toBe('Step failed');
  expect(card.incidents.find((i) => i.runId === failures[1].id).reason).toContain('Repeated');
  expect(card.incidents.map((i) => i.reason).join(' ')).toMatch(/repeated/i);
  expect(card.incidents.find((i) => i.step === 'Verify').reason).toMatch(/progress/);
  expect(card.incidents.find((i) => i.step === 'Test').live).toBe(true);
});
const incident = {
  cause: 'workflow',
  runId: randomUUID(),
  step: 'Test',
  reason: 'Failed',
  action: 'Investigate',
  live: false,
};
it.each(['step', 'reason', 'action', 'runId', 'live'])('rejects invalid incident %s', (key) => {
  expect(() => validatePerformanceCard({ ...score([]), incidents: [{ ...incident, [key]: null }] })).toThrow(
    key,
  );
});
it.each(['currentRevision', 'incidents'])('rejects invalid card %s', (key) => {
  expect(() => validatePerformanceCard({ ...score([]), [key]: null })).toThrow(key);
});

it('counts distinct consecutive attempts and stops at a different step', async () => {
  const { consecutiveAttempts } = await import('../pipelines/performance-monitor.js');
  const events = [1, 2, 3, 3].map((attempt) => ({ step: 0, attempt }));
  expect(consecutiveAttempts(events, 0)).toBe(3);
  expect(consecutiveAttempts([...events, { step: 1, attempt: 1 }, ...events.slice(2)], 0)).toBe(1);
});

it('ties cancellation and timing warnings to the latest contributing observation', () => {
  const stop = row(10, open('stopped', 'user'));
  const older = row(9, open('stopped', 'user'));
  expect(score([stop, older]).incidents).toMatchObject([
    { runId: stop.id, reason: expect.stringMatching(/user stops/) },
  ]);
  const slow = samples(5, { waitMs: 670000 });
  expect(score(slow).incidents).toMatchObject([
    { runId: slow[4].id, reason: expect.stringMatching(/owner wait/) },
  ]);
  const previous = samples(5, { activeMs: 300000 });
  expect(
    score([...previous, ...samples(5).map((r, i) => ({ ...r, updatedAt: stamp(i + 10) }))]).incidents[0]
      .reason,
  ).toContain('50%');
});
