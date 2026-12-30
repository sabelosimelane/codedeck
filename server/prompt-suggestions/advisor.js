// Asks the configured advisor for one reply, behind a circuit breaker. Nothing here retries or
// picks another agent, and nothing from the context, the reply or an error's text is logged.
import CircuitBreaker from 'opossum';
import { backgroundKey, FAILURE_REASONS, requireAdvice } from '../../shared/prompt-suggestions.mjs';

/**
 * `rollingWindow` holds three calls that each run into the runner's 15 second limit. `timeout` is
 * above that limit, so that the runner is the one that ends its child.
 */
export const ADVISOR_BREAKER = Object.freeze({
  failureThreshold: 3, rollingWindow: 120_000, resetTimeout: 60_000, timeout: 20_000,
});

const MESSAGES = {
  agent_unavailable: 'The suggestion agent is unavailable.',
  invalid_data: 'The data for a suggestion is invalid.',
  timeout: 'The suggestion agent did not answer in time.',
  execution_failed: 'The suggestion agent failed.',
  invalid_reply: 'The suggestion agent did not return a valid suggestion.',
};
const REASONS = new Map([
  ['timeout', 'timeout'],
  ['output_limit', 'execution_failed'],
  ['exit', 'execution_failed'],
  ['spawn_failed', 'agent_unavailable'],
  ['isolation_unavailable', 'agent_unavailable'],
  ['stopped', 'agent_unavailable'],
  ['invalid_reply', 'invalid_reply'],
]);
// These say nothing about whether the agent works.
const NOT_COUNTED = ['cancelled', 'isolation_unavailable', 'stopped'];

function requireThat(passes, field, expected) {
  if (!passes) throw new TypeError(`suggestion advisor: ${field}: expected ${expected}`);
}

function requireBounds(overrides) {
  for (const key of Object.keys(overrides)) requireThat(Object.hasOwn(ADVISOR_BREAKER, key), 'breaker', 'only known settings');
  const bounds = { ...ADVISOR_BREAKER, ...overrides };
  for (const [key, value] of Object.entries(bounds)) {
    requireThat(Number.isSafeInteger(value) && value > 0, `breaker.${key}`, 'a positive integer');
  }
  return bounds;
}

function requireResolved(resolved) {
  const status = resolved?.status;
  requireThat(['inactive', 'failed', 'ready'].includes(status), 'status', 'inactive, failed or ready');
  if (status === 'failed') {
    requireThat(FAILURE_REASONS.includes(resolved.reason), 'reason', 'a failure reason');
    requireThat(typeof resolved.message === 'string' && resolved.message.trim() !== '', 'message', 'nonblank text');
  }
  if (status === 'ready') {
    const { agentId, agentRevision, backgroundRevision, settingsRevision, output } = resolved.invocation ?? {};
    const integer = (field, value, least) => requireThat(Number.isSafeInteger(value) && value >= least, field, `an integer from ${least}`);
    backgroundKey(agentId);
    integer('agentRevision', agentRevision, 1);
    integer('backgroundRevision', backgroundRevision, 0);
    integer('settingsRevision', settingsRevision, 0);
    requireThat(typeof output === 'string' && output !== '', 'output', 'an output format');
  }
  return resolved;
}

// An error we do not know could carry private text in any field, so only a plain name is kept.
const safeName = error => (error instanceof Error && /^[A-Z][A-Za-z]{0,63}$/.test(error.name) ? error.name : 'Error');

