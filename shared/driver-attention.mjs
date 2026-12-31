// Keep questions readable in the existing message field, including in history and
// subsequent decision packets. Each part is validated as one line by parseDecision.
export const formatDriverQuestion = ({ message, reason, recommendation }) =>
  `${message}\n\nWhy it matters\n${reason}\n\nRecommendation\n${recommendation}`;

const QUESTION = /^(.+)\n\nWhy it matters\n(.+)\n\nRecommendation\n(.+)$/u;

/** Earlier free-form messages have no separate recommendation. */
export function readDriverQuestion(message) {
  const parts = QUESTION.exec(message);
  return parts && { message: parts[1], reason: parts[2], recommendation: parts[3] };
}

// These are also the messages already persisted for paused drivers. Use the
// same definitions when generating them and identifying them on the client.
export const DRIVER_PAUSES = Object.freeze({
  unconfirmed: 'Input could not be confirmed. Inspect the terminal before continuing.',
  grokDraft: 'Grok still shows the prompt with a blank line after it. Check the draft before continuing.',
  notAccepted: 'No work or dialog was observed within 30 seconds. Check the terminal before continuing.',
  unreadable: 'The driver could not verify terminal or stored state.',
  changing: 'The terminal changed during three consecutive decisions.',
  repeated: 'The next prompt repeated the last one.',
  limit: cap => `The limit of ${cap} ${cap === 1 ? 'prompt' : 'prompts'} is used up. Switch off and drive again to go on.`,
  unavailable: name => `Agent ${name} is unavailable or changed.`,
  invalid: name => `Agent ${name} did not return a valid decision.`,
});

export function driverAttention({ activity, message, promptCap, agentName }) {
  if (activity !== 'blocked') return null;
  const p = DRIVER_PAUSES;
  if (message === p.unconfirmed || message === p.notAccepted || message === p.grokDraft) return 'delivery';
  if ([p.unreadable, p.changing, p.repeated, p.limit(promptCap), p.unavailable(agentName), p.invalid(agentName)].includes(message)) return 'paused';
  return 'decision';
}
