/** Native Cursor and Grok Build share the stream-json result protocol. */
import { isCount, failure, parsed, unreadable } from './result.js';

export const isSession = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);

export function read({ stdout, conversationId = null }) {
  if (typeof stdout !== 'string') return unreadable();
  // Never adopt a different chat if the CLI failed to resume the requested one.
  let id = conversationId;
  let result;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const event = parsed(line);
    if (!event || result || typeof event.type !== 'string' || !event.type) return failure(id);
    if (event.type === 'error') return failure(id, event.message);
    if (!isSession(event.session_id) || (id !== null && id !== event.session_id)) return failure(id);
    id = event.session_id;
    if (event.type === 'result') result = event;
  }
  if (result?.is_error === true) return failure(id, result.result);
  if (result?.subtype !== 'success' || result.is_error !== false || typeof result.result !== 'string'
      || (result.request_id !== undefined && (typeof result.request_id !== 'string' || !result.request_id))
      || !isCount(result.duration_ms) || !isCount(result.duration_api_ms)) return failure(id);

  const { usage } = result;
  let tokens = null;
  if (usage !== undefined) {
    if (!isCount(usage?.inputTokens) || !isCount(usage?.outputTokens)) return failure(id);
    for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
      if (usage[key] !== undefined && !isCount(usage[key])) return failure(id);
    }
    tokens = { input: usage.inputTokens, output: usage.outputTokens };
  }
  return { conversationId: id, outcome: 'ok', tokens, costUsd: null };
}
