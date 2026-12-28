// The driver's view of local terminals: checked observations of one pinned pane, and its two writes.
// It is also the port behind Start and the lists (see targets.js).
import { DRIVER_TIMING, integerError, requireValid, textError } from '../../shared/terminal-driver.mjs';
import { LOCAL_HOST } from '../project-config.js';
import { agentCliError, incarnationError, paneError } from './driver-records.js';
import { readInput, withoutSuggestion } from './input-readers.js';
import { withinDeadline } from './targets.js';

const RUNTIME = ['readDriverPane', 'identifyDriverPanes', 'typeDriverLiteral', 'pressDriverEnter'];
const STATUSES = ['running', 'idle', 'dead', 'unknown'];

const orNull = check => value => (value === null ? null : check(value));
const bool = value => (typeof value === 'boolean' ? null : 'Must be true or false');
const text = value => (typeof value === 'string' ? null : 'Must be text');
const nonblank = value => (typeof value === 'string' && value.trim() !== '' ? null : 'Must be nonblank text');
const count = value => integerError(value, 0);

const OBSERVED = {
  sessionId: value => textError('sessionId', value),
  incarnationId: orNull(incarnationError),
  paneId: paneError,
  observedAt: value => (Number.isFinite(value) && value >= 0 ? null : 'Must be a nonnegative time'),
  text,
  historyOmitted: bool,
  cursorRow: count,
  cursorColumn: count,
  inMode: bool,
  inputDisabled: bool,
  dead: bool,
  foregroundCommand: orNull(nonblank),
  agentCli: orNull(agentCliError),
  executionStatus: value => (STATUSES.includes(value) ? null : 'Must be a known status'),
  executionReason: nonblank,
  needsInput: bool,
  backgroundAgents: count,
  backgroundShells: count,
};

/** A raw reading as an observation. Every field is checked before any of it is used. */
function readObservation(sessionId, raw, observedAt) {
  const entity = 'terminal observation';
  const { executionStatus, executionReason, agentCli, needsInput, backgroundAgents, backgroundShells } = raw.execution;
  const observation = {
    sessionId, incarnationId: raw.incarnationId, paneId: raw.paneId, observedAt, text: raw.capture, historyOmitted: raw.historyOmitted,
    cursorRow: raw.cursorRow, cursorColumn: raw.cursorColumn, inMode: raw.inMode, inputDisabled: raw.inputDisabled, dead: raw.dead,
    foregroundCommand: raw.foregroundCommand, agentCli, executionStatus, executionReason, needsInput, backgroundAgents, backgroundShells,
    screenRows: raw.screenRows, screenColumns: raw.screenColumns,
  };
  for (const [field, check] of Object.entries(OBSERVED)) requireValid(entity, field, check(observation[field]));
  requireValid(entity, 'screenRows', integerError(raw.screenRows, 1));
  requireValid(entity, 'screenColumns', integerError(raw.screenColumns, 1));
  requireValid(entity, 'styledScreen', text(raw.styledScreen));
  const captured = raw.capture.replace(/\n$/, '').split('\n');
  const screen = { rows: captured.slice(-raw.screenRows), styled: raw.styledScreen, cursorRow: raw.cursorRow, cursorColumn: raw.cursorColumn };
  const shown = [...captured.slice(0, -raw.screenRows), ...withoutSuggestion(agentCli, screen)].join('\n');
  return { ...observation, text: raw.capture.endsWith('\n') ? `${shown}\n` : shown, ...readInput(agentCli, screen) };
}

/**
 * `runtime` is the local tmux runtime, `hostOf(sessionId)` the name of the host a terminal is on, and
 * `monotonic()` a clock in milliseconds that never goes back. A read or write that fails or is too
 * late throws TerminalUnavailableError; a terminal that is confirmed gone reads as null.
 */
export function createDriverPanes({ runtime, hostOf, monotonic = () => performance.now(), deadlineMs = DRIVER_TIMING.runtimeMs }) {
  for (const name of RUNTIME) if (typeof runtime?.[name] !== 'function') throw new Error(`terminal driver panes: runtime.${name} must be a function`);
  if (typeof hostOf !== 'function') throw new Error('terminal driver panes: hostOf must be a function');
  const ask = question => withinDeadline(question, deadlineMs);
  const options = { deadlineMs };

  async function observe(sessionId) {
    if (hostOf(sessionId) !== LOCAL_HOST) throw new Error('terminal driver panes: only a local terminal can be observed');
    // Stamped before the read: nothing in it can be older than this.
    const observedAt = monotonic();
    const raw = await ask(() => runtime.readDriverPane(sessionId, options));
    return raw === null ? null : readObservation(sessionId, raw, observedAt);
  }

  return {
    observe,
    typeLiteral: (paneId, line) => ask(() => runtime.typeDriverLiteral(paneId, line, options)),
    pressEnter: paneId => ask(() => runtime.pressDriverEnter(paneId, options)),

    async inspect(sessionId) {
      const host = hostOf(sessionId);
      if (host !== LOCAL_HOST) return { sessionId, host, incarnationId: null, paneId: null, dead: false, foregroundCommand: null, agentCli: null };
      const seen = await observe(sessionId);
      if (seen === null) return null;
      const { incarnationId, paneId, dead, foregroundCommand, agentCli } = seen;
      return { sessionId, host, incarnationId, paneId, dead, foregroundCommand, agentCli };
    },

    async identify(sessionIds) {
      const local = sessionIds.filter(sessionId => hostOf(sessionId) === LOCAL_HOST);
      const found = local.length === 0 ? new Map() : await ask(() => runtime.identifyDriverPanes(local, options));
      return new Map(sessionIds.map(sessionId => [sessionId, found.get(sessionId) ?? null]));
    },
  };
}
