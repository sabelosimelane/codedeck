import {
  adviceIssues, FAILURE_REASONS, SUGGESTION_STATES, WITHHELD_REASONS,
} from './prompt-suggestions.mjs';

// xterm reports hover motion and answers colour queries on the same channel
// as keystrokes. Keep forwarding them to the PTY. Only whole reports are passive.
export function isPassiveTerminalReport(data) {
  return typeof data === 'string' && (
    /^\x1b\[<35;\d+;\d+M$/.test(data)
    || /^\x1b\]1[01];rgb:[a-f\d]{4}\/[a-f\d]{4}\/[a-f\d]{4}\x1b\\$/i.test(data)
  );
}

// A left click can claim terminal control, but it does not type into the prompt.
// Match only a complete SGR press or release so accompanying text still counts.
export function preservesSuggestion(data) {
  return isPassiveTerminalReport(data)
    || (typeof data === 'string' && /^\x1b\[<0;[1-9]\d*;[1-9]\d*[Mm]$/.test(data));
}

const focusFields = ['type', 'active', 'inputGeneration'];
const stateFields = ['type', 'state'];
const visibleFields = [...stateFields, 'id', 'text'];
const reasonFields = [...stateFields, 'reason'];
const actionFields = ['type', 'id', 'action'];
const insertFields = ['type', 'id', 'inputGeneration'];
const knownFields = new Set([...focusFields, ...visibleFields, ...reasonFields, ...actionFields]);
const suggestionId = /^[\w-]{1,128}$/;

const fieldValue = (value, field) => Object.hasOwn(value, field) ? value[field] : undefined;

function isRecord(value) {
  return value !== null && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function unexpectedFields(value, allowedFields) {
  return Reflect.ownKeys(value)
    .filter(field => !allowedFields.includes(field))
    .map(field => ({
      field: knownFields.has(field) ? field : '(unknown)',
      message: 'Unexpected field',
    }));
}

function checkId(value, issues) {
  const id = fieldValue(value, 'id');
  if (typeof id !== 'string' || !suggestionId.test(id)) {
    issues.push({ field: 'id', message: 'Expected a 1–128 character suggestion identifier' });
  }
}

function checkGeneration(value, issues) {
  const generation = fieldValue(value, 'inputGeneration');
  if (!Number.isSafeInteger(generation) || generation < 0) {
    issues.push({ field: 'inputGeneration', message: 'Expected a nonnegative safe integer' });
  }
}

export function focusMessageIssues(value) {
  if (!isRecord(value)) return [{ field: 'value', message: 'Expected an object' }];

  const issues = unexpectedFields(value, focusFields);
  if (fieldValue(value, 'type') !== 'suggestion_focus') {
    issues.push({ field: 'type', message: 'Expected suggestion_focus' });
  }
  if (typeof fieldValue(value, 'active') !== 'boolean') {
    issues.push({ field: 'active', message: 'Expected a boolean' });
  }
  checkGeneration(value, issues);
  return issues;
}

export function stateMessageIssues(value) {
  if (!isRecord(value)) return [{ field: 'value', message: 'Expected an object' }];

  const state = fieldValue(value, 'state');
  const reasons = state === 'withheld' ? WITHHELD_REASONS : state === 'failed' ? FAILURE_REASONS : null;
  const allowedFields = state === 'visible' ? visibleFields : reasons ? reasonFields : stateFields;
  const issues = unexpectedFields(value, allowedFields);
  if (fieldValue(value, 'type') !== 'suggestion_state') {
    issues.push({ field: 'type', message: 'Expected suggestion_state' });
  }
  if (!SUGGESTION_STATES.includes(state)) {
    issues.push({ field: 'state', message: 'Expected a suggestion state' });
  }
  if (state === 'visible') {
    checkId(value, issues);
    issues.push(...adviceIssues({ kind: 'suggestion', text: fieldValue(value, 'text') }));
  }
  if (reasons && !reasons.includes(fieldValue(value, 'reason'))) {
    issues.push({ field: 'reason', message: 'Expected a reason for this suggestion state' });
  }
  return issues;
}

export function actionMessageIssues(value) {
  if (!isRecord(value)) return [{ field: 'value', message: 'Expected an object' }];
  const issues = unexpectedFields(value, actionFields);
  if (fieldValue(value, 'type') !== 'suggestion_action') {
    issues.push({ field: 'type', message: 'Expected suggestion_action' });
  }
  checkId(value, issues);
  if (!['insert', 'dismiss'].includes(fieldValue(value, 'action'))) {
    issues.push({ field: 'action', message: 'Expected insert or dismiss' });
  }
  return issues;
}

export function insertMessageIssues(value) {
  if (!isRecord(value)) return [{ field: 'value', message: 'Expected an object' }];
  const issues = unexpectedFields(value, insertFields);
  if (fieldValue(value, 'type') !== 'suggestion_insert') {
    issues.push({ field: 'type', message: 'Expected suggestion_insert' });
  }
  checkId(value, issues);
  checkGeneration(value, issues);
  return issues;
}

function requireMessage(value, issues) {
  if (issues.length) {
    throw new TypeError(issues.map(({ field, message }) => field + ': ' + message).join(', '));
  }
  return value;
}

export const requireFocusMessage = value => requireMessage(value, focusMessageIssues(value));
export const requireStateMessage = value => requireMessage(value, stateMessageIssues(value));
export const requireActionMessage = value => requireMessage(value, actionMessageIssues(value));
export const requireInsertMessage = value => requireMessage(value, insertMessageIssues(value));
