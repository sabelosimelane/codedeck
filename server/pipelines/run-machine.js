/**
 * Pure reducer for pipeline run / step statuses (Spec §5) and owner-action
 * flags (Spec §8.8).
 */
import { STOP_REASONS, isVerificationStop } from '../../shared/resume-cause.mjs';
import { countedRounds, phaseBudgetProblem } from '../../shared/pipeline-definitions.mjs';
import { PASS_CEILING, roundLimitErrors } from '../../shared/round-limits.mjs';

const STOPPABLE = new Set(['pending', 'running', 'needs_input', 'limit_paused', 'awaiting_approval', 'interrupted']);
const RESUMABLE = new Set(['interrupted', 'stopped', 'error']);
const RESUME_WORKTREE = new Set(['not_created', 'present', 'external']);
const CLEANUP_STATUS = new Set(['complete', 'stopped', 'error', 'interrupted']);
// Cleanup of an `external` worktree only releases it from the run; see run-engine cleanupWorktree.
const CLEANUP_WORKTREE = new Set(['not_created', 'present', 'removal_blocked', 'external']);
const ACTIVE_STEP = new Set(['pending', 'launching', 'running', 'needs_input', 'interrupted', 'stopped', 'failed']);

export function progressForAgent(progress, oldAgent, newAgent) {
  const sameAgent = newAgent.id === oldAgent.id && newAgent.launchCommand === oldAgent.launchCommand;
  if (sameAgent && newAgent.assignment?.source !== 'override') return progress;
  const { quotaBlocked, ...updated } = progress;
  if (!progress.sessionId || sameAgent) return updated;
  return { ...updated, sessionId: null, priorSessionIds: [...progress.priorSessionIds, progress.sessionId] };
}

function applyQueuedAgent(run, index, newRound = false) {
  const step = run.definition?.steps[index];
  if (!step?.nextAgent || (step.nextAgentRound && !newRound)) return false;
  const { nextAgent, nextAgentRound, ...previous } = step;
  const steps = [...run.definition.steps];
  steps[index] = { ...previous, agent: nextAgent };
  run.definition = { ...run.definition, steps };
  run.steps[index] = progressForAgent(run.steps[index], step.agent, nextAgent);
  return true;
}

function clone(run) {
  return {
    ...run,
    steps: run.steps.map(s => ({
      ...s,
      priorSessionIds: Array.isArray(s.priorSessionIds) ? [...s.priorSessionIds] : [],
    })),
  };
}

function currentStep(run) {
  return run.steps[run.currentStepIndex];
}

function illegal(from, type) {
  throw new Error(`illegal transition: ${from} + ${type}`);
}

function finishStep(step, at) {
  step.finishedAt = at ?? step.finishedAt ?? null;
}

// A step is working from the moment it is started until it completes, asks for input or approval,
// reaches its limit, loops back, fails or is stopped. Time spent waiting for the owner is not work.
const WORKING_STEP = new Set(['launching', 'running']);

/**
 * Adds the stretch a working step has just ended to the time it has worked in all. Called
 * before the step's status changes, and only for a step that was working: the time a step
 * lay interrupted, waited for input or approval, or waited for its next round is not work.
 */
function addWorkedTime(step, at) {
  if (!Number.isInteger(step.elapsedMs) || step.elapsedMs < 0) throw new Error('step time: elapsedMs must be an integer ≥ 0');
  if (typeof step.startedAt !== 'string' || Number.isNaN(Date.parse(step.startedAt))) throw new Error('step time: a working step must have a start time');
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new Error('step time: the event must say when it happened');
  const worked = Date.parse(at) - Date.parse(step.startedAt);
  if (worked < 0) throw new Error('step time: the step ends before it started');
  step.elapsedMs += worked;
}

function applyStart(run, event) {
  const step = currentStep(run);
  if (run.status === 'pending') {
    if (step.status !== 'pending') illegal(`step:${step.status}`, event.type);
    run.status = 'running';
  } else if (run.status === 'running') {
    if (step.status !== 'pending') illegal(`step:${step.status}`, event.type);
  } else {
    illegal(run.status, event.type);
  }
  step.status = 'launching';
  step.attempt = (step.attempt ?? 0) + 1;
  if (event.at) step.startedAt = event.at;
  step.finishedAt = null;
  return run;
}

