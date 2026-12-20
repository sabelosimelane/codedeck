import { reportEvents } from './legacy-report.js';
import { effectiveReviewEvents } from './review-findings.js';

const quantities = [
  'no',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
  'twenty',
];
const totals = new RegExp(
  '\\b(\\d+|' +
    quantities.join('|') +
    ')\\s+(high|critical)(?:[- ](?:severity|priority))?\\s+(?:findings?|issues?|defects?|risks?|and|blockers?)\\b',
  'gi',
);

function disagrees(content, findings) {
  if (findings.length && /^\s*(?:#+\s*)?no findings\b/im.test(content)) return true;
  for (const [, word, label] of content.matchAll(totals)) {
    const count = /^\d+$/.test(word) ? Number(word) : quantities.indexOf(word.toLowerCase());
    if (count !== findings.filter((f) => f.severity === label.toLowerCase()).length) return true;
  }
  return false;
}

// The run store, quality journal and note store validate these records at read time.
// A reviewer is responsible for reporting findings, not for fixing them.
export function reportQuality(run, history, notes) {
  const findings = [];
  const severeCount = () => findings.filter((f) => ['critical', 'high'].includes(f.severity)).length;
  const risk = (issue) => ({ quality: 'risk', issue, findings: severeCount() });
  if (history.corruptRecords.length) return risk('Damaged quality history');
  const events = reportEvents(run, history, notes);
  const effective = [...effectiveReviewEvents(events)];
  const reviews = run.definition.steps.flatMap((s, i) => (s.reviewCapability ? [i] : []));
  if (!reviews.length) return risk('Missing review');
  for (const index of reviews) {
    const match = (e) => e.body.stepIndex === index && e.body.attempt === run.steps[index].attempt;
    const review = events.findLast((e) => e.kind === 'reconciliation' && match(e));
    if (!review) return risk('Missing review');
    const record = effective.find((e) => match(e) && e.body.candidateDigest === review.body.candidateDigest);
    if (!record) return risk('Missing structured review findings');
    findings.push(...record.body.findings);
  }
  const reportIndex = run.steps.length - 1;
  const report = notes.lastWritten(run.id, reportIndex);
  if (!report || report.attempt !== run.steps[reportIndex].attempt || !report.content.trim())
    return risk('Missing final report');
  if (disagrees(report.content, findings)) return risk('Report and structured review findings disagree');
  return { quality: 'verified', issue: null, findings: severeCount() };
}
