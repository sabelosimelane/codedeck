// Which conversation each live terminal runs. A binding belongs to one pane of one incarnation of a
// session: a terminal opened again under the same name has none. Kept in memory only.
import path from 'node:path';

const PROVIDERS = new Set(['claude', 'codex', 'cursor', 'agy', 'opencode', 'muse', 'kiro', 'aider']);
const ORIGINS = new Set(['start', 'resume']);
const INCARNATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PANE = /^%\d+$/;

const plainText = value => typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f\x7f]/.test(value);
const absolutePath = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');
const matching = pattern => value => typeof value === 'string' && pattern.test(value);

const BINDING = {
  hostId: plainText,
  sessionId: plainText,
  paneId: matching(PANE),
  incarnationId: matching(INCARNATION),
  provider: value => PROVIDERS.has(value),
  conversationId: plainText,
  cwd: absolutePath,
  worktreeRoot: absolutePath,
  origin: value => ORIGINS.has(value),
};

/** Why a terminal was not bound: `not_live`, `conversation_in_use` or `superseded`. */
export class SuggestionBindingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SuggestionBindingError';
    this.code = code;
  }
}

function requireFields(entity, value, checks) {
  if (value === null || typeof value !== 'object') throw new Error(`${entity}: must be an object`);
  for (const [field, valid] of Object.entries(checks)) if (!valid(value[field])) throw new Error(`${entity}: invalid ${field}`);
}

function requireBinding(value) {
  const entity = 'terminal binding';
  requireFields(entity, value, BINDING);
  const surplus = Object.keys(value).find(field => !Object.hasOwn(BINDING, field));
  if (surplus !== undefined) throw new Error(`${entity}: unexpected field ${surplus}`);
  return Object.freeze({ ...value });
}

const keyOf = ({ hostId, sessionId }) => JSON.stringify([hostId, sessionId]);
const conversationOf = ({ hostId, provider, conversationId }) => JSON.stringify([hostId, provider, conversationId]);
const isLive = (binding, pane) => pane !== null && pane.incarnationId === binding.incarnationId && pane.paneId === binding.paneId;

function requireKey(key) {
  requireFields('terminal binding key', key, { hostId: BINDING.hostId, sessionId: BINDING.sessionId });
  return keyOf(key);
}

/** The seven fields that name one completed turn (specification 5.1). */
export function identityFor(binding, turnId) {
  requireFields('terminal binding', binding, BINDING);
  if (!plainText(turnId)) throw new Error('turn identity: invalid turnId');
  const { hostId, sessionId, paneId, incarnationId, provider, conversationId } = binding;
  return { hostId, sessionId, paneId, incarnationId, provider, conversationId, turnId };
}

/**
 * `identify(sessionIds)` answers a Map of session ID to `{ incarnationId, paneId }`, or null for a
 * terminal that is absent (`identifyDriverPanes` of the terminal runtime). When it fails, so does the
 * call: a terminal that could not be read is never taken for one that is gone.
 */
export function createSuggestionSessions({ identify } = {}) {
  if (typeof identify !== 'function') throw new Error('suggestion sessions: identify must be a function');
  const bindings = new Map();
  // Counts the resets of a session, so that a bind which began before one is not stored after it.
  const forgotten = new Map();
  let lastBind = Promise.resolve();

  async function look(sessionIds) {
    const found = await identify(sessionIds);
    if (!(found instanceof Map)) throw new Error('terminal identity: must be a Map');
    for (const sessionId of sessionIds) {
      if (!found.has(sessionId)) throw new Error(`terminal identity: no answer for session ${JSON.stringify(sessionId)}`);
      const pane = found.get(sessionId);
      if (pane !== null) requireFields('terminal identity', pane, { incarnationId: BINDING.incarnationId, paneId: value => value === null || BINDING.paneId(value) });
    }
    return found;
  }

  const forget = key => {
    const id = requireKey(key);
    bindings.delete(id);
    forgotten.set(id, (forgotten.get(id) ?? 0) + 1);
  };

  async function store(binding, id, resets) {
    // Binds run one after another, so nobody else can take the conversation while tmux is asked.
    const holder = [...bindings.values()].find(other => keyOf(other) !== id && conversationOf(other) === conversationOf(binding));
    const panes = await look([...new Set([binding.sessionId, ...(holder ? [holder.sessionId] : [])])]);
    if ((forgotten.get(id) ?? 0) !== resets) throw new SuggestionBindingError('superseded', 'The terminal was reset while its conversation was being bound');
    if (!isLive(binding, panes.get(binding.sessionId))) throw new SuggestionBindingError('not_live', 'The terminal is not the one the conversation was found in');
    if (holder && bindings.get(keyOf(holder)) === holder) {
      if (isLive(holder, panes.get(holder.sessionId))) throw new SuggestionBindingError('conversation_in_use', 'The conversation is already bound to another live terminal');
      bindings.delete(keyOf(holder));
    }
    bindings.set(id, binding);
    return binding;
  }

  return {
    /** Ties a conversation to a live terminal at its start or resume, in place of the one it had. */
    async bind(value) {
      const binding = requireBinding(value);
      const id = keyOf(binding);
      const resets = forgotten.get(id) ?? 0;
      const result = lastBind.then(() => store(binding, id, resets));
      // The next bind waits for this one only; its failure is reported to its own caller.
      lastBind = result.then(() => undefined, () => undefined);
      return result;
    },

    /** The binding of a terminal, or null when it has none or is no longer the terminal that was bound. */
    async current(sessionId, hostId) {
      const id = requireKey({ hostId, sessionId });
      if (!bindings.has(id)) return null;
      const pane = (await look([sessionId])).get(sessionId);
      // Read after the look: a conversation that was reset meanwhile is not the current one.
      const binding = bindings.get(id);
      return binding !== undefined && isLive(binding, pane) ? binding : null;
    },

    /** The agent cleared its conversation: what the terminal runs next has to be bound again. */
    reset: forget,

    /** The terminal ended. */
    release: forget,
  };
}
