// What one turn does, decided without touching a terminal, a store or a clock.
import { DRIVER_TIMING } from '../../shared/terminal-driver.mjs';
import { draftReadsWorking, draftShows } from './input-readers.js';
import { isIdleAtPrompt, isUndisturbed, whoHasPane } from './stop-detector.js';

// How a driver closes: `{ reason, message }`, as the store takes it.
export const sessionEnded = () => ({ reason: 'session_ended', message: "The terminal ended, changed or left the driver's control." });
export const inputUnconfirmed = () => ({ reason: 'driver_failed', message: 'Input could not be confirmed. Inspect the terminal before continuing.' });
export const stateUnverified = () => ({ reason: 'driver_failed', message: 'The driver could not verify terminal or stored state.' });

/** The stop that takes the place of a decision, or null when the agent may be asked. */
export function beforeDecision({ promptsSent, promptCap }) {
  return promptsSent < promptCap ? null : { reason: 'prompt_cap', message: `Stopped after ${promptsSent} prompt attempts.` };
}

const comparable = prompt => prompt.trim().replace(/\s+/gu, ' ').toLowerCase();

/**
 * What a valid decision does, given how the stop it was made for compares with the terminal now
 * (`same`, `changed` or `gone`): `{ effect: 'discard' | 'reserve' | 'stop', ... }` with the
 * arguments of the store's method of that name.
 */
export function resolveDecision({ driver, turns, decision, stop }) {
  const { lastSeq } = driver;
  if (stop === 'gone') return { effect: 'stop', ...sessionEnded() };
  if (stop === 'changed') return { effect: 'discard', lastSeq };
  if (stop !== 'same') throw new Error('terminal driver turn field stop: must be same, changed or gone');
  const { action, reason } = decision;
  if (action === 'ask_owner') return { effect: 'stop', reason: 'needs_owner', message: decision.message, closing: { lastSeq, reason } };
  if (action === 'done') return { effect: 'stop', reason: 'end_state_reached', message: decision.message, closing: { lastSeq, reason } };
  if (action !== 'prompt') throw new Error('terminal driver turn field action: must be a known action');
  const last = turns.at(-1);
  if (last !== undefined && comparable(last.prompt) === comparable(decision.prompt)) {
    return { effect: 'stop', reason: 'no_progress', message: 'The next prompt repeated the last one.' };
  }
  return { effect: 'reserve', lastSeq, prompt: decision.prompt, reason };
}

const sameRows = (some, others) => some.length === others.length && some.every((row, index) => row === others[index]);

// Some CLIs leave up to two rows free at the end of a screen that is full.
const FREE_WHEN_FULL = 2;

/**
 * Whether the rows above the input are the ones from before. On a full screen, an input that grew by
 * `grown` rows may have pushed as many off the top. A hint that went below may have let blank rows in.
 */
function onlyMoved(before, after, grown) {
  const pushed = before.above.length - after.above.length;
  if (pushed > 0) return pushed <= grown && before.free <= FREE_WHEN_FULL && sameRows(before.above.slice(pushed), after.above);
  return after.above.slice(0, -pushed).every(row => row === '') && sameRows(before.above, after.above.slice(-pushed));
}

// The hints that CLIs draw below an empty input and take away while something stands in it.
const HINT = /(?:^| · )(?:← (?:for|\d+) agents?|\? for shortcuts)(?= · | {2,}|$)/gu;
const withoutHints = row => row.trim().replace(HINT, '').replace(/^ · /u, '').trim();

/** Whether the rows below the input are the ones from before, except for known hints that went. */
function onlyHintsWent(before, after) {
  let next = 0;
  for (const row of before) {
    const rest = withoutHints(row);
    if (next < after.length && (after[next] === row || (rest !== '' && after[next].trim() === rest))) next += 1;
    else if (rest !== '') return false;
  }
  return next === after.length;
}

/** Whether this reading's working status is only the driver's own line standing in the input. */
const isOwnDraft = (observation, line) => draftReadsWorking(observation.agentCli) && observation.input.kind === 'draft' && draftShows(observation.input.text, line);

/**
 * Whether the pane shows exactly the typed line and everything else as it was, so that Enter may be pressed:
 * `shown`, `unproved` or `gone`. `before` is the last reading before the line was typed.
 */
export function showsTypedLine({ before, after, line, context }) {
  const who = whoHasPane(after, context);
  if (who === 'gone') return 'gone';
  const proved = who === 'agent' && after.agentCli === before.agentCli && after.foregroundCommand === before.foregroundCommand
    && isUndisturbed(after) && (isIdleAtPrompt(after) || isOwnDraft(after, line))
    && after.input.kind === 'draft' && after.input.cursorAtEnd && draftShows(after.input.text, line)
    && before.around !== null && onlyMoved(before.around, after.around, after.input.text.split('\n').length - 1)
    && onlyHintsWent(before.around.below, after.around.below);
  return proved ? 'shown' : 'unproved';
}

/**
 * One reading after Enter: `{ verdict, otherProgram }`, where the verdict is `sent`, `wait`, `late`
 * or `gone`. `otherProgram` says the reading showed another program; pass it to the next call.
 */
export function confirmSent({ observation, elapsedMs, line, otherProgram, context }) {
  const who = whoHasPane(observation, context);
  const other = who === 'other';
  if (who === 'gone' || (other && otherProgram)) return { verdict: 'gone', otherProgram: other };
  if (who === 'agent') {
    const works = ['agent_working', 'agent_delegated'].includes(observation.executionReason) && !isOwnDraft(observation, line);
    if (observation.needsInput || works) return { verdict: 'sent', otherProgram: false };
  }
  // While the terminal is being closed the outcome of that comes first, not the deadline.
  return { verdict: who !== 'held' && elapsedMs >= DRIVER_TIMING.acceptMs ? 'late' : 'wait', otherProgram: other };
}
confirmSent.late = Object.freeze({ reason: 'prompt_not_accepted', message: 'No work or dialog was observed within 30 seconds. Check the terminal before continuing.' });
