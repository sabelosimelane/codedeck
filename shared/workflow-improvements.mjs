import { isUuid } from './pipeline-definitions.mjs';

export const flags = ['proofGap', 'productiveLoop', 'cleanCommit'];
export const metrics = ['activeMs', 'launches', 'loops', 'proofGaps'];
export const safeguards = ['proofGaps', 'missingFinalNotes'];
export const classifications = [...flags, 'ordinary'];
export const statuses = ['complete', 'error', 'stopped', 'interrupted'];
export const metricNames = {
  activeMs: 'Active execution time',
  launches: 'Terminal launches',
  loops: 'Loop-backs',
  proofGaps: 'Flagged proof gaps per run',
  missingFinalNotes: 'Missing final notes per run',
};
export const flagNames = {
  proofGap: 'Possible proof gap',
  productiveLoop: 'Verification caught a failure',
  cleanCommit: 'Clean Commit launch',
  ordinary: 'No issue',
};
const count = (x) => Number.isSafeInteger(x) && x >= 0;
const string = (x, max) => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
const iso = (x) => typeof x === 'string' && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
export function check(condition, field) {
  if (!condition) throw new TypeError('Invalid workflow improvement field ' + field);
}
// Keep the original distance between words. A source location in a test
// trace (e.g. evidence.py:231) is not a statement about verification.
const withoutReferences = (note) =>
  note.replace(/(?<!\S)[\w./-]{1,512}\.\w{1,16}:\d+\b/g, (ref) => ' '.repeat(ref.length));
const blank = (text) => ' '.repeat(text.length);
// "pending" inside orders.replaced-pending-answer, pending-orders.test.js, PendingAnswer or
// "depending" is part of a name or another word. Only the word on its own says proof is missing.
const withoutNames = (note) =>
  note.replace(/[\w./-]+/g, (token) =>
    /\w\.[a-z0-9]/.test(token)
      ? token.replace(/pending|unverified/gi, blank)
      : token.replace(/\w+/g, (word) =>
          /^(?:pending|unverified)$/i.test(word) ? word : word.replace(/pending|unverified/gi, blank),
        ),
  );
