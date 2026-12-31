// Mechanical gates of Defect fix. The driver still judges the investigation; these only refuse a step that cannot be true yet.
const SHIP = /\b(commit|ship|deploy|merge|push)\b/i;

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
    if (SHIP.test(decision.prompt) && !driver.reviewAccepted) return 'Ship waits for the reviewer to accept the fix';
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
