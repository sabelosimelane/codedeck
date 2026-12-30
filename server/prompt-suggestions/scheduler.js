import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SUGGESTION_PROVIDERS } from '../../shared/prompt-suggestions.mjs';
import { preservesSuggestion, requireInsertMessage, requireStateMessage } from '../../shared/suggestion-protocol.mjs';
import { LOCAL_HOST } from '../project-config.js';
import { TerminalUnavailableError } from '../terminal-driver/targets.js';
import { sameConfiguration } from './configuration.js';
import { decideEligibility } from './eligibility.js';
import { SuggestionRecordError } from './settings-store.js';

const TICK_MS = 1000;
const RETRY_EVIDENCE_MS = 10000;

// A shell can keep the terminal running between turns. Only new agent work invalidates advice.
function isRunningTurn({ executionStatus, executionReason }) {
  return executionStatus === 'running' && executionReason !== 'agent_background_shells';
}

function samePane(binding, sessionId, hostId, observation, provider) {
  return binding.sessionId === sessionId && binding.hostId === hostId
    && binding.paneId === observation.paneId && binding.incarnationId === observation.incarnationId
    && binding.provider === provider;
}

function errorState(error) {
  if (error instanceof SuggestionRecordError || error?.name === 'SuggestionConversationError') {
    return { state: 'failed', reason: 'invalid_data' };
  }
  return { state: 'failed', reason: 'execution_failed' };
}

