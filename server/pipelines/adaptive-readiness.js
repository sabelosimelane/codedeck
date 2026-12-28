/** Required before the Adaptive definition can appear in the ordinary workflow picker. */
export const REQUIRED_ADAPTIVE_SAFEGUARDS = Object.freeze([
  'supportedLocalLaunch',
  'pinnedScopeAndApprovals',
  'allRequestScenarios',
  'evidenceAccounting',
  'admissionAndCancellation',
  'creditedProgress',
  'boundedRecoveryAndOwnerControl',
  'independentVerifier',
  'isolatedFirstAssessment',
  'testOnlyVerification',
  'failureClassificationAndRiskRetention',
  'verifiedClosure',
  'liveRecoveryVisibility',
  'staffingAndReuseVisibility',
  'trustedCorroboration',
  'independentTrialDeveloper',
  'ownerApprovalAndRollback',
  'legacyCompatibility',
  'localReleaseEvidence',
]);

/** Only explicit, own boolean attestations from the publishing caller count. */
export function adaptiveReadiness(safeguards) {
  const supplied = safeguards !== null && typeof safeguards === 'object' && !Array.isArray(safeguards);
  const missing = REQUIRED_ADAPTIVE_SAFEGUARDS.filter(name =>
    !supplied || Object.getOwnPropertyDescriptor(safeguards, name)?.value !== true);
  return { ready: missing.length === 0, missing };
}
