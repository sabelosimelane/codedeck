/** What an adapter returns, and the guards they share. */
export const unreadable = () => ({ conversationId: null, outcome: 'failed', tokens: null, costUsd: null });

export const isCount = value => Number.isSafeInteger(value) && value >= 0;

export const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

export const parsed = line => {
  try {
    return JSON.parse(line);
  } catch {
    // A line that is not JSON is not part of the result; a result that is missing is a failed turn.
    return null;
  }
};

export const LIMIT = /usage limit|hit your (?:session |weekly |5-hour )?limit/i;

export function failure(conversationId, message) {
  const failed = { ...unreadable(), conversationId };
  const limited = typeof message === 'string' && (LIMIT.test(message) || /quota (?:exceeded|exhausted|reached)|rate limit exceeded/i.test(message));
  return limited ? { ...failed, outcome: 'usage_limit', retryAt: null } : failed;
}
