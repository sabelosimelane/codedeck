/**
 * Between the board of the members, which holds a rule it could not repair, and the owner, who answers:
 * reads what the board recorded into the journal of the run, and hands the stored answers over.
 * An answer keeps its operation, so handing it over again applies it once. A failure is warned about
 * and tried again, and never reaches the run.
 * The owner's decisions about protected questions take the same way. One asked by a step without a board
 * is typed into its terminal, when everything it asked at once is decided.
 */
import { asksOnly, isShown } from '../../shared/owner-questions.mjs';
import { protectsDecisions } from './owner-decisions.js';

const PAGE_SIZE = 50;
const INTERVAL_MS = 5000;
// A run that ended gets no answer: Stop is the owner's own word, and only their Resume takes it back.
const ENDED = new Set(['complete', 'stopped', 'error']);
// How a question about a held rule starts in the terminal.
const BLOCKED = 'Repairblocked';

// A terminal wraps what it shows.
const packed = text => text.replace(/\s+/g, '');
const shownIds = text => [...text.matchAll(/^\s*\d{1,3}[.)]\s*\[(Q[1-9]\d*)\]/gm)].map(match => match[1]);
const GRANTS_NOTHING = 'This answers only the questions it names and grants no access or permission by itself.';
const waits = hold => hold.state === 'open' || hold.state === 'answered';

