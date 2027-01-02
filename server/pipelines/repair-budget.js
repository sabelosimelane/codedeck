import { checkAuditTiming } from './run-audit.js';

export const REPAIR_BUDGET_STOP = 'Verification and rework budget reached';
export const REPAIR_BUDGET_MS = 180 * 60_000;
const graceStepMs = 30 * 60_000;
const maxGraceSteps = 2;
const begins = new Set(['start', 'resume', 'terminal_reopened', 'input_received', 'send_back', 'continue', 'verifier_ready']);
const ends = new Set(['needs_input', 'approval_requested', 'step_complete', 'loop_back', 'limit_reached', 'error', 'stop', 'interrupted', 'verifier_queued']);
const completed = new Set(['step_complete', 'approve', 'limit_cleared', 'finish_open']);

function convergenceGraceSteps(convergence) {
  if (!convergence || convergence.repeatedRule) return 0;
  const counts = convergence.defectCounts;
  if (!Array.isArray(counts) || counts.length < 2) return 0;
  let shrinking = 0;
  for (let i = counts.length - 1; i > 0; i--) {
    if (Number.isInteger(counts[i]) && Number.isInteger(counts[i - 1]) && counts[i] > 0 && counts[i] < counts[i - 1]) {
      shrinking++;
    } else break;
  }
  // If defects did not shrink (e.g. a new phase opened fresh findings) but zero rules repeated,
  // still grant one grace window so genuine new findings are not cut off mid-flight.
  if (shrinking === 0 && Number.isInteger(counts.at(-1)) && counts.at(-1) > 0) return 1;
  return Math.min(shrinking, maxGraceSteps);
}

// Replay in persisted transition order. A loop begins charging at the verifier,
// then includes work dispatched to repair a finding, even across a restart.
export function repairBudget(events, verifierIndex, at, convergence = null) {
  if (!Array.isArray(events)) throw new TypeError('Invalid repair budget events');
  if (!Number.isInteger(verifierIndex) || verifierIndex < 0 || verifierIndex > 32) throw new TypeError('Invalid repair budget verifierIndex');
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) throw new TypeError('Invalid repair budget at');
  const budgetMs = REPAIR_BUDGET_MS + convergenceGraceSteps(convergence) * graceStepMs;
  let spentMs = 0;
  let activeSince = null;
  let lastObserved = null;
  let repairing = false;
  let awaitingGrant = false;
  for (const event of events) {
    checkAuditTiming(event);
    const { kind, stepIndex, detail, createdAt } = event;
    const time = Date.parse(createdAt);
    const verifying = stepIndex === verifierIndex;
    if (begins.has(kind)) {
      if (kind === 'resume' && awaitingGrant) {
        spentMs = 0;
        awaitingGrant = false;
      }
      // A Continue can launch in place or return to a pending step. In the
      // latter case Start supplies the actual beginning of the work.
      activeSince = verifying || repairing ? time : null;
    }
    if (activeSince !== null) {
      if (ends.has(kind)) {
        // An interruption is recorded on recovery. The last observed event
        // bounds known work before the controller went away.
        const until = kind === 'interrupted' ? lastObserved : time;
        spentMs += Math.max(0, until - activeSince);
        activeSince = null;
      } else {
        lastObserved = time;
      }
    }
    // A passed check settles the work so far. What a later one asks for is counted on its own.
    if (verifying && kind === 'check_passed') spentMs = 0;
    if (verifying && (kind === 'loop_back' || kind === 'limit_reached')) {
      // A fingerprint without findings hands off to planned phase work.
      repairing = !/^[a-f0-9]{64}$/.test(detail);
    }
    if (verifying && completed.has(kind)) repairing = false;
    if (kind === 'stop' && repairing && detail?.startsWith(REPAIR_BUDGET_STOP)) awaitingGrant = true;
  }
  // The revision clock can advance a millisecond beyond wall time on fast writes.
  if (activeSince !== null) spentMs += Math.max(0, Date.parse(at) - activeSince);
  return { spentMs, budgetMs, exceeded: spentMs >= budgetMs };
}
