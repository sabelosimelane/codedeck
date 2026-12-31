import { DRIVER_PAUSES } from '../../shared/driver-attention.mjs';
// Drives the terminals: watches each one, asks its agent at a settled stop and types the answer.
// One backend process owns this. The store decides who wins a race; what is kept here is only
// what may be lost in a restart: samples, the queue and which steps are under way.
import { readDriverQuestion } from '../../shared/driver-attention.mjs';
import { DRIVER_BREAKER, DRIVER_LIMITS, DRIVER_TIMING } from '../../shared/terminal-driver.mjs';
import { createDriverEvents } from './events.js';
import { cellsKeptInSight, draftProgress, scrollsDraft } from './input-readers.js';
import { agentStillFits, DriverDecisionError } from './model.js';
import { workflowOwns } from './start-rules.js';
import { compareStop, NO_SAMPLES, observeStop, whoHasPane } from './stop-detector.js';
import { TerminalUnavailableError } from './targets.js';
import {
  answeredBy, askAboutChanges, askAboutDecision, askAboutDraft, askAboutInput, askAboutReading, beforeDecision, confirmSent, doubtAboutPiece, doubtAboutTyped, echoCounts, grokKeptDraft, inputUnconfirmed, nextPiece, resolveDecision, whatDiffered, whatWasRead,
  sessionEnded, stateUnverified, submits,
} from './turn.js';

