// Keep the journal intact. Only the latest explicit list for the same review
// contributes obligations. Legacy reconciliation markers carry no replacement.
export function effectiveReviewEvents(events) {
  const latest = new Map();
  for (const event of events) {
    const {kind, body, runId} = event;
    if (kind !== 'initial_review' && !(kind === 'reconciliation' && Object.hasOwn(body, 'findings'))) continue;
    const {stepIndex, attempt, candidateDigest} = body;
    latest.set(JSON.stringify([runId, stepIndex, attempt, candidateDigest]), event);
  }
  return new Set(latest.values());
}

export function reviewCheckId(body, index) {
  const {check} = body.findings[index];
  return /^[\w.#-]{1,64}$/.test(check) ? check : `review-${body.stepIndex}-${body.attempt}-${index+1}`;
}
