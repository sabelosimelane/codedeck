import { classifyEvidence as classifyProse } from '../../shared/workflow-improvements.mjs';
import { inspectTestProofs } from './test-proof.js';

// Scope keyword heuristics to narrative text. TEST-PROOF metadata describes the
// scenario under test, including failures that did not occur.
export function narrative(text) {
  return text.replace(/^[ \t]*PROOF\b.*$/gm, '');
}

export function classifyEvidence(step, note, deferrals = []) {
  if (!/test|verify|proof|acceptance/i.test(step) || !/^[ \t]*PROOF\b/m.test(note))
    return classifyProse(step, note);
  const flags = new Set(classifyProse(step, narrative(note)));
  const { proofs, problems } = inspectTestProofs(note);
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
