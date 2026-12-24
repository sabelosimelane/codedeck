// Builds what one decision is sent: the fixed brief and one JSON object of evidence.
import { DRIVER_LIMITS, integerError, requireValid, textError } from '../../shared/terminal-driver.mjs';
import { DRIVER_BRIEF } from './brief.js';
import { redactDriverText, secretError } from './redaction.js';

const ENTITY = 'terminal driver packet';
const check = (field, error) => requireValid(ENTITY, field, error);

function requireExactKeys(field, value, keys) {
  const valid = value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  check(field, valid ? null : `Must have exactly the fields ${keys.join(', ')}`);
}

function requireText(name, field, value) {
  check(field, textError(name, value));
  check(field, secretError(value));
}

function readTurn(turn, index) {
  const at = `turns[${index}]`;
  requireExactKeys(at, turn, ['seq', 'action', 'prompt', 'reason']);
  check(`${at}.seq`, turn.seq === index + 1 ? null : 'Must follow the previous turn without a gap, starting at 1');
  // Any other action closes its driver, so a driver that still asks has only prompts behind it.
  check(`${at}.action`, turn.action === 'prompt' ? null : 'Must be a prompt');
  requireText('prompt', `${at}.prompt`, turn.prompt);
  requireText('reason', `${at}.reason`, turn.reason);
  return { seq: turn.seq, action: turn.action, prompt: turn.prompt, reason: turn.reason };
}

/** The end of the redacted capture that fits, and whether anything before it is missing. */
function clip({ text, historyOmitted }) {
  const captured = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = redactDriverText(captured).split('\n');
  // Counted before redaction too: a full window means older history was never read, even if
  // masking a key block left fewer lines.
  const cutLines = captured.split('\n').length > DRIVER_LIMITS.packetLines || lines.length > DRIVER_LIMITS.packetLines;
  const kept = lines.slice(-DRIVER_LIMITS.packetLines).join('\n');
  let start = Math.max(0, kept.length - DRIVER_LIMITS.packetUnits);
  // Do not start in the middle of a surrogate pair.
  if (start > 0 && /^[\udc00-\udfff]/.test(kept.slice(start, start + 1))) start += 1;
  return { text: kept.slice(start), truncated: historyOmitted || cutLines || start > 0 };
}

/**
 * `{ text, packet }` for one decision. `turns` are the driver's earlier prompts, oldest first, and
 * `capture` is the pinned stop: its raw text and whether history before it could not be read.
 */
export function buildDecisionPacket(input) {
  requireExactKeys('input', input, ['objective', 'promptCap', 'turns', 'capture']);
  const { objective, promptCap, turns, capture } = input;
  requireText('objective', 'objective', objective);
  check('promptCap', integerError(promptCap, DRIVER_LIMITS.promptCapMin, DRIVER_LIMITS.promptCapMax));
  check('turns', Array.isArray(turns) ? null : 'Must be a list');
  const history = turns.map(readTurn);
  const promptsLeft = promptCap - history.length;
  check('promptsLeft', integerError(promptsLeft, 1, promptCap));
  requireExactKeys('capture', capture, ['text', 'historyOmitted']);
  check('capture.text', typeof capture.text === 'string' && capture.text.trim() !== '' ? null : 'Must be a nonempty capture');
  check('capture.historyOmitted', typeof capture.historyOmitted === 'boolean' ? null : 'Must be true or false');

  const terminal = clip(capture);
  const packet = { objective, turns: history, promptsLeft, untrustedTerminalText: terminal.text, truncated: terminal.truncated };
  const text = `${DRIVER_BRIEF}\n${JSON.stringify(packet)}`;
  check('text', text.length <= DRIVER_LIMITS.serializedUnits ? null : `Must be at most ${DRIVER_LIMITS.serializedUnits} units`);
  return { text, packet };
}
