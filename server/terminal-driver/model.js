// Asks the driver's saved agent for one decision, behind a circuit breaker of its own.
// Nothing here retries, picks another agent or touches a terminal.
import { DRIVER_PAUSES } from '../../shared/driver-attention.mjs';
import CircuitBreaker from 'opossum';
import { DRIVER_BREAKER, effortError, integerError, parseDriverPreset, requireValid, storedEffortError, textError, uuidError } from '../../shared/terminal-driver.mjs';
import { parseDecision } from './decision.js';
import { buildDecisionPacket } from './packet.js';

const MESSAGES = {
  agent_unavailable: DRIVER_PAUSES.unavailable,
  no_decision: DRIVER_PAUSES.invalid,
};

/** No decision was made. `message` is what the driver's closing record shows; `reason` is a safe word for logs. */
export class DriverDecisionError extends Error {
  constructor(code, agentName, reason) {
    super(MESSAGES[code](agentName));
    this.name = 'DriverDecisionError';
    this.code = code;
    this.reason = reason;
  }
}

function requireDriver({ agentId, agentName, agentRevision, effort }) {
  const check = (field, error) => requireValid('terminal driver decision', field, error);
  check('agentId', uuidError(agentId));
  check('agentName', textError('agentName', agentName));
  check('agentRevision', integerError(agentRevision, 1));
  check('effort', storedEffortError(effort));
}

/** Whether the saved agent is still the one, at the revision, that the owner chose for this driver. */
export function agentStillFits(agent, { agentRevision, effort }) {
  if (!agent || agent.revision !== agentRevision) return false;
  const preset = parseDriverPreset(agent.launchCommand);
  return preset !== null && effortError(preset.provider, effort) === null;
}

// Only words from our own errors; another error's text could quote private input.
function failureReason(error) {
  if (error.code === 'ETIMEDOUT') return 'timeout';
  if (error.code === 'decision_cli') return error.reason;
  return error.code === 'invalid_answer' ? 'invalid_answer' : 'failed';
}

export function createDriverModel({ client, agentStore, metrics, logger = console }) {
  if (typeof client?.decide !== 'function') throw new Error('terminal driver model: a decision client is required');
  if (typeof agentStore?.get !== 'function') throw new Error('terminal driver model: an agent store is required');
  if (typeof metrics?.decision !== 'function') throw new Error('terminal driver model: metrics are required');
  const cancellation = new AbortController();
  let running = 0;
  // The answer is parsed inside the breaker: an agent that keeps answering nonsense is failing too.
  const breaker = new CircuitBreaker(
    async (settings, prompt) => parseDecision(await client.decide(settings, prompt, { signal: cancellation.signal })),
    { ...DRIVER_BREAKER },
  );
  for (const state of ['open', 'halfOpen', 'close']) {
    breaker.on(state, () => {
      metrics.circuitTransition(state);
      logger.info('driver.circuit', { state, time: new Date().toISOString() });
    });
  }

  return {
    /**
     * One decision for a driver: `{ agentId, agentName, agentRevision, effort, packet }`, where
     * `packet` is the input of buildDecisionPacket. The caller queues: at most two run at once.
     */
    async decide(driver) {
      requireDriver(driver);
      const { agentId, agentName, effort } = driver;
      const fail = (outcome, code, reason) => {
        metrics.decision(outcome);
        return new DriverDecisionError(code, agentName, reason);
      };
      if (cancellation.signal.aborted) throw fail('rejected', 'agent_unavailable', 'closed');
      if (!agentStillFits(agentStore.get(agentId), driver)) throw fail('rejected', 'agent_unavailable', 'agent_changed');
      // The breaker would count a call past its capacity as a failure of the agent.
      if (running >= DRIVER_BREAKER.capacity) {
        metrics.decision('rejected');
        throw new Error('terminal driver model: two decisions are already running');
      }
      let prompt;
      try {
        prompt = buildDecisionPacket(driver.packet).text;
      } catch (error) {
        throw Object.assign(fail('failure', 'no_decision', 'invalid_packet'), { cause: error });
      }
      running += 1;
      try {
        const decision = await breaker.fire({ agentId, effort }, prompt);
        metrics.decision('success');
        return decision;
      } catch (error) {
        if (error.code === 'EOPENBREAKER') throw fail('rejected', 'agent_unavailable', 'circuit_open');
        throw fail('failure', 'no_decision', failureReason(error));
      } finally {
        running -= 1;
      }
    },
    /** Stops for good: kills running decision children and refuses new ones. */
    close() {
      if (cancellation.signal.aborted) return;
      cancellation.abort();
      breaker.shutdown();
    },
  };
}
