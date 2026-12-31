// Mechanical gates of Defect fix. The driver still judges the investigation; these only refuse a step that cannot be true yet.
const SHIP_VERB = 'commit|ship|deploy|merge|push';
// A mention of the outline, of history, or of a prohibition is not an order to ship now.
const NOT_SHIP_NOW = new RegExp([
  String.raw`\b(?:do not|don't|never|not yet|without)\b[^.!?\n]{0,60}\b(?:${SHIP_VERB})\b`,
  String.raw`\b(?:only after|after the reviewer|before (?:you )?(?:${SHIP_VERB})|until)\b[^.!?\n]{0,80}\b(?:${SHIP_VERB})\b`,
  String.raw`\b(?:past|previous|recent|last|earlier|which|what)\s+(?:${SHIP_VERB})s?\b`,
  String.raw`\b(?:${SHIP_VERB})s?\s+(?:that|which|history|logs?|message|hash)\b`,
  String.raw`\b(?:outline|reviewer accepts)\b[^.!?\n]{0,120}\b(?:${SHIP_VERB})\b`,
].join('|'), 'gi');
const SHIP_NOW = new RegExp([
  String.raw`(?:^|[.!?]\s+)(?:please\s+|now\s+)?(?:${SHIP_VERB})\b`,
  String.raw`\b(?:please|now|then|go ahead and)\s+(?:${SHIP_VERB})\b`,
  String.raw`\b(?:${SHIP_VERB})\s+(?:and\s+(?:${SHIP_VERB})\s+)?(?:the|this|it|them)\b`,
  String.raw`\b(?:${SHIP_VERB})\s+now\b`,
].join('|'), 'i');

/** True when the prompt tells the worker to commit, ship, deploy, merge or push now. */
export function isShipAttempt(prompt) {
  if (typeof prompt !== 'string' || !new RegExp(String.raw`\b(?:${SHIP_VERB})\b`, 'i').test(prompt)) return false;
  const remainder = prompt.replace(NOT_SHIP_NOW, ' ');
  return SHIP_NOW.test(remainder);
}

export function gateAction(driver, decision) {
  const worker = role => driver.workers.find(entry => entry.role === role);
  const investigator = worker('investigator');
  const fixer = worker('fixer');
  const reviewer = worker('reviewer');

  if (decision.action === 'open_worker') {
    const target = worker(decision.role);
    if (target.status !== 'idle' && target.status !== 'closed') return 'That worker is already open';
    if (decision.role === 'fixer' && (investigator.promptsSent < 1 || investigator.status !== 'settled')) {
      return 'The fix starts only after investigation has settled with a corroborated cause';
    }
    if (decision.role === 'reviewer') {
      if (fixer.promptsSent < 1 || fixer.status !== 'settled') return 'Review starts only after the fixer has settled';
      if (reviewer.sessionId !== null && reviewer.sessionId === fixer.sessionId) return 'The reviewer never shares the fixer terminal';
    }
    return null;
  }

  if (decision.action === 'prompt') {
    const target = worker(decision.role);
    if (target.sessionId === null || target.status === 'closed' || target.status === 'idle') return 'That worker is not open';
    if (target.status !== 'settled') return 'That worker is not ready for a prompt';
    if (isShipAttempt(decision.prompt) && !driver.reviewAccepted) return 'Ship waits for the reviewer to accept the fix';
    if (driver.promptsSent >= driver.promptCap) return 'The prompt limit is reached';
    return null;
  }

  if (decision.action === 'close_worker') {
    const target = worker(decision.role);
    if (target.sessionId === null || target.status === 'closed' || target.status === 'idle') return 'That worker is not open';
    return null;
  }

  if (decision.action === 'accept_review') {
    if (reviewer.promptsSent < 1 || reviewer.status !== 'settled') return 'The reviewer has not finished a pass';
    return null;
  }

  if (decision.action === 'done' && !driver.reviewAccepted) return 'The run ends only after the reviewer accepts the fix';
  return null;
}
