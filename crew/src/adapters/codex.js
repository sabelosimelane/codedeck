/** Codex, run for one turn (`codex exec --json`: one event a line). */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isCount, isId, LIMIT, parsed, unreadable } from './result.js';

export const command = 'codex';
export const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh'];
/** Codex names its own conversation, in its first event. */
export const newConversationId = () => null;
export const env = () => ({});
/** Codex keeps the models of the signed-in account in a file, and marks the ones it offers. */
export async function models() {
  const file = path.join(process.env.CODEX_HOME ?? path.join(homedir(), '.codex'), 'models_cache.json');
  let source;
  try {
    source = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Codex has not stored its models on this machine: open it once');
    throw error;
  }
  const stored = parsed(source);
  if (stored === null) throw new Error(`${file} is not JSON`);
  if (!Array.isArray(stored.models)) throw new Error(`${file}: models must be a list`);
  stored.models.forEach((model, index) => {
    for (const field of ['slug', 'visibility']) {
      if (typeof model?.[field] !== 'string' || model[field] === '') throw new Error(`${file}: models[${index}].${field} must be text`);
    }
  });
  return stored.models.filter(model => model.visibility === 'list').map(model => model.slug);
}
/** The usage it reports is that of the conversation so far, earlier turns included. */
export const totals = { tokens: true, cost: false };

export function args({ model, effort, conversationId, resume }) {
  const settings = [
    '--model', model, ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    // An owner's `inherit = "core"` keeps CREW_SOCKET, CREW_TOKEN and the project's variables from the shells Codex opens.
    '-c', 'shell_environment_policy.inherit="all"', '--dangerously-bypass-approvals-and-sandbox',
  ];
  // `resume` takes no sub-agent switch: the conversation keeps the one it was started with.
  return resume
    ? ['exec', 'resume', '--json', ...settings, conversationId, '-']
    : ['exec', '--json', '--no-subagents', ...settings, '-'];
}

export function read({ stdout }) {
  const events = String(stdout).split('\n').map(parsed).filter(Boolean);
  const thread = events.find(event => event.type === 'thread.started')?.thread_id;
  const conversationId = isId(thread) ? thread : null;
  const end = events.findLast(event => event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'error');
  const failed = { ...unreadable(), conversationId };
  if (!end) return failed;
  if (end.type !== 'turn.completed') {
    const message = end.error?.message ?? end.message;
    return typeof message === 'string' && LIMIT.test(message) ? { ...failed, outcome: 'usage_limit', retryAt: null } : failed;
  }
  const usage = end.usage ?? null;
  if (usage && !(isCount(usage.input_tokens) && isCount(usage.output_tokens))) return failed;
  // `input_tokens` already counts the cached ones. Codex reports no money.
  return { conversationId, outcome: 'ok', tokens: usage && { input: usage.input_tokens, output: usage.output_tokens }, costUsd: null };
}
