// Reads a task driver's decision. Only one exact form of each action passes.
import { TASK_DRIVER_ACTIONS, TASK_DRIVER_WORKER_ROLES } from '../../shared/driver-workflows.mjs';
import { DRIVER_LIMITS, normalizeText } from '../../shared/terminal-driver.mjs';
import { formatDriverQuestion } from '../../shared/driver-attention.mjs';
import { DriverRedactionError, redactDriverText } from '../terminal-driver/redaction.js';

const FORMS = new Map([
  ['open_worker', ['role', 'reason']],
  ['prompt', ['role', 'prompt', 'reason']],
  ['close_worker', ['role', 'reason']],
  ['accept_review', ['reason']],
  ['ask_owner', ['message', 'reason', 'recommendation']],
  ['done', ['message', 'reason']],
]);
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;

export class InvalidTaskDecisionError extends Error {
  /** `detail` is the rule that was broken, in fixed words and counts: it may be logged and shown, the answer may not. */
  constructor(detail) {
    super(`Invalid task driver decision: ${detail}`);
    this.detail = detail;
    this.name = 'InvalidTaskDecisionError';
    this.code = 'invalid_answer';
  }
}

const refuse = message => { throw new InvalidTaskDecisionError(message); };

function parseObject(raw) {
  if (typeof raw !== 'string') refuse('text is required');
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    refuse('one JSON object is required');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) refuse('one JSON object is required');
  const structure = raw.replace(JSON_STRING, '').replace(/[ \t\r\n]+/g, '');
  const fields = Object.keys(value).length;
  if (structure !== `{${Array(fields).fill(':').join(',')}}`) refuse('every field must be text and appear once');
  return value;
}

function readText(field, raw, questionPart = false) {
  const checked = text => {
    const rule = questionPart ? 'reason' : field === 'role' ? 'agentName' : field;
    const { value, error } = normalizeText(rule, text);
    if (error !== null) {
      const length = typeof text === 'string' ? text.trim().length : 0;
      refuse(length > DRIVER_LIMITS[rule] ? `${field}: ${error} (it has ${length})` : `${field}: ${error}`);
    }
    if (questionPart && text.includes('\n')) refuse(`${field}: use one line`);
    return value;
  };
  const written = checked(raw);
  let masked;
  try {
    masked = redactDriverText(written);
  } catch (error) {
    if (error instanceof DriverRedactionError) refuse(`${field}: it holds a secret that cannot be masked`);
    throw error;
  }
  return checked(masked);
}

export function parseTaskDecision(raw) {
  const value = parseObject(raw);
  if (!TASK_DRIVER_ACTIONS.includes(value.action)) refuse('action must be a known task driver action');
  const fields = FORMS.get(value.action);
  if (Object.keys(value).length !== fields.length + 1 || !fields.every(field => Object.hasOwn(value, field))) {
    refuse(`${value.action} takes exactly ${fields.join(', ')}`);
  }
  if (value.action === 'ask_owner') {
    const parts = {
      message: readText('message', value.message, true),
      reason: readText('reason', value.reason, true),
      recommendation: readText('recommendation', value.recommendation, true),
    };
    return { action: value.action, message: readText('message', formatDriverQuestion(parts)), reason: parts.reason };
  }
  const decision = { action: value.action, reason: readText('reason', value.reason) };
  if (fields.includes('role')) {
    if (!TASK_DRIVER_WORKER_ROLES.includes(value.role)) refuse('role must be investigator, fixer or reviewer');
    decision.role = value.role;
  }
  if (fields.includes('prompt')) decision.prompt = readText('prompt', value.prompt);
  if (fields.includes('message')) decision.message = readText('message', value.message);
  return decision;
}