export function createSuggestionScheduler({
  configuration, panes, binder, sessions, context, claims, advisor, isAutomated, hostOf,
  clock, wallClock = Date.now, newId = randomUUID, logger,
}) {
  const lastRunning = new Map();
  const lastConversation = new Map();
  const requests = new Set();
  let active = null;
  let paused = null;
  let timer;
  let evaluation = null;
  let requested = false;
  let closed = false;

  function send(activation, outcome) {
    const message = requireStateMessage({ type: 'suggestion_state', ...outcome });
    const previous = activation.message;
    if (previous?.state === message.state && previous.reason === message.reason
      && previous.id === message.id && previous.text === message.text) return;
    if (sendToConnection(activation.connection, message)) activation.message = message;
    // #region agent log
    fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'pre-fix',hypothesisId:'H2',location:'scheduler.js:send',message:'suggestion state sent',data:{sessionId:activation.connection.sessionId,state:message.state,reason:message.reason??null,hasId:Boolean(message.id),workPresent:activation.work!==null,previous:previous?.state??null},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
    // #endregion
  }

  function sendToConnection(connection, message) {
    try {
      connection.send(message);
      return true;
    } catch (error) {
      logError(error);
      return false;
    }
  }

  /**
   * What became of one request, once: `shown`, `declined`, `failed` (with its reason), `inactive`,
   * `cancelled` (stopped before the answer) or `discarded` (answered, and not shown), the last two
   * with what stopped it. A hidden bar looks the same for all of them. Fixed words only, never text.
   */
  function record(work, fields) {
    if (work.recorded) return;
    work.recorded = true;
    const { sessionId, provider } = work.binding;
    logger.info('suggestion.outcome', { sessionId, provider, ...fields });
  }

  function stopWork(activation, cause) {
    if (activation.work === null) return;
    const work = activation.work;
    activation.work = null;
    record(work, { outcome: work.outcome === null ? 'cancelled' : 'discarded', cause });
    work.controller.abort();
  }

  function deactivate(cause = 'left') {
    const previous = active ?? paused;
    if (previous === null) return;
    active = null;
    paused = null;
    stopWork(previous, cause);
    send(previous, { state: 'inactive' });
    clock.clearTimeout(timer);
  }

  function blur(connection, inputGeneration) {
    if (active?.connection !== connection) return;
    const settled = ['visible', 'declined', 'withheld', 'failed'].includes(active.message?.state);
    if (!settled || active.inputGeneration !== inputGeneration || !connection.controls()
      || (active.work !== null && active.work.acceptedId !== null)) {
      deactivate();
      return;
    }
    // Only active is polled. A new activation object fences off a read still in
    // flight on blur, even on immediate refocus. Recheck a retained offer's
    // conversation on return, including when its terminal looks unchanged.
    paused = { ...active, dirty: active.dirty || active.work !== null };
    active = null;
    clock.clearTimeout(timer);
  }

  function invalidate(activation, cause = 'changed') {
    stopWork(activation, cause);
    send(activation, { state: 'finished' });
  }

  function logError(error) {
    logger.warn('suggestion.scheduler', { name: error?.name ?? 'Error' });
  }

  function current(activation, generation, config, hostId, automated) {
    return active === activation && activation.connection.controls()
      && activation.generation === generation
      && hostOf(activation.connection.sessionId) === hostId
      && isAutomated(activation.connection.sessionId) === automated
      && sameConfiguration(config, configuration.current());
  }

  function hasCompletionEvidence(binding, agentStartedAt, turnId) {
    const previous = lastConversation.get(binding.sessionId);
    const sameInstance = previous?.binding.incarnationId === binding.incarnationId
      && previous.binding.paneId === binding.paneId && previous.binding.hostId === binding.hostId;
    const sameConversation = sameInstance && previous.binding.provider === binding.provider
      && previous.binding.conversationId === binding.conversationId;
    let after = binding.origin === 'resume' ? agentStartedAt : null;
    if (sameConversation) after = previous.after;
    else if (sameInstance) after = previous.evaluatedAt;
    lastConversation.set(binding.sessionId, { binding, after, turnId, evaluatedAt: wallClock() });
    if (after === null || lastRunning.get(binding.sessionId)?.at > after) return true;
    // A resumed pane may finish a later turn between polls. The reopened turn
    // itself is not new work; a different completed turnId is.
    return sameConversation && previous.turnId !== undefined && turnId !== previous.turnId;
  }

  function startRequest(activation, binding, config, candidate) {
    const work = {
      binding, config, candidate, running: lastRunning.get(binding.sessionId),
      controller: new AbortController(), outcome: null, delivered: false, recorded: false, acceptedId: null,
    };
    activation.work = work;
    send(activation, { state: 'pending' });

    function settle(outcome) {
      if (active !== activation || activation.work !== work) return;
      work.outcome = outcome;
      schedule();
    }
    let result;
    try {
      result = advisor.suggest(candidate.packet, { signal: work.controller.signal });
    } catch (error) {
      result = Promise.reject(error);
    }
    const request = Promise.resolve(result).then(
      result => settle({ result }),
      error => settle({ error }),
    );
    requests.add(request);
    void request.then(() => requests.delete(request));
  }

  function unreadable(activation, error) {
    if (!activation.unreadable) logError(error);
    activation.unreadable = true;
    activation.dirty = true;
    if (activation.work !== null) invalidate(activation);
    else send(activation, { state: 'waiting' });
  }

  function deliver(activation, work, config) {
    if (work.outcome === null || work.delivered) return;
    work.delivered = true;
    const { result } = work.outcome;
    if (Object.hasOwn(work.outcome, 'error')) throw work.outcome.error;
    if (result.status === 'suggestion' || result.status === 'none') {
      if (!sameConfiguration(config, result.revisions)) {
        invalidate(activation);
      } else if (result.status === 'suggestion') {
        record(work, { outcome: 'shown' });
        send(activation, { state: 'visible', id: newId(), text: result.text });
      } else {
        record(work, { outcome: 'declined' });
        activation.work = null;
        send(activation, { state: 'declined' });
        activation.notice = activation.message;
      }
      return;
    }
    const outcome = {
      inactive: { state: 'inactive' },
      cancelled: { state: 'finished' },
      failed: { state: 'failed', reason: result.reason },
    }[result.status];
    if (outcome === undefined) throw new TypeError('Suggestion advisor status is invalid');
    if (outcome.state === 'failed') record(work, { outcome: 'failed', reason: result.reason });
    else record(work, { outcome: result.status, ...(result.status === 'cancelled' && { cause: 'advisor' }) });
    send(activation, outcome);
    if (outcome.state === 'failed') activation.notice = activation.message;
    activation.work = null;
  }

  async function evaluate(activation) {
    const { connection, generation } = activation;
    const { sessionId, incarnationId } = connection;
    if (!connection.controls()) {
      deactivate();
      return;
    }
    const config = configuration.current();
    const automated = isAutomated(sessionId);
    const hostId = hostOf(sessionId);
    const remote = hostId !== LOCAL_HOST;
    const work = activation.work;
    // An evaluation already in flight when the action arrives cannot authorize it.
    const acceptedId = work?.acceptedId ?? null;
    const running = lastRunning.get(sessionId);
    const stillCurrent = () => {
      if (activation.work !== work) return false;
      if (current(activation, generation, config, hostId, automated)) return true;
      if (active === activation) {
        activation.dirty = true;
        if (!connection.controls()) deactivate();
        else if (activation.work !== null) invalidate(activation);
      }
      return false;
    };
    if (work !== null && (automated || remote || work.running !== running || !sameConfiguration(work.config, config))) {
      invalidate(activation);
      activation.dirty = true;
      return;
    }

    let observation = null;
    // Looking at a pane runs tmux, which nobody asked for while every switch is off.
    const wanted = config !== null && SUGGESTION_PROVIDERS.some(provider => config.enabled[provider]);
    if (wanted && !automated && !remote) {
      try {
        observation = await panes.observe(sessionId);
      } catch (error) {
        if (!stillCurrent()) return;
        unreadable(activation, error);
        return;
      }
      if (!stillCurrent()) return;
      activation.unreadable = false;
    }
    if (observation !== null && isRunningTurn(observation)) lastRunning.set(sessionId, { at: wallClock() });
    function eligibilityOf(seen) {
      const paneMatches = seen !== null && seen.sessionId === sessionId && seen.incarnationId === incarnationId;
      return decideEligibility({
        controls: true, remote, automated, configuration: config, observation: paneMatches ? seen : null,
      });
    }
    const eligibility = eligibilityOf(observation);
    if (eligibility.state !== 'eligible') {
      // #region agent log
      fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'pre-fix',hypothesisId:'H1',location:'scheduler.js:evaluate',message:'pane not eligible',data:{sessionId,eligibility:eligibility.state,reason:eligibility.reason??null,inputKind:observation?.input?.kind??null,executionStatus:observation?.executionStatus??null,workPresent:work!==null,messageState:activation.message?.state??null},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
      // #endregion
      activation.dirty = true;
      if (work !== null) invalidate(activation);
      else send(activation, eligibility);
      return;
    }

    const { provider } = eligibility;
    const screen = observation.text;
    const changed = activation.dirty || screen !== activation.screen
      || provider !== activation.provider || observation.paneId !== activation.paneId
      || !sameConfiguration(activation.config, config);
    const retry = ['waiting', 'withheld'].includes(activation.message?.state)
      && clock.now() - activation.lastRead >= RETRY_EVIDENCE_MS;
    if (work === null && !changed && !retry) return;
    activation.dirty = false;
    activation.screen = screen;
    activation.paneId = observation.paneId;
    activation.provider = provider;
    activation.config = config;

    const found = await binder.bind({ sessionId, hostId, provider, paneId: observation.paneId, incarnationId, screen });
    if (!stillCurrent()) return;
    // #region agent log
    fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'A',location:'scheduler.js:bind',message:'suggestion bind status',data:{sessionId,provider,status:found.status},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
    // #endregion
    if (found.status === 'pending') {
      // No completed reply yet: there is no turn to advise on, and the prompt stays clear.
      if (work !== null) invalidate(activation);
      else send(activation, { state: 'waiting' });
      activation.lastRead = clock.now();
      return;
    }
    let binding;
    let agentStartedAt;
    if (found.status === 'unchanged') {
      // The asked reply is still the last one in the log. The screen may no longer show it
      // after a scroll or the owner's own commands. There is no new turn to advise on.
      // A request already in flight, or a suggestion already on the bar, stays.
      // #region agent log
      fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'pre-fix',hypothesisId:'H2',location:'scheduler.js:unchanged',message:'bind unchanged after asked reply',data:{sessionId,workPresent:work!==null,messageState:activation.message?.state??null,inputKind:observation?.input?.kind??null},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
      // #endregion
      if (work === null) {
        if (activation.notice === undefined || activation.message !== activation.notice) send(activation, { state: 'finished' });
        return;
      }
      binding = await sessions.current(sessionId, hostId);
      if (!stillCurrent()) return;
      if (binding === null || binding !== work.binding
        || !samePane(binding, sessionId, hostId, observation, provider)) {
        invalidate(activation);
        return;
      }
      agentStartedAt = 0;
      // #region agent log
      fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H2',location:'scheduler.js:unchanged',message:'kept request after unchanged bind',data:{sessionId,messageState:activation.message?.state??null,delivered:work.delivered,accepted:work.acceptedId!==null,outcomeReady:work.outcome!==null},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
      // #endregion
    } else if (found.status !== 'bound' || !samePane(found.binding, sessionId, hostId, observation, provider)) {
      if (work !== null) invalidate(activation);
      else send(activation, { state: 'withheld', reason: 'unbound_session' });
      activation.lastRead = clock.now();
      return;
    } else {
      ({ binding, agentStartedAt } = found);
    }
    function paneReady(seen, liveBinding) {
      const seenEligibility = eligibilityOf(seen);
      if (seenEligibility.state !== 'eligible') return { ready: false, eligibility: seenEligibility };
      if (liveBinding !== binding || !samePane(binding, sessionId, hostId, seen, seenEligibility.provider)) {
        return { ready: false, unbound: true };
      }
      return { ready: true };
    }
    function invalidateEvidence() {
      activation.invalidatedIdentity = work.candidate.identity;
      invalidate(activation);
      activation.dirty = true;
      schedule();
    }

    // Check both sides of the pane capture: either the draft or its backing evidence can change.
    async function evidenceMatches() {
      let latest;
      try {
        latest = await context.read(sessionId, hostId);
      } catch (error) {
        if (stillCurrent()) throw error;
        return false;
      }
      if (!stillCurrent()) return false;
      if (!isDeepStrictEqual(latest, work.candidate)) {
        invalidateEvidence();
        return false;
      }
      return true;
    }

    let candidate;
    if (work !== null) {
      if (binding !== work.binding) {
        invalidate(activation);
        activation.dirty = true;
        return;
      }
      if (work.outcome === null || (work.delivered && acceptedId === null)) {
        // A turn from another tmux client can finish between polls. Recheck only on a
        // changed screen so a redraw keeps the offer and idle ticks read no transcripts.
        if (changed) await evidenceMatches();
        return;
      }
      if (!await evidenceMatches() || !stillCurrent()) return;
    } else {
      activation.lastRead = clock.now();
      candidate = await context.read(sessionId, hostId);
      if (!stillCurrent()) return;
      if (candidate.state !== 'ready') {
        const outcome = { state: candidate.state };
        if (Object.hasOwn(candidate, 'reason')) outcome.reason = candidate.reason;
        send(activation, outcome);
        return;
      }
      if (!hasCompletionEvidence(binding, agentStartedAt, candidate.identity.turnId)) {
        send(activation, { state: 'finished' });
        return;
      }
    }
    // Capture after the binding lookup so a draft typed in another tmux client during
    // that lookup also prevents the first claim.
    let live = await sessions.current(sessionId, hostId);
    if (!stillCurrent()) return;
    let fresh;
    try {
      fresh = await panes.observe(sessionId);
    } catch (error) {
      if (stillCurrent()) unreadable(activation, error);
      return;
    }
    if (!stillCurrent()) return;
    const confirmed = paneReady(fresh, live);
    if (!confirmed.ready) {
      activation.dirty = true;
      if (work !== null) invalidate(activation);
      else if (confirmed.unbound) send(activation, { state: 'withheld', reason: 'unbound_session' });
      else send(activation, confirmed.eligibility);
      return;
    }
    if (work !== null) {
      if (!await evidenceMatches() || !stillCurrent()) return;
      // That read takes time, and a draft typed in another tmux client sends no input event here. So the
      // pane is captured again after that read. Recheck the conversation synchronously after the capture,
      // before sending.
      live = await sessions.current(sessionId, hostId);
      if (!stillCurrent()) return;
      let last;
      try {
        last = await panes.observe(sessionId);
      } catch (error) {
        if (stillCurrent()) unreadable(activation, error);
        return;
      }
      if (!stillCurrent()) return;
      // A redraw of an empty prompt is not a new draft. Another tmux client can
      // still type without sending input here, so eligibility is checked again.
      if (!paneReady(last, live).ready) {
        activation.dirty = true;
        invalidate(activation);
        return;
      }
    }
    if (lastRunning.get(sessionId) !== running) {
      activation.dirty = true;
      if (work !== null) invalidate(activation);
      else send(activation, { state: 'waiting' });
      return;
    }
    if (work === null && isDeepStrictEqual(candidate.identity, activation.invalidatedIdentity)) {
      send(activation, { state: 'finished' });
      return;
    }
    // Evidence can change during the captures and binding lookups. Confirm it at the
    // last synchronous boundary before consuming a turn or sending advice.
    const expected = work === null ? candidate : work.candidate;
    if (!context.confirms(binding, expected) || (found.confirm && !found.confirm(expected))) {
      if (work !== null) invalidateEvidence();
      else {
        activation.dirty = true;
        send(activation, { state: 'waiting' });
      }
      return;
    }
    if (work !== null) {
      if (acceptedId === null) {
        deliver(activation, work, config);
      } else {
        sendToConnection(connection, requireInsertMessage({
          type: 'suggestion_insert', id: acceptedId, inputGeneration: activation.inputGeneration,
        }));
        invalidate(activation);
      }
      return;
    }
    const { identity, ordinal } = candidate;
    const claim = claims.claim({ identity, ordinal }, { binding: live });
    if (claim === 'claimed') startRequest(activation, live, config, candidate);
    else if (claim === 'duplicate' || claim === 'stale') {
      // A redraw still re-evaluates this turn. What the request ended with, a failure
      // or no suggestion, has to outlive that, until the next turn or a draft.
      if (activation.notice === undefined || activation.message !== activation.notice) send(activation, { state: 'finished' });
    } else throw new TypeError('Suggestion claim status is invalid');
  }

  function schedule() {
    if (closed || active === null) return;
    requested = true;
    clock.clearTimeout(timer);
    if (evaluation !== null) return;
    evaluation = Promise.resolve().then(async () => {
      while (requested && active !== null && !closed) {
        requested = false;
        const activation = active;
        try {
          await evaluate(activation);
        } catch (error) {
          if (active !== activation) continue;
          if (error instanceof TerminalUnavailableError) {
            unreadable(activation, error);
            continue;
          }
          const requestFailed = activation.work !== null;
          const outcome = errorState(error);
          if (requestFailed) record(activation.work, { outcome: 'failed', reason: outcome.reason });
          stopWork(activation);
          logError(error);
          send(activation, outcome);
          if (requestFailed) activation.notice = activation.message;
        }
      }
    }).finally(() => {
      evaluation = null;
      if (active !== null && !closed) timer = clock.setTimeout(schedule, TICK_MS);
    });
  }

  return {
    focus(connection, { active: focused, inputGeneration }) {
      if (closed) return;
      // #region agent log
      fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'pre-fix',hypothesisId:'H3',location:'scheduler.js:focus',message:'suggestion focus change',data:{sessionId:connection.sessionId,focused,inputGeneration,activeMessage:(active??paused)?.message?.state??null,paused:paused?.connection===connection,workPresent:((active??paused)?.work??null)!==null},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
      // #endregion
      if (!focused) {
        blur(connection, inputGeneration);
        return;
      }
      if (!connection.controls()) {
        if ((active ?? paused)?.connection === connection) deactivate();
        else connection.send(requireStateMessage({ type: 'suggestion_state', state: 'inactive' }));
        return;
      }
      if (paused?.connection === connection && paused.inputGeneration === inputGeneration) {
        active = paused;
        paused = null;
      } else if (active?.connection !== connection) {
        deactivate();
        active = { connection, inputGeneration, generation: 0, dirty: true, work: null, lastRead: 0 };
      } else if (inputGeneration > active.inputGeneration) {
        active.inputGeneration = inputGeneration;
        active.generation += 1;
        active.dirty = true;
        if (active.work !== null) invalidate(active, 'input');
      }
      schedule();
    },
    action(connection, { id, action }) {
      if (closed) return;
      if (paused?.connection === connection) {
        if (paused.message.id === id) deactivate();
        return;
      }
      if (active?.connection !== connection) {
        sendToConnection(connection, requireStateMessage({ type: 'suggestion_state', state: 'finished' }));
        return;
      }
      if (!connection.controls()) {
        deactivate();
        return;
      }
      const { work, message } = active;
      if (work === null || message?.state !== 'visible' || message.id !== id) return;
      if (action === 'dismiss') {
        invalidate(active);
      } else if (work.acceptedId === null) {
        work.acceptedId = id;
        schedule();
      }
    },
    released(connection) {
      if ((active ?? paused)?.connection === connection) deactivate();
    },
    input(sessionId, data) {
      if (preservesSuggestion(data)) return;
      if (paused?.connection.sessionId === sessionId) deactivate();
      if (active?.connection.sessionId !== sessionId) return;
      active.generation += 1;
      active.dirty = true;
      // #region agent log
      fetch('http://127.0.0.1:7691/ingest/63a32229-7258-4deb-a19f-0fe52458b3c3',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'5f6e5d'},body:JSON.stringify({sessionId:'5f6e5d',runId:'post-fix',hypothesisId:'H5',location:'scheduler.js:input',message:'suggestion input event',data:{sessionId,dataLength:typeof data==='string'?data.length:0,preserved:preservesSuggestion(data),messageState:active.message?.state??null,workPresent:active.work!==null},timestamp:Date.now()})}).catch(()=>{ /* debug ingest is optional during this session */ });
      // #endregion
      if (active.work !== null) invalidate(active, 'input');
    },
    activity(sessionId, execution) {
      if (!closed && isRunningTurn(execution)) {
        lastRunning.set(sessionId, { at: wallClock() });
        if (paused?.connection.sessionId === sessionId) deactivate();
        if (active?.connection.sessionId === sessionId) active.dirty = true;
      }
    },
    ended(sessionId) {
      if ((active ?? paused)?.connection.sessionId === sessionId) deactivate();
      lastRunning.delete(sessionId);
      lastConversation.delete(sessionId);
    },
    async close() {
      closed = true;
      deactivate('shutdown');
      await evaluation;
      await Promise.all(requests);
      lastRunning.clear();
      lastConversation.clear();
    },
  };
}
