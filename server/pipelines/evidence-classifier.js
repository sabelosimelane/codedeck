import { classifyEvidence as classifyProse } from '../../shared/workflow-improvements.mjs';
import { traceProblem } from './review-scope.js';
import { inspectTestProofs } from './test-proof.js';

// Scope keyword heuristics to narrative text. TEST-PROOF metadata describes the
// scenario under test, including failures that did not occur.
export function narrative(text) {
  return text.replace(/^[ \t]*PROOF\b.*$/gm, '');
}

const fileNames = (proof) =>
  [proof.scenario, proof.assertion, proof.observed, proof.procedure].join(' ').match(/[\w-]+\.[a-z]\w*/g) ?? [];

/**
 * The note without the paragraphs about checks the owner deferred: the ones that name the check, or
 * a file no other check mentions. The note is written before the owner decides, so it still calls
 * them unverified. Anything else it reports as unproven stays.
 */
function withoutDeferred(text, proofs, deferrals) {
  const deferred = proofs.filter((p) => p.outcome === 'skip' && deferrals.includes(p.checkId));
  const elsewhere = new Set(proofs.filter((p) => !deferred.includes(p)).flatMap(fileNames));
  const names = new Set([
    ...deferred.map((p) => p.checkId),
    ...deferred.flatMap(fileNames).filter((name) => !elsewhere.has(name)),
  ]);
  return text
    .split('\n')
    .filter((line) => !(line.match(/[\w-]+(?:\.[\w-]+)*/g) ?? []).some((word) => names.has(word)))
    .join('\n');
}

export function classifyEvidence(step, note, deferrals = []) {
  if (!/test|verify|proof|acceptance/i.test(step)) return classifyProse(step, note);
  // A command path containing "evidence" and a control showing "pending"
  // describe separate things. Keep genuine warnings within each field.
  const text = narrative(note).replace(/^[ \t]*TRACE\b.*$/gm, (line) => {
    if (line.split('|')[6]?.trim() !== 'EXECUTED' || traceProblem([line.trim()], [])) return line;
    return line.replaceAll('|', '\n');
  });
  if (!/^[ \t]*PROOF\b/m.test(note)) return classifyProse(step, text);
  const { proofs, problems } = inspectTestProofs(note);
  const flags = new Set(classifyProse(step, withoutDeferred(text, proofs, deferrals)));
  if (
    problems.length ||
    proofs.some(
      (p) =>
        ['fail', 'flaky'].includes(p.outcome) || (p.outcome === 'skip' && !deferrals.includes(p.checkId)),
    )
  )
    flags.add('proofGap');
  return [...flags];
}
