// Reads a decision agent's answer. Only one of the three exact forms passes.
import { normalizeText } from '../../shared/terminal-driver.mjs';
import { formatDriverQuestion } from '../../shared/driver-attention.mjs';
import { DriverRedactionError, redactDriverText } from './redaction.js';

const FORMS = new Map([
  ['prompt', ['prompt', 'reason']],
  ['ask_owner', ['message', 'reason', 'recommendation']],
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

function readText(field, raw, questionPart = false) {
  // The three parts share the reason limit. Keep the line breaks for the
  // formatter alone, including at the ends where trimming could hide them.
  const checked = text => {
    const { value, error } = normalizeText(questionPart ? 'reason' : field, text);
    if (error !== null) refuse(`${field}: ${error}`);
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
  // Masking can make the text longer or change how it starts.
  return checked(masked);
}

/** `{ action, prompt | message, reason }`, trimmed and redacted, or an InvalidDecisionError. */
export function parseDecision(raw) {
  const value = parseObject(raw);
  const fields = FORMS.get(value.action);
  if (fields === undefined) refuse('action must be prompt, ask_owner or done');
  if (Object.keys(value).length !== fields.length + 1 || !fields.every(field => Object.hasOwn(value, field))) {
    refuse(`${value.action} takes exactly ${fields.join(' and ')}`);
  }
  const question = value.action === 'ask_owner';
  const parts = Object.fromEntries(fields.map(field => [field, readText(field, value[field], question)]));
  if (question) return { action: value.action, message: readText('message', formatDriverQuestion(parts)), reason: parts.reason };
  return { action: value.action, ...parts };
}