function applyStepRunning(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'launching') illegal(`step:${step.status}`, event.type);
  step.status = 'running';
  // What the check that starts here covers (planned-checks.js); the engine drops it with the check's record.
  if (event.check !== undefined) step.check = event.check;
  return run;
}

/**
 * The step's todo has more open phases than its saved pass limit covers: the run's own copy of
 * the limit is raised before the step is prompted. It is never lowered, and with the passes the
 * owner granted it stays within the most a step may run.
 */
function applyPassLimit(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running') illegal(`step:${step.status}`, event.type);
  const repeat = run.definition?.steps[run.currentStepIndex]?.repeat;
  if (repeat?.mode !== 'until_complete') throw new Error('pass_limit event: only a step that repeats until complete has a pass limit');
  if (!Number.isInteger(event.max) || event.max <= repeat.max || event.max + (step.extraRounds ?? 0) > PASS_CEILING) {
    throw new Error(`pass_limit event: max must be a whole number above ${repeat.max} and, with the granted passes, at most ${PASS_CEILING}`);
  }
  run.definition = { ...run.definition, steps: run.definition.steps.map((item, index) =>
    index === run.currentStepIndex ? { ...item, repeat: { ...repeat, max: event.max } } : item) };
  return run;
}

function applyNeedsInput(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running' && step.status !== 'launching') {
    illegal(`step:${step.status}`, event.type);
  }
  // What the agent asked: an object when it signalled NEEDS_INPUT, null for a launch dialog.
  if (event.inputRequest === undefined) throw new Error('needs_input event: inputRequest is required');
  if (event.at !== undefined) {
    addWorkedTime(step, event.at);
    step.startedAt = null;
  }
  run.status = 'needs_input';
  step.status = 'needs_input';
  run.inputRequest = event.inputRequest;
  return run;
}

function applyInputReceived(run, event) {
  if (run.status !== 'needs_input') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'needs_input') illegal(`step:${step.status}`, event.type);
  if (event.at !== undefined) {
    if (typeof event.at !== 'string' || Number.isNaN(Date.parse(event.at))) {
      throw new Error('step time: the event must say when it happened');
    }
    step.startedAt = event.at;
  }
  run.status = 'running';
  step.status = 'running';
  return run;
}

// Only a one-pass handoff to a pending verifier can close after a repair evidence error.
// The engine must separately authenticate the signal, plan, note and proof.
export function repairHandoffToken(run) {
  if (run.status !== 'error' || run.purpose !== 'work') return null;
  const index = run.currentStepIndex;
  const step = currentStep(run);
  const def = run.definition?.steps[index];
  const repeat = run.definition?.steps[index+1]?.repeat;
  if (step.status !== 'failed' || step.attempt < 2 ||
      def?.repeat?.mode !== 'once' || def.approval !== false || def.nextAgent ||
      repeat?.mode !== 'loop_back' || repeat.toStepIndex !== index || run.steps[index+1]?.status !== 'pending') return null;
  if (step.iteration === 0 && run.error === 'Repair transfer requires unchanged original source') return 'control';
  if (step.iteration !== 1) return null;
  if (/^Give a distinct passing test or case for REGRESSION \d+ .+ \| control$/.test(run.error)) return 'control';
  return /^Repair proof: missing red receipt for ([PF][a-f0-9]{8}_[a-f0-9]{64})$/.exec(run.error)?.[1] ?? null;
}

function applyStepComplete(run, event, approved = false) {
  if (Object.hasOwn(event,'recheckedAttempt')) {
    const step = currentStep(run);
    if (approved || !repairHandoffToken(run) || step.attempt !== event.recheckedAttempt || step.iteration !== event.pass)
      illegal(run.status,event.type);
    run.status = 'running';
    run.error = null;
    run.finishedAt = null;
    step.status = 'running';
    // The error transition already accounted for this attempt's worked time.
    approved = true;
  }
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running') illegal(`step:${step.status}`, event.type);
  // An approved step ended its work when it asked for approval.
  if (!approved) addWorkedTime(step, event.at);
  step.status = 'complete';
  finishStep(step, event.at);
  const last = run.currentStepIndex >= run.steps.length - 1;
  if (last) {
    run.status = 'complete';
    run.finishedAt = event.at ?? run.finishedAt ?? null;
    run.error = null;
  } else {
    run.currentStepIndex += 1;
  }
  return run;
}

