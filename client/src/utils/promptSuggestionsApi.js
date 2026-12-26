// The suggestion settings routes (docs/specifications/2026-12-26-115529-next-prompt-suggestions-spec.md,
// §7 and §8). Every answer is checked field by field, and no request is ever sent a second time.
import { backgroundIssues, backgroundKey, settingsIssues } from '../../../shared/prompt-suggestions.mjs';

const SETTINGS = '/api/prompt-suggestions/settings';
const REQUEST_TIMEOUT_MS = 10_000;
const FALLBACK = 'Something went wrong. Please try again.';

/**
 * `kind` says what is known about the request: `refused` (the server said no; `status` and `errors`
 * say why), `invalid` (it answered with something else), `network` (unreachable) or `timeout`.
 */
export class SuggestionApiError extends Error {
  constructor(kind, message, { status = 0, errors = [] } = {}) {
    super(message);
    this.name = 'SuggestionApiError';
    this.kind = kind;
    this.status = status;
    this.errors = errors;
  }
}

// It names no field value: a background command can hold what the owner wants to keep private.
const invalid = () => new SuggestionApiError('invalid', 'The server sent an invalid suggestion settings response.');
const nonblank = value => typeof value === 'string' && value.trim().length > 0;

/** The JSON body, or undefined when it is none. An aborted read stays an abort. */
async function readBody(response) {
  try {
    return await response.json();
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return undefined;
  }
}

function refusal(body, status) {
  const errors = body?.errors ?? [];
  const readable = nonblank(body?.message) && Array.isArray(errors)
    && errors.every(error => nonblank(error?.field) && nonblank(error?.message));
  if (!readable) return new SuggestionApiError('refused', FALLBACK, { status });
  return new SuggestionApiError('refused', body.message, { status, errors: errors.map(({ field, message }) => ({ field, message })) });
}

/** `issuesOf(body)` lists what is wrong with a successful answer. */
async function request(url, { signal, ...options }, issuesOf) {
  if (signal?.aborted) throw signal.reason;

  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  const timer = setTimeout(() => {
    controller.abort(new SuggestionApiError('timeout', 'The CodeDeck backend did not answer within 10 seconds.'));
  }, REQUEST_TIMEOUT_MS);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    let response;
    try {
      response = await fetch(url, { cache: 'no-store', ...options, signal: controller.signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new SuggestionApiError('network', 'The CodeDeck backend cannot be reached.');
    }
    const body = await readBody(response);
    if (controller.signal.aborted) throw controller.signal.reason;
    if (!response.ok) throw refusal(body, response.status);
    if (response.status !== 200 || issuesOf(body).length > 0) throw invalid();
    return body;
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function save(url, value, issuesOf) {
  const saved = await request(url, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  }, issuesOf);
  if (saved.revision !== value.revision + 1) throw invalid();
  return saved;
}

function backgroundUrl(agentId) {
  backgroundKey(agentId); // throws unless it is an agent ID, so nothing else gets into the address
  return `/api/prompt-suggestions/agents/${agentId}/background`;
}

export async function getSuggestionSettings({ signal } = {}) {
  return request(SETTINGS, { method: 'GET', signal }, settingsIssues);
}

export async function saveSuggestionSettings(value) {
  return save(SETTINGS, value, settingsIssues);
}

export async function getAgentBackground(agentId, { signal } = {}) {
  return request(backgroundUrl(agentId), { method: 'GET', signal }, body => backgroundIssues(body, { agentId }));
}

export async function saveAgentBackground(value) {
  const { agentId } = value;
  return save(backgroundUrl(agentId), value, body => backgroundIssues(body, { agentId }));
}
