// Watches a task driver: opens workers, waits for a settled stop, asks for one action, carries it out.
import { DRIVER_LIMITS, DRIVER_TIMING, parseDriverPreset } from '../../shared/terminal-driver.mjs';
import { findAgentProfilesByCommand } from '../agent-profiles/index.js';
import { createDriverEvents } from '../terminal-driver/events.js';
import { workflowOwns } from '../terminal-driver/start-rules.js';
import { isReadyForInput, whoHasPane } from '../terminal-driver/stop-detector.js';
import { canTypePrompt, submitPrompt, TERMINAL_REPORTS } from '../terminal-driver/submission.js';
import { askAboutInput, sessionEnded } from '../terminal-driver/turn.js';
import { TerminalUnavailableError } from '../terminal-driver/targets.js';
import { DriverRedactionError } from '../terminal-driver/redaction.js';
import { formatDriverQuestion } from '../../shared/driver-attention.mjs';
import { buildTaskDriverPacket } from './brief.js';
import { DecisionCliError } from '../cli-naming-client.js';
import { InvalidTaskDecisionError, parseTaskDecision } from './decision.js';
import { gateAction } from './gates.js';

const CONTINUE = 'Reply here to continue the run.';
const askText = (message, reason, recommendation = CONTINUE) => formatDriverQuestion({ message, reason, recommendation });

const LAUNCH_WAIT_MS = 60_000;
const LAUNCH_POLL_MS = 500;
const IDLE_INPUT_WAIT_MS = 30_000;
// One answer and one correction of it. A second refusal is for the owner.
const DECISION_ATTEMPTS = 2;
const UNANSWERED = Symbol('no terminal reading');

const samePane = (worker, observation) => observation !== null && !observation.dead
  && observation.incarnationId === worker.incarnationId && observation.paneId === worker.paneId;
const ready = (worker, observation) => observation.agentCli === worker.agentCli && isReadyForInput(observation);