function applyApprovalRequested(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running') illegal(`step:${step.status}`, event.type);
  addWorkedTime(step, event.at);
  step.status = 'awaiting_approval';
  finishStep(step, event.at);
  run.status = 'awaiting_approval';
  return run;
}

function applyApprove(run, event) {
  if (run.status !== 'awaiting_approval') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'awaiting_approval') illegal(`step:${step.status}`, event.type);
  run.status = 'running';
  step.status = 'running';
  return applyStepComplete(run, event, true);
}

/**
 * The closing verification step was paused at its limit, and the engine has since found
 * nothing left that blocks its exit (the owner deferred what was open, on the same files).
 * The step completes exactly as it would have on its COMPLETE signal: no round is spent.
 */
function applyLimitCleared(run, event) {
  if (run.status !== 'limit_paused') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'limit_reached') illegal(`step:${step.status}`, event.type);
  checkGrant(run, event);
  run.status = 'running';
  step.status = 'running';
  // The step ended its work when it reached its limit.
  return applyStepComplete(run, event, true);
}

function applySendBack(run, event) {
  if (run.status !== 'awaiting_approval') illegal(run.status, event.type);
  const switched = applyQueuedAgent(run, run.currentStepIndex);
  const step = currentStep(run);
  if (step.status !== 'awaiting_approval') illegal(`step:${step.status}`, event.type);
  if (typeof event.newTerminal !== 'boolean') throw new Error('send_back event: newTerminal must be true or false');
  if (event.newTerminal || switched) {
    if (step.sessionId) step.priorSessionIds = [...step.priorSessionIds, step.sessionId];
    step.sessionId = null;
  } else if (!step.sessionId) throw new Error('send_back event: a step without a terminal needs a new one');
  step.status = 'launching';
  step.attempt += 1;
  step.iteration = 0;
  step.finishedAt = null;
  step.startedAt = event.at ?? step.startedAt;
  run.status = 'running';
  return run;
}

/**
 * The current step finished a pass with work left and sends the run back to an earlier
 * step: one round of the loop is done. Every step of the loop becomes pending again and
 * keeps its terminal; the caller decides whether another round is allowed. `checkPassed` says that
 * the round was a planned check that passed: it is counted, so that the overall ceiling leaves it out.
 */
function applyLoopBack(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running') illegal(`step:${step.status}`, event.type);
  const { toStepIndex } = event;
  const retryTest = event.retryTest === true && run.definition?.closureCapability === 'delivery-v1'
    && run.definition.steps[run.currentStepIndex].testCapability === 'test-v1';
  if (!Number.isInteger(toStepIndex) || toStepIndex < 0 || toStepIndex > run.currentStepIndex || (toStepIndex === run.currentStepIndex && !retryTest)) {
    throw new Error('loop_back event: toStepIndex must be the index of an earlier step');
  }
  if (Object.hasOwn(event, 'checkPassed') && typeof event.checkPassed !== 'boolean') {
    throw new Error('loop_back event: checkPassed must be true or false');
  }
  if (Object.hasOwn(event, 'phaseBudget')) step.phaseBudget = checkedPhaseBudget(event);
  step.limit = null;
  step.roundsCompleted += 1;
  if (event.checkPassed) step.checksPassed = (step.checksPassed ?? 0) + 1;
  addWorkedTime(step, event.at);
  for (let index = toStepIndex; index <= run.currentStepIndex; index += 1) {
    const looped = run.steps[index];
    looped.status = 'pending';
    looped.iteration = 0;
    looped.finishedAt = null;
  }
  for (let index = toStepIndex; index <= run.currentStepIndex; index += 1) applyQueuedAgent(run, index, true);
  run.currentStepIndex = toStepIndex;
  return run;
}

function checkedPhaseBudget(event) {
  const problem = phaseBudgetProblem(event.phaseBudget);
  if (problem !== null) throw new Error(`${event.type} event: ${problem} is invalid`);
  return event.phaseBudget === null ? null : { ...event.phaseBudget };
}

