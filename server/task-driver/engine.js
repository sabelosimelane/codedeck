// Watches a task driver: opens workers, waits for a settled stop, asks for one action, carries it out.
import { DRIVER_TIMING } from '../../shared/terminal-driver.mjs';
import { findAgentProfilesByCommand } from '../agent-profiles/index.js';
import { isReadyForInput } from '../terminal-driver/stop-detector.js';
import { parseDriverPreset } from '../../shared/terminal-driver.mjs';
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

const samePane = (worker, observation) => observation !== null && !observation.dead
  && observation.incarnationId === worker.incarnationId && observation.paneId === worker.paneId;
const ready = (worker, observation) => observation.agentCli === worker.agentCli && isReadyForInput(observation);

export function createTaskDriverEngine({
  attention,
  store, panes, agentStore, client, startSession, deleteSession, typeLine, clock, logger,
}) {
  for (const [name, value] of Object.entries({ store, panes, agentStore, client, startSession, deleteSession, typeLine, clock, logger })) {
    if (value === undefined) throw new Error(`task driver engine: ${name} is required`);
  }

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

  async function checkWorkers(watch) {
    const driver = store.get(watch.id);
    if (driver === null || driver.state !== 'driving') return;
    if (store.openQuestion(driver.id)) return;
    if (driver.workers.some(worker => worker.status === 'launching')) return;

    const screens = {};
    for (const worker of driver.workers) {
      if (worker.sessionId === null || worker.status === 'closed' || worker.status === 'idle') continue;
      const observation = await panes.observe(worker.sessionId);
      if (watch.revoked) return;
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
    if (open.some(worker => worker.status !== 'settled')) {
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
      const latest = store.get(driver.id);
      if (latest?.state === 'driving' && latest.activity !== 'blocked') store.setActivity(driver.id, 'waiting_for_agent');
    }
  }

  async function apply(watch, driver, decision, screens) {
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
        store.markWorker(driver.id, decision.role, { sessionId: started.id, status: 'launching' });
        await typeLine(started.id, worker.launchCommand);
        const ready = await waitForAgent(started.id);
        store.markWorker(driver.id, decision.role, {
          sessionId: started.id, incarnationId: ready.incarnationId, paneId: ready.paneId, agentCli: ready.agentCli, status: 'settled',
        });
        store.addTurn(driver.id, { action: 'open_worker', role: decision.role, reason: decision.reason, status: 'applied' });
        return started.id;
      } catch (error) {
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
      store.setActivity(driver.id, 'sending');
      const worker = driver.workers.find(entry => entry.role === decision.role);
      const observation = await panes.observe(worker.sessionId);
      if (watch.revoked) return;
      if (!samePane(worker, observation)) {
        stop(driver.id, { reason: 'session_ended', message: 'A worker terminal ended' });
        return;
      }
      // A decision can take minutes. Re-sample if the worker or its workspace changed meanwhile.
      if (!ready(worker, observation) || observation.input.kind !== 'empty' || observation.text !== screens[worker.role]) return;
      await panes.typeLiteral(observation.paneId, decision.prompt);
      await panes.pressEnter(observation.paneId);
      store.markWorker(driver.id, decision.role, { status: 'working', promptsSent: worker.promptsSent + 1 });
      store.addTurn(driver.id, { action: 'prompt', role: decision.role, prompt: decision.prompt, reason: decision.reason, status: 'sent' });
      return worker.sessionId;
    }
  }

  async function waitForAgent(sessionId) {
    const deadline = clock.now() + LAUNCH_WAIT_MS;
    while (clock.now() < deadline) {
      const observation = await panes.observe(sessionId);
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
    const entry = { id: driver.id, timer: null, revoked: false, busy: false, sample: null, sampledAt: 0, waitingSince: new Map() };
    watches.set(driver.id, entry);
    schedule(entry);
    tick(entry).catch(error => {
      logger.error('task_driver.fault', { id: driver.id, fault: error.name, time: new Date().toISOString() });
    });
  }

  function stop(id, ending) {
    const watch = watches.get(id);
    if (watch) {
      watch.revoked = true;
      clock.clearTimeout(watch.timer);
      watches.delete(id);
    }
    return store.stop(id, ending);
  }

  return {
    watch,
    stop,
    start() {
      if (state !== 'new') return;
      state = 'running';
      for (const driver of store.listDriving()) watch(driver);
    },
    close() {
      state = 'closed';
      for (const watch of watches.values()) {
        watch.revoked = true;
        clock.clearTimeout(watch.timer);
      }
      watches.clear();
      return Promise.resolve();
    },
    holds: sessionId => store.ownsSession(sessionId),
    reply(id, answer) {
      const driver = store.reply(id, answer);
      if (driver?.state === 'driving') watch(driver);
      return driver;
    },
  };
}
