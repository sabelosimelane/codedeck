import { requireStateMessage } from '../../../shared/suggestion-protocol.mjs';

/** What each reason of the protocol says in the bar, after "Suggestion unavailable · ". */
export const REASON_TEXT = Object.freeze({
  unbound_session: 'Conversation of this terminal not identified',
  missing_objective: 'Original request missing',
  incomplete_history: 'Conversation history incomplete',
  missing_reply: 'Latest reply missing',
  unsafe_context: 'Conversation may contain a secret',
  context_too_large: 'Conversation too long to send',
  setup_required: 'The advisor needs setup in Settings → Agents',
  agent_unavailable: 'The advisor is not available',
  invalid_data: 'Stored data could not be used',
  timeout: 'The advisor took too long',
  execution_failed: 'The advisor failed',
  invalid_reply: 'The advisor gave an unusable answer',
});

/** What the bar says when the advisor was asked and had nothing to suggest. */
export const DECLINED_TEXT = 'No suggestion · Nothing to add. If the agent asked you something, that answer is yours.';

export const HIDDEN_BAR = Object.freeze({
  view: 'hidden', id: null, text: null, reason: null, inserting: false, dismissedId: null,
});

const SHOWN = ['pending', 'visible', 'declined', 'withheld', 'failed'];

function showMessage(bar, message) {
  const hidden = { ...HIDDEN_BAR, dismissedId: bar.dismissedId };
  if (message === null) return hidden;
  const { state, id = null, text = null, reason = null } = requireStateMessage(message);
  if (!SHOWN.includes(state) || (id !== null && id === bar.dismissedId)) return hidden;
  return { ...hidden, view: state, id, text, reason, inserting: bar.inserting && id !== null && id === bar.id };
}

/**
 * What the bar shows, from the backend's `suggestion_state` messages and what the owner did here.
 * An advisor that declined arrives as `declined` and is said in words; `finished` hides the bar, for a
 * consumed suggestion and for a request that was stopped.
 */
export function suggestionBarReducer(bar, event) {
  switch (event?.type) {
    case 'message':
      if (event.message === undefined) throw new TypeError('suggestion bar: message must be a state message or null');
      return showMessage(bar, event.message);
    case 'inserting':
      if (typeof event.value !== 'boolean') throw new TypeError('suggestion bar: inserting must be true or false');
      return { ...bar, inserting: event.value && bar.view === 'visible' };
    case 'dismissed':
      if (typeof event.id !== 'string' || event.id === '') throw new TypeError('suggestion bar: dismissed needs the id of a suggestion');
      return event.id === bar.id
        ? { ...HIDDEN_BAR, dismissedId: event.id }
        : { ...bar, dismissedId: event.id };
    default:
      throw new TypeError('suggestion bar: unknown event');
  }
}

/** Ctrl+Shift+Space and nothing near it, also when the key repeats. */
export function isInsertShortcut(event) {
  return event.code === 'Space' && event.ctrlKey && event.shiftKey
    && !event.altKey && !event.metaKey && !event.isComposing;
}