function applyLimitReached(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running') illegal(`step:${step.status}`, event.type);
  const loops = run.definition?.steps[run.currentStepIndex]?.repeat?.mode === 'loop_back';
  if ((loops || Object.hasOwn(event, 'limit')) && !['phase', 'overall'].includes(event.limit)) {
    throw new Error('limit_reached event: limit must be phase or overall');
  }
  if (Object.hasOwn(event, 'phaseBudget')) step.phaseBudget = checkedPhaseBudget(event);
  step.limit = event.limit ?? null;
  if (step.limit === 'phase' && !step.phaseBudget) throw new Error('limit_reached event: a phase limit needs a phase budget');
  addWorkedTime(step, event.at);
  step.status = 'limit_reached';
  finishStep(step, event.at);
  run.status = 'limit_paused';
  return run;
}

function applyError(run, event) {
  if (!['pending', 'running', 'needs_input', 'limit_paused'].includes(run.status)) {
    illegal(run.status, event.type);
  }
  const message = typeof event.error === 'string' ? event.error : '';
  const step = currentStep(run);
  if (['launching', 'running', 'needs_input', 'limit_reached'].includes(step.status)) {
    if (WORKING_STEP.has(step.status)) addWorkedTime(step, event.at);
    step.status = 'failed';
    finishStep(step, event.at);
  }
  run.status = 'error';
  run.error = message;
  run.finishedAt = event.at ?? run.finishedAt ?? null;
  run.stopReason = null;
  return run;
}

function applyStop(run, event) {
  if (!STOPPABLE.has(run.status)) illegal(run.status, event.type);
  if (event.reason !== undefined && !STOP_REASONS.includes(event.reason)) throw new Error('stop event: reason must be one of ' + STOP_REASONS.join(', '));
  const reason = event.reason ?? 'user';
  const ownerChecks = checkedOwnerChecks(event, reason);
  const step = currentStep(run);
  // Spec §8.6: paused step stays limit_reached either way.
  if (step.status !== 'limit_reached' && (ACTIVE_STEP.has(step.status) || step.status === 'awaiting_approval')) {
    if (WORKING_STEP.has(step.status)) addWorkedTime(step, event.at);
    step.status = 'stopped';
    finishStep(step, event.at);
  }
  if (reason === 'active_time_budget' || Object.hasOwn(event, 'progressDetail')) {
    if (!isVerificationStop(reason) || typeof event.progressDetail !== 'string' || !event.progressDetail.trim()) {
      throw new Error('stop event: progressDetail requires a nonempty verification stop explanation');
    }
    step.detail = event.progressDetail;
  }
  if (ownerChecks) step.ownerChecks = ownerChecks;
  else delete step.ownerChecks;
  run.status = 'stopped';
  run.stopReason = reason;
  run.error = null;
  run.finishedAt = event.at ?? run.finishedAt ?? null;
  return run;
}

/**
 * The checks a closing step is paused on because only the owner can settle them: carried by
 * a no_progress stop alone, since no further round can produce them.
 */
function checkedOwnerChecks(event, reason) {
  if (!Object.hasOwn(event, 'ownerChecks')) return null;
  const ids = event.ownerChecks;
  if (reason !== 'no_progress') throw new Error('stop event: ownerChecks belong to a no_progress stop only');
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 256)) {
    throw new Error('stop event: ownerChecks must be 1 to 200 distinct non-empty check IDs');
  }
  return [...ids];
}

/**
 * The owner settled every check a closing step was paused on: the step closes as it stood,
 * with no further pass, and the run moves on or completes.
 */
function applyOwnerChecksSettled(run, event) {
  const step = currentStep(run);
  if (run.status !== 'stopped' || run.stopReason !== 'no_progress') illegal(run.status, event.type);
  if (step.status !== 'stopped' || !Array.isArray(step.ownerChecks)) illegal(`step:${step.status}`, event.type);
  delete step.ownerChecks;
  run.status = 'running';
  run.stopReason = null;
  run.finishedAt = null;
  step.status = 'running';
  return applyStepComplete(run, event, true);
}

/**
 * Whether a Continue grant names the pause on screen: its step and completed rounds (without passed checks, as the run view shows them), the grants
 * already taken there (which tell two pauses of an until_complete step apart) and, at a phase
 * limit, the rounds already granted to the phase, which such a grant must name.
 */
