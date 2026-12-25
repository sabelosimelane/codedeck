import { expect, it } from 'vitest';
import { choiceErrors } from '../pipelines/launch-review.js';
import { selectReviewScope } from '../pipelines/review-scope.js';
import { decideClosure } from '../pipelines/closure-decision.js';
import { matchOrigin } from '../pipelines/quality-links.js';
import { escapeMetrics } from '../pipelines/escape-metrics.js';

const uuid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const at = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();
const original = 'a'.repeat(64),
  repaired = 'b'.repeat(64);
const choice = {
  id: 'consumer',
  action: 'replace',
  reason: 'Use pinned schema',
  value: 'Validate both payloads',
};
const snapshot = {
  id: uuid(1),
  digest: 'c'.repeat(64),
  body: {
    requirements: [{ id: 'report', applicability: 'required' }],
    dependencies: [{ id: 'consumer', critical: true, available: false }],
    decisions: [choice],
  },
};
const event = (kind, body, actor = 'agent:Verifier') => ({ snapshotId: snapshot.id, kind, body, actor });
function review(candidateDigest, done) {
  const phases = ['Producer', 'Consumer'].map((title, i) => ({
    title,
    number: i + 1,
    total: 1,
    done,
  }));
  const scope = selectReviewScope({ plan: { status: 'phased', required: true, phases } });
  const step = { stepIndex: 1, attempt: 1, candidateDigest };
  return [
    event('scope', { ...step, ...scope, independent: true, context: 'fresh' }, 'server'),
    event('initial_review', { ...step, findings: [] }),
    event('reconciliation', step),
  ];
}
function check(candidateDigest, checkId, outcome = 'pass', procedure = choice.value) {
  return event('check', {
    candidateDigest,
    checkId,
    stepIndex: 2,
    attempt: 1,
    pass: 1,
    protocol: 'test-v1',
    snapshotDigest: snapshot.digest,
    outcome,
    proof: {
      checkId,
      outcome,
      risk: checkId === 'suite' ? 'suite' : 'contract',
      procedure,
      disposition: outcome === 'pass' ? null : 'Repair schema',
    },
  });
}
const close = (events, candidateDigest, scope = snapshot) =>
  decideClosure({
    snapshot: scope,
    events,
    candidateDigest,
    baseCommits: ['1'.repeat(40)],
    reviewIndex: 1,
    testIndex: 2,
    tasksComplete: true,
  });

it('A14 replays an owner replacement, whole review, failure and exact repair across restart', () => {
  expect(choiceErrors({ digest: snapshot.digest, additions: [], decisions: [choice] }, true)).toEqual([]);
  const forged = event('disposition', { dependencyId: choice.id, action: 'defer', reason: 'Proceed anyway' });
  // Only the owner defers: an agent's own deferral leaves the check open.
  const undecided = close([forged], original, { ...snapshot, body: { ...snapshot.body, decisions: [] } });
  expect(undecided).toMatchObject({ status: 'blocked', deferrals: [] });
  expect(undecided.reasons).toContain('Provide current passing proof for ' + choice.id);
  const history = [forged, ...review(original, 0)];
  expect(close(history, original).route).toBe('review');
  history.push(
    ...review(original, 1),
    check(original, 'report'),
    check(original, 'consumer', 'pass', 'Mock only'),
  );
  expect(close(history, original).route).toBe('test');
  history.push(check(original, 'consumer', 'fail'), check(original, 'suite'), forged);
  expect(close(history, original).route).toBe('repair');
  const restart = JSON.parse(JSON.stringify(history));
  restart.push(...review(repaired, 1), check(repaired, 'report'), check(original, 'consumer'));
  expect(close(restart, repaired).route).toBe('repair');
  restart.push(check(repaired, 'consumer'));
  expect(close(restart, repaired).route).toBe('test');
  restart.push(check(repaired, 'suite'));
  expect(close(restart, repaired)).toEqual({ status: 'verified', route: null, reasons: [], deferrals: [] });
  expect(close(restart, original).status).toBe('blocked');
  expect(close(history, original).route).toBe('repair');
});

it('A14 replays later reports, owner decisions and corrections without rewriting the delivery', () => {
  const origin = {
    id: uuid(2),
    status: 'complete',
    purpose: 'work',
    project: 'demo',
    finishedAt: at(1),
    definition: { closureCapability: 'delivery-v1' },
  };
  const history = [];
  function decide(source, action, revision, day) {
    const operationId = uuid(10 + history.length);
    history.push({
      operationId,
      id: operationId,
      action,
      status: { propose: 'proposed', confirm: 'confirmed', retract: 'retracted' }[action],
      expectedRevision: revision - 1,
      revision,
      createdAt: at(day),
      sourceRun: uuid(source),
      originRun: origin.id,
      findingKey: 'report-lost',
      candidateDigest: repaired,
      checkId: 'report',
      severity: 'high',
      proof: 'Replayed the saved report',
      failure: 'Nested report lost',
      reason: 'Checked the original revision',
      cause: null,
      phase: null,
      prevention: null,
      risk: null,
    });
  }
  const replay = (day) =>
    escapeMetrics({
      outcomes: [
        { id: origin.id, status: 'complete', at: origin.finishedAt, elapsedMs: 100, coverageComplete: true },
      ],
      history: JSON.parse(JSON.stringify(history)),
      asOf: at(day),
      windowDays: 7,
      calls: [],
    });
  for (const source of [3, 4]) {
    const later = { ...origin, id: uuid(source), finishedAt: at(source), input: 'Review changes' };
    expect(matchOrigin(origin, later)).toBeNull();
    expect(matchOrigin(origin, { ...later, input: 'Review ' + origin.id })).toBe('Explicit run reference');
    decide(source, 'propose', 1, source);
  }
  expect(replay(9).escapes).toBe(0);
  decide(3, 'confirm', 2, 5);
  decide(4, 'confirm', 2, 6);
  expect(replay(9)).toMatchObject({ affected: 1, escapes: 1, severity: { high: 1 } });
  decide(3, 'retract', 3, 10);
  expect(replay(10).escapes).toBe(1);
  decide(4, 'retract', 3, 11);
  expect(replay(11)).toMatchObject({ affected: 0, escapes: 0 });
  expect(replay(9).escapes).toBe(1);
});
