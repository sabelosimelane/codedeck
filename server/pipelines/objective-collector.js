/**
 * Turns the run clock and member activity into the receipts of a run's objective.
 * It only observes: a failure is warned about and tried again, and never touches the run.
 */
import { isDevelopmentStep } from '../../shared/pipeline-definitions.mjs';

const PAGE_SIZE = 100;
const INTERVAL_MS = 5000;
const ENDED = new Set(['complete', 'stopped', 'error']);
const VERIFIERS = new Set(['reviewer', 'tester', 'ux reviewer', 'verifier']);
const COORDINATION_WORK = new Set(['reporter', 'split']);

function stepRole(step, intent) {
  if (step.kind === 'setup') return 'setup';
  if (isDevelopmentStep(step)) return 'implementation';
  const role = step.role.trim().toLowerCase();
  if (VERIFIERS.has(role) || step.testCapability || step.reviewCapability) return 'verification';
  if (role === 'investigator' || intent === 'diagnose') return 'diagnosis';
  return 'coordination';
}

const missing = (field, reason) => ({ field, reason });
const identity = body => `${body.source}|${body.sourceId}|${body.phase}`;

function memberUsage(row) {
  if (row.phase === 'opened') {
    return { usage: null, cost: null, gaps: ['endedAt', 'usage', 'cost'].map(field => missing(field, 'The turn is still open')) };
  }
  const gaps = [];
  let usage = null;
  if (row.inputTokens === null && row.outputTokens === null) {
    gaps.push(missing('usage', 'The adapter reported no token counts'));
  } else {
    usage = { basis: 'delta', shared: row.shared === 'tokens' || row.shared === 'both',
      input: row.inputTokens, output: row.outputTokens, cacheRead: null, reasoning: null };
    for (const key of ['input', 'output', 'cacheRead', 'reasoning']) {
      if (usage[key] === null) gaps.push(missing('usage.' + key, 'The adapter did not report it'));
    }
  }
  const cost = row.costUsd === null ? null : { amount: row.costUsd, currency: 'USD' };
  if (cost === null) gaps.push(missing('cost', 'The adapter reported no cost'));
  return { usage, cost, gaps };
}

