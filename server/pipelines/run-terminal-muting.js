import path from 'node:path';

const RUN_STATUSES = new Set(['pending', 'running', 'needs_input', 'awaiting_approval', 'limit_paused', 'interrupted', 'stopped', 'error', 'complete']);
const LIVE_STATUSES = new Set(['pending', 'running', 'needs_input', 'awaiting_approval', 'limit_paused']);
const WORKTREE_STATES = new Set(['not_created', 'present', 'removed', 'removal_blocked', 'external', 'released']);

/** The status display owned by one run, based only on its stored state. */
export function planRunTerminalMuting(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) throw new TypeError('run terminal muting: run must be an object');
  if (!RUN_STATUSES.has(run.status)) throw new TypeError(`run terminal muting: status is invalid (${String(run.status)})`);
  if (!Array.isArray(run.steps) || run.steps.length === 0) throw new TypeError('run terminal muting: steps must be a nonempty array');
  if (!Number.isInteger(run.currentStepIndex) || run.currentStepIndex < 0 || run.currentStepIndex >= run.steps.length) {
    throw new TypeError(`run terminal muting: currentStepIndex is invalid (${String(run.currentStepIndex)})`);
  }
  if (!WORKTREE_STATES.has(run.worktreeState)) throw new TypeError(`run terminal muting: worktreeState is invalid (${String(run.worktreeState)})`);
  const sessions = new Set();
  for (const [index, step] of run.steps.entries()) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new TypeError(`run terminal muting: step ${index} must be an object`);
    if (step.sessionId !== null && (typeof step.sessionId !== 'string' || !step.sessionId.trim())) {
      throw new TypeError(`run terminal muting: step ${index} sessionId must be null or nonempty text`);
    }
    if (step.sessionId !== null) sessions.add(step.sessionId);
  }
  const closed = run.worktreeState === 'removed' || run.worktreeState === 'released';
  const live = !closed && LIVE_STATUSES.has(run.status) ? run.steps[run.currentStepIndex].sessionId : null;
  return new Map([...sessions].map(sessionId => [sessionId, closed ? false : sessionId !== live]));
}

const isClosed = run => run.worktreeState === 'removed' || run.worktreeState === 'released';
function timeOf(value, field) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isNaN(time)) throw new TypeError(`run terminal muting: ${field} must be a timestamp (${String(value)})`);
  return time;
}
function requirePlacedRun(run) {
  planRunTerminalMuting(run);
  if (typeof run.id !== 'string' || !run.id.trim()) throw new TypeError('run terminal muting: id must be nonempty text');
  if (run.taskId !== null && (typeof run.taskId !== 'string' || !run.taskId.trim())) throw new TypeError(`run terminal muting: taskId must be null or nonempty text for run ${run.id}`);
  if (typeof run.worktreePath !== 'string' || !path.isAbsolute(run.worktreePath)) throw new TypeError(`run terminal muting: worktreePath must be absolute for run ${run.id}`);
  timeOf(run.createdAt, `createdAt of run ${run.id}`);
}

/**
 * The status display of the terminals that were already open where a run works, such as the one its
 * specification was written in. The run took that work over, so they are muted until it is closed.
 * A terminal opened after the run started is the owner's current work, and one that is a step of an
 * open run belongs to that run: neither is in the answer.
 *
 * @param {{ run: object, runs: object[], terminals: Array<{ sessionId: string, createdAt: string }> }} input
 *   `terminals`: the ones started in the run's worktree, or in any worktree of its task
 */
export function planEarlierTerminalMuting({ run, runs, terminals }) {
  requirePlacedRun(run);
  if (!Array.isArray(runs)) throw new TypeError('run terminal muting: runs must be an array');
  if (!Array.isArray(terminals)) throw new TypeError('run terminal muting: terminals must be an array');
  const others = runs.filter(other => { requirePlacedRun(other); return other.id !== run.id && !isClosed(other); });
  const stepSessions = new Set([run, ...others].flatMap(entry => entry.steps.map(step => step.sessionId)));
  const holding = [...(isClosed(run) ? [] : [run]), ...others.filter(other => (
    other.worktreePath === run.worktreePath || (run.taskId !== null && other.taskId === run.taskId)
  ))];
  const startedAt = timeOf(run.createdAt, 'createdAt');
  const plan = new Map();
  terminals.forEach((terminal, index) => {
    if (!terminal || typeof terminal !== 'object') throw new TypeError(`run terminal muting: terminal ${index} must be an object`);
    if (typeof terminal.sessionId !== 'string' || !terminal.sessionId.trim()) throw new TypeError(`run terminal muting: terminal ${index} sessionId must be nonempty text`);
    const openedAt = timeOf(terminal.createdAt, `createdAt of terminal ${terminal.sessionId}`);
    if (openedAt >= startedAt || stepSessions.has(terminal.sessionId)) return;
    plan.set(terminal.sessionId, holding.some(holder => openedAt < Date.parse(holder.createdAt)));
  });
  return plan;
}

const WORKING_STATUSES = new Set(['pending', 'running']);

/**
 * Whether a terminal is the current step of a run that is still working on its own. Such a run owns
 * the attention signal: its terminal going idle between turns, or while the run confirms a handoff,
 * is not finished work for the owner. A run waiting on the owner says so itself (needs input,
 * awaiting approval, paused), so its terminal then signals as any other.
 */
export function isLiveRunStepSession(runs, sessionId) {
  if (!Array.isArray(runs)) throw new TypeError('live run step: runs must be an array');
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('live run step: sessionId must be nonempty text');
  return runs.some(run => {
    // Validates the run's shape and states; a run it cannot read is a bug, not a terminal to skip.
    planRunTerminalMuting(run);
    const closed = run.worktreeState === 'removed' || run.worktreeState === 'released';
    return !closed && WORKING_STATUSES.has(run.status) && run.steps[run.currentStepIndex].sessionId === sessionId;
  });
}
