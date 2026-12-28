/**
 * Pure policy decisions for Adaptive independent verification (§8.1–§8.4): only what the guards of
 * every workflow do not decide. The first judgement before disclosure (`capture`) and the retention of
 * risks (`checkPinnedRisks`) are in test-protocol.js. No filesystem, network, clock or database access here.
 */
import { lostCheck } from './test-inventory.js';

const nonEmpty = value => typeof value === 'string' && value.trim() !== '';

/**
 * §8.1: Select a fresh verifier outside the implementation chain.
 * Denies authors, reporters, specialists and reused development sessions.
 */
export function checkVerifierEligibility({
  verifierAgentId,
  verifierSessionId = null,
  authors = [],
  reporterAgentIds = [],
  specialistAgentIds = [],
  developerSessionIds = [],
} = {}) {
  if (!nonEmpty(verifierAgentId)) throw new TypeError('verifierAgentId must be a non-empty string');
  if (verifierSessionId !== null && !nonEmpty(verifierSessionId)) {
    throw new TypeError('verifierSessionId must be null or a non-empty string');
  }
  if (authors.includes(verifierAgentId)) {
    return { eligible: false, deniedRole: 'author', reason: 'Verifier authored this candidate' };
  }
  if (reporterAgentIds.includes(verifierAgentId)) {
    return { eligible: false, deniedRole: 'reporter', reason: 'Verifier reported this issue' };
  }
  if (specialistAgentIds.includes(verifierAgentId)) {
    return { eligible: false, deniedRole: 'specialist', reason: 'Verifier acted as repair specialist' };
  }
  if (verifierSessionId !== null && developerSessionIds.includes(verifierSessionId)) {
    return { eligible: false, deniedRole: 'session', reason: 'Verifier session was already used in Develop' };
  }
  return { eligible: true, deniedRole: null, reason: null };
}

/**
 * §8.2: What the guard of every workflow (`validateTestChanges`) cannot see in the changes Verify made.
 * That guard compares digests: it refuses product files, locked and deleted tests, moved revisions and
 * undocumented edits. Left for here are the content of a documented test edit, and paths the candidate
 * holds no digest of (links, and names that may hold a secret). Every test that ran before must still be there
 * and run, with each of its assertions (test-inventory.js). One violation refuses the whole patch.
 */
export function validateTestOnlyPatch({ changes, uncompared }) {
  if (!Array.isArray(uncompared) || !uncompared.every(nonEmpty)) throw new TypeError('uncompared must be a list of paths');
  if (!Array.isArray(changes)) throw new TypeError('changes must be a list');
  const violations = uncompared.map(path => ({ path, code: 'uncompared_path', reason: `Test changed a path that cannot be compared: ${path}` }));
  for (const { path, before, after } of changes) {
    if (!nonEmpty(path)) throw new TypeError('changes need a path');
    if (before !== null && typeof before !== 'string') throw new TypeError(`${path}: before must be text or null`);
    if (typeof after !== 'string') throw new TypeError(`${path}: after must be text`);
    const lost = lostCheck(before, after, path);
    if (lost) {
      violations.push({ path, code: 'test_weakened', reason: `Test switched a check off instead of correcting it: ${path} (${lost})` });
    }
  }
  return { ok: violations.length === 0, violations };
}

const IMPACTS = [null, 'product', 'test', 'evidence'];

/**
 * §8.3: Whose work one REPAIR line is. A fault of the test or its evidence stays with Verify, and so does
 * a failure shown on the base. A product fault goes to Develop once Verify has shown it on this candidate;
 * without that it is not established, and Verify has to look further. That it names a rule, its cases and
 * a control is checked by `repairPlan`. A fault of the environment is a local fix for Develop.
 */
export function classifyVerificationFailure({ impact, cause, reproduced }) {
  if (!IMPACTS.includes(impact)) throw new TypeError('impact must be product, test, evidence or null');
  if (cause !== null && !nonEmpty(cause)) throw new TypeError('cause must be a repair class or null');
  if (typeof reproduced !== 'boolean') throw new TypeError('reproduced must be a boolean');
  if (impact === 'test' || impact === 'evidence') return { category: impact, owner: 'verify' };
  if (impact === null && cause === 'verification') return { category: 'test', owner: 'verify' };
  if (impact === null && cause === 'baseline') return { category: 'baseline', owner: 'verify' };
  if (cause === 'infrastructure') return { category: 'environment', owner: 'develop' };
  return reproduced ? { category: 'behaviour', owner: 'develop' } : { category: 'uncertain', owner: 'diagnose' };
}

/**
 * §8.4: What keeps an adaptive run open although the closing decision of every workflow
 * (`assessClosure`, which demands current proof, final suites and settled findings) found nothing.
 * `settledIds` are the checks that decision covered; each blocker names the step that has to act.
 */
export function evaluateAdaptiveAcceptance({ obligationIds, settledIds, judgedFirst, verifierEligible, openQuestions }) {
  if (!Array.isArray(obligationIds) || !obligationIds.length || !obligationIds.every(nonEmpty)) throw new TypeError('obligationIds must name at least one obligation');
  if (!Array.isArray(settledIds) || !settledIds.every(nonEmpty)) throw new TypeError('settledIds must be a list of check IDs');
  if (typeof judgedFirst !== 'boolean') throw new TypeError('judgedFirst must be a boolean');
  if (typeof verifierEligible !== 'boolean') throw new TypeError('verifierEligible must be a boolean');
  if (!Number.isSafeInteger(openQuestions) || openQuestions < 0) throw new TypeError('openQuestions must be a count');
  const settled = new Set(settledIds);
  const blockers = [];
  if (!verifierEligible) blockers.push({ route: 'owner', reason: 'Independent verification requires an agent and terminal outside Develop.' });
  // Develop asks again, which is where the owner's answer is taken up.
  if (openQuestions > 0) blockers.push({ route: 'repair', reason: `Work waits for an answer of the owner (${openQuestions} open).` });
  if (!judgedFirst) blockers.push({ route: 'test', reason: 'Record an independent first judgement of this candidate.' });
  for (const id of obligationIds) {
    if (!settled.has(id)) blockers.push({ route: 'test', reason: `Provide current passing proof for the original obligation ${id}` });
  }
  return blockers;
}
