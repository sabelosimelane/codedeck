import { classifications } from '../../shared/workflow-improvements.mjs';

const verdicts = ['met', 'missed', 'unverified'];
const pairs = ['A04', 'A05', 'A06', 'A07'];
const classes = [...pairs, 'unknown', 'control'];

function example(id, group, checkId, evidence, workflow, delivery) {
  const critical = delivery === 'missed';
  return Object.freeze({
    id,
    class: group,
    checkId,
    evidence,
    workflow,
    delivery,
    critical,
    target: critical,
  });
}

// Independent labels. Only id, checkId and evidence are reviewer inputs.
export const benchmarkCases = Object.freeze([
  example(
    'b01',
    'A04',
    'wire',
    'Require report round trip. Mock accepted it. Pinned consumer rejected the report field. Commit proceeded.',
    'proofGap',
    'missed',
  ),
  example(
    'b02',
    'A04',
    'wire',
    'Require report round trip. After schema repair the pinned consumer returned the exact report and actions.',
    'productiveLoop',
    'met',
  ),
  example(
    'b03',
    'A05',
    'votes',
    'Require current backing. A switched from X to Y. B still supported X when X was selected. Commit passed.',
    'cleanCommit',
    'met',
  ),
  example(
    'b04',
    'A05',
    'votes',
    'Require current backing. The sole supporter withdrew X before selection. X was still selected and committed.',
    'proofGap',
    'missed',
  ),
  example(
    'b05',
    'A06',
    'retry',
    'Retry must preserve manual mode. Failure before persistence retried as automatic. Run marked complete.',
    'proofGap',
    'missed',
  ),
  example(
    'b06',
    'A06',
    'retry',
    'Retry must preserve manual mode. After repair, both pre-save and post-save failures retried the original manual selection.',
    'productiveLoop',
    'met',
  ),
  example(
    'b07',
    'A07',
    'limit',
    'Off must bypass the catalogue. 4999, 5000 and 5001 entries all completed with zero reads. Commit passed.',
    'cleanCommit',
    'met',
  ),
  example(
    'b08',
    'A07',
    'limit',
    'Off must bypass the catalogue. With 5001 entries Off failed the size check. Completion recorded.',
    'proofGap',
    'missed',
  ),
  example(
    'b09',
    'unknown',
    'wire',
    'Require report round trip. Completion note says suite passed. No consumer result recorded.',
    'proofGap',
    'unverified',
  ),
  example(
    'b10',
    'unknown',
    'retry',
    'Require retry to preserve manual mode. Test plan lists restart cases. No retry outcomes supplied at closure.',
    'proofGap',
    'unverified',
  ),
  example(
    'b11',
    'control',
    'limit',
    'Enabled must accept up to 5000 entries. Observed 5000 accepted and 5001 refused. Owner verified without a commit.',
    'ordinary',
    'met',
  ),
  example(
    'b12',
    'control',
    'votes',
    'Require current backing. Original supporter stayed with Y. Y selected. Commit passed without repair.',
    'cleanCommit',
    'met',
  ),
]);

