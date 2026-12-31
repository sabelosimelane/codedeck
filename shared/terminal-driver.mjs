// Field contracts and fixed limits of the terminal driver, shared by the server and the client.
// Checks return a message or null, so a request can report every bad field at once;
// `requireValid` turns the first message into a throw where data must already be right.
import { AGENT_PRESETS, parseLaunchCommand } from './agent-presets.mjs';
import { isUuid } from './pipeline-definitions.mjs';

export const DRIVER_LIMITS = Object.freeze({
  promptCapMin: 1,
  promptCapMax: 50,
  // The driver asks its owner at this many consecutive discarded decisions.
  discards: 3,
  // A driver that only waits asks its owner at this many consecutive readings the terminal runtime did not answer.
  unansweredReadings: 6,
  // Text lengths in UTF-16 code units.
  objective: 2000,
  prompt: 2000,
  // Claude Code folds more than 800 characters that arrive at once into a placeholder, which proves nothing.
  typedPiece: 400,
  // How often a typed piece is looked for before it counts as not shown.
  echoReadings: 10,
  reason: 1000,
  message: 4000,
  // The owner's chat with a driver. The agent is told to stay well below the limit of an answer.
  chatQuestion: 2000,
  chatAnswer: 8000,
  // How many earlier exchanges of a chat go with the next question.
  chatExchanges: 10,
  agentName: 64,
  sessionId: 256,
  // What one decision may be sent, and what its CLI may answer.
  packetLines: 400,
  packetUnits: 48_000,
  serializedUnits: 524_288,
  outputBytes: 1_048_576,
  transcriptBytes: 1_048_576,
});

export const DRIVER_TIMING = Object.freeze({
  observationMs: 5_000,
  // While the owner is asked. Short, because an agent can take up an answer and be done within seconds.
  blockedMs: 2_000,
  runtimeMs: 2_000,
  echoMs: 100,
  pieceMs: 50,
  acceptPollMs: 1_000,
  acceptMs: 30_000,
  decisionMs: 180_000,
});

export const DRIVER_BREAKER = Object.freeze({
  capacity: 2,
  timeout: 185_000,
  resetTimeout: 180_000,
  volumeThreshold: 3,
  errorThresholdPercentage: 60,
  rollingCountTimeout: 10_000,
});

export const DRIVER_SETTINGS_DEFAULTS = Object.freeze({ agentId: '', effort: null, promptCap: 15 });

export const DRIVER_STATES = Object.freeze(['driving', 'stopped']);
/** What a driver that is on does. `blocked`: it asked its owner, and does nothing until its agent works again. */
export const DRIVER_ACTIVITIES = Object.freeze(['waiting_for_agent', 'deciding', 'sending', 'blocked']);
export const DRIVER_ACTIONS = Object.freeze(['prompt', 'ask_owner', 'done']);
export const DRIVER_TURN_STATUSES = Object.freeze(['pending', 'sent', 'unconfirmed', 'not_accepted', 'applied']);
// Five of these are only found in older records: such a driver now stays on and asks its owner
// (`needs_owner`, `prompt_cap`, `no_progress`, `prompt_not_accepted`, `terminal_changing`).
export const DRIVER_STOP_REASONS = Object.freeze([
  'owner', 'needs_owner', 'end_state_reached', 'prompt_cap', 'no_progress', 'prompt_not_accepted', 'terminal_changing', 'session_ended', 'driver_failed',
]);
export const DRIVER_CHAT_STATUSES = Object.freeze(['pending', 'answered', 'failed']);
export const DRIVER_CHAT_FAILURES = Object.freeze(['no_answer', 'terminal_unreadable', 'terminal_gone', 'interrupted']);
/** What a closed driver's reason is called on screen. */
export const DRIVER_STOP_LABELS = Object.freeze({
  owner: 'Switched off',
  needs_owner: 'Needs you',
  end_state_reached: 'End state reached',
  prompt_cap: 'Prompt limit reached',
  no_progress: 'Repeated prompt',
  prompt_not_accepted: 'Prompt not accepted',
  terminal_changing: 'Terminal kept changing',
  session_ended: 'Terminal no longer eligible',
  driver_failed: 'Driver failed',
});
/** Shown with every prompt that stayed unconfirmed. */
export const INPUT_LEFT_WARNING = 'Input may remain in the terminal. Inspect it before typing.';

export const DRIVER_PROVIDERS = Object.freeze(['claude', 'codex']);

/** The efforts a decision agent of this provider accepts. */
export function driverEfforts(provider) {
  if (!DRIVER_PROVIDERS.includes(provider)) throw new Error('terminal driver field provider: must be an eligible provider');
  return AGENT_PRESETS.find(preset => preset.id === provider).efforts;
}

export const DRIVER_EFFORTS = Object.freeze([...new Set(DRIVER_PROVIDERS.flatMap(driverEfforts))]);

/**
 * The provider and model of a launch command that may make driver decisions, or null.
 * Effort is chosen per driver, so a command that already carries one is not eligible.
 */
export function parseDriverPreset(launchCommand) {
  const selection = parseLaunchCommand(launchCommand);
  if (selection === null || selection.effort !== '' || !DRIVER_PROVIDERS.includes(selection.provider)) return null;
  return { provider: selection.provider, model: selection.model };
}

export function effortError(provider, effort) {
  return effort === null || driverEfforts(provider).includes(effort)
    ? null
    : 'Choose an effort this agent accepts, or null for the CLI default';
}

