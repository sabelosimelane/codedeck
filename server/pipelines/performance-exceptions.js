import { openCheckIds } from '../../shared/closure-evidence.mjs';

// The run and ordered quality journal have already been validated by their stores.
// These groupings affect display only. Every original ID still needs its own proof.
function canonicalId(check, checks) {
  const { checkId: id, proof } = check;
  if (check.outcome === 'baseline') {
    if (!id.startsWith('suite.baseline.')) return id;
    const title = proof.baseline.failure.split(': ')[0];
    const matches = checks.filter(
      (c) =>
        c.outcome === 'baseline' &&
        c.checkId.startsWith('baseline.') &&
        c.proof.baseline.base === proof.baseline.base &&
        c.proof.baseline.failure.split(': ')[0] === title,
    );
    return matches.length === 1 ? matches[0].checkId : id;
  }
  if (!/^(acceptance|owner)\./.test(id)) return id;
  const related = checks.filter(
    (c) =>
      c.outcome === 'skip' && c.proof.procedure === proof.procedure && c.proof.evidence === proof.evidence,
  );
  const matches = related.filter(
    (c) =>
      c.checkId.startsWith('acceptance.') &&
      (c.checkId === id || (id.startsWith('owner.') && c.proof.scenario === proof.scenario)),
  );
  if (matches.length !== 1) return id;
  const original = matches[0].checkId.split('.')[1];
  return related.some((c) => c.checkId === original) ? original : id;
}

function analyze(run, history) {
  const result = { items: [], only: false, failed: false };
  if (
    run.status !== 'complete' ||
    run.definition.closureCapability !== 'delivery-v1' ||
    history.corruptRecords.length
  )
    return result;
  const snapshot = history.snapshots.at(-1);
  const latest = history.events.findLast((e) => e.kind === 'closure');
  const closure =
    latest?.body.status === 'verified'
      ? history.events.findLast(
          (e) =>
            e.kind === 'closure' &&
            e.body.stage === 'completion' &&
            e.snapshotId === latest.snapshotId &&
            e.body.status === 'deferred' &&
            e.body.candidateDigest === latest.body.candidateDigest &&
            e.body.stepIndex === latest.body.stepIndex,
        )
      : latest;
  if (
    !snapshot ||
    closure?.snapshotId !== snapshot.id ||
    closure.body.stage !== 'completion' ||
    !closure.body.candidateDigest
  )
    return result;
  const { candidateDigest, stepIndex, attempt, reasons, status, route } = closure.body;
  const open = openCheckIds(closure.body);
  const step = run.steps[stepIndex];
  const accepted = step?.status === 'limit_accepted' && step.attempt === attempt && status === 'blocked';
  if (!accepted && status !== 'deferred') return result;
  const before = new Map(),
    after = new Map();
  let closed = false;
  for (const event of history.events) {
    if (event === closure) closed = true;
    const { body } = event;
    if (
      event.kind !== 'check' ||
      event.snapshotId !== snapshot.id ||
      body.protocol !== 'test-v1' ||
      body.candidateDigest !== candidateDigest ||
      body.stepIndex !== stepIndex
    )
      continue;
    if (!closed && body.attempt === attempt) before.set(body.checkId, body);
    if (closed && body.attempt >= attempt) after.set(body.checkId, body.outcome);
  }
  const state = (id) => (after.get(id) === 'pass' ? 'resolved' : 'open');
  result.failed = open.some((id) => ['fail', 'flaky'].includes(after.get(id)));
  for (const id of open) {
    const dependency = snapshot.body.dependencies?.find((d) => d.id === id);
    result.items.push({ id, label: dependency ? dependency.label : id, kind: 'deferred', state: state(id) });
  }
  if (!accepted) return result;
  const checks = [];
  for (const reason of reasons) {
    const match = /^Provide current passing proof for (\S+) \(latest claim: (skip|baseline)\)$/.exec(reason);
    if (!match) continue;
    const claim = before.get(match[1]);
    if (claim?.outcome !== match[2] || !/^owner\b/i.test(claim.proof.disposition)) continue;
    if (claim.outcome === 'baseline' && !claim.proof.baseline) continue;
    checks.push(claim);
  }
  result.only =
    route === 'test' &&
    checks.length > 0 &&
    checks.length === reasons.length &&
    ![...after.values()].some((outcome) => ['fail', 'flaky'].includes(outcome));
  const groups = new Map();
  for (const check of checks) {
    const id = canonicalId(check, checks);
    if (!groups.has(id)) {
      const item = {
        id,
        label: before.get(id).proof.scenario,
        kind: check.outcome === 'baseline' ? 'baseline' : 'owner',
        state: state(id),
      };
      groups.set(id, item);
      result.items.push(item);
    }
    if (state(check.checkId) === 'open') groups.get(id).state = 'open';
  }
  return result;
}

export function performanceExceptions(run, history) {
  return analyze(run, history).items;
}
export function acceptedExceptionsOnly(run, history) {
  return analyze(run, history).only;
}

export function failedDeferral(run, history) {
  return analyze(run, history).failed;
}