// xterm sends reports over the same channel as keys. Ignore only complete no-button
// motion, focus and colour replies. Clicks, drags, wheel, mixed or partial input still stop delivery.
const TERMINAL_REPORTS = /^(?:\x1b\[<35;[1-9]\d*;[1-9]\d*M|\x1b\[[IO]|\x1b\]1[012];rgb:[\da-fA-F]{4}\/[\da-fA-F]{4}\/[\da-fA-F]{4}(?:\x07|\x1b\\))+$/;

const agentChanged = ({ agentName }) => ({ reason: 'driver_failed', message: new DriverDecisionError('agent_unavailable', agentName, 'agent_changed').message });

const DEPENDENCIES = {
  store: ['get', 'recoverPending', 'history', 'discard', 'reserve', 'accept', 'ask', 'resume', 'reply', 'replyFor', 'stop'],
  panes: ['observe', 'typeLiteral', 'pressEnter'],
  model: ['decide', 'close'],
  agentStore: ['get'],
  runStore: ['list'],
  clock: ['now', 'setTimeout', 'clearTimeout'],
};

/**
 * `isClosing(sessionId)` says whether that terminal is being closed right now: nothing is typed,
 * asked or decided for it meanwhile. `onReleased(sessionId)` is told when a terminal is not driven
 * any more, and when its driver asked the owner. `clock.now()` is in milliseconds and never goes back.
 */
export function createDriverEngine(dependencies) {
  for (const [name, methods] of Object.entries(DEPENDENCIES)) {
    for (const method of methods) if (typeof dependencies[name]?.[method] !== 'function') throw new Error(`terminal driver engine: ${name}.${method} must be a function`);
  }
  for (const name of ['isClosing', 'onReleased']) if (typeof dependencies[name] !== 'function') throw new Error(`terminal driver engine: ${name} must be a function`);
  const { store, panes, model, agentStore, runStore, clock, isClosing, onReleased } = dependencies;
  const events = createDriverEvents(dependencies.logger);

  // Driver ID → its watch. A watch is revoked once, for good: everything that waits checks it after.
  const watches = new Map();
  // Driver ID → the stop that could not be stored. Nothing is done for these drivers but storing it.
  const faults = new Map();
  const queue = [];
  let freeSlots = DRIVER_BREAKER.capacity;
  let state = 'new';

  // -------------------------------------------------------------------------
  // Watches
  // -------------------------------------------------------------------------

  /** Ends everything under way for a driver at once. A write already handed to tmux still settles. */
  function revoke(watch) {
    watch.revoked = true;
    clock.clearTimeout(watch.timer);
    clock.clearTimeout(watch.pauseTimer);
    watch.endPause?.();
    if (queue.includes(watch)) queue.splice(queue.indexOf(watch), 1);
  }

  /** The terminal is not driven from here on, whether or not that can be stored. */
  function release(watch) {
    revoke(watch);
    if (watches.delete(watch.driver.id)) onReleased(watch.driver.sessionId);
  }

  /** Back to waiting: for a new pair of samples or, after a question, for the owner. */
  function rest(watch) {
    if (queue.includes(watch)) queue.splice(queue.indexOf(watch), 1);
    Object.assign(watch, { phase: phaseOf(watch.driver), stop: null, stale: false, sampling: NO_SAMPLES, epoch: watch.epoch + 1 });
    if (watch.timer === null) schedule(watch);
  }

  function schedule(watch) {
    watch.timer = clock.setTimeout(() => {
      schedule(watch);
      run(watch, () => sample(watch));
    }, watch.phase === 'blocked' ? DRIVER_TIMING.blockedMs : DRIVER_TIMING.observationMs);
  }

  /** Every flow starts here, so that no error is lost and none keeps a driver looking alive. */
  function run(watch, flow) {
    flow().catch(error => {
      events.fault(watch.driver, 'engine', error);
      if (!watch.revoked) close(watch, failureOf(watch, stateUnverified()));
    });
  }

  function pause(watch, ms) {
    return new Promise(resolve => {
      watch.endPause = resolve;
      watch.pauseTimer = clock.setTimeout(resolve, ms);
    });
  }

  // -------------------------------------------------------------------------
  // Closing a driver
  // -------------------------------------------------------------------------

  /** What was settled in one commit with a question, and the question itself. */
  function logQuestion(driver, input) {
    const { seq } = driver.question;
    if (input !== null) events.turn(driver, { seq: seq - 1, action: 'prompt', status: input }, null);
    events.turn(driver, { seq, action: 'ask_owner', status: 'applied' }, null);
    events.blocked(driver);
  }

  /** The driver cannot go on without its owner. It stays on, and does nothing until that is settled (awaitOwner). */
  function block(watch, { message, reason, input, provenByWork }) {
    const driver = commit(watch, 'ask', () => store.ask(watch.driver.id, { lastSeq: watch.driver.lastSeq, message, reason, input }));
    if (driver === null) return;
    logQuestion(driver, input);
    Object.assign(watch, { failure: null, unanswered: 0, unread: false, provenByWork, ownerActed: false });
    rest(watch);
    // From here on the pause is the owner's.
    onReleased(driver.sessionId);
  }

  /** Puts it to the owner where that is enough, and closes the driver where nothing can go on. */
  function conclude(watch, outcome) {
    if (outcome.effect === 'ask') block(watch, outcome);
    else close(watch, { reason: outcome.reason, message: outcome.message, closing: outcome.closing ?? null });
  }

  /** An unproved input is the first thing to tell the owner about, whatever failed after it. */
  const failureOf = (watch, failure) => (watch.driver.pending ? inputUnconfirmed() : failure);

  function commitStop(driver, stop, traceId) {
    const result = store.stop(driver.id, stop);
    if (result.driver !== null && result.driver.state !== 'stopped') throw new Error('terminal driver engine: the driver did not stop');
    if (result.applied) {
      const { lastSeq: seq } = result.driver;
      if (stop.closing) events.turn(result.driver, { seq, action: 'done', status: 'applied' }, traceId);
      else if (driver.pending) events.turn(result.driver, { seq, action: 'prompt', status: 'unconfirmed' }, traceId);
    }
    return result;
  }

  /** The stop could not be stored: the driver does nothing more, and says so until it is stored. */
  function fence(driver, stop, error) {
    faults.set(driver.id, { driver, stop });
    events.storageFault({ driverId: driver.id, field: error.field ?? 'stop' }, null);
  }

  function close(watch, stop) {
    release(watch);
    try {
      const { applied, driver } = commitStop(watch.driver, stop, null);
      if (applied) events.stopped(driver, null);
    } catch (error) {
      fence(watch.driver, stop, error);
    }
  }

  /** Runs one store change. Null means it did not happen and the driver was closed or already is. */
  function commit(watch, operation, change) {
    let result;
    try {
      result = change();
    } catch (error) {
      events.fault(watch.driver, operation, error);
      close(watch, failureOf(watch, stateUnverified()));
      return null;
    }
    if (result.applied) {
      watch.driver = result.driver;
      return result.driver;
    }
    if (result.driver?.state === 'driving') throw new Error(`terminal driver engine: ${operation} lost its place`);
    // Somebody else's stop was stored first.
    release(watch);
    return null;
  }

  // -------------------------------------------------------------------------
  // Looking at a terminal
  // -------------------------------------------------------------------------

  /** One fresh reading, with everything needed to judge it. Nothing is judged from a failed part. */
  async function look(watch) {
    const { driver } = watch;
    const at = clock.now();
    let observation;
    let failed = false;
    // The runtime did not answer: nothing is known about the terminal, which is not the same as a wrong reading.
    let unanswered = false;
    const fail = (operation, error) => {
      failed = true;
      // A question can stand for hours, so what goes on failing meanwhile is logged once.
      if (!watch.revoked && !(watch.phase === 'blocked' && watch.unread)) events.fault(driver, operation, error);
    };
    try {
      observation = await panes.observe(driver.sessionId);
    } catch (error) {
      unanswered = error instanceof TerminalUnavailableError;
      fail('observe', error);
    }
    let workflowOwned = false;
    try {
      workflowOwned = workflowOwns(runStore.list(), driver.sessionId);
    } catch (error) {
      fail('workflow', error);
    }
    let agentFits = true;
    try {
      agentFits = agentStillFits(agentStore.get(driver.agentId), driver);
    } catch (error) {
      fail('agent', error);
    }
    return { at, observation, failed, unanswered: unanswered && observation === undefined, agentFits, context: { driver: watch.driver, workflowOwned, closing: isClosing(driver.sessionId) } };
  }

  /** What ends, blocks or holds the driver at this reading, in the order of §9.2: a stop, a question, `held`, or null. */
  function obstacleAt(watch, { observation, failed, agentFits, context }) {
    if (context.closing) return 'held';
    if (context.workflowOwned || (observation !== undefined && whoHasPane(observation, context) === 'gone')) return sessionEnded();
    if (watch.driver.pending) return watch.failure ?? (failed ? askAboutInput() : null);
    if (!agentFits) return agentChanged(watch.driver);
    return watch.failure ?? (failed ? askAboutReading() : null);
  }

  /**
   * A scheduled reading the runtime did not answer, while nothing is asked or typed: the driver has
   * lost nothing but that reading, so it is not a failure until it has happened this often in a row.
   */
  function missed(watch, seen) {
    if (!seen.unanswered) { watch.unanswered = 0; return false; }
    if (watch.phase === 'deciding') return false;
    watch.unanswered += 1;
    return watch.unanswered < DRIVER_LIMITS.unansweredReadings;
  }

  /** True when this reading was the end of what the driver was doing. */
  function ends(watch, seen) {
    const obstacle = obstacleAt(watch, seen);
    if (obstacle === null) return false;
    if (obstacle === 'held') rest(watch);
    else conclude(watch, obstacle);
    return true;
  }

  /**
   * One reading while the owner is asked. Only two things count: the terminal is lost, or its agent
   * works on what the owner sent. A draft or a resized pane is not an answer yet, and neither is an
   * agent that goes on by itself, except to a doubt that this settles.
   */
  function awaitOwner(watch, { observation, failed, context }) {
    watch.unread = failed;
    if (failed || context.closing) return;
    const { state: sampling, verdict } = observeStop(watch.sampling, observation, context);
    watch.sampling = sampling;
    if (verdict === 'gone') { close(watch, sessionEnded()); return; }
    const by = answeredBy(observation, { ...watch, context });
    if (by === null) return;
    const { seq } = watch.driver.question;
    const driver = commit(watch, 'resume', () => store.resume(watch.driver.id, seq));
    if (driver === null) return;
    events.resumed(driver, seq, by);
    rest(watch);
  }

  /** The scheduled reading. It goes on while an answer is awaited, so that no change is missed. */
  async function sample(watch) {
    if (watch.observing) return;
    watch.observing = true;
    const { epoch } = watch;
    let seen;
    try {
      seen = await look(watch);
    } finally {
      watch.observing = false;
    }
    if (watch.revoked || watch.epoch !== epoch) return;
    if (watch.phase === 'blocked') { awaitOwner(watch, seen); return; }
    if (watch.phase === 'sending') {
      // Begun before the prompt was reserved. The reading after the reservation decides; this one can only object.
      if (seen.observation === undefined || compareStop(watch.stop, seen.observation, seen.context) !== 'same') watch.stale = true;
      return;
    }
    // What the rest of this reading says still counts: a closing terminal, a workflow, a changed agent.
    const skipped = missed(watch, seen);
    if (skipped) seen = { ...seen, failed: false };
    const obstacle = obstacleAt(watch, seen);
    if (obstacle === 'held' && watch.phase === 'deciding') {
      Object.assign(watch, { stale: true, sampling: NO_SAMPLES });
      return;
    }
    if (ends(watch, seen)) return;
    // Nothing was seen, so no pair of readings spans this one, and a queued stop is not known any more.
    if (skipped) { rest(watch); return; }

    const { state: sampling, verdict, stop } = observeStop(watch.sampling, seen.observation, seen.context);
    watch.sampling = sampling;
    if (verdict === 'gone') { close(watch, sessionEnded()); return; }
    if (watch.phase === 'waiting') {
      if (verdict !== 'settled') return;
      const capped = beforeDecision(watch.driver);
      if (capped !== null) { conclude(watch, capped); return; }
      Object.assign(watch, { phase: 'queued', stop, stale: false });
      queue.push(watch);
      admit();
      return;
    }
    if (compareStop(watch.stop, seen.observation, seen.context) === 'same') return;
    if (watch.phase === 'deciding') { watch.stale = true; return; }
    // Still queued: nothing was asked, so nothing is discarded. This reading is the first of a new pair.
    rest(watch);
    watch.sampling = sampling;
  }

  // -------------------------------------------------------------------------
  // Deciding
  // -------------------------------------------------------------------------

  function admit() {
    while (freeSlots > 0 && queue.length > 0) {
      const watch = queue.shift();
      freeSlots -= 1;
      run(watch, () => decide(watch));
    }
  }
  function freeSlot() {
    freeSlots += 1;
    if (state === 'running') admit();
  }

  /** What the agent decided and the turns it was told about, or null when it was not asked or did not decide. */
  async function ask(watch) {
    const { stop } = watch;
    const seen = await look(watch);
    if (watch.revoked || watch.stop !== stop || ends(watch, seen)) return null;
    if (compareStop(stop, seen.observation, seen.context) !== 'same') { rest(watch); return null; }
    let turns;
    try {
      const history = store.history(watch.driver.id);
      // Keep replies private to this driver's decision packet. Earlier answers supply
      // context but cannot count as fresh owner input for repeated-prompt checks.
      turns = history.turns.map(({ seq, action, prompt, message, reason }, index) => {
        if (action === 'prompt') return { seq, action, prompt, reason };
        const question = { seq, action, message, reason };
        if (!readDriverQuestion(message)) return question;
        const reply = store.replyFor(watch.driver.id, seq);
        if (reply !== null) {
          const field = index === history.turns.length - 1 ? 'ownerReply' : 'priorOwnerReply';
          question[field] = reply;
        }
        return question;
      });
    } catch (error) {
      events.fault(watch.driver, 'history', error);
      close(watch, stateUnverified());
      return null;
    }
    const { objective, promptCap, agentId, agentName, agentRevision, effort } = watch.driver;
    const { text, historyOmitted } = stop.observation;
    watch.phase = 'deciding';
    try {
      const decision = await model.decide({ agentId, agentName, agentRevision, effort, packet: { objective, promptCap, turns, capture: { text, historyOmitted } } });
      return { decision, turns };
    } catch (error) {
      if (watch.revoked || watch.stop !== stop) return null;
      if (!(error instanceof DriverDecisionError)) throw error;
      watch.failure = askAboutDecision(error.message);
      return { decision: null, turns };
    }
  }

  async function decide(watch) {
    const { stop } = watch;
    let asked;
    try {
      asked = await ask(watch);
    } finally {
      // The call is over, whatever becomes of its answer.
      freeSlot();
    }
    // The owner may have been asked meanwhile: then the answer is to a stop that is over.
    if (asked === null || watch.revoked || watch.stop !== stop) return;
    // Whatever was decided was decided for the stop, so the terminal is read once more before any use of it.
    const seen = await look(watch);
    if (watch.revoked || watch.stop !== stop || ends(watch, seen)) return;
    const outcome = resolveDecision({ driver: watch.driver, turns: asked.turns, decision: asked.decision, ownerActed: watch.ownerActed || asked.turns.at(-1)?.ownerReply !== undefined, stop: watch.stale ? 'changed' : compareStop(stop, seen.observation, seen.context) });
    if (outcome.effect === 'reserve') await send(watch, outcome, seen.observation);
    else if (outcome.effect !== 'discard') conclude(watch, outcome);
    else if (watch.driver.discardCount + 1 >= DRIVER_LIMITS.discards) block(watch, askAboutChanges());
    else {
      const driver = commit(watch, 'discard', () => store.discard(watch.driver.id, { lastSeq: outcome.lastSeq }));
      if (driver === null) return;
      events.discarded(driver);
      rest(watch);
    }
  }

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------

  /** Hands one write to tmux, unless the driver was stopped or its terminal is being closed. True when it succeeded. */
  async function write(watch, operation, dispatch) {
    if (watch.revoked || isClosing(watch.driver.sessionId)) return false;
    if (watch.ownerTyped) {
      doubt(watch, 'owner');
      return false;
    }
    // Set in the same step as the check: a stop that comes later waits for this write to settle.
    watch.writing = (async () => {
      try {
        await dispatch();
        return true;
      } catch (error) {
        events.fault(watch.driver, operation, error);
        return false;
      }
    })();
    const written = await watch.writing;
    watch.writing = null;
    return written;
  }

  /** The input is in doubt: nothing more is typed. The terminal is read once, because its loss comes first. */
  async function giveUp(watch) {
    watch.failure ??= askAboutInput();
    const seen = await look(watch);
    if (!watch.revoked) ends(watch, seen);
  }

  /**
   * Nothing more is typed, and the log says which check failed and, where two readings were compared, what
   * `differed` between them. The next `ends` puts it to the owner.
   */
  function doubt(watch, by, differed = null) {
    watch.failure = askAboutDraft(by);
    events.doubted(watch.driver, watch.driver.lastSeq, by, differed);
  }

  /** The reading that shows the line typed so far, or null when the driver is not sending any more. */
  async function readBack(watch, { line, shown, before, latest }) {
    const started = clock.now();
    for (let reading = 1; ; reading += 1) {
      await pause(watch, DRIVER_TIMING.echoMs);
      if (watch.revoked) return null;
      const seen = await look(watch);
      if (watch.revoked) return null;
      const { observation } = seen;
      const unlike = watch.ownerTyped ? 'owner' : observation === undefined ? 'reading'
        : doubtAboutPiece({ before, latest, after: observation, context: seen.context, line, shown });
      if (observation && (unlike !== null || reading > 1)) events.echo(watch.driver, {
        reading, elapsedMs: Math.floor(clock.now() - started), piece: 1, ...echoCounts(before, observation, line, shown),
      });
      if (unlike !== null && (unlike !== 'prefix' || reading === DRIVER_LIMITS.echoReadings)) {
        doubt(watch, unlike === 'prefix' ? 'input' : unlike, observation ? whatWasRead({ observation, line }) : null);
      }
      if (ends(watch, seen)) return null;
      if (unlike === null) return observation;
    }
  }

  /**
   * Types the line and returns its last echo and how much was read back, or null when the driver is not
   * sending any more. An input that scrolls shows only the end of a long draft, so there every piece is
   * read back while it is in sight.
   */
  async function type(watch, { paneId, prompt, before }) {
    const scrolls = scrollsDraft(before.agentCli);
    let typed = 0;
    let latest = before;
    while (typed < prompt.length) {
      if (typed > 0 && !scrolls) await pause(watch, DRIVER_TIMING.pieceMs);
      if (watch.revoked) return null;
      const piece = nextPiece(prompt, typed, scrolls ? cellsKeptInSight(latest) : DRIVER_LIMITS.typedPiece);
      // The pane can shrink after the initial check.
      if (piece === null) { await giveUp(watch); return null; }
      const written = await write(watch, 'literal', () => panes.typeLiteral(paneId, piece));
      if (watch.revoked) return null;
      if (!written) { await giveUp(watch); return null; }
      const shown = typed;
      typed += piece.length;
      if (scrolls) latest = await readBack(watch, { line: prompt.slice(0, typed), shown, before, latest });
      if (latest === null) return null;
    }
    return scrolls ? { shown: prompt.length, echo: latest } : { shown: 0, echo: null };
  }

  async function send(watch, { lastSeq, prompt, reason }, observation) {
    // Check the whole line before reserving a prompt or leaving a partial draft.
    const cells = scrollsDraft(observation.agentCli) ? cellsKeptInSight(observation) : DRIVER_LIMITS.typedPiece;
    for (let from = 0; from < prompt.length;) {
      const piece = nextPiece(prompt, from, cells);
      if (piece === null) return conclude(watch, askAboutDecision(DRIVER_PAUSES.invalid(watch.driver.agentName)));
      from += piece.length;
    }
    const { stop } = watch;
    clock.clearTimeout(watch.timer);
    Object.assign(watch, { phase: 'sending', timer: null, ownerTyped: false });
    const reserved = commit(watch, 'reserve', () => store.reserve(watch.driver.id, { lastSeq, prompt, reason }));
    if (reserved === null) return;
    const seq = reserved.lastSeq;
    events.turn(reserved, { seq, action: 'prompt', status: 'pending' }, null);

    const before = await look(watch);
    if (watch.revoked) return;
    if (before.observation === undefined) doubt(watch, 'reading');
    else if (watch.stale || compareStop(stop, before.observation, before.context) !== 'same') doubt(watch, 'stop');
    if (ends(watch, before)) return;

    const { paneId } = reserved;
    const typed = await type(watch, { paneId, prompt, before: before.observation });
    if (typed === null) return;
    const needsSettle = ['codex', 'muse'].includes(reserved.agentCli);
    let previous = null;
    let visible = 0;
    const started = clock.now();
    let settling = false;
    let verified;
    for (let reading = 1; ; reading += 1) {
      await pause(watch, DRIVER_TIMING.echoMs);
      if (watch.revoked) return;
      const after = await look(watch);
      if (watch.revoked) return;
      if (watch.ownerTyped) doubt(watch, 'owner');
      else if (watch.stale) watch.failure = askAboutInput();
      else if (after.observation === undefined) doubt(watch, 'reading');
      else {
        const unlike = doubtAboutTyped({ before: before.observation, after: after.observation, previous, line: prompt, ...typed, context: after.context });
        if (after.observation && (unlike !== null || previous !== null)) events.echo(watch.driver, {
          reading, elapsedMs: Math.floor(clock.now() - started), piece: 0, ...echoCounts(before.observation, after.observation, prompt, typed.shown),
        });
        // A prefix must pass all the same surrounding checks as a complete
        // draft. Once the whole line has been proved, it must stay complete.
        const unchanged = unlike === 'input' && after.observation.input.kind === 'empty'
          && before.observation.screenColumns === after.observation.screenColumns
          && before.observation.screenRows === after.observation.screenRows
          && compareStop(stop, after.observation, after.context) === 'same';
        if (!settling && !typed.echo && !after.failed && reading < DRIVER_LIMITS.echoReadings
            && (unlike === 'prefix' || unchanged)) {
          // A shorter draft or a return to the placeholder can be an edit.
          const { input } = after.observation;
          const progress = draftProgress(input, prompt);
          const next = progress.prefix ? progress.matched + (input.cursorDelta ?? 0) : 0;
          if (next >= visible) {
            visible = next;
            previous = after.observation;
            continue;
          }
        }
        // A terminal that ended leaves no second reading to count.
        if (unlike !== null) {
          const by = unlike === 'prefix' ? 'input' : unlike;
          doubt(watch, by, after.observation === null ? null : whatDiffered({ before: before.observation, after: after.observation }));
        }
      }
      if (ends(watch, after)) return;
      // Codex and Muse may treat Enter as a newline just after drawing a paste. Verify it again one interval later.
      if (!needsSettle || settling) { verified = after.observation; break; }
      settling = true;
    }

    const entered = await write(watch, 'enter', () => panes.pressEnter(paneId));
    if (watch.revoked) return;
    if (!entered) { await giveUp(watch); return; }
    await confirm(watch, { seq, prompt, verified });
  }

  /** OpenCode mini can finish in under a second. Take one early sample,
   * then keep the regular cadence and deadline. An idle screen proves nothing. */
  async function confirm(watch, { seq, prompt, verified }) {
    const { acceptPollMs, acceptMs } = DRIVER_TIMING;
    const enteredAt = clock.now();
    let otherProgram = false;
    let early = watch.driver.agentCli === 'opencode';
    let reading = 0;
    let retained = verified.agentCli === 'grok';
    for (;;) {
      const elapsed = clock.now() - enteredAt;
      const next = early && elapsed < DRIVER_TIMING.echoMs ? DRIVER_TIMING.echoMs
        : Math.min((Math.floor(elapsed / acceptPollMs) + 1) * acceptPollMs, acceptMs);
      early = false;
      await pause(watch, elapsed >= acceptMs ? acceptPollMs : next - elapsed);
      if (watch.revoked) return;
      const seen = await look(watch);
      if (watch.revoked) return;
      // Its closing decides first; when that fails, the agent may still be seen to have started.
      if (seen.context.closing) { retained = false; continue; }
      if (ends(watch, seen)) return;
      const result = confirmSent({ observation: seen.observation, elapsedMs: seen.at - enteredAt, line: prompt, otherProgram, context: seen.context });
      ({ otherProgram } = result);
      if (result.verdict === 'gone') { close(watch, sessionEnded()); return; }
      reading++;
      retained &&= !watch.ownerTyped && grokKeptDraft(verified, seen.observation, seen.context);
      if (result.verdict === 'late') {
        const retainedNewline = retained && reading > 1;
        events.echo(watch.driver, {
          afterEnter: 1, reading, elapsedMs: Math.floor(seen.at - enteredAt), piece: 0,
          ownerTyped: Number(watch.ownerTyped), retainedNewline: Number(retainedNewline),
          // A new draft can show a shorter prefix. Only scrolled input needs the prior verified offset.
          ...echoCounts(verified, seen.observation, prompt, seen.observation.input.kind === 'scrolled' ? prompt.length : 0),
        });
        conclude(watch, retainedNewline ? confirmSent.grokDraft : confirmSent.late);
        return;
      }
      if (result.verdict === 'sent') {
        const driver = commit(watch, 'accept', () => store.accept(watch.driver.id, seq));
        if (driver === null) return;
        events.turn(driver, { seq, action: 'prompt', status: 'sent' }, null);
        rest(watch);
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // From outside
  // -------------------------------------------------------------------------

  const phaseOf = driver => (driver.question === null ? 'waiting' : 'blocked');
  const watchOf = sessionId => [...watches.values()].find(({ driver }) => driver.sessionId === sessionId);

  /** `provenByWork` is about the question it is blocked on, for one that was asked just now (block). */
  function watch(driver, provenByWork) {
    if (state !== 'running') throw new Error('terminal driver engine: it is not running');
    if (watches.has(driver.id)) throw new Error('terminal driver engine: the driver is already watched');
    const created = {
      driver, phase: phaseOf(driver), stop: null, stale: false, failure: null, sampling: NO_SAMPLES, epoch: 0, unanswered: 0, unread: false,
      provenByWork, ownerActed: false,
      revoked: false, observing: false, writing: null, timer: null, pauseTimer: null, endPause: null,
    };
    watches.set(driver.id, created);
    schedule(created);
    run(created, () => sample(created));
  }

  return {
    isRunning: () => state === 'running',
    /** Resume sampling from scratch. Only the next decision sees this answer, never the pane. */
    reply(id, seq, answer) {
      const watch = watches.get(id);
      if (state !== 'running' || watch?.phase !== 'blocked' || watch.revoked || watch.ownerActed
          || watch.driver.question.seq !== seq || isClosing(watch.driver.sessionId)) return false;
      const result = store.reply(id, seq, answer);
      if (!result.applied) return false;
      watch.driver = result.driver;
      rest(watch);
      events.resumed(result.driver, seq, 'reply');
      return true;
    },
    /** The driver at work in a terminal, or null, also while it waits for its owner. One that waits for the next start still counts. */
    driving(sessionId) {
      const driver = watchOf(sessionId)?.driver ?? null;
      return driver === null || driver.question !== null ? null : driver;
    },
    /**
     * Keys that somebody sent to a terminal through CodeDeck, on the desktop or the phone. What a
     * driver types never comes this way. Only what is sent while the owner is asked can be an answer.
     */
    ownerInput(sessionId, data) {
      const watch = watchOf(sessionId);
      if (watch?.phase === 'sending' && !TERMINAL_REPORTS.test(data)) watch.ownerTyped = true;
      if (watch?.phase === 'blocked' && submits(data)) watch.ownerActed = true;
    },
    isDeciding: id => watches.get(id)?.phase === 'deciding',

    /**
     * Takes up the drivers the last process left. A prompt that was under way then is never sent
     * again: the owner is asked about it before anything is watched. Records that cannot be read or
     * written keep the engine off.
     */
    start() {
      if (state !== 'new') throw new Error('terminal driver engine: it was already started');
      let active;
      const { message, reason, input } = askAboutInput();
      try {
        active = store.recoverPending({ message, reason, input });
      } catch (error) {
        events.storageFault({ driverId: error.driverId ?? null, field: error.field ?? 'recovery' }, null);
        throw error;
      }
      state = 'running';
      // Nobody knows any more what was sent or doubted before, so only the owner settles a question from then.
      for (const { driver, interrupted } of active) {
        if (interrupted) logQuestion(driver, input);
        watch(driver, interrupted);
      }
    },

    /** Takes up a driver that was just stored. */
    watch: driver => watch(driver, false),

    /** Switches a driver off and answers `{ applied, driver }` once that is stored. */
    async stopByOwner(id, { traceId = null } = {}) {
      const watched = watches.get(id);
      if (watched !== undefined) {
        revoke(watched);
        await watched.writing;
        if (watches.has(id)) release(watched);
      }
      // Another stop may have failed while this request waited for the same write.
      const fault = faults.get(id);
      const driver = fault?.driver ?? watched?.driver ?? store.get(id);
      if (driver === null) return { applied: false, driver: null };
      const stop = fault?.stop ?? { reason: 'owner', message: null };
      try {
        const result = commitStop(driver, stop, traceId);
        faults.delete(id);
        return result;
      } catch (error) {
        fence(driver, stop, error);
        throw error;
      }
    },

    /** Resolves when no write to this terminal is on its way to tmux. */
    async settled(sessionId) {
      await watchOf(sessionId)?.writing;
    },

    /** The terminal is confirmed gone. An owner's stop that is still being stored keeps its place. */
    sessionClosed(sessionId) {
      const watched = watchOf(sessionId);
      if (watched === undefined || (watched.revoked && state !== 'closed')) return;
      close(watched, sessionEnded());
    },

    /** The terminal could not be closed: its driver goes on, but uses nothing it saw or asked before. */
    sessionKept(sessionId) {
      const watched = watchOf(sessionId);
      if (watched === undefined || watched.revoked) return;
      if (['waiting', 'queued', 'blocked'].includes(watched.phase)) rest(watched);
      else Object.assign(watched, { stale: true, sampling: NO_SAMPLES });
    },

    /** Stores the stops that could not be stored before, or throws: until then no answer about drivers is true. */
    reconcile() {
      for (const [id, { driver, stop }] of faults) {
        const result = commitStop(driver, stop, null);
        faults.delete(id);
        if (result.applied) events.stopped(result.driver, null);
      }
    },

    /**
     * Stops for good, without closing any driver: the next start takes them up. Resolves when the
     * writes already handed to tmux have settled.
     */
    async close() {
      state = 'closed';
      const open = [...watches.values()];
      for (const watched of open) revoke(watched);
      model.close();
      await Promise.all(open.map(watched => watched.writing));
    },
  };
}
