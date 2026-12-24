// Turns stored rows into driver and turn records, and refuses any that could not have been written here.
import {
  DRIVER_ACTIONS,
  DRIVER_LIMITS,
  DRIVER_STATES,
  DRIVER_STOP_REASONS,
  DRIVER_TURN_STATUSES,
  integerError,
  storedEffortError,
  textError,
  timestampError,
  uuidError,
} from '../../shared/terminal-driver.mjs';
import { findAgentProfileById } from '../agent-profiles/index.js';
import { incarnationValue } from '../terminal-runtime.js';

const DRIVERS = 'terminal_drivers';
const TURNS = 'terminal_driver_turns';
const QUESTIONS = 'terminal_driver_questions';

/** Stored driver data is wrong. It names the row and the field and never the value. */
export class DriverRecordError extends Error {
  constructor(entity, driverId, field, message) {
    super(`${entity} row ${driverId ?? 'unknown'} field ${field}: ${message}`);
    this.name = 'DriverRecordError';
    this.entity = entity;
    this.driverId = driverId;
    this.field = field;
  }
}

const memberError = (list, value) => (list.includes(value) ? null : 'Must be a known value');

export function incarnationError(value) {
  try {
    return incarnationValue(value, 'record') === value ? null : 'Must be a terminal incarnation';
  } catch {
    // Its message is about a tmux reply; here only the field matters.
    return 'Must be a terminal incarnation';
  }
}

export const paneError = value => (typeof value === 'string' && /^%\d+$/.test(value) ? null : 'Must be a tmux pane ID');

export const agentCliError = value => (typeof value === 'string' && findAgentProfileById(value) !== null ? null : 'Must be a known terminal agent');

function checker(entity, driverId) {
  return (field, error) => {
    if (error !== null) throw new DriverRecordError(entity, driverId, field, error);
  };
}

export function hydrateDriver(row) {
  checker(DRIVERS, null)('id', uuidError(row?.id));
  const check = checker(DRIVERS, row.id);
  check('session_id', textError('sessionId', row.session_id));
  check('incarnation_id', incarnationError(row.incarnation_id));
  check('pane_id', paneError(row.pane_id));
  check('agent_cli', agentCliError(row.agent_cli));
  check('objective', textError('objective', row.objective));
  check('agent_id', uuidError(row.agent_id));
  check('agent_name', textError('agentName', row.agent_name));
  check('agent_revision', integerError(row.agent_revision, 1));
  check('effort', storedEffortError(row.effort));
  check('prompt_cap', integerError(row.prompt_cap, DRIVER_LIMITS.promptCapMin, DRIVER_LIMITS.promptCapMax));
  check('discard_count', integerError(row.discard_count, 0, DRIVER_LIMITS.discards));
  check('state', memberError(DRIVER_STATES, row.state));
  check('created_at', timestampError(row.created_at));
  if (row.state === 'driving') {
    for (const field of ['stop_reason', 'message', 'stopped_at']) check(field, row[field] === null ? null : 'Must be null while driving');
  } else {
    check('stop_reason', memberError(DRIVER_STOP_REASONS, row.stop_reason));
    check('message', row.stop_reason === 'owner' ? (row.message === null ? null : 'Must be null for an owner stop') : textError('message', row.message));
    check('stopped_at', timestampError(row.stopped_at));
    check('stopped_at', row.stopped_at >= row.created_at ? null : 'Must not be before created_at');
  }
  check('discard_count', (row.discard_count === DRIVER_LIMITS.discards) === (row.stop_reason === 'terminal_changing') ? null : 'Must agree with the stop reason');
  return {
    id: row.id,
    sessionId: row.session_id,
    incarnationId: row.incarnation_id,
    paneId: row.pane_id,
    agentCli: row.agent_cli,
    objective: row.objective,
    agentId: row.agent_id,
    agentName: row.agent_name,
    agentRevision: row.agent_revision,
    effort: row.effort,
    promptCap: row.prompt_cap,
    discardCount: row.discard_count,
    state: row.state,
    stopReason: row.stop_reason,
    message: row.message,
    createdAt: row.created_at,
    stoppedAt: row.stopped_at,
  };
}

/** What the owner is, or was, asked: the row that goes with an `ask_owner` turn, joined to it. */
function checkQuestion({ driver_id: driverId, created_at: createdAt, message, answered_at: answeredAt }) {
  const check = checker(QUESTIONS, driverId);
  check('message', textError('message', message));
  if (answeredAt === null) return;
  check('answered_at', timestampError(answeredAt));
  check('answered_at', answeredAt >= createdAt ? null : 'Must not be before the question');
}

