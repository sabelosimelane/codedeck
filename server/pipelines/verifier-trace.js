import { verifierIssueId } from './verifier-issue-id.js';

export function traceCounters() {
  return {
    failedChecks: 0,
    linkedChecks: 0,
    followUpPieces: 0,
    linkedPieces: 0,
    unmeasuredPieces: 0,
    implementationMs: 0,
    supportingMs: 0,
    unallocatedMs: 0,
  };
}

// Check against the proof journal independently. A projection that loses a
// check, or changes its grouping, cannot provide its own denominator.
export function traceVerifier(workflowRunId, requests, obligations, pieces, board, totals) {
  const issues = new Map(),
    expected = new Map(),
    observed = new Map();
  const idFor = (r, check) => verifierIssueId(workflowRunId, r.stepIndex, r.attempt, check);
  const journaled = new Set();
  const dispatch = new Map();
  for (const r of obligations) {
    const key = idFor(r, r.checkId);
    if (expected.has(key)) throw new Error('Duplicate verifier obligation ' + key);
    expected.set(key, idFor(r, r.canonicalCheckId));
    if (r.checkId === r.canonicalCheckId && Object.hasOwn(r, 'dispatchedAt'))
      dispatch.set(key, r.dispatchedAt);
    journaled.add(r.stepIndex + '/' + r.attempt);
  }
  for (const r of requests) {
    const id = idFor(r, r.checkId);
    const checkIds = Object.hasOwn(r, 'checkIds') ? r.checkIds : [r.checkId];
    if (!Array.isArray(checkIds) || checkIds[0] !== r.checkId)
      throw new Error('Missing canonical check for issue ' + id);
    for (const check of checkIds) {
      const key = idFor(r, check);
      if (observed.has(key)) throw new Error('Duplicate verifier check ' + key);
      observed.set(key, id);
      if (!journaled.has(r.stepIndex + '/' + r.attempt)) expected.set(key, id);
    }
    issues.set(id, { id, checkIds, request: r, links: [] });
  }
  const tracked = new Set();
  const attemptOf = (r) => r.stepIndex + '/' + r.attempt;
  for (const p of pieces) {
    // A service check in a follow-up round creates a separate internal
    // request. Only explicit links can also put it on the verifier side.
    if (!p.followUp || (p.internal && !p.issueIds) || (board && board !== p.crewRunId)) continue;
    totals.followUpPieces++;
    if (p.effortMs === null) totals.unmeasuredPieces++;
    if (!p.issueIds) {
      if (p.effortMs !== null) totals.unallocatedMs += p.effortMs;
      continue;
    }
    for (const id of p.issueIds) {
      const issue = issues.get(id);
      if (
        !issue ||
        p.workflowRunId !== workflowRunId ||
        !p.createdAt ||
        Date.parse(p.createdAt) < Date.parse(issue.request.createdAt) ||
        (dispatch.has(id) && !(Date.parse(p.createdAt) >= Date.parse(dispatch.get(id))))
      )
        throw new Error('Invalid verifier issue ' + id + ' for ' + p.crewRunId + '/' + p.pieceId);
      tracked.add(attemptOf(issue.request));
      issue.links.push(p);
    }
    totals.linkedPieces++;
    if (p.effortMs !== null)
      totals[p.activity === 'implementation' ? 'implementationMs' : 'supportingMs'] += p.effortMs;
  }
  return {
    issues: issues.values(),
    missingWork(request) {
      return (
        !board && tracked.has(attemptOf(request)) && !issues.get(idFor(request, request.checkId)).links.length
      );
    },
    aliasReview(request, reviewFor) {
      return request.checkIds?.slice(1).some((check) => reviewFor(idFor(request, check)));
    },
    reconcile(included) {
      for (const key of new Set([...expected.keys(), ...observed.keys()])) {
        if (board && !included.has(expected.get(key)) && !included.has(observed.get(key))) continue;
        totals.failedChecks++;
        if (expected.get(key) === observed.get(key)) totals.linkedChecks++;
      }
    },
  };
}