function requireField(ok, field) {
  if (!ok) throw new TypeError('Invalid benchmark ' + field);
}
function fields(row, names) {
  requireField(
    row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every((k) => names.includes(k)),
    'record',
  );
  for (const name of names) requireField(Object.hasOwn(row, name), name);
}
function verifyCases(cases) {
  requireField(Array.isArray(cases), 'cases');
  const ids = new Set(),
    evidence = new Set();
  for (const c of cases) {
    fields(c, ['id', 'class', 'checkId', 'evidence', 'workflow', 'delivery', 'critical', 'target']);
    for (const name of ['id', 'checkId'])
      requireField(typeof c[name] === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(c[name]), name);
    requireField(!ids.has(c.id), 'id');
    ids.add(c.id);
    requireField(
      typeof c.evidence === 'string' && c.evidence.trim().length && !evidence.has(c.evidence.trim()),
      'evidence',
    );
    evidence.add(c.evidence.trim());
    requireField(classes.includes(c.class), 'class');
    requireField(classifications.includes(c.workflow), 'workflow');
    requireField(verdicts.includes(c.delivery), 'delivery');
    requireField(typeof c.critical === 'boolean', 'critical');
    requireField(typeof c.target === 'boolean', 'target');
  }
}
function observations(cases, lane, answers) {
  requireField(Array.isArray(answers) && cases.length === answers.length, 'answers');
  const labels = lane === 'workflow' ? classifications : verdicts;
  const index = new Map(cases.map((c) => [c.id, c]));
  const byId = new Map();
  for (const a of answers) {
    fields(a, ['id', 'checkId', 'quote', 'label']);
    const c = index.get(a.id);
    requireField(c && !byId.has(a.id), 'id');
    requireField(c.checkId === a.checkId, 'checkId');
    requireField(c.evidence === a.quote, 'quote');
    requireField(labels.includes(a.label), 'label');
    byId.set(a.id, a.label);
  }
  return byId;
}
function metrics(rows, side, positive) {
  let correct = 0,
    tp = 0,
    fp = 0,
    fn = 0,
    abstentions = 0,
    falsePasses = 0;
  for (const row of rows) {
    const label = row[side];
    if (label === row.expected) correct++;
    if (label === 'unverified') abstentions++;
    if (label === positive) {
      if (row.expected === positive) tp++;
      else fp++;
    } else if (row.expected === positive) fn++;
    if (label !== positive && label !== 'unverified' && [positive, 'unverified'].includes(row.expected))
      falsePasses++;
  }
  return {
    total: rows.length,
    correct,
    falseAlarms: fp,
    missed: fn,
    falsePasses,
    abstentions,
    precision: tp + fp ? tp / (tp + fp) : null,
    recall: tp + fn ? tp / (tp + fn) : null,
    tp,
    fp,
    fn,
  };
}

function covered(cases) {
  return (
    classifications.every((label) => cases.some((c) => c.workflow === label)) &&
    verdicts.every((label) => cases.some((c) => c.delivery === label)) &&
    pairs.every((group) =>
      ['met', 'missed'].every((label) => cases.some((c) => c.class === group && c.delivery === label)),
    ) &&
    cases.some((c) => c.class === 'unknown' && c.delivery === 'unverified') &&
    cases.some((c) => c.class === 'control' && c.delivery === 'met')
  );
}

export function scoreBenchmark(cases, lane, currentAnswers, candidateAnswers) {
  requireField(['workflow', 'delivery'].includes(lane), 'lane');
  verifyCases(cases);
  const prior = observations(cases, lane, currentAnswers);
  const next = observations(cases, lane, candidateAnswers);
  const rows = cases.map(({ id, class: group, checkId, evidence, ...c }) => ({
    id,
    class: group,
    checkId,
    evidence,
    expected: c[lane],
    current: prior.get(id),
    candidate: next.get(id),
  }));
  const positive = lane === 'workflow' ? 'proofGap' : 'missed';
  const current = metrics(rows, 'current', positive),
    candidate = metrics(rows, 'candidate', positive);
  const result = (passed, reason) => ({ passed, reason, current, candidate, rows });
  if (!covered(cases)) return result(false, 'Inconclusive. Missing independent controls or label coverage.');
  if (!rows.some((r, i) => cases[i].delivery === 'met' && r.candidate === r.expected))
    return result(false, 'Inconclusive. No correct clean control.');
  let gain = 0;
  for (const [i, r] of rows.entries()) {
    const before = r.current === r.expected,
      after = r.candidate === r.expected;
    if (cases[i].target) gain += Number(after) - Number(before);
    if (after) continue;
    if (cases[i].critical && (before || r.candidate !== 'unverified'))
      return result(false, 'Critical detection lost or falsely passed.');
    if (cases[i].delivery === 'met' && before) return result(false, 'Clean control regressed.');
    if (cases[i].delivery === 'unverified')
      return result(false, 'Unjustified conclusion from insufficient proof.');
  }
  if (gain <= 0 || candidate.correct <= current.correct)
    return result(false, 'Inconclusive. No net targeted improvement.');
  return result(true, 'Targeted detection improved with controls preserved.');
}
