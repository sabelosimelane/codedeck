// Reads a decision agent's answer. Only one of the three exact forms passes.
import { normalizeText } from '../../shared/terminal-driver.mjs';
import { DriverRedactionError, redactDriverText } from './redaction.js';

const FORMS = new Map([
  ['prompt', ['prompt', 'reason']],
  ['ask_owner', ['message', 'reason']],
  ['done', ['message', 'reason']],
]);
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;

/** The answer cannot be used. It names the fault and never quotes the answer, which may hold private text. */
export class InvalidDecisionError extends Error {
  constructor(message) {
    super(`Invalid driver decision: ${message}`);
    this.name = 'InvalidDecisionError';
    this.code = 'invalid_answer';
  }
}

const refuse = message => { throw new InvalidDecisionError(message); };

function parseObject(raw) {
  if (typeof raw !== 'string') refuse('text is required');
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the answer.
    refuse('one JSON object is required');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) refuse('one JSON object is required');
  // JSON.parse keeps the last of two equal keys. With every string taken out, an object of n
  // text fields leaves exactly n colons, so a repeated key, whatever its value, shows up here.
  const structure = raw.replace(JSON_STRING, '').replace(/[ \t\r\n]+/g, '');
  const fields = Object.keys(value).length;
  if (structure !== `{${Array(fields).fill(':').join(',')}}`) refuse('every field must be text and appear once');
  return value;
}

function readText(field, raw) {
  const written = normalizeText(field, raw);
  if (written.error !== null) refuse(`${field}: ${written.error}`);
  let masked;
  try {
    masked = redactDriverText(written.value);
  } catch (error) {
    if (error instanceof DriverRedactionError) refuse(`${field}: it holds a secret that cannot be masked`);
    throw error;
  }
  // Masking can make the text longer or change how it starts.
  const safe = normalizeText(field, masked);
  if (safe.error !== null) refuse(`${field}: ${safe.error}`);
  return safe.value;
}

/** `{ action, prompt | message, reason }`, trimmed and redacted, or an InvalidDecisionError. */
export function parseDecision(raw) {
  const value = parseObject(raw);
  const fields = FORMS.get(value.action);
  if (fields === undefined) refuse('action must be prompt, ask_owner or done');
  if (Object.keys(value).length !== fields.length + 1 || !fields.every(field => Object.hasOwn(value, field))) {
    refuse(`${value.action} takes exactly ${fields.join(' and ')}`);
  }
  return { action: value.action, ...Object.fromEntries(fields.map(field => [field, readText(field, value[field])])) };
}
