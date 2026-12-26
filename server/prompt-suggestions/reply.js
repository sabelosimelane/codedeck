import { adviceIssues } from '../../shared/prompt-suggestions.mjs';
import { readDecisionOutput } from '../terminal-driver/envelope.js';

export class InvalidReplyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidReplyError';
    this.code = 'invalid_reply';
  }
}

const jsonWhitespace = /^[ \t\r\n]*$/;

// JSON.parse validates the grammar before scanning. In valid JSON only a key can
// have a colon after its closing quote. Match whole strings so punctuation in
// string values is skipped, and retain one key set for each open object.
const objectTokens = /("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/g;

function rejectDuplicateKeys(text) {
  const objects = [];
  for (const [token, quoted, colon] of text.matchAll(objectTokens)) {
    if (token === '{') {
      objects.push(new Set());
    } else if (token === '}') {
      objects.pop();
    } else if (colon !== undefined) {
      const key = JSON.parse(quoted);
      const keys = objects.at(-1);
      if (keys.has(key)) throw new InvalidReplyError('Advisory reply contains a duplicate JSON key');
      keys.add(key);
    }
  }
}

function readObject(text) {
  if (jsonWhitespace.test(text)) throw new InvalidReplyError('Advisory reply is empty');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new InvalidReplyError('Advisory reply is malformed JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidReplyError('Advisory reply must be a JSON object');
  }
  rejectDuplicateKeys(text);
  return value;
}

function readEnvelope(format, text, bytes) {
  if (format === 'codex-jsonl') {
    const lines = text.endsWith('\n') ? text.slice(0, -1) : text;
    for (const line of lines.split('\n')) readObject(line);
  } else {
    readObject(text);
  }
  try {
    return readDecisionOutput(format, bytes);
  } catch {
    throw new InvalidReplyError('Advisory reply envelope violates the provider event or result contract');
  }
}

export function readAdvisoryReply(output, bytes) {
  if (output !== 'json' && output !== 'json-result' && output !== 'codex-jsonl') {
    throw new InvalidReplyError('Unknown advisory reply format');
  }
  if (!Buffer.isBuffer(bytes)) throw new InvalidReplyError('Advisory reply must be bytes');

  let text;
  try {
    // Keep a BOM visible so the JSON parser refuses it.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new InvalidReplyError('Advisory reply is not valid UTF-8');
  }

  const value = readObject(output === 'json' ? text : readEnvelope(output, text, bytes));
  const [issue] = adviceIssues(value);
  if (!issue) return value;

  // Report fixed field names only. An unexpected key can contain private data.
  if (issue.message === 'Unexpected field') throw new InvalidReplyError('Advisory reply has extra fields');
  if (issue.field === 'kind') throw new InvalidReplyError('Advisory reply kind must be suggestion or none');
  throw new InvalidReplyError('Advisory reply text must be one trimmed line of 1–500 Unicode scalars without controls');
}
