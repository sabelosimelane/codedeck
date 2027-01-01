/**
 * The screen of a crew (`crew/`), a Node program that CodeDeck drives as one agent. Its last line
 * is always a status line naming its state, and `crew>` stands above it only while it takes input.
 */
import { agentPluginsOffErrors, isUuid } from '../../shared/pipeline-definitions.mjs';
import { screenLines } from './live-region.js';

export const id = 'crew';
export const skillPrefix = '/';

const STATUS = /^crew \d+\.\d+\.\d+ · (ready|asking|working) · \d+ members? · \d+\/\d+ pieces · \d+m$/u;

function bottom(lines) {
  const text = screenLines(lines).filter(Boolean);
  return { state: STATUS.exec(text.at(-1) ?? '')?.[1] ?? null, above: text.at(-2) };
}

export function matches({ foregroundCommand, lines }) {
  return foregroundCommand === 'node' && bottom(lines).state !== null;
}

export function promptVisible(lines) {
  const { state, above } = bottom(lines);
  return state !== null && above === 'crew>';
}

// Only the scheduler, after every active turn and merge has settled, advertises this wait.
export function waitingForQuota(lines) {
  const { state, above } = bottom(lines);
  return state === 'working' && above === 'Waiting for quota. Resume can refresh the crew.';
}

export function read(lines) {
  return { turn: bottom(lines).state === 'working' ? 'working' : 'idle', backgroundShells: 0 };
}

// An existing terminal can process a different step or attempt on its next brief.
export function workflowHeader(runId, stepIndex, attempt, agentPluginsOff) {
  if (!isUuid(runId)) throw new Error('Invalid workflow run ID');
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 || stepIndex > 32) throw new Error('Invalid workflow step index');
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid workflow attempt');
  const frame = `CodeDeck workflow attempt: run-${runId}-${stepIndex}-${attempt}\n`;
  if (arguments.length === 3) return frame;
  const plugins = Array.isArray(agentPluginsOff) ? [...agentPluginsOff] : agentPluginsOff;
  const [issue] = agentPluginsOffErrors(plugins);
  if (issue) throw new TypeError(`Invalid workflow ${issue.field}: ${issue.message}`);
  return frame + `CodeDeck workflow plugins off: ${JSON.stringify(plugins)}\n`;
}