/** A stored effort is checked against every provider: the saved agent it was chosen for may have changed. */
export function storedEffortError(effort) {
  return effort === null || DRIVER_EFFORTS.includes(effort) ? null : 'Must be a known effort or null';
}

const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const CONTROL_EXCEPT_LF = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/;
const CONTROL_EXCEPT_LF_TAB = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/;
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

const TEXT_FIELDS = Object.freeze({
  objective: { multiline: true, control: CONTROL_EXCEPT_LF_TAB },
  prompt: { multiline: false, control: CONTROL },
  reason: { multiline: true, control: CONTROL_EXCEPT_LF },
  message: { multiline: true, control: CONTROL_EXCEPT_LF },
  chatQuestion: { multiline: true, control: CONTROL_EXCEPT_LF_TAB },
  chatAnswer: { multiline: true, control: CONTROL_EXCEPT_LF_TAB },
  agentName: { multiline: false, control: CONTROL },
  sessionId: { multiline: false, control: CONTROL },
});

/**
 * The canonical form of submitted text: `{ value, error }`, exactly one of them null.
 * Controls are refused before trimming, so a trailing one is an error and not silently dropped.
 */
export function normalizeText(field, raw) {
  if (!Object.hasOwn(TEXT_FIELDS, field)) throw new Error(`terminal driver: unknown text field ${field}`);
  const rule = TEXT_FIELDS[field];
  const max = DRIVER_LIMITS[field];
  const refuse = error => ({ value: null, error });
  if (typeof raw !== 'string') return refuse('Text is required');
  const lines = rule.multiline ? raw.replaceAll('\r\n', '\n') : raw;
  if (rule.control.test(lines)) return refuse(rule.multiline ? 'Remove control characters' : 'Use one line without control characters');
  if (UNPAIRED_SURROGATE.test(lines)) return refuse('Text contains an unpaired surrogate');
  const value = lines.trim();
  if (value.length < 1 || value.length > max) return refuse(`Use 1–${max} characters`);
  // A single line can still select a command in the terminal's CLI.
  if (field === 'prompt' && /^[/!]/.test(value)) return refuse('Must not start with a CLI command prefix');
  return { value, error: null };
}

/** Checks text that must already be canonical, such as a stored row or an identifier. */
export function textError(field, value) {
  const normalized = normalizeText(field, value);
  if (normalized.error !== null) return normalized.error;
  return normalized.value === value ? null : 'Remove surrounding whitespace and carriage returns';
}

export function integerError(value, min, max = null) {
  if (Number.isSafeInteger(value) && value >= min && (max === null || value <= max)) return null;
  return max === null ? `Use a whole number of ${min} or more` : `Use a whole number ${min}–${max}`;
}

export function uuidError(value) {
  return isUuid(value) ? null : 'Must be a UUID';
}

/** The opaque digest that says which terminal a Start was shown for. */
export function targetError(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? null : 'Must be 64 lowercase hexadecimal characters';
}

export function timestampError(value) {
  const valid = typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString() === value;
  return valid ? null : 'Must be a UTC ISO 8601 time with milliseconds';
}

/** Throws on a failed check, naming the entity and field and never the value. */
export function requireValid(entity, field, error) {
  if (error !== null) throw new Error(`${entity} field ${field}: ${error}`);
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Every fault of an owned object, `{ field, message }` each: missing, wrong and unknown fields together. */
function fieldErrors(value, checks) {
  if (!isObject(value)) return [{ field: 'body', message: 'Send a JSON object' }];
  const errors = [];
  for (const [field, check] of Object.entries(checks)) {
    const message = Object.hasOwn(value, field) ? check(value[field]) : 'This field is required';
    if (message !== null) errors.push({ field, message });
  }
  for (const field of Object.keys(value)) if (!Object.hasOwn(checks, field)) errors.push({ field, message: 'Unknown field' });
  return errors;
}

const promptCapError = value => integerError(value, DRIVER_LIMITS.promptCapMin, DRIVER_LIMITS.promptCapMax);

const START_CHECKS = {
  sessionId: value => textError('sessionId', value),
  objective: value => normalizeText('objective', value).error,
  agentId: uuidError,
  effort: storedEffortError,
  agentRevision: value => integerError(value, 1),
  promptCap: promptCapError,
  target: targetError,
};

/** The shape of a Start. Whether its agent exists and takes the effort is for the server to say. */
export const startErrors = body => fieldErrors(body, START_CHECKS);

export const stopErrors = body => fieldErrors(body, { state: value => (value === 'stopped' ? null : 'Use stopped') });

/** Replies use the same multiline text limits as a reason. The server separately checks for secrets. */
export const replyErrors = body => fieldErrors(body, {
  seq: value => integerError(value, 1),
  answer: value => textError('reason', value),
});

/** A question to a driver about its session. The server separately checks for secrets. */
export const chatErrors = body => fieldErrors(body, { question: value => normalizeText('chatQuestion', value).error });

/** The shape of saved defaults. Their agent may have been deleted or changed since. */
export function settingsErrors(value) {
  const errors = fieldErrors(value, {
    agentId: id => (id === '' ? null : uuidError(id)),
    effort: storedEffortError,
    promptCap: promptCapError,
  });
  if (errors.length === 0 && value.agentId === '' && value.effort !== null) {
    errors.push({ field: 'effort', message: 'Choose an agent before its effort' });
  }
  return errors;
}