export function createSuggestionAdvisor({ resolver, runner, buildInput, readReply, logger, breaker = {} }) {
  requireThat(typeof resolver?.resolve === 'function', 'resolver', 'an object with resolve');
  requireThat(typeof runner?.run === 'function', 'runner', 'an object with run');
  requireThat(typeof buildInput === 'function', 'buildInput', 'a function');
  requireThat(typeof readReply === 'function', 'readReply', 'a function');
  requireThat(typeof logger?.info === 'function' && typeof logger.warn === 'function', 'logger', 'an object with info and warn');
  const bounds = requireBounds(breaker);
  const closing = new AbortController();
  let current = null;

  function createCircuit(key) {
    const circuit = new CircuitBreaker(
      async (invocation, input, signal) => requireAdvice(readReply(invocation.output, await runner.run(invocation, input, { signal }))),
      {
        timeout: bounds.timeout,
        resetTimeout: bounds.resetTimeout,
        // Its own rule is a rate over all calls, which cancelled ones would water down. `countFailure`
        // decides instead; a failed or cancelled trial still opens the circuit again.
        volumeThreshold: Number.MAX_SAFE_INTEGER,
      },
    );
    let failedAt = [];
    circuit.on('close', () => { failedAt = []; });
    for (const state of ['open', 'halfOpen', 'close']) {
      circuit.on(state, () => logger.info('suggestion.circuit', { state }));
    }
    return {
      key,
      fire: (...args) => circuit.fire(...args),
      shutdown: () => circuit.shutdown(),
      countFailure() {
        if (!circuit.closed) return;
        const now = Date.now();
        failedAt = [...failedAt.filter(time => now - time < bounds.rollingWindow), now];
        if (failedAt.length >= bounds.failureThreshold) circuit.open();
      },
    };
  }

  /** The circuit of this advisor as it is configured now; a changed advisor starts with a new one. */
  function circuitFor({ agentId, agentRevision, backgroundRevision }) {
    const key = JSON.stringify([agentId, agentRevision, backgroundRevision]);
    if (current?.key !== key) {
      current?.shutdown();
      current = createCircuit(key);
    }
    return current;
  }

  function failed(reason, code, agentId, message = MESSAGES[reason]) {
    logger.warn('suggestion.failed', { reason, code, agentId });
    return { status: 'failed', reason, message };
  }

  function describeFault(error, agentId) {
    if (closing.signal.aborted) return failed('agent_unavailable', 'closed', agentId);
    if (error?.code === 'EOPENBREAKER') return failed('agent_unavailable', 'circuit_open', agentId);
    if (error?.code === 'ETIMEDOUT') return failed('timeout', 'timeout', agentId);
    if (REASONS.has(error?.code)) return failed(REASONS.get(error.code), error.code, agentId);
    return failed('execution_failed', safeName(error), agentId);
  }

  return {
    /**
     * One suggestion for a context packet: `{status:'suggestion', text, revisions}`,
     * `{status:'none', revisions}`, `{status:'inactive'}`, `{status:'cancelled'}` or
     * `{status:'failed', reason, message}`. `revisions` says which configuration was asked.
     */
    async suggest(context, { signal } = {}) {
      if (closing.signal.aborted) return failed('agent_unavailable', 'closed', null);
      if (signal?.aborted) return { status: 'cancelled' };

      let resolved;
      try {
        resolved = requireResolved(resolver.resolve());
      } catch (error) {
        if (error?.name === 'SuggestionRecordError') return failed('invalid_data', 'damaged_record', null);
        return describeFault(error, null);
      }
      if (resolved.status === 'inactive') return { status: 'inactive' };
      if (resolved.status === 'failed') return failed(resolved.reason, 'resolver', null, resolved.message);

      const { invocation } = resolved;
      const { agentId, agentRevision, backgroundRevision, settingsRevision } = invocation;
      let input;
      try {
        input = buildInput(context);
      } catch (error) {
        if (error instanceof TypeError) return failed('invalid_data', 'invalid_packet', agentId);
        return describeFault(error, agentId);
      }

      const circuit = circuitFor(invocation);
      const overdue = new AbortController();
      const stop = AbortSignal.any([closing.signal, overdue.signal, ...(signal ? [signal] : [])]);
      try {
        const advice = await circuit.fire(invocation, input, stop);
        if (signal?.aborted) return { status: 'cancelled' };
        const revisions = { agentId, agentRevision, backgroundRevision, settingsRevision };
        // #region agent log
        fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-approval-fix',hypothesisId:'B',location:'advisor.js:suggest',message:'advisor advice kind',data:{kind:advice.kind,hasText:typeof advice.text==='string'},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
        // #endregion
        return advice.kind === 'none' ? { status: 'none', revisions } : { status: 'suggestion', text: advice.text, revisions };
      } catch (error) {
        // The breaker gave up on a runner that did not keep its own limit.
        if (error?.code === 'ETIMEDOUT') overdue.abort();
        if (signal?.aborted) return { status: 'cancelled' };
        if (error?.code !== 'EOPENBREAKER' && !NOT_COUNTED.includes(error?.code)) circuit.countFailure();
        return describeFault(error, agentId);
      }
    },
    /** Stops for good: ends running requests and refuses new ones. */
    close() {
      if (closing.signal.aborted) return;
      closing.abort();
      current?.shutdown();
      current = null;
    },
  };
}
