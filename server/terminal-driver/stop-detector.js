// When a driven terminal has stopped: two equal safe readings, at least one interval apart.
// Pure: it is given readings (see pane.js) and keeps nothing itself.
import { DRIVER_TIMING } from '../../shared/terminal-driver.mjs';
import { findAgentProfilesByCommand } from '../agent-profiles/index.js';
import { read as readClaude } from '../agent-profiles/claude.js';
import { ELAPSED } from '../agent-profiles/live-region.js';
import { isShellCommand } from '../terminal-execution-classifier.js';

/** Nothing seen yet. Also where a driver returns to after every stop it used. */
export const NO_SAMPLES = Object.freeze({ sample: null, otherProgram: false });

/**
 * Who has the pinned pane. `context` is `{ driver, workflowOwned, closing }`.
 * - `held`: the terminal is being closed, so nothing seen now says anything
 * - `gone`: it ended, or is no longer the terminal this driver was started for
 * - `agent`: the foreground command names the driven agent
 * - `other`: a shell or another program that is not an agent
 * - `unclear`: none of these is certain
 */
export function whoHasPane(observation, { driver, workflowOwned, closing }) {
  if (closing) return 'held';
  if (workflowOwned || observation === null || observation.dead) return 'gone';
  if (observation.incarnationId !== driver.incarnationId || observation.paneId !== driver.paneId) return 'gone';
  const { foregroundCommand, agentCli, executionStatus } = observation;
  if (foregroundCommand === null) return 'unclear';
  const named = findAgentProfilesByCommand(foregroundCommand).map(profile => profile.id);
  if (named.includes(driver.agentCli)) return 'agent';
  if (named.length > 0) return 'gone';
  if (executionStatus === 'unknown') return 'unclear';
  // A screen alone is weak evidence, but the driven agent's own screen can be run by a wrapper.
  // A shell is never that: an agent that ended leaves its screen behind.
  return agentCli === driver.agentCli && !isShellCommand(foregroundCommand) ? 'unclear' : 'other';
}

/** Shared by stop detection and the draft check before Enter. */
export function isReadyForInput(observation, ownDraft = false) {
  const { inMode, inputDisabled, needsInput, backgroundAgents, backgroundShells, executionStatus, executionReason } = observation;
  if (inMode || inputDisabled || needsInput || backgroundAgents !== 0) return false;
  if (backgroundShells === 0) return ownDraft || (executionStatus === 'idle' && executionReason === 'agent_prompt_idle');
  // Claude accepts input while a monitor or shell runs. The classifier also reports
  // background shells when a spinner went quiet, so check the foreground turn itself.
  return observation.agentCli === 'claude' && executionStatus === 'running' && executionReason === 'agent_background_shells'
    && readClaude(observation.text.split('\n')).turn === 'idle';
}

const isSafe = (observation, { driver }) => observation.agentCli === driver.agentCli && isReadyForInput(observation)
  && observation.input.kind === 'empty' && observation.text.trim() !== '';

// Claude's idle teammates have a right-aligned elapsed time that changes every
// second. Compare everything else, including their names, descriptions and status.
// After a day Claude displays minutes in place of seconds, for example "1d 0h 4m".
const TEAM_CLOCK = new RegExp(String.raw` {2,}(?:${ELAPSED}|\d+d \d+h \d+m)$`, 'u');
export function stableRows(observation, rows) {
  if (observation.agentCli !== 'claude' || !observation.around?.below.includes('  ⏺ main')) return rows;
  const main = rows.lastIndexOf('  ⏺ main');
  return rows.map((row, index) => index > main && row.startsWith('  ◯ ') ? row.replace(TEAM_CLOCK, '  <elapsed>') : row);
}

/** Compare the raw reading except for the observation time and ticking agent clocks. */
function keyOf(observation) {
  const { sessionId, incarnationId, paneId, text, historyOmitted, cursorRow, cursorColumn, inMode, inputDisabled, foregroundCommand, agentCli } = observation;
  const stable = stableRows(observation, text.split('\n')).join('\n');
  return JSON.stringify([sessionId, incarnationId, paneId, stable, historyOmitted, cursorRow, cursorColumn, inMode, inputDisabled, foregroundCommand, agentCli]);
}

/** Two reads of the same pane, cursor and screen, allowing for ticking teammate clocks. */
export const sameScreen = (first, second) => keyOf(first) === keyOf(second);

/**
 * One scheduled reading: `{ state, verdict, stop }`. The verdict is `wait`, `gone` or `settled`;
 * only a settled one has a `stop`, `{ key, observation }`, to compare later readings with.
 */
export function observeStop(state, observation, context) {
  const who = whoHasPane(observation, context);
  if (who === 'gone' || (who === 'other' && state.otherProgram)) return { state: NO_SAMPLES, verdict: 'gone', stop: null };
  if (who === 'other') return { state: { sample: null, otherProgram: true }, verdict: 'wait', stop: null };
  if (who !== 'agent' || !isSafe(observation, context)) return { state: NO_SAMPLES, verdict: 'wait', stop: null };
  const key = keyOf(observation);
  if (state.sample?.key !== key) return { state: { sample: { key, observedAt: observation.observedAt }, otherProgram: false }, verdict: 'wait', stop: null };
  // The first of the pair is kept, so an early second reading does not start the interval again.
  const settled = observation.observedAt - state.sample.observedAt >= DRIVER_TIMING.observationMs;
  return { state: { sample: state.sample, otherProgram: false }, verdict: settled ? 'settled' : 'wait', stop: settled ? { key, observation } : null };
}

/** Whether a settled stop still stands at a later reading: `same`, `changed` or `gone`. */
export function compareStop(stop, observation, context) {
  const who = whoHasPane(observation, context);
  if (who === 'gone') return 'gone';
  return who === 'agent' && isSafe(observation, context) && keyOf(observation) === stop.key ? 'same' : 'changed';
}
