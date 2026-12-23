import { effectiveReviewEvents, reviewCheckId } from './review-findings.js';
// Input events are in journal order. The store has validated test-v1 proofs and
// review bodies on hydration. Legacy positive claims cannot verify a candidate.
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.trim() !== '';
const index = value => Number.isSafeInteger(value) && value >= 0;
const blocking = finding => ['critical','high'].includes(finding.severity);
const waived = decision => ['defer','remove','narrow'].includes(decision?.action);

/**
 * What a check claims to fail on the base: the failure, the command and the commit. Null for any
 * other outcome. A deferral covers the failure the owner saw, not every later one of the same check.
 */
export function baselineClaim(body) {
  return body?.outcome === 'baseline'
    ? JSON.stringify([body.proof?.observed ?? null, body.proof?.procedure ?? null, body.proof?.baseline?.base ?? null]) : null;
}

function obligations(snapshot, events) {
  if (!text(snapshot?.id) || !digest(snapshot.digest) || !Array.isArray(snapshot.body?.requirements) || !Array.isArray(events))
    throw new TypeError('Invalid closure snapshot or event history');
  const {requirements,dependencies = [],decisions = [],diff,requiredSuites = [],coverage} = snapshot.body;
  if (!Array.isArray(requiredSuites) || !Array.isArray(decisions) || !Array.isArray(dependencies) ||
      dependencies.some(d => !text(d?.id) || typeof d.critical !== 'boolean' || typeof d.available !== 'boolean') ||
      requirements.some(r => !text(r?.id)) ||
      (coverage !== undefined && !['complete','partial','unavailable','missing'].includes(coverage?.status)))
    throw new TypeError('Invalid closure scope, dependency or suite list');
  const owner = new Map();
  for (const decision of decisions) {
    if (decision?.actor !== undefined && decision.actor !== 'owner') continue;
    if (!text(decision?.id) || !text(decision.reason) || !text(decision.value) ||
        !['provide','replace','defer','narrow'].includes(decision.action))
      throw new TypeError('Invalid closure dependency decision');
    if (dependencies.some(d => d.id === decision.id)) owner.set(decision.id, decision);
  }
  const current = new Map();
  for (const {kind,body} of events) if (kind === 'check' && text(body.checkId)) current.set(body.checkId, baselineClaim(body));
  const seen = new Map();
  for (const {kind,actor,snapshotId,body} of events) {
    if (kind === 'check' && text(body.checkId)) seen.set(body.checkId, baselineClaim(body));
    if (kind !== 'disposition' || actor !== 'owner' || snapshotId !== snapshot.id) continue;
    const id = body.requirementId ?? body.dependencyId ?? body.id;
    if (!text(id) || !text(body.reason)) continue;
    // The check now fails on the base in another way than when the owner deferred it: ask again.
    if (waived(body) && current.get(id) && current.get(id) !== seen.get(id)) continue;
    owner.set(id, body);
  }
  const required = new Set();
  const deferrals = new Set();
  function requireId(id) {
    if (!text(id)) throw new TypeError('Invalid closure check ID');
    if (waived(owner.get(id))) deferrals.add(id);
    else required.add(id);
  }
  for (const item of requirements) if (item.applicability !== 'optional') requireId(item.id);
  for (const item of dependencies) if (item.critical) requireId(item.id);
  for (const suite of requiredSuites) requireId(suite);
  for (const item of diff?.deferred ?? []) deferrals.add(item.id);
  const gaps = [...(diff?.omissions ?? []), ...(diff?.weakened ?? [])];
  for (const item of gaps) if (waived(owner.get(item.id))) deferrals.add(item.id);

  const findings = new Map();
  const cases = new Map();
  const risks = new Map();
  const conflicts = new Map();
  function pin(id,risk) {
    if (!risks.has(id)) risks.set(id,risk);
    else if (risks.get(id) !== risk) conflicts.set(id,risk);
  }
  for (const id of requiredSuites) pin(id,'suite');
  const contracts = new Map();
  for (const dep of dependencies) {
    if (!dep.critical || deferrals.has(dep.id)) continue;
    const decision = owner.get(dep.id);
    if (decision?.action === 'replace') continue;
    if (decision?.action === 'provide') contracts.set(dep.id, decision.value);
    else if (dep.check === 'Compare the consumer contract with the actual payload') contracts.set(dep.id, dep.label);
    if (contracts.has(dep.id)) pin(dep.id,'contract');
  }
  const reviews = effectiveReviewEvents(events);
  events.forEach((event, position) => {
    const {kind,body,id} = event;
    if (reviews.has(event)) {
      body.findings.forEach((finding, i) => {
        if (!blocking(finding)) return;
        findings.set(reviewCheckId(body, i), position);
      });
    } else if (kind === 'finding') {
      const key = body.findingKey ?? body.key ?? body.checkId ?? id;
      if (!text(key) || !['critical','high','medium','low'].includes(body.severity))
        throw new TypeError('Invalid closure finding key or severity');
      if (blocking(body)) findings.set(key, position);
    } else if (kind === 'check' && text(body.checkId)) {
      if (body.protocol === 'test-v1' && body.outcome !== 'pass' && !text(body.proof?.disposition))
        throw new TypeError('Invalid closure proof disposition');
      const negative = ['fail','failed'].includes(body.outcome);
      if (!negative && (body.protocol !== 'test-v1' || body.outcome === 'excluded')) return;
      const entry = cases.get(body.checkId) ?? {failed:false};
      // A later pass cannot rename a failed risk. A second failure under
      // the same ID with a different risk cannot discharge the first one.
      if (!entry.failed && body.proof?.risk === 'suite') pin(body.checkId,'suite');
      if (negative) {
        entry.failed = true;
        if (body.proof?.risk) pin(body.checkId,body.proof.risk);
        entry.attempt = body.attempt;
      }
      cases.set(body.checkId,entry);
    }
  });
  for (const key of findings.keys()) required.add(key);
  // The owner may also defer a check the agent named itself (an owner check, an accepted
  // flaky suite), but never one that failed or that a blocking finding still names.
  for (const [key,entry] of cases) if (!entry.failed && !findings.has(key) && waived(owner.get(key))) deferrals.add(key);
  for (const [key,entry] of cases) if (entry.failed || !deferrals.has(key)) required.add(key);
  for (const id of risks.keys()) if (!required.has(id)) risks.delete(id);
  return {owner,required,deferrals,findings,cases,gaps,risks,conflicts,contracts};
}

