// Takes the one answer out of what a decision CLI wrote. Anything unexpected, a tool event
// included, is refused; errors never quote the output.
const refuse = message => { throw new Error(`decision output: ${message}`); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseObject(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's own message quotes the output.
    refuse('is not JSON');
  }
  return isObject(value) ? value : refuse('is not a JSON object');
}

function readClaudeResult(text) {
  const envelope = parseObject(text);
  if (envelope.type !== 'result' || envelope.is_error !== false) refuse('does not report one successful result');
  return typeof envelope.result === 'string' ? envelope.result : refuse('has no result text');
}

const TURN_EVENTS = ['thread.started', 'turn.started', 'turn.completed'];
const ITEM_EVENTS = ['item.started', 'item.completed'];
const ITEM_TYPES = ['reasoning', 'agent_message'];

function readCodexStream(text) {
  const events = (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n').map(parseObject);
  const seen = new Set();
  const answers = [];
  events.forEach((event, index) => {
    if (TURN_EVENTS.includes(event.type)) {
      if (seen.has(event.type)) refuse('repeats a lifecycle event');
      seen.add(event.type);
      if (event.type === 'turn.completed' && index !== events.length - 1) refuse('continues after the turn completed');
      return;
    }
    if (!ITEM_EVENTS.includes(event.type)) refuse('has an event that is not allowed');
    if (!isObject(event.item) || !ITEM_TYPES.includes(event.item.type)) refuse('has an item that is not allowed');
    if (event.type === 'item.completed' && event.item.type === 'agent_message') answers.push(event.item.text);
  });
  if (!seen.has('turn.completed')) refuse('ends before the turn completed');
  if (answers.length !== 1 || typeof answers[0] !== 'string') refuse('does not hold exactly one message');
  return answers[0];
}

const READERS = { 'json-result': readClaudeResult, 'codex-jsonl': readCodexStream };

/** The answer text in the bytes a CLI wrote, for a profile's `output` format. */
export function readDecisionOutput(format, bytes) {
  if (!Object.hasOwn(READERS, format)) refuse('has an unknown format');
  if (!Buffer.isBuffer(bytes)) refuse('is not bytes');
  // Invalid UTF-8 throws, and a byte order mark stays in the text, where it is not valid JSON.
  return READERS[format](new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}