/** `message` and `answered_at` come from the question of the turn; both are null without one. */
export function hydrateTurn(row) {
  checker(TURNS, null)('driver_id', uuidError(row?.driver_id));
  const check = checker(TURNS, row.driver_id);
  check('seq', integerError(row.seq, 1));
  check('action', memberError(DRIVER_ACTIONS, row.action));
  const isPrompt = row.action === 'prompt';
  check('prompt', isPrompt ? textError('prompt', row.prompt) : row.prompt === null ? null : 'Must be null for a closing turn');
  check('reason', textError('reason', row.reason));
  check('status', memberError(DRIVER_TURN_STATUSES, row.status));
  check('status', isPrompt === (row.status !== 'applied') ? null : 'Must agree with the action');
  check('created_at', timestampError(row.created_at));
  if (row.action === 'ask_owner' && row.message !== null) checkQuestion(row);
  else for (const field of ['message', 'answered_at']) checker(QUESTIONS, row.driver_id)(field, row[field] === null ? null : 'Must belong to a question to the owner');
  return { driverId: row.driver_id, seq: row.seq, action: row.action, prompt: row.prompt, message: row.message, reason: row.reason, status: row.status, createdAt: row.created_at };
}

const NO_TURNS = Object.freeze({
  turns: 0, first_seq: null, last_seq: 0, first_at: null, last_at: null, prompts: 0, open_turns: 0, stray_questions: 0,
  last_action: null, last_status: null, last_created_at: null, last_message: null, last_answered_at: null,
});
const CLOSING_REASON = { ask_owner: 'needs_owner', done: 'end_state_reached' };
// A send can only be cut short by the owner, by the terminal or by a failure.
const INTERRUPTING = ['owner', 'session_ended', 'driver_failed'];

/** The stop reason and the turns tell one story, or null and the message says what does not fit. */
function stopStoryError(driver, totals) {
  const { stopReason: reason } = driver;
  const only = (when, expected) => when === (reason === expected);
  const asked = totals.last_message !== null;
  if (asked && totals.last_answered_at === null && !INTERRUPTING.includes(reason)) return 'Must agree with the open question';
  // A last turn that hands back without a question of its own is from before drivers stayed on.
  if (!only(totals.last_action === 'ask_owner' && !asked, 'needs_owner') || !only(totals.last_action === 'done', 'end_state_reached')) return 'Must agree with the closing turn';
  if (!only(totals.last_status === 'not_accepted', 'prompt_not_accepted')) return 'Must agree with the last prompt';
  if (totals.last_status === 'unconfirmed' && !INTERRUPTING.includes(reason)) return 'Must agree with the last prompt';
  if (reason === 'prompt_cap' && totals.prompts !== driver.promptCap) return 'Must agree with the number of prompts';
  if (reason === 'no_progress' && totals.prompts < 1) return 'Must agree with the number of prompts';
  return null;
}

/**
 * Checks a driver against the totals of its turns and adds what they say: `promptsSent`, `lastSeq`,
 * `pending`, and `question`, the `{ seq, message }` its owner is asked now, or null.
 */
export function withTurns(driver, totals = NO_TURNS) {
  const turn = checker(TURNS, driver.id);
  if (totals.turns > 0) {
    turn('seq', totals.first_seq === 1 && totals.last_seq === totals.turns ? null : 'Must count from 1 without a gap');
    turn('created_at', totals.first_at >= driver.createdAt && (driver.stoppedAt === null || totals.last_at <= driver.stoppedAt) ? null : 'Must lie within the life of the driver');
    turn('action', totals.prompts <= driver.promptCap ? null : 'Must not exceed the prompt limit');
    turn('status', totals.open_turns === 0 || (totals.open_turns === 1 && totals.last_open === 1) ? null : 'Only the last turn may be unsettled');
    turn('action', totals.stray_questions === 0 ? null : 'A question must belong to a question to the owner');
  }
  const asked = totals.last_message !== null;
  if (asked) checkQuestion({ driver_id: driver.id, created_at: totals.last_created_at, message: totals.last_message, answered_at: totals.last_answered_at });
  if (driver.state === 'driving') {
    turn('action', totals.last_action in CLOSING_REASON && !asked ? 'A closing turn belongs to a stopped driver' : null);
    turn('status', ['unconfirmed', 'not_accepted'].includes(totals.last_status) ? 'Must be sent or pending while driving' : null);
  } else {
    turn('status', totals.last_status === 'pending' ? 'Must not be pending after a stop' : null);
    checker(DRIVERS, driver.id)('stop_reason', stopStoryError(driver, totals));
  }
  const question = driver.state === 'driving' && asked && totals.last_answered_at === null ? { seq: totals.last_seq, message: totals.last_message } : null;
  return { ...driver, promptsSent: totals.prompts, lastSeq: totals.last_seq, pending: totals.last_status === 'pending', question };
}

/** The whole history of one driver, oldest first. */
export function orderedTurns(driver, rows) {
  const turns = rows.map(hydrateTurn);
  const check = checker(TURNS, driver.id);
  turns.forEach((turn, index) => {
    check('driver_id', turn.driverId === driver.id ? null : 'Must be the driver it was read for');
    check('seq', turn.seq === index + 1 ? null : 'Must count from 1 without a gap');
    check('created_at', index === 0 || turn.createdAt >= turns[index - 1].createdAt ? null : 'Must not go backwards');
  });
  return turns;
}
