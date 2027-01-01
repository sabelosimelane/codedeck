/**
 * What the terminal program does with what it receives (Spec §10.1), as a pure function:
 * `transition(state, event)` returns the next state and the effects to carry out.
 */

const MODES = new Set(['ready', 'working', 'asking']);
const REPORTED = new Set(['complete', 'continue', 'needs_input']);
// The identifier CodeDeck gives a pass: eight hex digits, a dash, a base-36 count.
const NAMED = /iteration identifier:?[ \t]+([0-9a-f]{8}-[0-9a-z]+)/gi;
const OWN_LINE = /^[ \t]*Iteration identifier:[ \t]*([0-9a-f]{8}-[0-9a-z]+)[ \t]*$/gim;

export const REFUSAL = Object.freeze({
  clear: 'Work goes on: /clear is not taken while the crew is working.',
  busy: 'Work goes on: only a prompt or a correction is taken while the crew is working.',
  prompt: 'A prompt is needed: this text has no iteration identifier.',
});

export function initialState() {
  return { mode: 'ready', identifier: null, signal: null, paused: false };
}

function requireText(value, what, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(`terminal state: ${what} must be text of 1 to ${limit} characters`);
  }
}

function checkQuestions(questions) {
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 5) {
    throw new Error('terminal state: questions must be a list of 1 to 5');
  }
  for (const item of questions) {
    const prefix = /^\[Q[1-9]\d*\] /.exec(item?.question)?.[0];
    requireText(prefix ? item.question.slice(prefix.length) : item?.question, 'a question', 1000);
    if (!prefix || item.recommended !== null) requireText(item.recommended, 'the recommended answer of a question', 1000);
    if (item.options === undefined) continue;
    if (!Array.isArray(item.options) || item.options.length > 6) throw new Error('terminal state: options must be a list of at most 6');
    for (const option of item.options) requireText(option, 'an option', 200);
  }
}

function submitted(state, text) {
  if (typeof text !== 'string') throw new Error('terminal state: a submission needs its text');
  if (!text.trim()) return { state, effects: [] };
  const working = state.mode === 'working';
  if (text.trim() === '/clear') {
    return { state, effects: [working ? { type: 'refuse', reason: REFUSAL.clear } : { type: 'clear' }] };
  }
  const identifier = [...text.matchAll(NAMED)].at(-1)?.[1] ?? null;
  const toWork = (effect, id) => ({ state: { mode: 'working', identifier: id, signal: null, paused: false }, effects: [effect] });

  if (identifier === null) {
    if (state.mode === 'asking') return toWork({ type: 'answer', text, identifier: state.identifier }, state.identifier);
    return { state, effects: [{ type: 'refuse', reason: working ? REFUSAL.busy : REFUSAL.prompt }] };
  }
  if (identifier === state.identifier) {
    return { state, effects: state.mode === 'ready' && state.signal ? [state.signal] : [] };
  }
  if ([...text.matchAll(OWN_LINE)].some(match => match[1] === identifier)) {
    // A new round only after a reported one; a round that is not over goes on (Spec §10.2).
    const unfinished = working || state.mode === 'asking' || state.paused;
    return toWork({ type: 'brief', brief: text, identifier, round: unfinished ? 'continued' : 'new' }, identifier);
  }
  // The host may have issued an answer just before it received the wake signal.
  const answering = state.mode === 'asking' || (working && state.signal?.status === 'needs_input'
    && text.trimEnd().endsWith(`CodeDeck: from here on in this pass, use the iteration identifier ${identifier} in your signal and your questions marker, in place of the earlier one.`));
  return toWork({ type: answering ? 'answer' : 'correction', text, identifier }, identifier);
}

function reported(state, status, questions) {
  if (state.mode !== 'working') throw new Error('terminal state: a report while the crew is not working');
  const signal = { type: 'signal', identifier: state.identifier, status, ...(questions && { questions }) };
  return {
    state: { ...state, mode: status === 'needs_input' ? 'asking' : 'ready', signal },
    effects: [signal],
  };
}

export function transition(state, event) {
  if (!state || !MODES.has(state.mode)) throw new Error('terminal state: the state is missing or has an unknown mode');
  switch (event?.type) {
    case 'submit':
      return submitted(state, event.text);
    case 'resumeQuota': {
      if (state.mode !== 'asking' || state.identifier !== event.identifier) return { state, effects: [] };
      const quotaWake = (state.quotaWake ?? 0) + 1;
      return { state: { ...state, mode: 'working', quotaWake },
        effects: [{ type: 'signal', identifier: state.identifier, status: 'quota_resumed:' + quotaWake }] };
    }
    case 'interrupt':
      if (state.mode === 'ready') return { state, effects: [{ type: 'leave' }] };
      return { state: { ...state, mode: 'ready', signal: null, paused: true }, effects: [{ type: 'pause' }] };
    case 'reported':
      if (!REPORTED.has(event.status) || event.status === 'needs_input') {
        throw new Error('terminal state: a report status must be complete or continue');
      }
      return reported(state, event.status);
    case 'asked':
      checkQuestions(event.questions);
      return reported(state, 'needs_input', event.questions);
    default:
      throw new Error(`terminal state: unknown event type ${JSON.stringify(event?.type)}`);
  }
}
