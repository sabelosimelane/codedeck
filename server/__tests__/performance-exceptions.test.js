import { expect, it } from 'vitest';
import { performanceExceptions, acceptedExceptionsOnly } from '../pipelines/performance-exceptions.js';

const run = {
  status: 'complete',
  definition: { closureCapability: 'delivery-v1' },
  steps: [{ status: 'limit_accepted', attempt: 2 }],
};
const identity = { candidateDigest: 'a'.repeat(64), stepIndex: 0, attempt: 2 };
const check = (checkId, outcome, more = {}) => ({
  kind: 'check',
  snapshotId: 's',
  body: {
    ...identity,
    protocol: 'test-v1',
    checkId,
    outcome,
    ...more,
    proof: {
      checkId,
      outcome,
      evidence: 'trace',
      procedure: 'exercise provider',
      scenario: 'Check live rollout',
      disposition: 'Owner deferred to separate work',
      baseline: outcome === 'baseline' ? { base: 'b', failure: 'inventory: Expected 1' } : null,
    },
  },
});
const history = (...checks) => ({
  snapshots: [{ id: 's', body: { dependencies: [] } }],
  corruptRecords: [],
  events: [
    ...checks,
    {
      kind: 'closure',
      snapshotId: 's',
      body: {
        ...identity,
        status: 'blocked',
        stage: 'completion',
        route: 'test',
        deferrals: [],
        reasons: checks.map(
          ({ body }) =>
            'Provide current passing proof for ' + body.checkId + ' (latest claim: ' + body.outcome + ')',
        ),
      },
    },
  ],
});
it('groups uniquely paired aliases and does not resolve until every matching ID passes', () => {
  const checks = [
    check('abc', 'skip'),
    check('owner.live', 'skip'),
    check('acceptance.abc.live', 'skip'),
    check('baseline.inventory', 'baseline'),
    check('suite.baseline.inventory', 'baseline'),
  ];
  const h = history(...checks);
  expect(acceptedExceptionsOnly(run, h)).toBe(true);
  expect(performanceExceptions(run, h)).toEqual([
    { id: 'abc', kind: 'owner', state: 'open', label: 'Check live rollout' },
    { id: 'baseline.inventory', kind: 'baseline', state: 'open', label: 'Check live rollout' },
  ]);
  h.events.push(check('abc', 'pass'));
  expect(performanceExceptions(run, h)[0].state).toBe('open');
  h.events.push(...checks.slice(1).map((c) => check(c.body.checkId, 'pass')));
  expect(performanceExceptions(run, h).map((x) => x.state)).toEqual(['resolved', 'resolved']);
});
it('does not merge unrelated checks with a shared procedure or failure', () => {
  const h = history(
    check('a', 'skip'),
    check('b', 'skip'),
    check('baseline.a', 'baseline'),
    check('baseline.b', 'baseline'),
  );
  expect(performanceExceptions(run, h)).toHaveLength(4);
});
it('requires deliberate acceptance and rejects mixed or stale evidence', () => {
  const h = history(check('abc', 'skip'));
  expect(acceptedExceptionsOnly({ ...run, steps: [{ status: 'complete', attempt: 2 }] }, h)).toBe(false);
  for (const change of [
    (x) => x.corruptRecords.push({}),
    (x) => x.snapshots.push({ id: 'later' }),
    (x) => (x.events[0].body.proof.disposition = 'No time'),
    (x) => (x.events[0].body.candidateDigest = 'other'),
    (x) => (x.events[0].body.attempt = 1),
    (x) => x.events.at(-1).body.reasons.push('Resolve and prove repair of test'),
    (x) => x.events.push(check('abc', 'fail')),
    (x) => (x.events.at(-1).body.route = 'repair'),
    (x) => (x.events[0].body.protocol = 'old'),
  ]) {
    const copy = structuredClone(h);
    change(copy);
    expect(acceptedExceptionsOnly(run, copy)).toBe(false);
  }
});
it('keeps explicit deferrals open until a current passing retest matches the check, step, snapshot and candidate', () => {
  const h = history();
  Object.assign(h.events[0].body, { status: 'deferred', route: null, deferrals: ['device'] });
  h.snapshots[0].body.dependencies.push({ id: 'device', label: 'Device test' });
  const completed = { ...run, steps: [{ status: 'complete', attempt: 2 }] };
  h.events.push(
    check('other', 'pass'),
    check('device', 'pass', { stepIndex: 1 }),
    check('device', 'pass', { candidateDigest: 'other' }),
    { ...check('device', 'pass'), snapshotId: 'old' },
  );
  expect(performanceExceptions(completed, h)).toEqual([
    { id: 'device', kind: 'deferred', label: 'Device test', state: 'open' },
  ]);
  h.events.push(check('device', 'pass', { attempt: 3 }));
  expect(performanceExceptions(completed, h)[0].state).toBe('resolved');
  h.events.push(check('device', 'fail', { attempt: 4 }));
  expect(performanceExceptions(completed, h)[0].state).toBe('open');
});

it('classifies accepted external checks as deferred without hiding independent risk or claiming a verified release', async () => {
  const { completionEvidence } = await import('../pipelines/workflow-performance.js');
  const h = history(check('owner.test', 'skip'));
  expect(completionEvidence(run, h, ['proofGap', 'acceptedLimit']).issue).toBe('Deferred checks');
  expect(completionEvidence(run, h, ['proofGap', 'highRisk']).issue).toBe('Unresolved high risk');
  h.events.push(check('owner.test', 'pass'));
  expect(completionEvidence(run, h, ['proofGap', 'acceptedLimit']).quality).not.toBe('verified');
});

it('alerts when a later retest fails and retains resolved evidence through verified closure', async () => {
  const { completionEvidence } = await import('../pipelines/workflow-performance.js');
  const h = history();
  const completed = { ...run, steps: [{ status: 'complete', attempt: 2 }] };
  Object.assign(h.events[0].body, { status: 'deferred', route: null, deferrals: ['device'] });
  h.events.push(check('device', 'fail', { attempt: 3 }));
  expect(completionEvidence(completed, h, []).issue).toBe('Deferred check failed on retest');
  h.events.push(check('device', 'pass', { attempt: 4 }));
  h.events.push({
    ...h.events[0],
    body: { ...identity, attempt: 4, status: 'verified', stage: 'completion', deferrals: [] },
  });
  expect(performanceExceptions(completed, h)).toMatchObject([{ id: 'device', state: 'resolved' }]);
  expect(completionEvidence(completed, h, []).quality).toBe('verified');
});

it('shows checks the agents left for after the run as open and never as an accepted or verified result', async () => {
  const { completionEvidence } = await import('../pipelines/workflow-performance.js');
  const h = history();
  const completed = { ...run, steps: [{ status: 'complete', attempt: 2 }] };
  Object.assign(h.events[0].body, {
    status: 'deferred', route: null, unverified: [{ id: 'printer', outcome: 'skip', reason: 'No printer here' }],
  });
  expect(performanceExceptions(completed, h)).toEqual([
    { id: 'printer', kind: 'deferred', label: 'printer', state: 'open' },
  ]);
  expect(completionEvidence(completed, h, [])).toEqual({ quality: 'risk', issue: 'Deferred checks' });
  h.events.push(check('printer', 'fail', { attempt: 3 }));
  expect(completionEvidence(completed, h, []).issue).toBe('Deferred check failed on retest');
});
