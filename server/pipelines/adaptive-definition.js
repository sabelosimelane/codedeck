/**
 * Which built-in workflows this CodeDeck offers, and the proof behind offering the Adaptive one.
 *
 * The Adaptive workflow is never in WORKFLOW_TEMPLATES: that list is what startup saves and links by
 * name, and the owner has to pick this one. It is offered only while no safeguard is missing.
 */
import { ADAPTIVE_TEMPLATE } from '../../shared/adaptive-workflow.mjs';
import { WORKFLOW_TEMPLATES } from '../../shared/workflow-templates.mjs';
import { adaptiveReadiness } from './adaptive-readiness.js';
import { builtinTemplateDefinition } from './workflow-store.js';

/**
 * The main local proof of each safeguard in this release, or null where there is none yet. To publish,
 * name the record of a passed final regression as `localReleaseEvidence`; to withdraw, set the
 * safeguard that no longer holds to null. Saved workflows and runs are not affected by either.
 */
export const ADAPTIVE_RELEASE_PROOF = Object.freeze({
  supportedLocalLaunch: 'server/__tests__/adaptive-intake-profile.test.js',
  pinnedScopeAndApprovals: 'server/__tests__/adaptive-intake-api.test.js',
  allRequestScenarios: 'server/__tests__/adaptive-journeys.test.js',
  evidenceAccounting: 'server/__tests__/adaptive-accounting-journey.test.js',
  admissionAndCancellation: 'server/__tests__/adaptive-staffing-journey.test.js',
  creditedProgress: 'crew/__tests__/adaptive-recovery-progress.test.js',
  boundedRecoveryAndOwnerControl: 'server/__tests__/adaptive-recovery-journey.test.js',
  independentVerifier: 'server/__tests__/adaptive-verification-engine.test.js',
  isolatedFirstAssessment: 'server/__tests__/adaptive-verification-journey.test.js',
  testOnlyVerification: 'server/__tests__/adaptive-verification-engine.test.js',
  failureClassificationAndRiskRetention: 'server/__tests__/adaptive-verification-journey.test.js',
  verifiedClosure: 'server/__tests__/adaptive-verification-engine.test.js',
  liveRecoveryVisibility: 'server/__tests__/adaptive-recovery-relay.test.js',
  staffingAndReuseVisibility: 'server/__tests__/adaptive-board-records.test.js',
  trustedCorroboration: 'server/__tests__/adaptive-learning-policy.test.js',
  independentTrialDeveloper: 'server/__tests__/adaptive-trials.test.js',
  ownerApprovalAndRollback: 'server/__tests__/workflow-improvements.test.js',
  legacyCompatibility: 'server/__tests__/adaptive-legacy.test.js',
  localReleaseEvidence: 'docs/reports/2026-12-28-adaptive-workflow-release.md',
});

/** What this release attests to the readiness gate. */
export function adaptiveSafeguards() {
  return Object.fromEntries(Object.entries(ADAPTIVE_RELEASE_PROOF).map(([name, proof]) => [name, proof !== null]));
}

/** The built-in workflows the owner can pick, and the safeguards that keep the Adaptive one out. */
export function builtinOffer(safeguards = adaptiveSafeguards()) {
  const { ready, missing } = adaptiveReadiness(safeguards);
  return { templates: ready ? [...WORKFLOW_TEMPLATES, ADAPTIVE_TEMPLATE] : [...WORKFLOW_TEMPLATES], missing };
}

/** Saves the Adaptive workflow linked to its template without asking the gate, for local tests only. */
export function installAdaptiveTestDefinition({ workflows } = {}) {
  if (typeof workflows?.create !== 'function') throw new TypeError('adaptive definition: workflows must be a workflow store');
  const base = builtinTemplateDefinition(ADAPTIVE_TEMPLATE);
  return workflows.create(base, {
    source: { kind: 'builtin', id: ADAPTIVE_TEMPLATE.id, version: ADAPTIVE_TEMPLATE.version, base, updatedAt: null },
  });
}