export function createRecoveryRelay(options) {
  const { runStore, board, resume, typed = () => false, now, warn, intervalMs = INTERVAL_MS } = options ?? {};
  const required = (ok, name) => {
    if (!ok) throw new Error(`recovery relay: ${name} is required`);
  };
  required(typeof runStore?.get === 'function' && runStore.quality?.objectives, 'runStore');
  required(typeof board?.recovery === 'function' && typeof board.recoveryAnswer === 'function', 'board');
  required(typeof resume === 'function', 'resume');
  required(typeof typed === 'function', 'typed');
  required(typeof now === 'function', 'now');
  required(typeof warn === 'function', 'warn');
  required(Number.isInteger(intervalMs) && intervalMs > 0, 'intervalMs');

  const journal = runStore.quality.objectives;
  const imports = new Map();
  const syncs = new Map();
  const warned = new Map();
  // Ended runs that were read to the end, at the revision they were read at.
  const settled = new Map();
  // Operations the board refused, and those the terminal was already given.
  const refused = new Set();
  const resumed = new Set();
  let stopped = false;
  let timer = null;
  let ticking = null;

  function report(runId, error) {
    if (warned.get(runId) === error.message) return;
    warned.set(runId, error.message);
    warn(`recovery relay: ${now()} run ${runId}: ${error.message}`);
  }

  /** One at a time for a run, in the order they were asked for. */
  function inTurn(chains, runId, work) {
    const next = (chains.get(runId) ?? Promise.resolve()).then(work, work);
    chains.set(runId, next);
    const done = () => { if (chains.get(runId) === next) chains.delete(runId); };
    next.then(done, done);
    return next;
  }

  /** The run, or null when it has no board that keeps repair records. */
  function adaptiveRun(runId) {
    if (journal.idOf(runId) === null) return null;
    const run = runStore.get(runId);
    if (!run) throw new Error('the run of this objective is not stored');
    return run.definition.adaptive ? run : null;
  }

  // Apart from handing over: the engine asks for the holds while it may be what `resume` waits for.
  const readBoard = runId => inTurn(imports, runId, async () => {
    let afterSeq = journal.recoveryHighWater(runId);
    let hasMore = true;
    while (hasMore) {
      const page = await board.recovery({ workflowRunId: runId, afterSeq, size: PAGE_SIZE });
      for (const row of page.data) {
        journal.appendRecovery(runId, row);
        afterSeq = row.seq;
      }
      if (page.hasMore && page.data.length === 0) throw new Error('the board reports more records but sent none');
      hasMore = page.hasMore;
    }
  });

  /** Hands over what the board has not confirmed. Returns the answers it took. */
  async function handOver(runId) {
    const taken = [];
    const decisions = journal.pendingDecisions(runId).filter(one => one.boardId !== runId);
    for (const pending of [...journal.pendingAnswers(runId), ...decisions]) {
      const { operationId, questionId, boardId, boardQuestionId, generation, answer, action } = pending;
      if (refused.has(operationId)) continue;
      // Read again each time: the owner may have stopped the run meanwhile.
      if (stopped || ENDED.has(runStore.get(runId).status)) break;
      const { state, reason } = await board.recoveryAnswer({ workflowRunId: runId, boardId, questionId: boardQuestionId, generation, operationId, answer,
        ...(action && { action, questionSeq: pending.sourceSeq }) });
      if (state === 'offline') break;
      if (state === 'conflict') {
        refused.add(operationId);
        warn(`recovery relay: ${now()} run ${runId}: the answer to ${questionId} was not used: ${reason}`);
      } else if (!action) taken.push(pending);
    }
    return taken;
  }

  /** The answered question the terminal of the run still shows, or null. */
  function shownAnswer(run, holds, taken) {
    const asks = run.inputRequest?.questions ? packed(run.inputRequest.questions) : null;
    const protects = protectsDecisions(run);
    // Where single decisions are protected, an answer to a hold is no answer to what is asked beside it.
    const shown = asks === null ? undefined : holds.findLast(hold => (protects ? asksOnly(run.inputRequest, hold) : asks.includes(packed(hold.question))));
    if (shown) return shown.state === 'applied' ? shown : null;
    if (protects && (asks !== null || journal.clarifications(run.id).some(waits))) return null;
    // It cannot be told which question that is. It is this one only when no other is open.
    const [only] = taken;
    if (taken.length !== 1 || holds.some(hold => waits(hold) && hold.questionId !== only.questionId)) return null;
    return asks === null || asks.includes(BLOCKED) ? holds.findLast(hold => hold.questionId === only.questionId) : null;
  }

  /** Lets a terminal go on that still waits for an answer the board has taken. */
  async function goOn(runId, taken) {
    const shown = () => {
      const run = runStore.get(runId);
      if (stopped || run.status !== 'needs_input') return null;
      const hold = shownAnswer(run, journal.holds(runId), taken);
      return hold === null || resumed.has(hold.questionId) ? null : hold;
    };
    if (shown() === null) return;
    // The same words may stand there for a later hold. The board records one before it asks about it.
    await readBoard(runId);
    const hold = shown();
    if (hold === null) return;
    const given = journal.recovery(runId).findLast(({ body }) => body.kind === 'repair_answer' && body.boardId === hold.boardId && body.body.questionId === hold.boardQuestionId);
    // One typed into the terminal has reached it already.
    if (given && given.body.body.via !== 'host') return;
    await resume(runId, hold.answer);
    resumed.add(hold.questionId);
  }

  /**
   * Lets the members go on once a question their terminal shows was decided. The board holds the decision; this text decides nothing.
   * Each board and each step counts its questions from Q1, so the number alone says nothing: the question has to be one of
   * the board at work, asked or put again in the step and attempt that waits, and shown in the words that were decided.
   */
  async function goOnDecided(runId) {
    const run = runStore.get(runId);
    if (stopped || run.status !== 'needs_input' || !run.inputRequest?.questions) return;
    const { attempt } = run.steps[run.currentStepIndex];
    const asked = journal.declared(runId).filter(one => one.boardId !== runId).sort((a, b) => a.askedAs - b.askedAs);
    const applied = journal.clarifications(runId).filter(one => one.boardId === asked.at(-1)?.boardId && one.state === 'applied'
      && one.stepIndex === run.currentStepIndex && isShown(run.inputRequest, one)
      && (one.attempt >= attempt || journal.putIn(runId, one, { stepIndex: run.currentStepIndex, attempt }))
      && one.operationId !== null && !resumed.has(one.operationId));
    if (applied.length === 0) return;
    await resume(runId, `The owner answered ${applied.map(one => one.id).join(', ')}: the board has it. Go on with what is no longer held. ${GRANTS_NOTHING}`);
    for (const { operationId } of applied) resumed.add(operationId);
  }

  /** Types the decisions a step without a board waits for; `resume` refuses when the step no longer declares what was decided. A decision it was given before a crash is only confirmed. */
  async function tellStep(runId) {
    const waiting = journal.pendingDecisions(runId).filter(one => one.boardId === runId);
    if (waiting.length === 0 || stopped) return;
    const run = runStore.get(runId);
    if (run.status !== 'needs_input') {
      for (const { operationId } of waiting) if (typed(runId, operationId)) journal.acknowledge(runId, operationId);
      return;
    }
    if (!run.inputRequest?.questions) return;
    const ids = shownIds(run.inputRequest.questions);
    const told = waiting.filter(one => one.stepIndex === run.currentStepIndex && ids.includes(one.id));
    const open = journal.clarifications(runId).some(one => one.boardId === runId && one.state === 'open' && ids.includes(one.id));
    if (told.length === 0 || open) return;
    const lines = told.map(({ id, generation, operationId, answer }) => `[${id}] (version ${generation}, decision ${operationId}): ${answer}`);
    await resume(runId, `The owner decided:\n${lines.join('\n')}\n${GRANTS_NOTHING}`);
    for (const { operationId } of told) journal.acknowledge(runId, operationId);
  }

  const sync = runId => inTurn(syncs, runId, async () => {
    try {
      const run = adaptiveRun(runId);
      if (run === null) return;
      await readBoard(runId);
      const taken = await handOver(runId);
      if (taken.length > 0 || journal.pendingAnswers(runId).length > 0 || journal.pendingDecisions(runId).length > 0) await readBoard(runId);
      await goOn(runId, taken);
      await goOnDecided(runId);
      await tellStep(runId);
      warned.delete(runId);
      if (ENDED.has(run.status)) settled.set(runId, run.updatedAt);
      else settled.delete(runId);
    } catch (error) {
      report(runId, error);
    }
  });

  async function tick() {
    for (const runId of journal.runIds()) {
      let unchanged = false;
      try {
        unchanged = settled.has(runId) && runStore.get(runId)?.updatedAt === settled.get(runId);
      } catch (error) {
        report(runId, error);
        continue;
      }
      if (!unchanged) await sync(runId);
    }
  }

  // One tick at a time: a slow program must not pile them up.
  function poll() {
    if (ticking) return;
    ticking = tick()
      .catch(error => warn(`recovery relay: ${now()} poll failed: ${error.message}`))
      .finally(() => { ticking = null; });
  }

  return {
    sync,
    /** Called when an answer was stored, so that it does not wait for the next tick. */
    deliver: sync,
    tick,
    /** The holds the owner still has to answer, or whose answer the board has not taken. Read anew; throws when it cannot be known. */
    async openHolds(runId) {
      if (adaptiveRun(runId) === null) return [];
      await readBoard(runId);
      return journal.holds(runId).filter(waits);
    },
    /** The questions the board has put and nobody answered or closed, technical ones too. Read anew. */
    async openQuestions(runId) {
      if (adaptiveRun(runId) === null) return [];
      await readBoard(runId);
      return journal.declared(runId).filter(one => one.boardId !== runId && waits(one));
    },
    start() {
      if (timer) return;
      stopped = false;
      timer = setInterval(poll, intervalMs);
      timer.unref?.();
      poll();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      timer = null;
    },
  };
}