export function grantNamesPause(grant, run) {
  const step = run.steps[run.currentStepIndex];
  const extraMatches = grant?.extraRounds === undefined || grant.extraRounds === (step.extraRounds ?? 0);
  const phaseMatches = step.limit === 'phase'
    ? grant?.phaseGranted === step.phaseBudget.granted
    : grant?.phaseGranted === undefined || grant.phaseGranted === (step.phaseBudget?.granted ?? 0);
  return Number.isInteger(grant?.stepIndex) && Number.isInteger(grant?.roundsCompleted) && extraMatches && phaseMatches
    && grant.stepIndex === run.currentStepIndex && grant.roundsCompleted === countedRounds(step);
}

function checkGrant(run, event) {
  const { grant } = event;
  if (grant === undefined) return;
  if (!grantNamesPause(grant, run)) throw new Error('continue event: the grant names a pause that is no longer current');
}

/**
 * The owner grants exactly one more round (or pass) for the pause on screen: the run
 * goes back to work instead of accepting the limit. A loop resumes at its configured
 * target, any other repeat relaunches its own step, and a queued replacement keeps its
 * promised turn on the affected step. The step's grant count grows by one, so the cap
 * pauses again after the extra round instead of completing unfinished work.
 */
function applyContinue(run, event) {
  if (run.status !== 'limit_paused') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'limit_reached') illegal(`step:${step.status}`, event.type);
  checkGrant(run, event);
  const repeat = run.definition?.steps[run.currentStepIndex]?.repeat;
  // At a phase limit the phase gets its rounds again; at any other limit the step gets one more.
  const phaseGrant = step.limit === 'phase';
  if (phaseGrant && !Number.isInteger(repeat?.roundsPerPhase)) throw new Error('continue event: a phase limit needs rounds per phase');
  const extraRounds = (step.extraRounds ?? 0) + (phaseGrant ? 0 : 1);
  if (repeat?.mode === 'until_complete' && repeat.max + extraRounds > PASS_CEILING)
    throw new Error(`continue event: max plus extraRounds must be at most ${PASS_CEILING}`);
  if (repeat?.mode === 'loop_back' && !phaseGrant && extraRounds > 100)
    throw new Error('continue event: extraRounds must be at most 100');
  // Consume the closing round once. Upgrading the policy replaces the old grant,
  // without rewriting any earlier audit record or changing the launch identity.
  if (Object.hasOwn(event, 'roundLimits')) {
    const [issue] = roundLimitErrors(event.roundLimits);
    if (issue) throw new Error('continue event: ' + issue.field + ' ' + issue.message);
    if (countedRounds(step) + 1 >= event.roundLimits.max + extraRounds)
      throw new Error('continue event: roundLimits.max must allow another round');
    if (!phaseGrant || step.phaseBudget.position !== 0 || repeat.noProgressRounds !== undefined)
      throw new Error('Only a legacy Final checks pause can adopt round limits');
    run.definition = { ...run.definition, steps: run.definition.steps.map((item, index) =>
      index === run.currentStepIndex ? { ...item, repeat: { ...repeat, ...event.roundLimits } } : item) };
  }
  const phaseBudget = phaseGrant && !event.roundLimits ? { ...step.phaseBudget, granted: step.phaseBudget.granted + repeat.roundsPerPhase } : (step.phaseBudget ?? null);
  if (phaseGrant && phaseBudget.granted > 100)
    throw new Error('continue event: phaseBudget.granted must be at most 100');
  // At a pass limit the step has run every pass it was allowed; the granted attempt starts after them.
  const passesRun = repeat?.mode === 'until_complete' ? repeat.max + (step.extraRounds ?? 0) : 0;
  if (applyQueuedAgent(run, run.currentStepIndex)) {
    const next = currentStep(run);
    run.status = 'running';
    next.status = 'launching';
    next.attempt += 1;
    // The replacement's turn is the granted round or pass: the capped round counts as
    // done and the pass count carries on, so a further request pauses again.
    if (repeat?.mode === 'loop_back') next.roundsCompleted += 1;
    next.iteration = passesRun;
    next.extraRounds = extraRounds;
    if (repeat?.mode === 'loop_back') {
      next.phaseBudget = phaseBudget;
      next.limit = null;
    }
    next.startedAt = event.at;
    next.finishedAt = null;
    return run;
  }
  if (repeat?.mode === 'loop_back') {
    let { toStepIndex } = repeat;
    if (!Number.isInteger(toStepIndex) || toStepIndex < 0 || toStepIndex >= run.currentStepIndex) {
      throw new Error('continue event: a loop grants its configured target only');
    }
    if (event.retryTest === true && run.definition.closureCapability === 'delivery-v1'
        && run.definition.steps[run.currentStepIndex].testCapability === 'test-v1') {
      toStepIndex = run.currentStepIndex;
    }
    step.extraRounds = extraRounds;
    step.phaseBudget = phaseBudget;
    step.limit = null;
    // The capped round ended with work left, like a loop-back: count it, so the raised
    // cap allows exactly one more round (or, at a phase limit, the phase's rounds again).
    step.roundsCompleted += 1;
    for (let index = toStepIndex; index <= run.currentStepIndex; index += 1) {
      const looped = run.steps[index];
      looped.status = 'pending';
      looped.iteration = 0;
      looped.finishedAt = null;
    }
    for (let index = toStepIndex; index <= run.currentStepIndex; index += 1) applyQueuedAgent(run, index, true);
    run.currentStepIndex = toStepIndex;
    run.status = 'running';
    return run;
  }
  if (repeat?.mode !== 'until_complete') throw new Error('continue event: only a capped repeat can grant another round');
  step.extraRounds = extraRounds;
  step.status = 'launching';
  step.attempt += 1;
  // The pass count carries on: the workflow starts after the passes already run, so the
  // raised limit allows exactly one more pass.
  step.iteration = passesRun;
  step.startedAt = event.at;
  step.finishedAt = null;
  run.status = 'running';
  return run;
}

