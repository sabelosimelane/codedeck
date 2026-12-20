import { expect, it } from 'vitest';
import { classifyEvidence } from '../../shared/workflow-improvements.mjs';
import { learningSignals, reconcileUrgency } from '../pipelines/learning-signals.js';
import { completionEvidence } from '../pipelines/workflow-performance.js';

const trace =
  'TRACE recovery | tests/test_basket_exit_version_evidence.py:231 | v1 shadow pending | crash | EXECUTED | pass';
const closure = { kind: 'closure', snapshotId: 'latest', body: { stage: 'completion', status: 'verified' } };
const journal = { events: [closure], snapshots: [{ id: 'latest' }], corruptRecords: [] };
const delivery = {
  status: 'complete',
  steps: [{ attempt: 1 }],
  definition: { closureCapability: 'delivery-v1', steps: [{ name: 'Verify' }] },
};

it('does not treat a file reference as a claim of pending verification', () => {
  expect(classifyEvidence('Verify', trace)).toEqual([]);
  expect(classifyEvidence('Verify', trace + '\nPhone proof pending')).toContain('proofGap');
  expect(classifyEvidence('Verify', 'External device pending')).toContain('proofGap');
});

it('rechecks stale filename alerts without clearing real, untraceable or independent risks', () => {
  const replay = (content, extra = [], status = 'verified') => {
    const history = { ...journal, events: [{ ...closure, body: { ...closure.body, status } }] };
    const notes = { lastWritten: () => (content === null ? null : { content, summary: 'Result' }) };
    return completionEvidence(
      delivery,
      history,
      reconcileUrgency(delivery, history, ['proofGap', 'proofGap', ...extra], notes),
    );
  };
  expect(replay(trace).quality).toBe('verified');
  expect(replay(trace, [], 'deferred').issue).toBe('Deferred checks');
  expect(replay(trace, ['highRisk']).issue).toBe('Unresolved high risk');
  expect(replay(trace + '\nExternal device pending').issue).toBe('Possible proof gap');
  expect(replay(null).issue).toBe('Possible proof gap');
  expect(replay('Passed').issue).toBe('Possible proof gap');
});

it('matches report-only review by current attempt without a delivery candidate', () => {
  const run = {
    status: 'complete',
    steps: [{ attempt: 2 }],
    definition: {
      closureCapability: 'report-v1',
      steps: [{ name: 'Review', reviewCapability: 'independent' }],
    },
  };
  const h = { notes: [], answers: [], reviews: [] };
  for (const attempt of [1, 2]) {
    const history = {
      ...journal,
      events: [{ kind: 'reconciliation', body: { stepIndex: 0, attempt, candidateDigest: 'abc' } }],
    };
    const quality = { history, packet: { candidate: null, open: [] } };
    const expected = attempt === 2 ? [] : ['missedReview'];
    expect(learningSignals(run, h, quality, new Set(), false).urgent).toEqual(expected);
    expect(reconcileUrgency(run, history, ['missedReview', 'highRisk'], {})).toEqual([
      ...expected,
      'highRisk',
    ]);
    const other = { ...run, definition: { ...run.definition, closureCapability: 'delivery-v1' } };
    expect(learningSignals(other, h, quality, new Set(), false).urgent).toContain('missedReview');
  }
});

it('uses structured outcomes instead of scenario text and keeps contradictory prose and invalid records', async () => {
  const { classifyEvidence: classify } = await import('../pipelines/evidence-classifier.js');
  const proof = {
    checkId: 'p3.state.switch',
    risk: 'combination',
    scenario: 'Pending breach',
    assertion: 'Retain state',
    expectedFailure: 'VERDICT FAIL',
    observed: 'State retained',
    outcome: 'pass',
    procedure: 'Switch',
    evidence: 'tests/evidence.json',
    disposition: null,
    contract: null,
    baseline: null,
    repair: null,
  };
  const line = 'PROOF ' + JSON.stringify(proof);
  const skip = 'PROOF ' + JSON.stringify({ ...proof, outcome: 'skip', disposition: 'Owner accepted' });
  const deferred = {
    ...journal,
    events: [{ ...closure, body: { stage: 'completion', status: 'deferred', deferrals: [proof.checkId] } }],
  };
  const assess = (content) =>
    reconcileUrgency(delivery, deferred, ['proofGap'], { lastWritten: () => ({ summary: 'Done', content }) });
  expect(assess(skip)).toEqual([]);
  expect(assess(skip + '\nPhone proof pending')).toContain('proofGap');
  expect(assess(skip.replace(proof.checkId, 'different'))).toContain('proofGap');
  expect(classify('Verify', line)).toEqual([]);
  expect(classify('Verify', line + '\nPhone proof pending')).toContain('proofGap');
  expect(
    classify('Verify', 'PROOF ' + JSON.stringify({ ...proof, outcome: 'fail', disposition: 'repair' })),
  ).toContain('proofGap');
  expect(classify('Verify', 'PROOF {"outcome":"pass"}')).toContain('proofGap');
  const notes = { lastWritten: () => ({ summary: 'Done', content: line }) };
  expect(reconcileUrgency(delivery, journal, ['proofGap'], notes)).toEqual([]);
  const quality = { history: journal, packet: { open: [] }, closure: closure.body };
  expect(
    learningSignals(
      delivery,
      { notes: [{ ...notes.lastWritten(), stepIndex: 0 }], answers: [], reviews: [] },
      quality,
      new Set(),
      false,
    ).urgent,
  ).toEqual([]);
});