export function createObjectiveCollector(options) {
  const { runStore, readRunClock, memberActivity, isContainerAgent, now, warn, intervalMs = INTERVAL_MS } = options ?? {};
  const required = (ok, name) => {
    if (!ok) throw new Error(`objective collector: ${name} is required`);
  };
  required(typeof runStore?.get === 'function' && runStore.quality?.objectives, 'runStore');
  required(typeof readRunClock === 'function', 'readRunClock');
  required(typeof memberActivity === 'function', 'memberActivity');
  required(typeof isContainerAgent === 'function', 'isContainerAgent');
  required(typeof now === 'function', 'now');
  required(typeof warn === 'function', 'warn');
  required(Number.isInteger(intervalMs) && intervalMs > 0, 'intervalMs');

  const journal = runStore.quality.objectives;
  const chains = new Map();
  // Ended runs with nothing left open, at the revision they were read at.
  const settled = new Map();
  let timer = null;
  let ticking = null;

  const report = (runId, what, error) => warn(`objective collector: ${now()} run ${runId}: ${what}: ${error.message}`);

  const measurements = objective => objective.records.filter(record => record.kind === 'measurement').map(record => record.body);

  function stepOf(run, index) {
    const step = run.definition.steps[index];
    if (!step) throw new Error(`no step ${index} in the run definition`);
    return step;
  }

  function collectClock(run, objectiveId, intent, known) {
    const rows = readRunClock(run.id);
    for (let i = 0; i < rows.length; i++) {
      const start = rows[i];
      if (start.status !== 'running') continue;
      // Advancing to a pending step leaves the run running. This boundary
      // closes the preceding interval, but the first launch is still ahead.
      if (start.attempt === 0) continue;
      if (start.attempt === null) throw new Error(`run clock row ${start.seq} has no attempt`);
      const sourceId = `run:${run.id}:${start.seq}`;
      const opened = known.get(`host|${sourceId}|opened`);
      // What the opened receipt said stays: the step may have another agent by now.
      const step = opened ? null : stepOf(run, start.step);
      const base = {
        version: 1, objectiveId, sourceId, source: 'host', stepIndex: start.step, attempt: start.attempt,
        container: opened ? opened.container : isContainerAgent(step.agent.launchCommand),
        role: opened ? opened.role : stepRole(step, intent),
        boardId: null, round: null, memberId: null, turn: null, sessionKey: null,
        startedAt: start.at, outcome: null, usage: null, cost: null, supersedes: null,
      };
      const noFigures = [missing('usage', 'The run clock has no token counts'), missing('cost', 'The run clock has no cost')];
      if (!opened) {
        append(run.id, known, { ...base, sourceSeq: start.seq, phase: 'opened', endedAt: null,
          missing: [missing('endedAt', 'The interval is still open'), ...noFigures] });
      }
      const end = rows[i + 1];
      if (end && !known.has(`host|${sourceId}|closed`)) {
        append(run.id, known, { ...base, sourceSeq: end.seq, phase: 'closed', endedAt: end.at, missing: noFigures });
      }
    }
  }

  function append(runId, known, receipt) {
    journal.appendReceipt(runId, receipt);
    known.set(identity(receipt), receipt);
  }

  function memberReceipt(run, objectiveId, intent, row) {
    const { usage, cost, gaps } = memberUsage(row);
    const turnId = `turn:${row.boardId}:${row.round}:${row.memberId}:${row.turn}`;
    const role = COORDINATION_WORK.has(row.work) ? 'coordination' : stepRole(stepOf(run, row.stepIndex), intent);
    return {
      version: 1, objectiveId, sourceId: turnId,
      sourceSeq: row.seq, source: 'member', phase: row.phase, container: false, role,
      stepIndex: row.stepIndex, attempt: row.attempt, boardId: row.boardId, round: row.round, memberId: row.memberId,
      turn: row.turn, sessionKey: row.sessionKey, startedAt: row.startedAt, endedAt: row.endedAt, outcome: row.outcome,
      usage, cost, missing: gaps, supersedes: null,
    };
  }

  async function collectMembers(run, objectiveId, intent, known) {
    let afterSeq = journal.memberHighWater(run.id);
    let hasMore = true;
    while (hasMore) {
      const page = await memberActivity({ workflowRunId: run.id, afterSeq, size: PAGE_SIZE });
      for (const row of page.data) {
        const receipt = memberReceipt(run, objectiveId, intent, row);
        if (!known.has(identity(receipt))) append(run.id, known, receipt);
        afterSeq = row.seq;
      }
      if (page.hasMore && page.data.length === 0) throw new Error('member activity reports more rows but sent none');
      hasMore = page.hasMore;
    }
  }

  async function collect(runId) {
    const objective = journal.read(runId);
    if (objective === null) return;
    const run = runStore.get(runId);
    if (!run) throw new Error('the run of this objective is not stored');
    const intent = objective.records.find(record => record.kind === 'objective')?.body.intent;
    if (!intent) throw new Error('the journal has no objective record');
    const known = new Map(measurements(objective).map(body => [identity(body), body]));
    let failed = false;
    try {
      collectClock(run, objective.objectiveId, intent, known);
    } catch (error) {
      failed = true;
      report(runId, 'run clock', error);
    }
    const hasMembers = [...known.values()].some(body => body.source === 'member' || body.container)
      || run.definition.steps.some(step => step.agent && isContainerAgent(step.agent.launchCommand));
    if (hasMembers) {
      try {
        await collectMembers(run, objective.objectiveId, intent, known);
      } catch (error) {
        failed = true;
        report(runId, 'member activity', error);
      }
    }
    const replaced = new Set([...known.values()].map(body => body.supersedes));
    const open = [...known.values()].some(body => body.phase === 'opened' && !replaced.has(body.sourceId)
      && !known.has(identity({ ...body, phase: 'closed' })));
    if (!failed && !open && ENDED.has(run.status)) settled.set(runId, run.updatedAt);
    else settled.delete(runId);
  }

  function sync(runId) {
    const next = (chains.get(runId) ?? Promise.resolve())
      .then(() => collect(runId))
      .catch(error => report(runId, 'collection', error));
    chains.set(runId, next);
    return next.finally(() => { if (chains.get(runId) === next) chains.delete(runId); });
  }

  async function tick() {
    for (const runId of journal.runIds()) {
      let unchanged = false;
      try {
        unchanged = settled.has(runId) && runStore.get(runId)?.updatedAt === settled.get(runId);
      } catch (error) {
        report(runId, 'run', error);
        continue;
      }
      if (!unchanged) await sync(runId);
    }
  }

  // One tick at a time: a slow adapter must not pile them up.
  function poll() {
    if (ticking) return;
    ticking = tick()
      .catch(error => warn(`objective collector: ${now()} poll failed: ${error.message}`))
      .finally(() => { ticking = null; });
  }

  return {
    sync,
    tick,
    start() {
      if (timer) return;
      timer = setInterval(poll, intervalMs);
      timer.unref?.();
      poll();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