/**
 * The agent of the running step took no input, so its terminal was started again: the step
 * relaunches its agent there as a new attempt. It never stopped working, so its clock runs on.
 */
function applyAgentRestarted(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running') illegal(`step:${step.status}`, event.type);
  if (!step.sessionId) throw new Error('agent_restarted event: the step has no terminal to restart its agent in');
  step.status = 'launching';
  step.attempt = (step.attempt ?? 0) + 1;
  step.iteration = 0;
  step.finishedAt = null;
  return run;
}

/**
 * Whether the owner may finish the run with its open items: a delivery run halted at its
 * closing verification step, at a limit, because no further round made progress, or by the
 * owner's own Stop. Only where that step is the last: a step after it (Commit) is refused its
 * entry while the closing decision is blocked. No agent and no automatic path can take this exit.
 */
function finishOpenAllowed(run) {
  if (run.purpose === 'eval' || run.definition?.closureCapability !== 'delivery-v1') return false;
  if (!run.definition.steps?.[run.currentStepIndex]?.testCapability) return false;
  if (run.currentStepIndex !== run.steps.length - 1) return false;
  const step = run.steps?.[run.currentStepIndex];
  if (!step) return false;
  if (run.status === 'limit_paused') return step.status === 'limit_reached';
  return run.status === 'stopped' && (isVerificationStop(run.stopReason) || run.stopReason === 'user') && ['stopped', 'limit_reached'].includes(step.status);
}

/**
 * The owner finished the run with items still open: the closing step ends as it stood, marked
 * as ended at its limit so the run never reads as verified, and the run completes.
 */
function applyFinishOpen(run, event) {
  if (!finishOpenAllowed(run)) illegal(run.status, event.type);
  const step = currentStep(run);
  delete step.ownerChecks;
  step.status = 'limit_accepted';
  run.status = 'complete';
  run.finishedAt = event.at ?? run.finishedAt ?? null;
  run.stopReason = null;
  run.error = null;
  return run;
}

function applyResume(run, event) {
  if (!RESUMABLE.has(run.status)) illegal(run.status, event.type);
  if (!RESUME_WORKTREE.has(run.worktreeState)) illegal(`worktree:${run.worktreeState}`, event.type);
  if (typeof event.newTerminal !== 'boolean') {
    throw new Error('resume event: newTerminal must be true or false');
  }
  const switched = applyQueuedAgent(run, run.currentStepIndex);
  const step = currentStep(run);
  // The step goes back to its own terminal, where its agent is cleared before the prompt is
  // sent again. It gets a new terminal only when the caller found that one unusable.
  if (event.newTerminal || switched) {
    if (step.sessionId) {
      step.priorSessionIds = [...(step.priorSessionIds || []), step.sessionId];
      step.sessionId = null;
    }
  } else if (!step.sessionId) {
    throw new Error('resume event: a step without a terminal needs a new one');
  }
  step.status = 'launching';
  if (!step.quotaRestartPending) {
    step.attempt = (step.attempt ?? 0) + 1;
    step.iteration = 0;
  }
  delete step.quotaBlocked;
  delete step.ownerChecks;
  if (isVerificationStop(run.stopReason) && step.detail) step.detail = null;
  step.finishedAt = null;
  if (event.at) step.startedAt = event.at;
  run.status = 'running';
  run.stopReason = null;
  run.error = null;
  run.finishedAt = null;
  return run;
}

