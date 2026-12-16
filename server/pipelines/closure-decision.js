import { effectiveReviewEvents, reviewCheckId } from './review-findings.js';
// Input events are in journal order. The store has validated test-v1 proofs and
// review bodies on hydration. Legacy positive claims cannot verify a candidate.
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.trim() !== '';
const index = value => Number.isSafeInteger(value) && value >= 0;
const blocking = finding => ['critical','high'].includes(finding.severity);
const waived = decision => ['defer','remove','narrow'].includes(decision?.action);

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
  for (const {kind,actor,snapshotId,body} of events) {
    if (kind !== 'disposition' || actor !== 'owner' || snapshotId !== snapshot.id) continue;
    const id = body.requirementId ?? body.dependencyId ?? body.id;
    if (text(id) && text(body.reason)) owner.set(id, body);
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
      if (!entry.failed && body.proof?.risk === 'suite') entry.risk = 'suite';
      if (negative) {
        entry.failed = true;
        entry.risk = body.proof?.risk;
      }
      cases.set(body.checkId,entry);
    }
  });
  for (const key of findings.keys()) required.add(key);
  for (const [key,entry] of cases) if (entry.failed || !deferrals.has(key)) required.add(key);
  return {owner,required,deferrals,findings,cases,gaps};
}

export function requiredCheckIds(snapshot, events) {
  return [...obligations(snapshot,events).required];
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

export function decideClosure({snapshot,events,candidateDigest,reviewIndex,testIndex,tasksComplete}) {
  if ((reviewIndex !== null && !index(reviewIndex)) || !index(testIndex) || typeof tasksComplete !== 'boolean'
    || (candidateDigest !== null && !digest(candidateDigest))) throw new TypeError('Invalid closure step, tasks or candidate digest');
  const {required,owner,deferrals,findings,cases,gaps} = obligations(snapshot,events);
  const issues = {owner:[],repair:[],review:[],test:[]};
  if (candidateDigest === null) issues.owner.push('Cannot identify the complete candidate.');
  if (!tasksComplete) issues.repair.push('Complete the remaining implementation tasks.');
  if (reviewIndex !== null && !reviewed(events,snapshot,candidateDigest,reviewIndex))
    issues.review.push('Independent whole-change review and reconciliation required on this candidate.');
  if (['unavailable','partial'].includes(snapshot.body.coverage?.status))
    issues.owner.push('Restore missing requirement sources.');
  for (const gap of gaps) if (!deferrals.has(gap.id)) issues.owner.push('Resolve missing or weakened requirement ' + gap.id);

  const contracts = new Map();
  for (const dep of snapshot.body.dependencies ?? []) {
    if (!dep.critical || deferrals.has(dep.id)) continue;
    if (owner.get(dep.id)?.action === 'replace') continue;
    if (!dep.available) issues.owner.push('Supply local evidence or decide the scope of dependency ' + dep.id);
    const decision = owner.get(dep.id);
    if (decision?.action === 'provide') contracts.set(dep.id, decision.value);
    else if (dep.check === 'Compare the consumer contract with the actual payload') contracts.set(dep.id, dep.label);
  }

  // Keep the latest claim, even when stale. An older green must never become
  // current again just because a later failing revision was reverted.
  const latest = new Map();
  events.forEach((event,position) => {
    if (event.kind === 'check') latest.set(event.body.checkId,{...event,position});
  });
  if (!required.size && !deferrals.size) issues.test.push('Provide current passing test evidence.');
  for (const id of required) {
    const event = latest.get(id);
    const body = event?.body;
    const entry = cases.get(id);
    const decision = owner.get(id);
    const passed = body?.protocol === 'test-v1' && body.outcome === 'pass' &&
      event.snapshotId === snapshot.id && body.snapshotDigest === snapshot.digest &&
      body.stepIndex === testIndex && body.candidateDigest === candidateDigest &&
      (!entry?.risk || entry.risk === body.proof.risk) &&
      body.proof?.outcome === body.outcome && body.proof.checkId === id &&
      (!snapshot.body.requiredSuites?.includes(id) || body.proof.risk === 'suite') &&
      (!contracts.has(id) || (body.proof.risk === 'contract' && text(contracts.get(id)) &&
        body.proof.contract?.source === contracts.get(id))) &&
      (decision?.action !== 'replace' || (text(decision.value) && decision.value === body.proof.procedure));
    if (passed && (!findings.has(id) || event.position > findings.get(id))) continue;
    if (entry?.failed || findings.has(id)) issues.repair.push('Resolve and prove repair of ' + id);
    else issues.test.push('Provide current passing proof for ' + id + (body ? ' (latest claim: ' + body.outcome + ')' : ''));
  }
  const route = Object.keys(issues).find(key => issues[key].length) ?? null;
  const status = route ? 'blocked' : deferrals.size ? 'deferred' : 'verified';
  return {status,route,reasons:Object.values(issues).flat(),deferrals:[...deferrals]};
}