export function requiredCheckIds(snapshot, events) {
  return [...obligations(snapshot,events).required];
}

/**
 * What the owner may be asked to defer: every ID closure wants proof for or already treats as
 * deferred, with how its check last stood. A blocking finding is repaired, never deferred.
 */
export function deferralCandidates(snapshot, events) {
  const {required,deferrals,findings,cases} = obligations(snapshot,events);
  const latest = new Map();
  for (const {kind,body} of events) if (kind === 'check' && text(body.checkId)) latest.set(body.checkId, body);
  const kindOf = id => snapshot.body.requirements.some(r => r.id === id) ? 'requirement'
    : (snapshot.body.dependencies ?? []).some(d => d.id === id) ? 'dependency' : 'check';
  return [...new Set([...required,...deferrals])].filter(id => !findings.has(id)).map(id => ({
    id, kind: kindOf(id), failed: cases.get(id)?.failed === true, deferred: deferrals.has(id),
    outcome: latest.get(id)?.outcome ?? null, note: latest.get(id)?.proof?.disposition ?? null,
  }));
}

export function requiredCheckRisks(snapshot, events) {
  return obligations(snapshot,events).risks;
}

function riskMismatch(id, entry, received) {
  const origin = entry.failed
    ? 'the check failed under that risk' + (Number.isSafeInteger(entry.attempt) ? ' in Test attempt ' + entry.attempt : '')
    : 'the check was recorded under that risk';
  return 'Check ' + id + ': field risk expected "' + entry.risk + '" (' + origin + '), received "' + (received ?? 'none') +
    '". Repeat the check under the original conditions and record the observed result. Changing the label alone does not resolve it.';
}

