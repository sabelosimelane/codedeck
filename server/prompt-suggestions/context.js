// From a terminal to the evidence an advisor may be given about its last completed turn, or why there
// is none. Nothing here asks an advisor or writes to a terminal.
import { isDeepStrictEqual } from 'node:util';
import { buildContextPacket } from './packet.js';
import { identityFor } from './session-registry.js';
import { correlateTurns } from './turns.js';

const DEFECTS = [TypeError, ReferenceError, RangeError];
// The record could not be looked at, which says nothing about what it holds.
const UNREADABLE = /^(?:E[A-Z]+|SQLITE_(?:BUSY|LOCKED|CANTOPEN|PERM|AUTH|IOERR)\w*)$/;

const withheld = reason => ({ state: 'withheld', reason });

function requirePort(name, valid) {
  if (!valid) throw new Error(`suggestion context: ${name} is required`);
}

function readerOf(readers, provider) {
  if (readers === null) return null;
  const reader = readers?.[provider];
  if (typeof reader?.conversation !== 'function') throw new Error(`suggestion context: readers have none for ${provider}`);
  return reader;
}

function requireSameConversation(found, binding) {
  for (const field of ['conversationId', 'cwd']) {
    if (found?.[field] !== binding[field]) throw new TypeError(`${binding.provider} conversation: ${field} is not the one asked for`);
  }
}

function requireInstructions(answer) {
  const fields = answer !== null && typeof answer === 'object' ? Object.keys(answer) : [];
  const valid = fields.length === 1 && (Array.isArray(answer.instructions) || answer.reason === 'instructions_unavailable');
  if (!valid) throw new Error('suggestion context: instructions must be a list or the reason there are none');
  return answer;
}

function requireSynchronous(value, port) {
  if (typeof value?.then === 'function') {
    void Promise.resolve(value).catch(() => {
      // Safe to ignore: the TypeError below already reports the broken contract, whatever the promise does.
    });
    throw new TypeError(`suggestion context: ${port} must be synchronous`);
  }
  return value;
}

function instructionScope({ hostId, provider, cwd, worktreeRoot }) {
  return { hostId, provider, cwd, worktreeRoot };
}

/**
 * - `sessions.current(sessionId, hostId)`: the binding of a live terminal, or null (session-registry.js).
 * - `readersFor(hostId)`: that host's readers (readers/index.js), or null when it has none. Never
 *   another host's: the same path there is another conversation.
 * - `instructionsFor({ hostId, provider, cwd, worktreeRoot })`: `resolveInstructions` on that host.
 * - `instructionsNow({ hostId, provider, cwd, worktreeRoot })`: the same lookup, synchronously.
 * - `report({ hostId, sessionId, provider, error })`: a record that is malformed or could not be read.
 *   The message names the place and the field, never what it holds.
 */
export function createSuggestionContext({ sessions, readersFor, instructionsFor, instructionsNow, report } = {}) {
  requirePort('sessions', typeof sessions?.current === 'function');
  requirePort('readersFor', typeof readersFor === 'function');
  requirePort('instructionsFor', typeof instructionsFor === 'function');
  requirePort('instructionsNow', typeof instructionsNow === 'function');
  requirePort('report', typeof report === 'function');

  /** `{ conversation }`, null when nothing was recorded, or `{ outcome }` when the record is of no use. */
  function readConversation(binding, synchronous) {
    const { hostId, sessionId, provider, conversationId, cwd } = binding;
    function interpret(found) {
      if (found === null) return { conversation: null };
      requireSameConversation(found, binding);
      return { conversation: correlateTurns(found) };
    }
    function failed(error) {
      if (DEFECTS.some(kind => error instanceof kind)) throw error;
      report({ hostId, sessionId, provider, error });
      return { outcome: UNREADABLE.test(error.code) ? withheld('incomplete_history') : { state: 'failed', reason: 'invalid_data' } };
    }
    function resolve(value, port, consume) {
      if (synchronous) return consume(requireSynchronous(value, port));
      if (typeof value?.then !== 'function') return consume(value);
      return Promise.resolve(value).then(consume);
    }
    return resolve(readersFor(hostId), 'readersFor', readers => {
      const reader = readerOf(readers, provider);
      if (reader === null) return { conversation: null };
      try {
        const result = resolve(reader.conversation({ conversationId, cwd }), 'conversation', interpret);
        return result instanceof Promise ? result.catch(failed) : result;
      } catch (error) {
        return failed(error);
      }
    });
  }

  function candidateFor(binding, conversation, instructions) {
    const result = buildContextPacket({ conversation, instructions });
    if (result.state !== 'ready') return result;
    return { state: 'ready', identity: identityFor(binding, result.turnId), ordinal: result.ordinal, packet: result.packet };
  }

  async function evaluate(binding) {
    const { conversation, outcome } = await readConversation(binding, false);
    if (outcome) return outcome;
    // Without instructions first: a conversation that gives no packet needs no look at the project.
    const alone = buildContextPacket({ conversation, instructions: [] });
    if (alone.state !== 'ready') return alone;
    const { instructions, reason } = requireInstructions(await instructionsFor(instructionScope(binding)));
    if (reason) return withheld(reason);
    return candidateFor(binding, conversation, instructions);
  }

  return {
    /** Confirms the recorded conversation and applicable instructions at send time. */
    confirms(binding, candidate) {
      const { conversation, outcome } = readConversation(binding, true);
      if (outcome) return false;
      const answer = requireSynchronous(instructionsNow(instructionScope(binding)), 'instructionsNow');
      const { instructions, reason } = requireInstructions(answer);
      return !reason && isDeepStrictEqual(candidateFor(binding, conversation, instructions), candidate);
    },

    /**
     * `{ state: 'ready', identity, ordinal, packet }`, `{ state: 'waiting' }` when the last turn is not
     * a completed one, `{ state: 'withheld', reason }` when evidence is missing, or
     * `{ state: 'failed', reason: 'invalid_data' }` for a malformed record. A terminal that could not
     * be looked at throws: it is not known to be gone.
     */
    async read(sessionId, hostId) {
      const binding = await sessions.current(sessionId, hostId);
      if (binding === null) return withheld('unbound_session');
      const result = await evaluate(binding);
      // The terminal may have been replaced, reset or bound again while its files were read.
      return await sessions.current(sessionId, hostId) === binding ? result : withheld('unbound_session');
    },
  };
}
