import { classifyEvidence as classifyProse } from '../../shared/workflow-improvements.mjs';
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
  if (!/test|verify|proof|acceptance/i.test(step) || !/^[ \t]*PROOF\b/m.test(note))
    return classifyProse(step, note);
  const { proofs, problems } = inspectTestProofs(note);
  const flags = new Set(classifyProse(step, withoutDeferred(narrative(note), proofs, deferrals)));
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
