import { openCheckIds } from '../../shared/closure-evidence.mjs';

import { classifyEvidence, narrative } from './evidence-classifier.js';
import { mentionsProofGap } from '../../shared/workflow-improvements.mjs';
import { redactReviewText } from '../cli-naming-client.js';
import { assessmentPacket } from './assessment-packet.js';

const adverse =
  /\b(?:needs[ _-]+fixes|not ready for release|verdict\s*(?:\d+)?\s*[:—-]?\s*fail(?:ed)?|REPAIR \d+)\b/i;
const escaped = /\bconfirmed escaped defect\b/i;
const decisive =
  /\b(?:needs[ _-]+fixes|not ready for release|verdict|REPAIR \d+|caught|reproduced|missing|pending|unverified|blocked|confirmed escaped defect|high severity|defer(?:red)?|failed)\b/i;

// Keep an interior signal as well as the boundaries. Redact before slicing.
export function excerpt(value, limit) {
  const text = redactReviewText(value).replace(/\/(?:Users|home|private|var|tmp)\/[^\s",]+/g, '[path]');
  if (text.length <= limit) return text;
  const part = Math.floor((limit - 2) / 3);
  const middle = Math.min(
    text.length - part * 2,
    Math.max(part, text.search(decisive) - Math.floor(part / 4)),
  );
  return text.slice(0, part) + '…' + text.slice(middle, middle + part) + '…' + text.slice(-part);
}

export function selectNotes(notes) {
  if (notes.length <= 3) return notes;
  const middle = notes.slice(1, -1);
  const signal = middle.findLast((n) => decisive.test(n.content));
  return [notes[0], signal ?? middle.at(-1), notes.at(-1)];
}

export function qualitySignals(run, journal) {
  if (!journal) return null;
  const history = journal.readRunHistory(run.id);
  if (!history.events.length && !history.snapshots.length && !history.corruptRecords.length) return null;
  const packet = assessmentPacket([
    { ...history, runId: run.id, sources: [{ id: 'request', text: run.input }] },
  ]);
  const closure = history.events.findLast((e) => e.kind === 'closure')?.body;
  return { packet, closure, history };
}

export function qualityExcerpts(quality) {
  if (!quality) return [];
  const records = quality.packet.sources.filter((s) => s.id !== 'request');
  const important = records.filter((s) =>
    /"kind":"(?:finding|initial_review|reconciliation|closure)"|"outcome":"fail"|"action":"defer"/.test(
      s.text,
    ),
  );
  const selected = new Set([...important.slice(-8), ...records.slice(-2)]);
  return [...selected].map((s) => ({ id: s.id, text: excerpt(s.text, 800) }));
}

function missingReview(run, history, candidate) {
  return run.definition.steps.some(
    (step, index) =>
      step.reviewCapability &&
      !history?.events.some(
        (e) =>
          e.kind === 'reconciliation' &&
          e.body.stepIndex === index &&
          (run.definition.closureCapability === 'report-v1'
            ? e.body.attempt === run.steps[index].attempt
            : e.body.candidateDigest === candidate),
      ),
  );
}

// Replay only proven classification mistakes. Never rewrite the stored outcome.
export function reconcileUrgency(run, history, urgent, notes) {
  const issues = new Set(urgent);
  const closure = history.events.findLast((e) => e.kind === 'closure')?.body;
  if (
    issues.has('missedReview') &&
    run.definition.closureCapability === 'report-v1' &&
    run.definition.steps.some((step) => step.reviewCapability) &&
    closure?.route !== 'review' &&
    !missingReview(run, history)
  )
    issues.delete('missedReview');

  if (
    issues.has('proofGap') &&
    closure?.stage === 'completion' &&
    ['verified', 'deferred'].includes(closure.status)
  ) {
    let matched = false;
    for (const [index, step] of run.definition.steps.entries()) {
      if (!/test|verify|proof|acceptance/i.test(step.name)) continue;
      const note = notes.lastWritten(run.id, index);
      if (!note) continue;
      const text = note.summary + '\n' + note.content;
      const deferrals = closure.status === 'deferred' ? openCheckIds(closure) : [];
      if (classifyEvidence(step.name, text, deferrals).includes('proofGap')) return [...issues];
      if (classifyEvidence(step.name, text).includes('proofGap')) matched = true;
      if (mentionsProofGap(text)) matched = true;
    }
    if (matched) issues.delete('proofGap');
  }
  return [...issues];
}

export function learningSignals(run, h, quality, flags, stoppedGap) {
  const urgent = new Set();
  const delivered = run.status === 'complete';
  let repeated = 0;
  for (const [index, step] of run.definition.steps.entries()) {
    const reports = h.notes.filter((n) => n.stepIndex === index);
    const last = reports.at(-1);
    if (
      delivered &&
      last &&
      (step.testCapability || /test|verify|proof|acceptance/i.test(step.name)) &&
      adverse.test(narrative(last.summary + '\n' + last.content))
    )
      urgent.add('contradictedCompletion');
    for (let i = 1; i < reports.length; i++) {
      if (reports[i].content === reports[i - 1].content && reports[i].summary === reports[i - 1].summary)
        repeated++;
    }
  }
  if (delivered && missingReview(run, quality?.history, quality?.packet.candidate))
    urgent.add('missedReview');
  if (
    h.answers.some((a) => escaped.test(a.answer)) ||
    h.reviews.some((r) => r.comment !== null && escaped.test(r.comment))
  )
    urgent.add('escapedDefect');
  if (quality?.packet.open.length) urgent.add('highRisk');
  if (quality?.closure?.route === 'review') urgent.add('missedReview');
  if (
    quality?.history.corruptRecords.length ||
    quality?.closure?.status === 'blocked' ||
    (delivered &&
      run.definition.closureCapability === 'delivery-v1' &&
      quality?.closure?.stage !== 'completion')
  )
    flags.add('proofGap');
  if (stoppedGap || flags.has('proofGap')) urgent.add('proofGap');
  if (
    run.steps.some((s) => s.status === 'limit_accepted') &&
    (urgent.size ||
      quality?.closure?.stage === 'limit' ||
      h.notes.some((n) => /work still open/i.test(n.content)))
  )
    urgent.add('acceptedLimit');
  return { taskId: run.taskId, candidate: quality?.packet.candidate ?? null, urgent: [...urgent], repeated };
}
