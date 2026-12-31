// The owner's chat with a task driver about the whole run. It asks the driver's own saved agent.
// It has no way to type, to decide or to change a driver.
import CircuitBreaker from 'opossum';
import { DRIVER_PAUSES } from '../../shared/driver-attention.mjs';
import { DRIVER_BREAKER, DRIVER_LIMITS, normalizeText } from '../../shared/terminal-driver.mjs';
import { agentStillFits } from '../terminal-driver/model.js';
import { DriverRedactionError, redactDriverText } from '../terminal-driver/redaction.js';
import { buildTaskChatPacket } from './chat-packet.js';

const FAILURES = {
  no_answer: name => `Agent ${name} did not answer. Ask again.`,
  terminal_unreadable: () => 'A worker terminal could not be read. Ask again.',
  terminal_gone: () => 'A worker terminal closed before the driver could look at it.',
  interrupted: () => 'CodeDeck restarted before the answer came. Ask again.',
};
export const taskChatFailure = (failure, agentName) => (failure === null ? null : FAILURES[failure](agentName));

export class TaskDriverChatError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'TaskDriverChatError';
    this.status = status;
  }
}

function readAnswer(raw) {
  const canonical = text => {
    const { value, error } = normalizeText('chatAnswer', text);
    if (error !== null) throw new Error('task driver chat: the answer cannot be shown');
    return value;
  };
  return canonical(redactDriverText(canonical(raw)));
}

export function createTaskDriverChat({ store, chats, panes, client, agentStore, logger }) {
  for (const [name, value] of Object.entries({ store, chats, panes, client, agentStore, logger })) {
    if (value === undefined) throw new Error(`task driver chat: ${name} is required`);
  }
  const cancellation = new AbortController();
  const breaker = new CircuitBreaker(
    async (settings, prompt) => readAnswer(await client.decide(settings, prompt, { signal: cancellation.signal })),
    { ...DRIVER_BREAKER, capacity: Number.MAX_SAFE_INTEGER },
  );

  async function screensOf(driver) {
    const screens = {};
    for (const worker of driver.workers) {
      if (worker.sessionId === null || worker.status === 'closed' || worker.status === 'idle') continue;
      let observation;
      try {
        observation = await panes.observe(worker.sessionId);
      } catch (error) {
        logger.error('task_driver.chat_observe', { id: driver.id, fault: error.name, time: new Date().toISOString() });
        return { failure: 'terminal_unreadable' };
      }
      if (observation === null || observation.dead || observation.incarnationId !== worker.incarnationId) return { failure: 'terminal_gone' };
      screens[worker.role] = observation.text;
    }
    return { screens };
  }

  async function answerTo(driver, question) {
    const seen = await screensOf(driver);
    if (seen.failure) return seen;
    try {
      const packet = buildTaskChatPacket({
        driver,
        turns: store.turns(driver.id),
        workers: driver.workers.map(worker => ({ ...worker, terminalText: seen.screens[worker.role] ?? null })),
        earlier: chats.recent(driver.id, DRIVER_LIMITS.chatExchanges + 1).filter(({ status }) => status === 'answered').slice(-DRIVER_LIMITS.chatExchanges),
        question,
      });
      const answer = await breaker.fire({ agentId: driver.driverAgentId, effort: driver.driverEffort }, packet);
      return { answer };
    } catch (error) {
      logger.error('task_driver.chat_answer', { id: driver.id, fault: error.name, time: new Date().toISOString() });
      return { failure: error instanceof DriverRedactionError ? 'terminal_unreadable' : 'no_answer' };
    }
  }

  async function settle(driver, { seq, question }) {
    const { answer, failure = null } = await answerTo(driver, question);
    if (cancellation.signal.aborted) return;
    if (failure === null) chats.answer(driver.id, seq, answer);
    else chats.fail(driver.id, seq, failure);
  }

  return {
    ask(driver, question) {
      if (cancellation.signal.aborted) throw new TaskDriverChatError(503, 'The task driver is not running');
      const agent = agentStore.get(driver.driverAgentId);
      if (!agentStillFits(agent, { agentRevision: driver.driverAgentRevision, effort: driver.driverEffort })) {
        throw new TaskDriverChatError(409, DRIVER_PAUSES.unavailable(driver.driverAgentName));
      }
      if (breaker.opened) throw new TaskDriverChatError(503, 'The agent failed several times in a row. Try again in a few minutes');
      const exchange = chats.ask(driver.id, question);
      if (exchange === null) throw new TaskDriverChatError(409, 'The driver is still answering your last question');
      settle(driver, exchange).catch(error => {
        logger.error('task_driver.chat_fault', { id: driver.id, fault: error.name, time: new Date().toISOString() });
      });
      return exchange;
    },
    start: () => chats.interruptPending(),
    close() {
      if (cancellation.signal.aborted) return;
      cancellation.abort();
      breaker.shutdown();
    },
  };
}
