// What the driver knows about a terminal, checked field by field. The port it reads through does
// the tmux work; here a missing terminal, a failed lookup and a malformed reading stay apart.
import { createHash } from 'node:crypto';
import { DRIVER_TIMING, requireValid, textError } from '../../shared/terminal-driver.mjs';
import { isTransportFailure } from '../command-runner.js';
import { LOCAL_HOST } from '../project-config.js';
import { agentCliError, incarnationError, paneError } from './driver-records.js';

/** Nothing is known: the terminal runtime did not answer. It never means that the terminal is gone. */
export class TerminalUnavailableError extends Error {
  constructor() {
    super('The terminal could not be read. Try again');
    this.name = 'TerminalUnavailableError';
  }
}

const orNull = check => value => (value === null ? null : check(value));
const nonblank = value => (typeof value === 'string' && value.trim() !== '' ? null : 'Must be nonblank text');
const bool = value => (typeof value === 'boolean' ? null : 'Must be true or false');

const FACTS = {
  sessionId: value => textError('sessionId', value),
  host: nonblank,
  incarnationId: orNull(incarnationError),
  paneId: orNull(paneError),
  dead: bool,
  foregroundCommand: orNull(nonblank),
  agentCli: orNull(agentCliError),
};
const IDENTITY = { incarnationId: incarnationError, paneId: orNull(paneError) };

function requireFields(entity, value, checks) {
  const fields = Object.keys(checks);
  if (value === null || typeof value !== 'object' || Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) {
    throw new Error(`${entity}: must have exactly the fields ${fields.join(', ')}`);
  }
  for (const field of fields) requireValid(entity, field, checks[field](value[field]));
}

function readFacts(facts, sessionId) {
  if (facts === null) return null;
  const entity = 'terminal reading';
  requireFields(entity, facts, FACTS);
  requireValid(entity, 'sessionId', facts.sessionId === sessionId ? null : 'Must be the session that was asked for');
  if (facts.host !== LOCAL_HOST) {
    for (const field of ['incarnationId', 'paneId', 'foregroundCommand', 'agentCli']) requireValid(entity, field, facts[field] === null ? null : 'Must be null for a remote terminal');
  }
  return { ...facts };
}

function readIdentities(identities, sessionIds) {
  const entity = 'terminal identity';
  if (!(identities instanceof Map) || identities.size !== sessionIds.length || !sessionIds.every(id => identities.has(id))) {
    throw new Error(`${entity}: must answer for exactly the sessions that were asked for`);
  }
  for (const identity of identities.values()) if (identity !== null) requireFields(entity, identity, IDENTITY);
  return new Map(identities);
}

/** The opaque digest that ties a Start to the terminal it was shown for. */
export function driverTarget({ sessionId, incarnationId, paneId }) {
  for (const [field, error] of [['sessionId', FACTS.sessionId(sessionId)], ['incarnationId', incarnationError(incarnationId)], ['paneId', paneError(paneId)]]) {
    requireValid('terminal target', field, error);
  }
  return createHash('sha256').update(JSON.stringify([sessionId, incarnationId, paneId]), 'utf8').digest('hex');
}

/** What `question` answers, or a TerminalUnavailableError when it fails in transport or takes too long. */
export async function withinDeadline(question, deadlineMs) {
  let timer;
  const deadline = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new TerminalUnavailableError()), deadlineMs); });
  try {
    return await Promise.race([question(), deadline]);
  } catch (error) {
    if (isTransportFailure(error)) throw new TerminalUnavailableError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `port.inspect(sessionId)` answers the reading of one terminal, or null when it is confirmed absent.
 * `port.identify(sessionIds)` answers a Map of session ID to `{ incarnationId, paneId }`, or null for
 * a terminal that is absent or remote, from one look at the runtime.
 */
export function createTerminalTargets(port, { deadlineMs = DRIVER_TIMING.runtimeMs } = {}) {
  for (const name of ['inspect', 'identify']) {
    if (typeof port?.[name] !== 'function') throw new Error(`terminal driver targets: ${name} must be a function`);
  }

  const ask = question => withinDeadline(question, deadlineMs);

  return {
    inspect: async sessionId => readFacts(await ask(() => port.inspect(sessionId)), sessionId),
    identify: async sessionIds => (sessionIds.length === 0 ? new Map() : readIdentities(await ask(() => port.identify(sessionIds)), sessionIds)),
  };
}