export function mentionsProofGap(note) {
  return /(?:phone|device|handset).{0,45}(?:still (?:sees nothing|fails|cannot)|does not (?:show|respond))|(?:device|phone|external|manual|acceptance|verification|evidence|proof|end.to.end).{0,70}(?:pending|unverified|not (?:tested|verified)|still required)|(?:not verified|unverified) on/i.test(
    note,
  );
}
export function classifyEvidence(step, note) {
  const result = [];
  if (
    /commit/i.test(step) &&
    !/^\s*(?:#\s*)?committed\b/i.test(note) &&
    /already clean|nothing to commit|no new commit needed/i.test(note.split('\n')[0])
  )
    result.push('cleanCommit');
  if (/test|verify|proof|acceptance/i.test(step)) {
    if (mentionsProofGap(withoutNames(withoutReferences(note)))) result.push('proofGap');
    if (
      /symptom is not gone|(?:found|caught|reproduced) (?:a |the )?(?:regression|failure)|original symptom (?:persists|remains)/i.test(
        note,
      )
    )
      result.push('productiveLoop');
  }
  return result;
}
const urgentReasons = [
  'proofGap',
  'highRisk',
  'contradictedCompletion',
  'acceptedLimit',
  'missedReview',
  'escapedDefect',
];
export function validateAssessment(a) {
  check(
    a &&
      [
        'ineligible',
        'waiting',
        'scheduled',
        'deferred',
        'running',
        'failed',
        'assessed',
        'proposed',
        'superseded',
      ].includes(a.status),
    'assessment.status',
  );
  check(string(a.reason, 512), 'assessment.reason');
  check(a.nextAt === null || iso(a.nextAt), 'assessment.nextAt');
  check(a.proposalId === null || isUuid(a.proposalId), 'assessment.proposalId');
  return a;
}

export function validateOutcome(r) {
  validateStoredOutcome(r);
  check(Object.hasOwn(r, 'learning') === Object.hasOwn(r, 'assessment'), 'workflow learning state');
  return r;
}
export function validateStoredOutcome(r) {
  check(r && typeof r === 'object', 'outcome');
  if (Object.hasOwn(r, 'escapeKeys')) {
    const keys=r.escapeKeys;
    check(Array.isArray(keys) && keys.length>0 && keys.every(key=>typeof key==='string' && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(key)) && new Set(keys).size===keys.length,'escapeKeys');
  }
  if (Object.hasOwn(r, 'learning') && !(r.learning === null && r.assessment)) {
    const v = r.learning;
    check(v && (v.taskId === null || isUuid(v.taskId)), 'learning.taskId');
    check(
      v.candidate === null || (typeof v.candidate === 'string' && /^[a-f0-9]{64}$/.test(v.candidate)),
      'learning.candidate',
    );
    check(
      Array.isArray(v.urgent) &&
        v.urgent.every((code) => urgentReasons.includes(code)) &&
        new Set(v.urgent).size === v.urgent.length,
      'learning.urgent',
    );
    check(count(v.repeated), 'learning.repeated');
  }
  if (Object.hasOwn(r, 'assessment')) validateAssessment(r.assessment);
  for (const key of ['id', 'workflowId']) check(isUuid(r[key]), key);
  for (const key of ['name', 'project']) check(string(r[key], 512), key);
  for (const key of ['at', 'createdAt']) check(iso(r[key]), key);
  check(count(r.revision) && r.revision > 0, 'revision');
  check(
    r.workload === null || (typeof r.workload === 'string' && /^[a-f0-9]{64}$/.test(r.workload)),
    'workload',
  );
  check(statuses.includes(r.status), 'status');
  check(Array.isArray(r.flags) && r.flags.every((x) => flags.includes(x)), 'flags');
  check(typeof r.finalNote === 'boolean', 'finalNote');
  const times = (v, keys) => keys.forEach((k) => check(v[k] === null || count(v[k]), k));
  times(r, ['activeMs', 'waitMs']);
  check(Array.isArray(r.steps) && r.steps.length > 0 && r.steps.length <= 33, 'steps');
  for (const s of [r, ...r.steps]) {
    for (const k of ['elapsedMs', 'launches', 'loops']) check(count(s[k]), k);
    if (s !== r) {
      check(string(s.name, 64), 'step.name');
      times(s, ['activeMs']);
    }
  }
  return r;
}
export function runnerBrief(p) {
  return JSON.stringify({ task: p.title, change: p.change, regressionTest: p.test, sourceRuns: p.citations });
}
export function validateDraft(p, allowedIds, requireCause = false) {
  check(p && typeof p === 'object' && !Array.isArray(p), 'proposal');
  const extra = ['layer', 'behaviour', 'mechanism'];
  if (requireCause || extra.some((k) => Object.hasOwn(p, k))) {
    check(
      ['workflow', 'runner', 'reviewer', 'dependency'].includes(p.layer) &&
        (p.layer === p.kind || (p.layer === 'dependency' && p.kind === 'runner')),
      'layer',
    );
    for (const k of ['behaviour', 'mechanism']) check(string(p[k], 1500), k);
  }
  const fields = [
    ...extra,
    'kind',
    'title',
    'reason',
    'citations',
    'counterevidence',
    'change',
    'step',
    'test',
    'metric',
    'safeguard',
  ];
  check(
    Object.keys(p).every((k) => fields.includes(k)),
    'proposal.keys',
  );
  check(['workflow', 'runner', 'reviewer'].includes(p.kind), 'kind');
  for (const [key, max] of Object.entries({
    title: 140,
    reason: 1500,
    counterevidence: 1500,
    change: 8192,
    test: 1500,
  }))
    check(string(p[key], max), key);
  check(p.kind === 'workflow' ? string(p.step, 64) : p.step === null, 'step');
  check(
    Array.isArray(p.citations) &&
      p.citations.length >= 1 &&
      p.citations.length <= 5 &&
      new Set(p.citations).size === p.citations.length &&
      p.citations.every((id) => isUuid(id) && allowedIds.includes(id)),
    'citations',
  );
  check(metrics.includes(p.metric), 'metric');
  check(safeguards.includes(p.safeguard), 'safeguard');
  if (p.kind === 'runner') check(runnerBrief(p).length <= 4096, 'runner brief length');
  return p;
}
export { median } from './scoring/engine.mjs';
export { compareWorkflow as compareOutcomes } from './scoring/workflow.mjs';

const finite = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const text = (x) => typeof x === 'string';
const nullableText = (x) => x === null || text(x);
function validateFinding(f) {
  check(f && classifications.includes(f.label), 'finding.label');
  check(string(f.quote, 500), 'finding.quote');
}
export function validateCall(v) {
  check(v && isUuid(v.id) && isUuid(v.workflowId), 'call identity');
  check(count(v.revision) && v.revision > 0, 'call revision');
  check(iso(v.at), 'call timestamp');
  check(string(v.model, 400), 'call model');
  check(['started', 'complete', 'failed', 'interrupted'].includes(v.status), 'call status');
  check(v.cost === null || finite(v.cost), 'call cost');
  return v;
}
export function validateReviewerStatus(v) {
  check(v && typeof v.configured === 'boolean', 'configured');
  for (const key of ['dailyBudget', 'reviewerRevision', 'queued', 'modelRevision']) check(count(v[key]), key);
  for (const key of ['provider', 'model', 'effort']) check(nullableText(v[key]), key);
  check(v.agentId === null || isUuid(v.agentId), 'agentId');
  return v;
}
export function validateProposal(v) {
  check(v && isUuid(v.id) && isUuid(v.workflowId), 'proposal identity');
  for (const key of ['revision', 'reviewerRevision']) check(count(v[key]) && v[key] > 0, key);
  check(iso(v.at), 'proposal date');
  check(['pending', 'approved', 'dismissed', 'applied', 'superseded'].includes(v.status), 'proposal status');
  validateDraft(v.draft, v.draft?.citations ?? []);
  if (v.draft.layer || Object.hasOwn(v, 'sourceRevisions')) {
    const revisions = v.sourceRevisions;
    check(
      revisions &&
        typeof revisions === 'object' &&
        !Array.isArray(revisions) &&
        Object.keys(revisions).length === v.draft.citations.length &&
        v.draft.citations.every((id) => count(revisions[id]) && revisions[id] > 0),
      'sourceRevisions',
    );
  }
  check(nullableText(v.reason), 'dismissal reason');
  check(v.effectiveAt === null || iso(v.effectiveAt), 'effectiveAt');
  check(
    v.effectiveRevision === null || (count(v.effectiveRevision) && v.effectiveRevision > 0),
    'effectiveRevision',
  );
  if (v.evaluation !== null) {
    check(v.evaluation && typeof v.evaluation.passed === 'boolean', 'evaluation passed');
    check(count(v.evaluation.count) && v.evaluation.count >= 2, 'evaluation size');
    check(typeof v.evaluation.key === 'string' && /^[0-9a-f]{64}$/.test(v.evaluation.key), 'evaluation key');
  }
  if (v.result !== null) {
    check(v.result && ['helped', 'regressed', 'inconclusive'].includes(v.result.verdict), 'verdict');
    for (const key of ['before', 'after', 'guardBefore', 'guardAfter'])
      check(v.result[key] === null || finite(v.result[key]), key);
    for (const key of ['beforeIds', 'afterIds'])
      check(Array.isArray(v.result[key]) && v.result[key].length <= 5 && v.result[key].every(isUuid), key);
  }
  return v;
}
export function validatePacket(v) {
  check(v && isUuid(v.id), 'packet identity');
  check(text(v.request), 'run request');
  check(Array.isArray(v.steps) && v.steps.length > 0, 'evidence steps');
  for (const s of v.steps) {
    check(string(s.name, 64) && text(s.prompt), 'evidence step');
    check(Array.isArray(s.notes), 'evidence notes');
    for (const n of s.notes) check(n && count(n.id) && text(n.summary) && text(n.excerpt), 'evidence note');
  }
  for (const key of ['ownerAnswers', 'ownerReviews', 'agentDecisions']) {
    check(Array.isArray(v[key]), key);
    for (const record of v[key]) {
      check(string(record.step, 64), 'decision step');
      if (key === 'ownerReviews')
        check(
          ['approved', 'sent_back'].includes(record.verdict) && nullableText(record.comment),
          'review verdict',
        );
      else check(text(record.answer), 'answer');
      if (key === 'ownerAnswers') check(nullableText(record.question), 'owner question');
    }
  }
  if (Object.hasOwn(v, 'quality')) {
    check(Array.isArray(v.quality) && v.quality.length <= 10, 'quality');
    for (const item of v.quality) {
      check(
        item && typeof item.id === 'string' && /^(event|requirement):[1-9]\d*$/.test(item.id),
        'quality.id',
      );
      check(string(item.text, 800), 'quality.text');
    }
  }
  if (v.finding !== null) validateFinding(v.finding);
  return v;
}
