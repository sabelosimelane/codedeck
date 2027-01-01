/**
 * What a run was resumed from: the detail of a `resume` audit row, written as JSON.
 * Pure: the run engine writes it, the summary counts it, the task view shows it.
 */

/** The events a run is resumed from. */
export const RESUME_CAUSE_KINDS = ['error', 'limit_reached', 'needs_input', 'interrupted', 'stop'];
const STATUSES = ['error', 'interrupted', 'stopped'];
export const STOP_REASONS = Object.freeze(['user', 'terminal', 'no_progress', 'active_time_budget']);
export const isVerificationStop = reason => reason === 'no_progress' || reason === 'active_time_budget';
const FIELDS = ['kind', 'status', 'stopReason', 'step', 'detail'];
/** The most an audit row's detail can hold. */
const MAX_LENGTH = 2000;
/** The one note an earlier build could write on a `resume` row, which said nothing of the cause. */
const EARLIER_NOTE = 'Restored independent verification to the dedicated reviewer';

function fail(message) {
  throw new TypeError(`resume cause: ${message}`);
}

function checked(cause) {
  if (!cause || typeof cause !== 'object' || Array.isArray(cause)) fail('must be an object');
  for (const key of Object.keys(cause)) if (!FIELDS.includes(key)) fail(`unknown field ${key}`);
  const { kind, status, stopReason, step, detail } = cause;
  if (!RESUME_CAUSE_KINDS.includes(kind)) fail(`kind must be one of ${RESUME_CAUSE_KINDS.join(', ')}`);
  if (!STATUSES.includes(status)) fail(`status must be one of ${STATUSES.join(', ')}`);
  if (status === 'stopped' ? !STOP_REASONS.includes(stopReason) : stopReason !== null) {
    fail(`stopReason must be ${STOP_REASONS.join(', ')} for a stopped run and null for any other`);
  }
  if (typeof step !== 'string' || step.trim() === '') fail('step must be a nonempty name');
  if (detail !== null && typeof detail !== 'string') fail('detail must be text or null');
  return { kind, status, stopReason, step, detail };
}

/** The record as text. Only its detail is shortened to fit, measured as written: escaping makes it longer. */
export function formatResumeCause(cause) {
  const record = checked(cause);
  const whole = JSON.stringify(record);
  if (whole.length <= MAX_LENGTH) return whole;
  // Whole characters, so that the cut never leaves half of one.
  const characters = Array.from(record.detail ?? '');
  const shortened = count => JSON.stringify({ ...record, detail: `${characters.slice(0, count).join('')}…` });
  if (shortened(0).length > MAX_LENGTH) fail('step is too long to record');
  let fits = 0;
  let over = characters.length;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if (shortened(middle).length <= MAX_LENGTH) fits = middle;
    else over = middle;
  }
  return shortened(fits);
}

/** The record of a `resume` row; null for a row written before causes were recorded. */
export function parseResumeCause(text) {
  if (text === null || text === EARLIER_NOTE) return null;
  if (typeof text !== 'string') fail('must be text or null');
  let cause;
  try {
    cause = JSON.parse(text);
  } catch (error) {
    throw new TypeError('resume cause: is not valid JSON', { cause: error });
  }
  return checked(cause);
}
