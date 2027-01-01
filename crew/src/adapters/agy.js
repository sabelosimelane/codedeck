/** Antigravity CLI. Each process takes one user event, then EOF (antigravity.google/docs/cli/headless). */
import { execFile } from 'node:child_process';
import { isModel, demand, text } from '../guard.js';
import { isCount, isId, failure, parsed, unreadable } from './result.js';

export const command = 'agy';
export const efforts = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
export const totals = { tokens: true, cost: false };
export const newConversationId = () => null;
export const env = () => ({});
export const note = 'may start its own';

export async function models() {
  const source = await new Promise((resolve, reject) => {
    execFile(command, ['--no-server', '--output-format', 'json', 'models'], { timeout: 12_000 }, (error, stdout) => {
      if (error?.code === 'ENOENT') reject(new Error('Antigravity is not installed on this machine'));
      else if (error) reject(new Error('Antigravity could not list its models'));
      else resolve(stdout);
    });
  });
  const reply = parsed(source);
  const models = reply?.command?.data?.models;
  demand(reply?.status === 'SUCCESS' && reply.command?.name === 'models' && Array.isArray(models) && models.length > 0,
    'Antigravity returned an invalid model list');
  return models.map((model, index) => {
    demand(isModel(model?.id), `Antigravity models[${index}].id must be a model ID`);
    text(model.label, `Antigravity models[${index}].label`);
    return model.id;
  });
}

export function args({ model, effort, conversationId, resume }) {
  demand(isModel(model), 'agy: model must be a model ID');
  demand(effort === null || efforts.includes(effort), 'agy: invalid effort');
  demand(typeof resume === 'boolean', 'agy: resume must be a boolean');
  demand(resume ? isId(conversationId) : conversationId === null, 'agy: invalid conversationId for this turn');
  // A shared server would run tools outside the member's environment.
  return [
    '--no-server', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--disable-slash-commands', '--dangerously-skip-permissions', '--model', model,
    ...(effort === null ? [] : ['--effort', effort]), ...(resume ? ['--conversation', conversationId] : []),
  ];
}

export function input(prompt) {
  text(prompt, 'agy: prompt');
  return JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n';
}

const RESETS = /\bResets in (?=\d)(?:(\d{1,5})h)?(?:(\d{1,5})m)?(?:(\d{1,5})s)?/;

/** A failed result; one at the usage limit also says when that ends, as in "Resets in 83h48m18s". */
function refused(conversationId, message) {
  const failed = failure(conversationId, message);
  const wait = failed.outcome === 'usage_limit' && RESETS.exec(message);
  if (!wait) return failed;
  const [hours, minutes, seconds] = wait.slice(1).map(part => Number(part ?? 0));
  return { ...failed, retryAt: new Date(Date.now() + ((hours * 60 + minutes) * 60 + seconds) * 1000).toISOString() };
}

export function read({ stdout, conversationId = null }) {
  if (typeof stdout !== 'string') return unreadable();
  // Never adopt a different chat if the CLI failed to resume the requested one.
  let id = conversationId;
  let result;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const event = parsed(line);
    if (!event || result) return failure(id);
    if (event.event === 'error') return refused(id, event.error);
    if (event.event === 'result') {
      result = event.result;
      if (!result) return failure(id);
    } else if (event.event !== 'init' && event.event !== 'step_update') return failure(id);
    const current = event.event === 'init' ? event.conversation_id : event[event.event]?.conversation_id;
    if (!isId(current) || (id !== null && current !== id)) return failure(id);
    id = current;
  }
  if (result?.status === 'ERROR') return refused(id, result.error);
  if (result?.status !== 'SUCCESS' || result.error !== undefined || typeof result.response !== 'string'
      || !Number.isFinite(result.duration_seconds) || result.duration_seconds < 0
      || !isCount(result.num_turns) || result.num_turns < 1 || !result.usage) return failure(id);

  // The final usage is cumulative and includes thinking in output. Do not sum the intermediate events.
  const { input_tokens: input, output_tokens: output, thinking_tokens, cache_read_tokens, total_tokens } = result.usage;
  if (![input, output, thinking_tokens, cache_read_tokens, total_tokens].every(isCount)
      || total_tokens !== input + output) return failure(id);
  return { conversationId: id, outcome: 'ok', tokens: { input, output }, costUsd: null };
}