function reviewed(events, snapshot, candidateDigest, reviewIndex) {
  const relevant = events.filter(e => e.body.stepIndex === reviewIndex && e.snapshotId === snapshot.id);
  const start = relevant.findLastIndex(e => e.kind === 'scope');
  const scope = relevant[start]?.body;
  if (!scope?.independent || scope.scope !== 'whole_change' || scope.context !== 'fresh' ||
      scope.completionBlocked || scope.candidateDigest !== candidateDigest) return false;
  const matches = e => e.body.attempt === scope.attempt && e.body.candidateDigest === candidateDigest;
  const initial = relevant.findIndex((e,i) => i > start && e.kind === 'initial_review' && matches(e));
  return initial !== -1 && relevant.some((e,i) => i > initial && e.kind === 'reconciliation' && matches(e));
}

// Guidance and the final decision use the same proof identity rules. The
// controller still verifies the note and artifact bytes before closing.
export function assessChecks({snapshot,events,candidateDigest,testIndex}) {
  if (!index(testIndex) || (candidateDigest !== null && !digest(candidateDigest)))
    throw new TypeError('Invalid closure test index or candidate digest');
  const scope = obligations(snapshot,events);
  const {required,findings,owner,risks,conflicts,contracts} = scope;
  const reusable = new Set();
  const wrongRisk = new Set();
  // A later stale or failing claim always supersedes an older pass.
  const latest = new Map();
  events.forEach((event,position) => {
    if (event.kind === 'check') latest.set(event.body.checkId,{...event,position});
  });
  for (const id of required) {
    const event = latest.get(id);
    const body = event?.body;
    const decision = owner.get(id);
    if (candidateDigest !== null && body?.protocol === 'test-v1' && body.outcome === 'pass' &&
      event.snapshotId === snapshot.id && body.snapshotDigest === snapshot.digest &&
      body.stepIndex === testIndex && body.candidateDigest === candidateDigest &&
      body.proof?.outcome === body.outcome && body.proof.checkId === id &&
      !conflicts.has(id) &&
      (!contracts.has(id) || (text(contracts.get(id)) && body.proof.contract?.source === contracts.get(id))) &&
      (decision?.action !== 'replace' || (text(decision.value) && decision.value === body.proof.procedure)) &&
      (!findings.has(id) || event.position > findings.get(id))) {
      if (risks.has(id) && risks.get(id) !== body.proof.risk) wrongRisk.add(id);
      else reusable.add(id);
    }
  }
  return {scope,reusable,latest,wrongRisk};
}

/**
 * Whether a check that did not pass is a test failure the run did not cause: Verify showed on this
 * candidate that the same tests fail the same way on a repository's base (`baselineProblem` checked
 * the receipt when the note was accepted). Another round cannot repair it and it asks nothing of the
 * owner, so it is listed and does not keep the run open. It is never counted as a pass. A check
 * the scope names stays the owner's, and so does work moved from Main, whose commit is no base.
 */
function isKnownFailure(event, {snapshot,candidateDigest,testIndex,baseCommits,named}) {
  const body = event?.body;
  return candidateDigest !== null && body?.protocol === 'test-v1' && body.outcome === 'baseline' &&
    event.snapshotId === snapshot.id && body.snapshotDigest === snapshot.digest &&
    body.stepIndex === testIndex && body.candidateDigest === candidateDigest &&
    body.proof?.risk === 'suite' && text(body.proof.observed) && baseCommits.includes(body.proof.baseline?.base) &&
    !named.has(body.checkId);
}

