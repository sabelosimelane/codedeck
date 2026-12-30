/** Claude Code, run for one turn, with intermediate events for a visible terminal. */
import { randomUUID } from 'node:crypto';
import { checkedPluginsOff, demand } from '../guard.js';
import { isCount, isId, LIMIT, parsed, unreadable } from './result.js';

export const command = 'claude';
/** A resumed conversation reports its tokens for the turn alone, and its cost for all turns so far. */
export const totals = { tokens: false, cost: true };
export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
export const newConversationId = () => randomUUID();
/** It has no command that lists its models. These names always mean the newest one of their kind. */
export const models = async () => ['fable', 'opus', 'sonnet', 'haiku'];

export function args({ model, effort, conversationId, resume, visible = false, agentPluginsOff = [] }) {
  demand(typeof visible === 'boolean', 'claude: visible must be a boolean');
  const plugins = checkedPluginsOff(agentPluginsOff);
  const enabledPlugins = Object.fromEntries(plugins.map(id => [id, false]));
  return [
    '-p', '--output-format', ...(visible ? ['stream-json', '--verbose'] : ['json']),
    '--model', model, ...(effort ? ['--effort', effort] : []), '--dangerously-skip-permissions',
    ...(plugins.length ? ['--settings', JSON.stringify({ enabledPlugins })] : []),
    // Its own sub-agents would work beside the crew, unseen by the board. One word, as the flag takes a list.
    '--disallowedTools=Task,Agent', resume ? '--resume' : '--session-id', conversationId,
  ];
}

/**
 * A merge's checks run while the agent's shell waits for `crew finish`. A crew started from inside a
 * Claude Code session would inherit its marks, and the CLI refuses to start inside itself.
 */
export const env = ({ timeoutMs }) => ({
  BASH_DEFAULT_TIMEOUT_MS: String(timeoutMs), BASH_MAX_TIMEOUT_MS: String(timeoutMs), CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined,
});

const INPUT = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

function tokensOf(usage) {
  if (usage === undefined || usage === null) return null;
  const input = INPUT.map(name => usage[name] ?? 0);
  if (!input.every(isCount) || !isCount(usage.output_tokens)) return undefined;
  return { input: input.reduce((sum, count) => sum + count, 0), output: usage.output_tokens };
}

export function read({ stdout }) {
  const lines = String(stdout).split('\n').map(parsed);
  const result = lines.findLast(line => line?.type === 'result');
  if (!result) {
    // A turn ended before its result. Its start events name an id before anything is kept under it;
    // once the agent has answered, the conversation is there to resume.
    const answer = lines.findLast(line => line?.type === 'assistant');
    return { ...unreadable(), conversationId: isId(answer?.session_id) ? answer.session_id : null };
  }
  if (!isId(result.session_id) || typeof result.is_error !== 'boolean') return unreadable();
  const tokens = tokensOf(result.usage);
  const cost = result.total_cost_usd ?? null;
  if (tokens === undefined || (cost !== null && !(Number.isFinite(cost) && cost >= 0))) return unreadable();
  const found = { conversationId: result.session_id, outcome: result.is_error || result.subtype !== 'success' ? 'failed' : 'ok', tokens, costUsd: cost };
  if (result.is_error && typeof result.result === 'string' && LIMIT.test(result.result)) {
    const at = /\|(\d{10})\b/.exec(result.result)?.[1];
    return { ...found, outcome: 'usage_limit', retryAt: at ? new Date(Number(at) * 1000).toISOString() : null };
  }
  return found;
}