export function createTaskDriverEngine({
  attention,
  store, panes, agentStore, client, startSession, deleteSession, typeLine, clock, logger, runStore, isClosing,
}) {
  for (const [name, value] of Object.entries({ store, panes, agentStore, client, startSession, deleteSession, typeLine, clock, logger })) {
    if (value === undefined) throw new Error(`task driver engine: ${name} is required`);
  }

  if (typeof runStore?.list !== 'function') throw new Error('task driver engine: runStore.list must be a function');
  if (typeof isClosing !== 'function') throw new Error('task driver engine: isClosing must be a function');
  const events = createDriverEvents(logger);
  for (const method of ['knows', 'observe', 'setMuted']) {
    if (typeof attention?.[method] !== 'function') throw new Error(`task driver engine: attention.${method} must be a function`);
  }

  const watches = new Map();
  let state = 'new';

  function schedule(watch) {
    watch.timer = clock.setTimeout(() => {
      schedule(watch);
      tick(watch).catch(error => {
        logger.error('task_driver.fault', { id: watch.id, fault: error.name, time: new Date().toISOString() });
        if (!watch.revoked) stop(watch.id, { reason: 'driver_failed', message: 'The driver failed' });
      });
    }, DRIVER_TIMING.observationMs);
  }

  async function tick(watch) {
    if (watch.revoked || watch.busy) return;
    watch.busy = true;
    try {
      await checkWorkers(watch);
    } finally {
      watch.busy = false;
    }
  }

  // A redraw may briefly hide an idle editor. Count only consecutive idle readings for this worker.
  function inputBlocked(watch, worker, observation, idle) {
    if (!idle || observation.input.kind === 'empty') {
      watch.waitingSince.delete(worker.role);
      return false;
    }
    const now = clock.now();
    if (!watch.waitingSince.has(worker.role)) watch.waitingSince.set(worker.role, now);
    if (now - watch.waitingSince.get(worker.role) < IDLE_INPUT_WAIT_MS) return false;

    const draft = observation.input.kind !== 'unreadable';
    const reason = draft ? 'The driver will not overwrite a draft.' : 'The driver cannot verify that the editor is empty.';
    const issue = draft ? 'has a draft' : 'has an input box the driver cannot read';
    const message = askText(
      `The ${worker.role} (${worker.sessionId}) has been idle for 30 seconds and ${issue}.`,
      reason,
      'Check that terminal, leave the full prompt visible and empty, then reply here to resume.',
    );
    watch.waitingSince.clear();
    store.ask(watch.id, { message, reason });
    return true;
  }

  // Only a read may be missed. A null reading confirms the pane is gone, and a timed-out
  // write may already have reached the worker, so neither is safe to treat this way.
  async function readWorker(watch, worker, phase) {
    try {
      return await panes.observe(worker.sessionId);
    } catch (error) {
      if (!(error instanceof TerminalUnavailableError)) throw error;
      logger.error('task_driver.read_unavailable', {
        id: watch.id, role: worker.role, phase, fault: error.name, time: new Date().toISOString(),
      });
      return UNANSWERED;
    }
  }

  function askAboutRead(watch, worker, reason) {
    const message = askText(
      `The driver cannot read the ${worker.role} terminal (${worker.sessionId}).`,
      reason, 'Check the terminal and reply here when it is available again.',
    );
    store.ask(watch.id, { message, reason });
  }

  async function checkWorkers(watch) {
    const driver = store.get(watch.id);
    if (driver === null || driver.state !== 'driving') return;
    if (store.openQuestion(driver.id)) return;
    if (driver.workers.some(worker => worker.status === 'launching')) return;

    const screens = {};
    let incomplete = false;
    for (const worker of driver.workers) {
      if (worker.sessionId === null || worker.status === 'closed' || worker.status === 'idle') continue;
      const observation = await readWorker(watch, worker, 'poll');
      if (watch.revoked) return;
      if (observation === UNANSWERED) {
        incomplete = true;
        watch.sample = null;
        watch.waitingSince.delete(worker.role);
        const count = (watch.misses.get(worker.role) ?? 0) + 1;
        watch.misses.set(worker.role, count);
        if (count >= DRIVER_LIMITS.unansweredReadings) {
          askAboutRead(watch, worker, `The terminal did not answer ${count} consecutive checks.`);
          return;
        }
        continue;
      }
      watch.misses.delete(worker.role);
      if (!samePane(worker, observation)) {
        stop(driver.id, { reason: 'session_ended', message: 'A worker terminal ended' });
        return;
      }
      screens[worker.role] = observation.text;
      const idle = ready(worker, observation);
      const settled = idle && observation.input.kind === 'empty';
      // The driver can run before any client has polled this terminal.
      if (settled && !attention.knows(worker.sessionId)) {
        attention.observe({ sessionId: worker.sessionId, status: observation.executionStatus, activityHint: Date.now() });
      }
      if (!settled) watch.sample = null;
      store.markWorker(driver.id, worker.role, { status: settled ? 'settled' : 'working' });
      if (inputBlocked(watch, worker, observation, idle)) return;
    }

    const current = store.get(driver.id);
    const open = current.workers.filter(worker => worker.sessionId !== null && worker.status !== 'closed');
    if (incomplete || open.some(worker => worker.status !== 'settled')) {
      store.setActivity(driver.id, 'waiting_for_agent');
      return;
    }
    if (open.length > 0) {
      const keys = open.map(worker => `${worker.role}:${screens[worker.role]}`).join('\n');
      if (watch.sample !== keys) {
        watch.sample = keys;
        watch.sampledAt = clock.now();
        return;
      }
      if (clock.now() - watch.sampledAt < DRIVER_TIMING.observationMs) return;
    }

    await decide(watch, current, screens);
  }

  // A refused answer changed nothing, so the driver may correct it. An agent that failed to answer is not asked again.
  // Null when the driver was switched off meanwhile.
  async function askDriver(watch, driver, turns, screens) {
    let correction = null;
    for (let attempt = 1; ; attempt += 1) {
      const raw = await client.decide(
        { agentId: driver.driverAgentId, effort: driver.driverEffort },
        buildTaskDriverPacket({ ...driver, turns }, screens, correction),
      );
      if (watch.revoked) return null;
      try {
        return parseTaskDecision(raw);
      } catch (error) {
        if (!(error instanceof InvalidTaskDecisionError)) throw error;
        logger.error('task_driver.decision_rejected', { id: driver.id, attempt, rule: error.detail, time: new Date().toISOString() });
        if (attempt >= DECISION_ATTEMPTS) throw error;
        correction = error.detail;
      }
    }
  }

  async function decide(watch, driver, screens) {
    store.setActivity(driver.id, 'deciding');
    try {
      const agent = agentStore.get(driver.driverAgentId);
      if (agent === null || agent.revision !== driver.driverAgentRevision || parseDriverPreset(agent.launchCommand) === null) {
        stop(driver.id, { reason: 'driver_failed', message: 'The saved driver agent changed' });
        return;
      }
      const history = store.turns(driver.id);
      const turns = history.map(turn => ({
        seq: turn.seq, action: turn.action, role: turn.role, prompt: turn.prompt, message: turn.message, reason: turn.reason,
      }));
      const decision = await askDriver(watch, driver, turns, screens);
      if (decision === null) return;
      const refused = gateAction(store.get(driver.id), decision);
      if (refused !== null) {
        store.ask(driver.id, { message: askText(refused, decision.reason), reason: decision.reason });
        return;
      }
      const sessionId = await apply(watch, store.get(driver.id), decision, screens);
      if (watch.revoked || !sessionId) return;

      // Only a successful launch or delivery moves attention. Use the recorded
      // turns so a restart or an owner question doesn't lose the previous tab.
      const previous = history.findLast(turn =>
        (turn.action === 'open_worker' && turn.status === 'applied') ||
        (turn.action === 'prompt' && turn.status === 'sent'));
      if (!previous || previous.role === decision.role) return;
      const outgoing = driver.workers.find(worker => worker.role === previous.role);
      if (outgoing.sessionId !== null && outgoing.sessionId !== sessionId) attention.setMuted(outgoing.sessionId, true);
      if (decision.action === 'prompt') attention.setMuted(sessionId, false);
    } catch (error) {
      if (watch.revoked) return;
      // Only fixed words: another error's message can quote terminal text.
      const cause = error instanceof DecisionCliError ? { cause: error.reason } : {};
      logger.error('task_driver.decision_failed', { id: driver.id, fault: error.name, ...cause, time: new Date().toISOString() });
      const reason = error instanceof InvalidTaskDecisionError
        ? `Its answer was refused ${DECISION_ATTEMPTS} times. The last one broke this rule: ${error.detail}`
        : 'Decision failed';
      const message = error instanceof DriverRedactionError
        ? 'A worker terminal holds a secret that cannot be shown to the driver. Look at the terminals.'
        : 'The driver could not decide. Look at the terminals.';
      store.ask(driver.id, { message: askText(message, reason), reason });
    } finally {
      watch.sample = null;
      const latest = watch.revoked ? null : store.get(driver.id);
      if (latest?.state === 'driving' && latest.activity !== 'blocked') store.setActivity(driver.id, 'waiting_for_agent');
    }
  }

  async function apply(watch, driver, decision, screens) {
    if (decision.action !== 'prompt') watch.missedChecks = 0;
    if (decision.action === 'ask_owner') {
      store.ask(driver.id, { message: decision.message, reason: decision.reason });
      return;
    }
    if (decision.action === 'done') {
      store.addTurn(driver.id, { action: 'done', message: decision.message, reason: decision.reason, status: 'applied' });
      stop(driver.id, { reason: 'end_state_reached', message: decision.message });
      return;
    }
    if (decision.action === 'accept_review') {
      store.addTurn(driver.id, { action: 'accept_review', reason: decision.reason, status: 'applied' });
      store.acceptReview(driver.id);
      return;
    }
    if (decision.action === 'open_worker') {
      store.setActivity(driver.id, 'launching');
      store.markWorker(driver.id, decision.role, { status: 'launching' });
      const worker = store.get(driver.id).workers.find(entry => entry.role === decision.role);
      let started = null;
      try {
        started = await startSession({ project: driver.project, cwd: driver.worktreePath, host: 'local' });
        if (watch.revoked) return;
        store.markWorker(driver.id, decision.role, { sessionId: started.id, status: 'launching' });
        await typeLine(started.id, worker.launchCommand);
        const ready = await waitForAgent(watch, { role: worker.role, sessionId: started.id });
        if (watch.revoked) return;
        store.markWorker(driver.id, decision.role, {
          sessionId: started.id, incarnationId: ready.incarnationId, paneId: ready.paneId, agentCli: ready.agentCli, status: 'settled',
        });
        store.addTurn(driver.id, { action: 'open_worker', role: decision.role, reason: decision.reason, status: 'applied' });
        return started.id;
      } catch (error) {
        if (watch.revoked) return;
        logger.error('task_driver.launch_failed', { id: driver.id, role: decision.role, fault: error.name, time: new Date().toISOString() });
        if (started !== null) {
          try {
            await deleteSession(started.id);
          } catch (closeError) {
            logger.error('task_driver.launch_close_failed', { id: driver.id, fault: closeError.name, time: new Date().toISOString() });
          }
        }
        store.markWorker(driver.id, decision.role, {
          sessionId: null, incarnationId: null, paneId: null, agentCli: null, status: 'idle',
        });
        store.ask(driver.id, { message: askText('The worker did not start. Look at the task.', 'Launch failed'), reason: 'Launch failed' });
      }
      return;
    }
    if (decision.action === 'close_worker') {
      const worker = driver.workers.find(entry => entry.role === decision.role);
      await deleteSession(worker.sessionId);
      store.markWorker(driver.id, decision.role, { sessionId: null, incarnationId: null, paneId: null, agentCli: null, status: 'closed' });
      store.addTurn(driver.id, { action: 'close_worker', role: decision.role, reason: decision.reason, status: 'applied' });
      return;
    }
    if (decision.action === 'prompt') {
      const worker = driver.workers.find(entry => entry.role === decision.role);
      return send(watch, worker, decision, screens[worker.role]);
    }
  }

  // A missed verification read is safe to repeat. Neither a literal write nor
  // Enter is ever retried, even if its result is unknown.
  function deliveryContext(driver) {
    return { driver, closing: isClosing(driver.sessionId), workflowOwned: workflowOwns(runStore.list(), driver.sessionId) };
  }

  async function look(delivery) {
    const { driver } = delivery;
    for (let attempt = 1; !delivery.revoked; attempt += 1) {
      const at = clock.now();
      const reading = await readWorker(delivery, driver, 'submission');
      if (delivery.revoked) return;
      const failed = reading === UNANSWERED;
      const context = deliveryContext(driver);
      if (!failed || attempt >= DRIVER_LIMITS.unansweredReadings || context.closing || context.workflowOwned) {
        return { at, observation: failed ? undefined : reading, failed, context };
      }
      await pause(DRIVER_TIMING.echoMs);
    }
  }

  function askAboutDelivery(worker, { message, reason }) {
    store.ask(worker.id, {
      message: askText(
        `${message} Check the ${worker.role} terminal (${worker.sessionId}).`, reason,
        'Inspect any draft before replying here. The driver will not retry the write.',
      ),
      reason,
    });
  }

  function ends(delivery, { context, observation, failed }) {
    const { driver, failure } = delivery;
    if (context.workflowOwned || (!failed && whoHasPane(observation, context) === 'gone')) {
      stop(driver.id, sessionEnded());
      return true;
    }
    if (!failure && !failed && !context.closing) return false;
    askAboutDelivery(driver, failure ?? askAboutInput());
    return true;
  }

  async function send(watch, worker, decision, screen) {
    const delivery = {
      id: watch.id, driver: { ...worker, id: watch.id, lastSeq: store.turns(watch.id).length + 1 },
      get revoked() { return watch.revoked; },
      failure: null, stale: false, ownerTyped: false, writing: null,
    };
    watch.delivery = delivery;
    try {
      const observation = await readWorker(watch, worker, 'before_send');
      if (watch.revoked) return;
      if (observation === UNANSWERED) {
        // Throw away the decision. Two new complete samples must precede another one.
        watch.missedChecks += 1;
        if (watch.missedChecks >= DRIVER_LIMITS.discards) {
          askAboutRead(watch, worker, `The last ${watch.missedChecks} prompts could not be verified before typing. None were sent.`);
        }
        return;
      }
      watch.missedChecks = 0;
      const context = deliveryContext(delivery.driver);
      const before = { observation, context, failed: false };
      if (ends(delivery, before)) return;
      // A decision can take minutes. Re-sample if the worker or its workspace changed meanwhile.
      if (whoHasPane(observation, context) !== 'agent' || !ready(worker, observation)
          || observation.input.kind !== 'empty' || observation.text !== screen) return;
      if (!canTypePrompt(observation, decision.prompt)) {
        askAboutDelivery(delivery.driver, { message: 'The driver could not type this prompt safely.', reason: 'The prompt does not fit the editor.' });
        return;
      }
      // Persist uncertainty before any write. Only acceptance clears it as sent.
      store.setActivity(watch.id, 'sending');
      const result = await submitPrompt(delivery, decision.prompt, before, {
        clock, panes, pause: (_, ms) => pause(ms), events, isClosing, look, ends,
      });
      if (watch.revoked || !result) return;
      if (result.verdict === 'sent') {
        store.acceptPrompt(watch.id, worker, decision);
        return worker.sessionId;
      }
      if (result.effect === 'ask') askAboutDelivery(delivery.driver, result);
      else stop(watch.id, result);
    } finally {
      watch.delivery = null;
    }
  }

  async function waitForAgent(watch, worker) {
    const deadline = clock.now() + LAUNCH_WAIT_MS;
    while (clock.now() < deadline) {
      if (watch.revoked) return;
      const observation = await readWorker(watch, worker, 'launch');
      if (observation === UNANSWERED) {
        await pause(LAUNCH_POLL_MS);
        continue;
      }
      if (observation !== null && observation.agentCli && isReadyForInput(observation)) {
        return observation;
      }
      if (observation !== null && observation.foregroundCommand) {
        const named = findAgentProfilesByCommand(observation.foregroundCommand);
        if (named.length === 1 && isReadyForInput({ ...observation, agentCli: named[0].id })) {
          return { ...observation, agentCli: named[0].id };
        }
      }
      await pause(LAUNCH_POLL_MS);
    }
    throw new Error('task driver: the worker agent did not become ready');
  }

  function pause(ms) {
    return new Promise(resolve => clock.setTimeout(resolve, ms));
  }

  function watch(driver) {
    if (watches.has(driver.id)) return;
    const entry = {
      id: driver.id, timer: null, revoked: false, busy: false, sample: null, sampledAt: 0,
      delivery: null, waitingSince: new Map(), misses: new Map(), missedChecks: 0,
    };
    watches.set(driver.id, entry);
    schedule(entry);
    tick(entry).catch(error => {
      logger.error('task_driver.fault', { id: driver.id, fault: error.name, time: new Date().toISOString() });
    });
  }

  function revoke(watch) {
    watch.revoked = true;
    clock.clearTimeout(watch.timer);
    return watch.delivery?.writing;
  }

  function stop(id, ending) {
    const watch = watches.get(id);
    if (watch) {
      const writing = revoke(watch);
      if (writing) {
        // Keep ownership until the one write already handed to tmux settles.
        return writing.then(() => {
          watches.delete(id);
          return store.stop(id, ending);
        });
      }
      watches.delete(id);
    }
    return store.stop(id, ending);
  }

  return {
    watch,
    stop,
    ownerInput(sessionId, data) {
      if (TERMINAL_REPORTS.test(data)) return;
      for (const { delivery } of watches.values()) {
        if (delivery?.driver.sessionId === sessionId) delivery.ownerTyped = true;
      }
    },
    start() {
      if (state !== 'new') return;
      state = 'running';
      for (const driver of store.listDriving()) {
        if (driver.activity === 'sending' && !store.openQuestion(driver.id)) {
          const reason = 'A restart interrupted submission before the worker confirmed it.';
          store.ask(driver.id, { message: askText('Check the worker terminals before continuing.', reason), reason });
        }
        watch(driver);
      }
    },
    async close() {
      state = 'closed';
      await Promise.all([...watches.values()].map(revoke));
      watches.clear();
    },
    holds: sessionId => store.ownsSession(sessionId),
    reply(id, answer) {
      const driver = store.reply(id, answer);
      if (driver?.state === 'driving') {
        const entry = watches.get(id);
        if (entry) {
          entry.waitingSince.clear();
          entry.misses.clear();
          entry.missedChecks = 0;
        } else watch(driver);
      }
      return driver;
    },
  };
}
