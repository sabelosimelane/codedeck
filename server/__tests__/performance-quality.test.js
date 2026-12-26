import { expect, it } from 'vitest';
import { classifyEvidence } from '../../shared/workflow-improvements.mjs';
import { classifyEvidence as classifyNote } from '../pipelines/evidence-classifier.js';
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

// Verify 7 logged an evidence path in the command and a transient UI state
// in the next column. That combination used to downgrade a verified closure.
const executed = 'TRACE state | src/scheduler.js:365-386 | readable rules | replace rules | no stale calls | one current call'
  + ' | EXECUTED | node evidence/independent6/claim.mjs | unchanged pending then visible | revised waiting then pending then visible';

it('keeps executed trace commands separate from UI state when replaying a verified closure', () => {
  const content = 'RECONCILED 7\n' + executed + '\nVERDICT 7 PASS';
  const replay = text => completionEvidence(delivery, journal, reconcileUrgency(delivery, journal, ['proofGap'], {
    lastWritten: () => ({ summary:'Result',content:text }),
  }));
  expect(replay(content).quality).toBe('verified');
  expect(replay(content + '\nPhone proof pending').issue).toBe('Possible proof gap');
  for (const kind of ['state','recovery','handoff']) {
    expect(classifyNote('Verify', executed.replace('TRACE state','TRACE ' + kind))).toEqual([]);
  }
});

it('preserves real proof warnings inside executed traces and leaves blocked or malformed evidence intact', () => {
  for (const line of [
    executed.replace('unchanged pending then visible','device verification pending'),
    executed.replace('one current call','external acceptance not tested'),
    executed.replace('EXECUTED','BLOCKED'),
    executed.replace('one current call',''),
    executed + ' | extra',
    'Evidence | pending',
  ]) expect(classifyNote('Verify',line)).toContain('proofGap');
});

it('does not treat a file reference as a claim of pending verification', () => {
  expect(classifyEvidence('Verify', trace)).toEqual([]);
  expect(classifyEvidence('Verify', trace + '\nPhone proof pending')).toContain('proofGap');
  expect(classifyEvidence('Verify', 'External device pending')).toContain('proofGap');
});

it.each([
  ['a test name', 'Proof re-run (orders.replaced-pending-answer) | control true'],
  ['a file name', 'evidence/v3/pending-orders.test.js passed'],
  ['a longer word', 'Verification ran twice, depending on the platform'],
  ['a code name', 'Evidence covers replacesPendingAnswer and test_unverified_login'],
])('does not read %s as a claim of missing proof', (_, line) => {
  expect(classifyEvidence('Verify', line)).toEqual([]);
  expect(classifyEvidence('Verify', line + '\nExternal device pending')).toContain('proofGap');
});

it.each([
  'Evidence in evidence/orders.txt is pending',
  'Status: verification-pending',
  'Verification pending.',
  'acceptance.mobile was not tested',
])('still reports missing proof next to a name: %s', (line) => {
  expect(classifyEvidence('Verify', line)).toContain('proofGap');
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
  expect(classify('Verify', executed + '\n' + line)).toEqual([]);
  expect(classify('Verify', executed.replace('one current call', 'PROOF pending') + '\n' + line)).toContain('proofGap');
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

it('lets a recorded deferral answer for what the note says about that same check, and nothing else', () => {
  const proof = (checkId, extra) => 'PROOF ' + JSON.stringify({
    checkId, risk: 'suite', scenario: 'Import of old orders', assertion: 'Rows match', expectedFailure: 'Rows differ',
    observed: 'Rows match', outcome: 'pass', procedure: 'npm test', evidence: 'evidence/run.txt', disposition: null,
    contract: null, baseline: null, repair: null, ...extra,
  });
  const skipped = proof('import.old-orders', {
    outcome: 'skip', observed: 'orders-dump.sql is absent', disposition: 'Needs the dump',
  });
  const assess = (content, status = 'deferred', deferrals = ['import.old-orders']) => reconcileUrgency(
    delivery,
    { ...journal, events: [{ ...closure, body: { stage: 'completion', status, deferrals } }] },
    ['proofGap'],
    { lastWritten: () => ({ summary: 'Done', content }) },
  );
  const byFile = 'orders-dump.sql was not found, an external file. Those comparisons remain unverified.';
  const byId = 'Evidence for import.old-orders is unverified.';
  expect(assess(byFile + '\n' + skipped)).toEqual([]);
  expect(assess(byId + '\n' + skipped)).toEqual([]);

  // A check the agents left for after the run is known to be open in the same way.
  const left = reconcileUrgency(
    delivery,
    { ...journal, events: [{ ...closure, body: { stage: 'completion', status: 'deferred', deferrals: [],
      unverified: [{ id: 'import.old-orders', outcome: 'skip', reason: 'Needs the dump' }] } }] },
    ['proofGap'],
    { lastWritten: () => ({ summary: 'Done', content: byFile + '\n' + skipped }) },
  );
  expect(left).toEqual([]);

  // Another gap, an undeferred check, a failure and a run that was not deferred all stay flagged.
  expect(assess(byFile + '\nPhone proof pending\n' + skipped)).toContain('proofGap');
  expect(assess(byFile + '\n' + skipped, 'deferred', ['another.check'])).toContain('proofGap');
  expect(assess(byFile + '\n' + skipped + '\n' + proof('orders.total', { outcome: 'fail', disposition: 'repair' }))).toContain('proofGap');
  expect(assess(byFile + '\n' + skipped, 'verified', [])).toContain('proofGap');
  // A file that another check used as well does not say which check the sentence is about.
  const shared = proof('orders.total', { observed: 'orders-dump.sql columns match' });
  expect(assess(byFile + '\n' + skipped + '\n' + shared)).toContain('proofGap');
});
