/** OpenCode, run for one turn (`opencode run --format json`: one event a line). */
import { execFile } from 'node:child_process';
import { isCount, isId, LIMIT, parsed, unreadable } from './result.js';

export const command = 'opencode';
/** The usage it reports is that of the turn alone. */
export const totals = { tokens: false, cost: false };
/** The model's variant, which OpenCode takes as `provider/model#variant`. */
export const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** OpenCode names its own conversation, in every event. */
export const newConversationId = () => null;
export const env = () => ({});
/** Asked with a server of its own, which ends with it: that takes some seconds. */
export const models = () => new Promise((resolve, reject) => {
  execFile(command, ['models', '--standalone'], { timeout: 12_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error?.code === 'ENOENT') reject(new Error('OpenCode is not installed on this machine'));
    else if (error) reject(new Error(`OpenCode could not list its models: ${String(stderr).trim() || error.message}`));
    else resolve(stdout.split('\n').map(line => line.trim()).filter(Boolean));
  });
});
/** It has no switch against sub-agents of its own. */
export const note = 'may start its own';

export function args({ model, effort, conversationId, resume }) {
  return [
    // Without a server of its own its shell would run in a shared background service, which has
    // neither the crew's socket nor the member's token.
    'run', '--standalone', '--format', 'json', '--model', effort ? `${model}#${effort}` : model, '--auto',
    ...(resume ? ['--session', conversationId] : []),
  ];
}

const isCost = value => Number.isFinite(value) && value >= 0;

/** Input with what the cache held, and output with the reasoning; undefined when a count is bad. */
function countsOf(tokens) {
  const input = [tokens.input, tokens.cache?.read ?? 0, tokens.cache?.write ?? 0];
  const output = [tokens.output, tokens.reasoning ?? 0];
  if (![...input, ...output].every(isCount)) return undefined;
  return { input: input.reduce((sum, count) => sum + count, 0), output: output.reduce((sum, count) => sum + count, 0) };
}

export function read({ stdout }) {
  const events = String(stdout).split('\n').map(parsed).filter(Boolean);
  const session = events.find(event => isId(event.sessionID))?.sessionID ?? null;
  const failed = { ...unreadable(), conversationId: session };
  const error = events.findLast(event => event.type === 'error')?.error;
  if (error !== undefined) {
    const message = error?.data?.message ?? error?.message;
    // A rate limit that outlasted its own retries: the member waits, as for a usage limit.
    const limited = error?.type === 'provider.rate-limit' || (typeof message === 'string' && LIMIT.test(message));
    return limited ? { ...failed, outcome: 'usage_limit', retryAt: null } : failed;
  }
  const steps = events.filter(event => event.type === 'step_finish').map(event => event.part);
  if (!session || steps.length === 0 || !steps.every(Boolean)) return failed;
  const counted = steps.filter(step => step.tokens !== undefined && step.tokens !== null).map(step => countsOf(step.tokens));
  const costs = steps.map(step => step.cost ?? null).filter(cost => cost !== null);
  if (counted.includes(undefined) || !costs.every(isCost)) return failed;
  const sum = key => counted.reduce((total, one) => total + one[key], 0);
  return {
    conversationId: session, outcome: 'ok',
    tokens: counted.length > 0 ? { input: sum('input'), output: sum('output') } : null,
    costUsd: costs.length > 0 ? costs.reduce((total, cost) => total + cost, 0) : null,
  };
}