/** The step's terminal died with its tmux server and is opened again without the owner: a Resume by CodeDeck. */
function applyTerminalReopened(run, event) {
  if (run.status !== 'stopped' || run.stopReason !== 'terminal') illegal(run.status, event.type);
  return applyResume(run, event);
}

function applyAgentSwitched(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const previous = currentStep(run);
  if (previous.status !== 'running' || !applyQueuedAgent(run, run.currentStepIndex)) {
    illegal(`step:${previous.status}`, event.type);
  }
  const step = currentStep(run);
  addWorkedTime(step, event.at);
  step.status = 'launching';
  step.attempt += 1;
  step.startedAt = event.at;
  return run;
}

function applyQuotaTakeover(run, event) {
  if (run.status !== 'running') illegal(run.status, event.type);
  const step = currentStep(run);
  if (step.status !== 'running') illegal(`step:${step.status}`, event.type);
  if (!Number.isSafeInteger(event.pass) || event.pass < 1 || step.iteration !== event.pass) throw new Error('quota_takeover event: pass must match the running iteration');
  addWorkedTime(step, event.at);
  step.status = 'launching';
  step.attempt += 1;
  step.iteration -= 1;
  step.startedAt = event.at;
  step.quotaRestartPending = true;
  return run;
}

const HANDLERS = {
  start: applyStart,
  step_running: applyStepRunning,
  pass_limit: applyPassLimit,
  needs_input: applyNeedsInput,
  input_received: applyInputReceived,
  step_complete: applyStepComplete,
  approval_requested: applyApprovalRequested,
  approve: applyApprove,
  send_back: applySendBack,
  loop_back: applyLoopBack,
  limit_reached: applyLimitReached,
  limit_cleared: applyLimitCleared,
  error: applyError,
  stop: applyStop,
  continue: applyContinue,
  resume: applyResume,
  terminal_reopened: applyTerminalReopened,
  owner_checks_settled: applyOwnerChecksSettled,
  finish_open: applyFinishOpen,
  agent_restarted: applyAgentRestarted,
  agent_switched: applyAgentSwitched,
  quota_takeover: applyQuotaTakeover,
};

/**
 * @param {object} state — run-shaped object (status, steps, currentStepIndex, …)
 * @param {{ type: string, at?: string|null, error?: string, reason?: string }} event
 * @returns {object} new state (never mutates `state`)
 */
export function applyEvent(state, event) {
  const type = event?.type;
  if (typeof type !== 'string' || !Object.hasOwn(HANDLERS, type))
    throw new Error('unknown event: type must name a supported workflow event');
  const next = HANDLERS[type](clone(state), event);
  // A request belongs to the wait it was made in.
  if (next.status !== 'needs_input') next.inputRequest = null;
  if (next.status === 'complete' && next.definition?.steps.some(step => step.nextAgent)) {
    next.definition = { ...next.definition, steps: next.definition.steps.map(({ nextAgent, nextAgentRound, ...step }) => step) };
  }
  return next;
}

/**
 * Owner-action flags for a run view (Spec §8.8).
 * @returns {{ stop: boolean, resume: boolean, continue: boolean, cleanup: boolean, answer: boolean }}
 */
export function computeActions(run) {
  const status = run.status;
  const worktree = run.worktreeState;
  return {
    stop: STOPPABLE.has(status),
    resume: RESUMABLE.has(status) && (RESUME_WORKTREE.has(worktree) || (run.reclaimableTaskWorktree === true && worktree === 'released')),
    continue: status === 'limit_paused',
    finish: finishOpenAllowed(run),
    cleanup: CLEANUP_STATUS.has(status) && CLEANUP_WORKTREE.has(worktree),
    // Only a request the agent signalled can be answered by typing into its terminal.
    answer: status === 'needs_input' && run.inputRequest !== null,
    approve: status === 'awaiting_approval',
    sendBack: status === 'awaiting_approval',
  };
}
