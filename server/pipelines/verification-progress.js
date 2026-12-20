// Compare only accepted verification rounds. The audit selects attempts, so a
// restart, a draft judgement or a request to correct a report cannot add a vote.
export function stalledVerification({ events, attempts, threshold, stepIndex }) {
  if (attempts.length < threshold) return false;
  const rounds = new Map(attempts.slice(-threshold).map((attempt) => [attempt, new Map()]));
  for (const { kind, body } of events) {
    if (kind !== 'check' || body.protocol !== 'test-v1' || body.stepIndex !== stepIndex) continue;
    rounds.get(body.attempt)?.set(body.checkId, body);
  }
  let previous;
  for (const checks of rounds.values()) {
    const failures = [...checks.values()].filter((check) => check.outcome === 'fail');
    if (previous) {
      for (const old of previous) {
        const retest = checks.get(old.checkId);
        if (retest?.outcome === 'pass' && retest.proof.risk === old.proof.risk) return false;
      }
      // A different ID alone is insufficient. Require a separate failing
      // procedure while also accounting for the original failures.
      if (
        previous.every((old) => checks.has(old.checkId)) &&
        failures.some((failure) =>
          previous.every((old) => old.checkId !== failure.checkId && old.proof.procedure !== failure.proof.procedure),
        )
      )
        return false;
    }
    previous = failures;
  }
  return true;
}