function judge({snapshot,events,candidateDigest,reviewIndex,testIndex,tasksComplete,tasksOpen,baseCommits}) {
  if (!Array.isArray(baseCommits) || baseCommits.some(commit => typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)))
    throw new TypeError('Invalid closure baseCommits, expected a list of commit hashes');
  if ((reviewIndex !== null && !index(reviewIndex)) || typeof tasksComplete !== 'boolean') throw new TypeError('Invalid closure step, tasks or candidate digest');
  const {scope,reusable,latest,wrongRisk} = assessChecks({snapshot,events,candidateDigest,testIndex});
  const {required,owner,deferrals,findings,cases,gaps,risks,conflicts} = scope;
  const issues = {owner:[],repair:[],review:[],test:[]};
  const claimed = [];
  const knownFailures = [];
  const {requirements,dependencies = [],requiredSuites = []} = snapshot.body;
  const named = new Set([...requirements,...dependencies,...gaps].map(item => item.id).concat(requiredSuites));
  if (candidateDigest === null) issues.owner.push('Cannot identify the complete candidate.');
  // The open count makes this blocker's progress visible to the repeat guard.
  if (!tasksComplete) issues.repair.push('Complete the remaining implementation tasks' +
    (Number.isSafeInteger(tasksOpen) && tasksOpen > 0 ? ' (' + tasksOpen + ' open).' : '.'));
  if (reviewIndex !== null && !reviewed(events,snapshot,candidateDigest,reviewIndex))
    issues.review.push('Independent whole-change review and reconciliation required on this candidate.');
  if (['unavailable','partial'].includes(snapshot.body.coverage?.status))
    issues.owner.push('Restore missing requirement sources.');
  for (const gap of gaps) if (!deferrals.has(gap.id)) issues.owner.push('Resolve missing or weakened requirement ' + gap.id);

  for (const dep of snapshot.body.dependencies ?? []) {
    if (dep.critical && !deferrals.has(dep.id) && owner.get(dep.id)?.action !== 'replace' && !dep.available)
      issues.owner.push('Supply local evidence or decide the scope of dependency ' + dep.id);
  }
  for (const id of required) {
    if (reusable.has(id)) continue;
    const body = latest.get(id)?.body;
    if (conflicts.has(id))
      issues.owner.push('Conflicting proof risks for ' + id + ' are ' + risks.get(id) + ' and ' + conflicts.get(id) + '. Reconcile the checks under distinct IDs.');
    else if (wrongRisk.has(id))
      issues.test.push(riskMismatch(id, {...cases.get(id), risk: risks.get(id)}, body.proof.risk));
    else if (findings.has(id) || cases.get(id)?.failed) issues.repair.push('Resolve and prove repair of ' + id);
    else if (isKnownFailure(latest.get(id), {snapshot,candidateDigest,testIndex,baseCommits,named}))
      knownFailures.push({id,observed:body.proof.observed});
    else {
      issues.test.push('Provide current passing proof for ' + id + (body ? ' (latest claim: ' + body.outcome + ')' : ''));
      // The tester looked at this check on this candidate and said it did not pass: only the owner can settle it.
      const event = latest.get(id);
      if (event?.snapshotId === snapshot.id && body.stepIndex === testIndex && body.candidateDigest === candidateDigest &&
          text(body.outcome) && body.outcome !== 'pass') claimed.push({id,outcome:body.outcome});
    }
  }
  // A failure shown on the base proves nothing about the change: something has to pass.
  if (knownFailures.length === required.size && !deferrals.size) issues.test.push('Provide current passing test evidence.');
  const route = Object.keys(issues).find(key => issues[key].length) ?? null;
  const status = route ? 'blocked' : deferrals.size ? 'deferred' : 'verified';
  const ownerOnly = claimed.length > 0 && issues.test.length === claimed.length &&
    !issues.owner.length && !issues.repair.length && !issues.review.length;
  return {decision:{status,route,reasons:Object.values(issues).flat(),deferrals:[...deferrals],
    ...(knownFailures.length ? {knownFailures} : {})},ownerOnly:ownerOnly ? claimed : null};
}

export function decideClosure(input) {
  return judge(input).decision;
}

/**
 * The checks that alone keep a candidate from closing when another round cannot help: each
 * is a check the tester claimed, on this candidate, as something other than a pass (skipped,
 * flaky, or failing before the change where the scope names it), and nothing else is open. Null when anything else blocks
 * the close, when a required check has no current claim, or when nothing blocks it: then the
 * loop goes on as before. Every ID listed is one the owner is offered for deferral.
 */
export function ownerOnlyBlockers(input) {
  return judge(input).ownerOnly;
}
