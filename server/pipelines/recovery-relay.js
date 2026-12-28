/**
 * Between the board of the members, which holds a rule it could not repair, and the owner, who answers:
 * reads what the board recorded into the journal of the run, and hands the stored answers over.
 * An answer keeps its operation, so handing it over again applies it once. A failure is warned about
 * and tried again, and never reaches the run.
 */
const PAGE_SIZE = 50;
const INTERVAL_MS = 5000;
// A run that ended gets no answer: Stop is the owner's own word, and only their Resume takes it back.
const ENDED = new Set(['complete', 'stopped', 'error']);
// How a question about a held rule starts in the terminal.
const BLOCKED = 'Repairblocked';

// A terminal wraps what it shows.
const packed = text => text.replace(/\s+/g, '');
const waits = hold => hold.state === 'open' || hold.state === 'answered';

export function createRecoveryRelay(options) {
  const { runStore, board, resume, now, warn, intervalMs = INTERVAL_MS } = options ?? {};
  const required = (ok, name) => {
    if (!ok) throw new Error(`recovery relay: ${name} is required`);
  };
  required(typeof runStore?.get === 'function' && runStore.quality?.objectives, 'runStore');
  required(typeof board?.recovery === 'function' && typeof board.recoveryAnswer === 'function', 'board');
  required(typeof resume === 'function', 'resume');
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
    for (const pending of journal.pendingAnswers(runId)) {
      const { operationId, questionId, boardId, boardQuestionId, generation, answer } = pending;
      if (refused.has(operationId)) continue;
      // Read again each time: the owner may have stopped the run meanwhile.
      if (stopped || ENDED.has(runStore.get(runId).status)) break;
      const { state, reason } = await board.recoveryAnswer({ workflowRunId: runId, boardId, questionId: boardQuestionId, generation, operationId, answer });
      if (state === 'offline') break;
      if (state === 'conflict') {
        refused.add(operationId);
        warn(`recovery relay: ${now()} run ${runId}: the answer to ${questionId} was not used: ${reason}`);
      } else taken.push(pending);
    }
    return taken;
  }

  /** The answered question the terminal of the run still shows, or null. */
  function shownAnswer(run, holds, taken) {
    const asks = run.inputRequest?.questions ? packed(run.inputRequest.questions) : null;
    const shown = asks === null ? undefined : holds.findLast(hold => asks.includes(packed(hold.question)));
    if (shown) return shown.state === 'applied' ? shown : null;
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

  const sync = runId => inTurn(syncs, runId, async () => {
    try {
      const run = adaptiveRun(runId);
      if (run === null) return;
      await readBoard(runId);
      const taken = await handOver(runId);
      if (taken.length > 0 || journal.pendingAnswers(runId).length > 0) await readBoard(runId);
      await goOn(runId, taken);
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
