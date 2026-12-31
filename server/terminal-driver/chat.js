// The owner's chat with a driver about its session. It asks the driver's own saved agent, from the
// record and one reading of the terminal. It has no way to type, to decide or to change a driver.
import CircuitBreaker from 'opossum';
import { DRIVER_PAUSES, readDriverQuestion } from '../../shared/driver-attention.mjs';
import { DRIVER_BREAKER, DRIVER_LIMITS, normalizeText } from '../../shared/terminal-driver.mjs';
import { buildChatPacket } from './chat-packet.js';
import { createDriverEvents } from './events.js';
import { agentStillFits } from './model.js';
import { redactDriverText } from './redaction.js';

const FAILURES = {
  no_answer: name => `Agent ${name} did not answer. Ask again.`,
  terminal_unreadable: () => 'The terminal could not be read. Ask again.',
  terminal_gone: () => 'The terminal closed before the driver could look at it.',
  interrupted: () => 'CodeDeck restarted before the answer came. Ask again.',
};
/** What the owner reads about a question that got no answer. */
export const chatFailure = (failure, agentName) => (failure === null ? null : FAILURES[failure](agentName));

/** The question was not taken. `status` is the HTTP status that says why. */
export class DriverChatError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'DriverChatError';
    this.status = status;
  }
}

/** The answer as it is stored. Errors name no part of it: it may hold private text. */
function readAnswer(raw) {
  const canonical = text => {
    const { value, error } = normalizeText('chatAnswer', text);
    if (error !== null) throw new Error('terminal driver chat: the answer cannot be shown');
    return value;
  };
  return canonical(redactDriverText(canonical(raw)));
}

const DEPENDENCIES = { store: ['history', 'replyFor'], chats: ['ask', 'answer', 'fail', 'recent', 'interruptPending'], panes: ['observe'], client: ['decide'], agentStore: ['get'], metrics: ['chatAnswer', 'chatCircuitTransition'] };

export function createDriverChat(dependencies) {
  for (const [name, methods] of Object.entries(DEPENDENCIES)) {
    for (const method of methods) if (typeof dependencies[name]?.[method] !== 'function') throw new Error(`terminal driver chat: ${name}.${method} must be a function`);
  }
  const { store, chats, panes, client, agentStore, metrics, logger } = dependencies;
  const events = createDriverEvents(logger);
  const cancellation = new AbortController();
  // Its own breaker: an agent that fails in the chat must not stop a driver, nor the other way round.
  // Every driver has at most one question open, so there is no capacity to run into.
  const breaker = new CircuitBreaker(
    async (settings, prompt) => readAnswer(await client.decide(settings, prompt, { signal: cancellation.signal })),
    { ...DRIVER_BREAKER, capacity: Number.MAX_SAFE_INTEGER },
  );
  for (const state of ['open', 'halfOpen', 'close']) {
    breaker.on(state, () => {
      metrics.chatCircuitTransition(state);
      logger.info('driver.chat_circuit', { state, time: new Date().toISOString() });
    });
  }

  function packetFor(id, question, observation) {
    const { driver, turns } = store.history(id);
    return buildChatPacket({
      driver, question, observation,
      turns: turns.map(({ seq, action, status, prompt, message, reason }) => ({
        seq, action, status, prompt, message, reason,
        ownerReply: message !== null && readDriverQuestion(message) ? store.replyFor(id, seq) : null,
      })),
      // One more than is shown: the question being answered is the last one.
      earlier: chats.recent(id, DRIVER_LIMITS.chatExchanges + 1).filter(({ status }) => status === 'answered').slice(-DRIVER_LIMITS.chatExchanges),
    });
  }

  /** `{ answer }` or `{ failure }`. Only the kind of an error is logged: its message can quote terminal text. */
  async function answerTo(driver, question) {
    const failed = (failure, operation, error) => {
      if (!cancellation.signal.aborted) events.fault(driver, operation, error);
      return { failure };
    };
    let observation;
    try {
      observation = await panes.observe(driver.sessionId);
    } catch (error) {
      return failed('terminal_unreadable', 'chat_observe', error);
    }
    if (observation === null || observation.incarnationId !== driver.incarnationId || observation.paneId !== driver.paneId) return { failure: 'terminal_gone' };
    try {
      const answer = await breaker.fire({ agentId: driver.agentId, effort: driver.effort }, packetFor(driver.id, question, observation));
      metrics.chatAnswer('success');
      return { answer };
    } catch (error) {
      metrics.chatAnswer(error.code === 'EOPENBREAKER' ? 'rejected' : 'failure');
      return failed('no_answer', 'chat_answer', error);
    }
  }

  async function settle(driver, { seq, question }, traceId) {
    const { answer, failure = null } = await answerTo(driver, question);
    // The next start closes it. This process may not have a database any more.
    if (cancellation.signal.aborted) return;
    const settled = failure === null ? chats.answer(driver.id, seq, answer) : chats.fail(driver.id, seq, failure);
    if (settled) events.chat(driver, { seq, status: failure === null ? 'answered' : 'failed', failure }, traceId);
  }

  return {
    /** Takes a question and returns it at once; its answer is stored when it comes. Throws a DriverChatError when it is not taken. */
    ask(driver, question, { traceId = null } = {}) {
      if (cancellation.signal.aborted) throw new DriverChatError(503, 'The terminal driver is not running');
      if (!agentStillFits(agentStore.get(driver.agentId), driver)) throw new DriverChatError(409, DRIVER_PAUSES.unavailable(driver.agentName));
      if (breaker.opened) {
        metrics.chatAnswer('rejected');
        throw new DriverChatError(503, 'The agent failed several times in a row. Try again in a few minutes');
      }
      const exchange = chats.ask(driver.id, question);
      if (exchange === null) throw new DriverChatError(409, 'The driver is still answering your last question');
      settle(driver, exchange, traceId).catch(error => events.fault(driver, 'chat', error));
      return exchange;
    },
    /** Closes the questions the last process left. */
    start: () => chats.interruptPending(),
    /** Stops for good: kills the running calls and stores nothing more. */
    close() {
      if (cancellation.signal.aborted) return;
      cancellation.abort();
      breaker.shutdown();
    },
  };
}
