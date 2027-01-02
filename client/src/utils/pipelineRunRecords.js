import { STOP_REASONS } from '../../../shared/resume-cause.mjs';
import { AGENT_ASSIGNMENT_SOURCES, isDevelopmentProfileName, isUuid, isProgressFilePath, isRoundsPerPhase, phaseBudgetProblem, isPhasesPerCheck } from '../../../shared/pipeline-definitions.mjs';
import { PipelineApiError } from './pipelinesApi';
import { roundOverrideErrors } from '../../../shared/round-limits.mjs';

const RUN_STATUSES = ['pending', 'running', 'needs_input', 'limit_paused', 'awaiting_approval', 'interrupted', 'stopped', 'error', 'complete'];
const STEP_STATUSES = ['pending', 'launching', 'running', 'needs_input', 'awaiting_approval', 'complete', 'limit_reached', 'limit_accepted', 'failed', 'stopped', 'interrupted'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const stamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(value) && Number.isFinite(Date.parse(value));
const nullable = (value, check) => value === null || check(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;

const QUESTIONS_MAX = 4000;
const NOTES_DIR = /^\.codedeck\/runs\/[0-9a-f]{8}$/;
const NOTE_STATUSES = ['written', 'unchanged', 'missing', 'unreadable', 'too_large'];
const noteFileName = (index, name) => `${String(index).padStart(2, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'step'}.md`;

function parseNoteMeta(note, guard, prefix) {
  guard(note === null || object(note), prefix);
  if (note === null) return;
  guard(NOTE_STATUSES.includes(note.status), `${prefix}.status`);
  guard(note.status === 'written' ? typeof note.summary === 'string' && note.summary.length <= 200 : note.summary === null, `${prefix}.summary`);
  guard(integer(note.attempt) && note.attempt >= 1, `${prefix}.attempt`);
  guard(integer(note.pass) && note.pass >= 1 && note.pass <= 100, `${prefix}.pass`);
  guard(stamp(note.createdAt), `${prefix}.createdAt`);
}

export function parseNote(note) {
  const guard = (condition, field) => { if (!condition) throw new PipelineApiError(`Invalid note field ${field}`); };
  guard(object(note), 'note');
  guard(Number.isSafeInteger(note.id) && note.id >= 1, 'id');
  guard(integer(note.stepIndex) && note.stepIndex <= 32, 'stepIndex');
  guard(text(note.stepName) && note.stepName.length <= 64 && !/[\r\n]/.test(note.stepName), 'stepName');
  parseNoteMeta(note, guard, 'note');
  guard(note.status === 'written' ? typeof note.content === 'string' && new TextEncoder().encode(note.content).length <= 262_144 : note.content === null, 'content');
  return note;
}

export function parseNotePage(body) {
  const guard = (condition, field) => { if (!condition) throw new PipelineApiError(`Invalid notes response field ${field}`); };
  guard(object(body), 'body');
  guard(Array.isArray(body.data), 'data');
  guard(object(body.page), 'page');
  const { currentPage, size, totalElements, totalPages, hasNextPage } = body.page;
  guard(integer(currentPage), 'page.currentPage');
  guard(integer(size) && size >= 1 && size <= 100, 'page.size');
  guard(integer(totalElements), 'page.totalElements');
  guard(integer(totalPages), 'page.totalPages');
  guard(typeof hasNextPage === 'boolean', 'page.hasNextPage');
  return { notes: body.data.map(parseNote), hasNextPage, total: totalElements };
}

function parseProgress(run, guard) {
  const progress = run.progress;
  guard(progress === null || object(progress), 'progress');
  if (progress === null) return null;
  guard(isProgressFilePath(progress.file, 512), 'progress.file');
  guard(['in_progress', 'all_done', 'no_phases', 'missing', 'unreadable'].includes(progress.status), 'progress.status');
  const counted = progress.status === 'in_progress' || progress.status === 'all_done';
  guard(counted ? integer(progress.phaseCount) && progress.phaseCount >= 1 : progress.phaseCount === null, 'progress.phaseCount');
  guard(progress.status === 'in_progress' ? object(progress.phase) : progress.phase === null, 'progress.phase');
  if (progress.status === 'in_progress') {
    const phase = progress.phase;
    guard(integer(phase.number), 'progress.phase.number');
    guard(integer(phase.position) && phase.position >= 1 && phase.position <= progress.phaseCount, 'progress.phase.position');
    guard(typeof phase.title === 'string' && phase.title.length <= 120, 'progress.phase.title');
    guard(integer(phase.tasksTotal) && phase.tasksTotal >= 1, 'progress.phase.tasksTotal');
    guard(integer(phase.tasksDone) && phase.tasksDone < phase.tasksTotal, 'progress.phase.tasksDone');
  }
  const phases = progress.phases === undefined ? null : progress.phases;
  guard(phases === null || (counted && Array.isArray(phases) && phases.length === progress.phaseCount), 'progress.phases');
  if (phases !== null) phases.forEach((phase, index) => {
    const field = name => `progress.phases[${index}].${name}`;
    guard(object(phase), `progress.phases[${index}]`);
    guard(integer(phase.number), field('number'));
    guard(phase.position === index + 1, field('position'));
    guard(typeof phase.title === 'string' && phase.title.length <= 120, field('title'));
    guard(integer(phase.tasksDone), field('tasksDone'));
    guard(integer(phase.tasksTotal) && phase.tasksDone <= phase.tasksTotal, field('tasksTotal'));
    guard(phase.rounds === null || (integer(phase.rounds) && phase.rounds >= 1), field('rounds'));
  });
  progress.phases = phases;
  return progress;
}

/**
 * What an agent that signalled NEEDS_INPUT asked for: null when the run is not waiting on such a
 * request (also for a dialog the agent shows in its terminal), otherwise the stated questions
 * (null when it stated none) and whether they were cut.
 */
export function parseInputRequest(run, index = 0) {
  const identity = isUuid(run?.id) ? run.id : `index ${index}`;
  const guard = (condition, field) => {
    if (!condition) throw new PipelineApiError(`Invalid run ${identity} field ${field}`);
  };
  guard(object(run), 'run');
  const request = run.inputRequest;
  guard(request === null || object(request), 'inputRequest');
  if (request === null) return null;
  guard(run.status === 'needs_input', 'inputRequest');
  guard(nullable(request.questions, value => text(value) && value.length <= QUESTIONS_MAX), 'inputRequest.questions');
  guard(typeof request.truncated === 'boolean' && !(request.truncated && request.questions === null), 'inputRequest.truncated');
  return { questions: request.questions, truncated: request.truncated };
}

function checkAgentAssignment(step, guard, field) {
  // Older backends supply display names and can have a queued name without its identity.
  if (Object.hasOwn(step, 'agentId')) guard(isUuid(step.agentId), field('agentId'));
  if (Object.hasOwn(step, 'nextAgentId')) guard(isUuid(step.nextAgentId), field('nextAgentId'));
  if (Object.hasOwn(step, 'nextAgentId') || Object.hasOwn(step, 'nextAgentName')) {
    guard(text(step.nextAgentName) && step.nextAgentName.length <= 64, field('nextAgentName'));
  }
  if (Object.hasOwn(step, 'nextAgentRound')) {
    guard(step.kind === 'node' && step.nextAgentRound === true && isUuid(step.nextAgentId), field('nextAgentRound'));
  }
  if (Object.hasOwn(step, 'nextAgentSource')) guard(isUuid(step.nextAgentId), field('nextAgentId'));
  for (const [source, fallback] of [['agentSource', 'fallbackAgent'], ['nextAgentSource', 'nextFallbackAgent']]) {
    if (Object.hasOwn(step, source)) guard(AGENT_ASSIGNMENT_SOURCES.includes(step[source]), field(source));
    if (!Object.hasOwn(step, fallback)) continue;
    const agent = step[fallback];
    guard(step.kind === 'node' && step[source] === 'team' && object(agent)
      && Object.keys(agent).every(key => ['id', 'name', 'agentRevision'].includes(key)), field(fallback));
    guard(isUuid(agent.id), field(`${fallback}.id`));
    guard(text(agent.name) && agent.name.length <= 64 && !/[\x00-\x1f\x7f]/.test(agent.name), field(`${fallback}.name`));
    guard(integer(agent.agentRevision) && agent.agentRevision >= 1, field(`${fallback}.agentRevision`));
  }
}

const PHASE_BUDGET_STATES = ['off', 'applied', 'no_plan', 'unreadable'];
const LIMIT_KINDS = ['phase', 'overall'];

/**
 * A loop step's rounds per phase and where its phase budget stands. A backend older than this
 * client sends none of them, and the phone reads such a backend too; each one sent is checked,
 * with the rules the run store keeps between them.
 */
/**
 * The checks a stopped step waits on the owner to settle. A backend older than this client
 * never sends the list; one that is sent is checked whole.
 */
function checkOwnerChecks(step, guard, field) {
  if (!Object.hasOwn(step, 'ownerChecks')) return;
  const ids = step.ownerChecks;
  guard(Array.isArray(ids) && ids.length >= 1 && ids.length <= 200 && new Set(ids).size === ids.length &&
    ids.every(id => typeof id === 'string' && id.trim() !== '' && id.length <= 256), field('ownerChecks'));
}

/** What a finished run leaves for its owner to check. A backend older than this client never sends it. */
function checkAfterRunChecks(run, guard) {
  if (!Object.hasOwn(run, 'afterRunChecks')) return;
  const checks = run.afterRunChecks;
  guard(run.status === 'complete' && Array.isArray(checks) && checks.length >= 1 &&
    checks.every(check => object(check) && text(check.id) && text(check.label) && text(check.reason)) &&
    new Set(checks.map(check => check.id)).size === checks.length, 'afterRunChecks');
}

function checkPhaseBudget(step, guard, field) {
  if (Object.hasOwn(step.repeat, 'noProgressRounds')) {
    const { mode, noProgressRounds } = step.repeat;
    guard(mode === 'loop_back' && !roundOverrideErrors({ noProgressRounds }).length, field('repeat.noProgressRounds'));
  }
  const perPhase = step.repeat.roundsPerPhase;
  if (perPhase !== undefined) {
    guard(step.repeat.mode === 'loop_back' && isRoundsPerPhase(perPhase) && step.repeat.max >= perPhase, field('repeat.roundsPerPhase'));
  }
  if (step.phaseBudgetState !== undefined) {
    guard(PHASE_BUDGET_STATES.includes(step.phaseBudgetState) && (step.phaseBudgetState === 'off') === (perPhase === undefined), field('phaseBudgetState'));
  }
  if (step.limit !== undefined) {
    guard(step.limit === null || (LIMIT_KINDS.includes(step.limit) && (step.limit !== 'phase' || object(step.phaseBudget))), field('limit'));
  }
  if (step.phaseBudget === undefined || step.phaseBudget === null) return;
  guard(object(step.phaseBudget) && perPhase !== undefined, field('phaseBudget'));
  const { allowance, used, ...stored } = step.phaseBudget;
  const problem = phaseBudgetProblem(stored);
  guard(problem === null, field(problem));
  guard(allowance === perPhase + stored.granted, field('phaseBudget.allowance'));
  guard(integer(used), field('phaseBudget.used'));
}

function checkLimitUpgrade(run, guard) {
  const pause = run.limitPause;
  if (!object(pause) || !Object.hasOwn(pause, 'upgradeOnResume')) return;
  const step = run.steps[pause.stepIndex];
  guard(pause.upgradeOnResume === true && pause.limit === 'phase' && step?.repeat.mode === 'loop_back'
    && step.repeat.noProgressRounds === undefined && step.phaseBudget?.position === 0, 'limitPause.upgradeOnResume');
}

const CHECK_KINDS = ['planned', 'recheck', 'final'];

/** When the run is checked next; only on a run with planned checks. */
function checkPlannedChecks(run, guard) {
  if (!Object.hasOwn(run, 'checks')) return;
  const { checks } = run;
  guard(object(checks), 'checks');
  guard(isPhasesPerCheck(checks.everyPhases), 'checks.everyPhases');
  guard(typeof checks.verifyRepairs === 'boolean', 'checks.verifyRepairs');
  guard(integer(checks.builtSinceCheck) && checks.builtSinceCheck >= 0, 'checks.builtSinceCheck');
  guard(checks.nextKind === null || CHECK_KINDS.includes(checks.nextKind), 'checks.nextKind');
}

/**
 * The fields the runs bar reads about loops and decisions: whether the run's agents decide,
 * how many requests they settled, and for each step its repeat and completed rounds.
 * Throws naming the field; returns nothing.
 */
export function parseRunAutonomy(run, index = 0) {
  const identity = isUuid(run?.id) ? run.id : `index ${index}`;
  const guard = (condition, field) => {
    if (!condition) throw new PipelineApiError(`Invalid run ${identity} field ${field}`);
  };
  guard(object(run), 'run');
  if (Object.hasOwn(run, 'developmentOptOut')) guard(typeof run.developmentOptOut === 'boolean', 'developmentOptOut');
  if (Object.hasOwn(run, 'developmentProfile')) guard(isDevelopmentProfileName(run.developmentProfile), 'developmentProfile');
  checkPlannedChecks(run, guard);
  guard(typeof run.agentsDecide === 'boolean', 'agentsDecide');
  guard(run.notesDir === null || typeof run.notesDir === 'string' && NOTES_DIR.test(run.notesDir), 'notesDir');
  parseProgress(run, guard);
  guard(integer(run.decisionCount), 'decisionCount');
  guard(Array.isArray(run.steps), 'steps');
  run.steps.forEach((step, i) => {
    guard(object(step), `steps[${i}]`);
    checkAgentAssignment(step, guard, name => `steps[${i}].${name}`);
    guard(object(step.repeat), `steps[${i}].repeat`);
    const loops = step.repeat.mode === 'loop_back';
    if (loops) guard(integer(step.repeat.max) && step.repeat.max >= 1 && step.repeat.max <= 100, `steps[${i}].repeat.max`);
    // Owner-granted rounds past the configured maximum. A backend older than this client
    // does not send it; both parsers read the same tolerance.
    guard(step.extraRounds === undefined || (integer(step.extraRounds) && step.extraRounds >= 0 && step.extraRounds <= 100), `steps[${i}].extraRounds`);
    // A step that runs once can never carry a grant, matching the store's rule.
    if (step.repeat.mode === 'once') guard((step.extraRounds ?? 0) === 0, `steps[${i}].extraRounds`);
    guard(integer(step.roundsCompleted) && (loops ? step.roundsCompleted < step.repeat.max + (step.extraRounds ?? 0) : step.roundsCompleted === 0), `steps[${i}].roundsCompleted`);
    checkPhaseBudget(step, guard, name => `steps[${i}].${name}`);
    if (Object.hasOwn(step, 'detail')) guard(nullable(step.detail, value => text(value) && value.length <= 2000), `steps[${i}].detail`);
    checkOwnerChecks(step, guard, name => `steps[${i}].${name}`);
    guard(step.notePath === null || (typeof step.notePath === 'string' && step.notePath === `${run.notesDir}/${noteFileName(i, step.name)}` && step.kind === 'node'), `steps[${i}].notePath`);
    guard(run.notesDir !== null && step.kind === 'node' ? step.notePath !== null : step.notePath === null, `steps[${i}].notePath`);
    parseNoteMeta(step.note, guard, `steps[${i}].note`);
  });
  checkLimitUpgrade(run, guard);
}

export function parseRun(run, index = 0) {
  const identity = isUuid(run?.id) ? run.id : `index ${index}`;
  const guard = (condition, field) => {
    if (!condition) throw new PipelineApiError(`Invalid run ${identity} field ${field}`);
  };
  guard(object(run), 'run');
  if (Object.hasOwn(run, 'developmentOptOut')) guard(typeof run.developmentOptOut === 'boolean', 'developmentOptOut');
  if (Object.hasOwn(run, 'developmentProfile')) guard(isDevelopmentProfileName(run.developmentProfile), 'developmentProfile');
  checkPlannedChecks(run, guard);
  guard(isUuid(run.id), 'id');
  guard(typeof run.requestId === 'string' && /^[\w-]{1,128}$/.test(run.requestId), 'requestId');
  guard(isUuid(run.workflowId), 'workflowId');
  guard(text(run.workflowName) && run.workflowName.length <= 64, 'workflowName');
  // Whether this run's agents settle their own questions, and how many they have settled.
  guard(typeof run.agentsDecide === 'boolean', 'agentsDecide');
  guard(run.notesDir === null || typeof run.notesDir === 'string' && NOTES_DIR.test(run.notesDir), 'notesDir');
  parseProgress(run, guard);
  guard(integer(run.decisionCount), 'decisionCount');
  guard(text(run.project) && run.project.length <= 256 && !/[\x00-\x1f\x7f]/.test(run.project), 'project');
  // Descriptive input keeps its line breaks (LF only); other controls stay refused.
  guard(typeof run.input === 'string' && run.input.length <= 4096 && !/[\x00-\x09\x0b-\x1f\x7f]/.test(run.input), 'input');
  // Public attachment projection: name, checkout-relative path and size only.
  guard(Array.isArray(run.attachments) && run.attachments.length <= 20, 'attachments');
  run.attachments.forEach((entry, i) => {
    const field = name => `attachments[${i}].${name}`;
    guard(object(entry), `attachments[${i}]`);
    guard(typeof entry.name === 'string' && entry.name.length > 0 && entry.name.length <= 255 && !/[/\\]/.test(entry.name), field('name'));
    guard(typeof entry.path === 'string' && entry.path.length > 0 && !entry.path.startsWith('/') && !entry.path.includes('..'), field('path'));
    guard(Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes >= 0, field('sizeBytes'));
    guard(!Object.hasOwn(entry, 'digest'), field('digest'));
  });
  guard(RUN_STATUSES.includes(run.status), 'status');
  if (Object.hasOwn(run, 'testWarning')) guard(typeof run.testWarning === 'string' && run.testWarning.trim().length > 0 && run.testWarning.length <= 1200, 'testWarning');
  checkAfterRunChecks(run, guard);
  if (Object.hasOwn(run, 'repairEscalated')) guard(run.repairEscalated === true && run.status === 'stopped' && run.stopReason === 'no_progress', 'repairEscalated');
  guard(run.status === 'stopped' ? STOP_REASONS.includes(run.stopReason) : run.stopReason === null, 'stopReason');
  guard(run.status === 'error' ? text(run.error) && run.error.length <= 2000 : run.error === null, 'error');
  // The team the run is labelled with. A backend older than this client does not send it, and the phone reads
  // runs with this parser from such a backend too.
  guard(run.team === undefined || run.team === null || (object(run.team) && text(run.team.name) && run.team.name.length <= 64
    && typeof run.team.changed === 'boolean'), 'team');
  guard(Array.isArray(run.steps) && run.steps.length >= 1 && run.steps.length <= 33, 'steps');
  guard(integer(run.currentStepIndex) && run.currentStepIndex < run.steps.length, 'currentStepIndex');
  const session = value => typeof value === 'string' && value.startsWith(`${run.project}-`) && /^\d+$/.test(value.slice(run.project.length + 1));
  run.steps.forEach((step, i) => {
    const field = name => `steps[${i}].${name}`;
    guard(object(step), `steps[${i}]`);
    guard(step.index === i, field('index'));
    guard(['setup', 'node'].includes(step.kind), field('kind'));
    guard(text(step.name) && step.name.length <= 64, field('name'));
    guard(typeof step.readOnly === 'boolean' && (step.kind !== 'setup' || !step.readOnly), field('readOnly'));
    guard(typeof step.approval === 'boolean' && (step.kind !== 'setup' || !step.approval), field('approval'));
    guard(step.notePath === null || (typeof step.notePath === 'string' && run.notesDir !== null && step.kind === 'node' && step.notePath === `${run.notesDir}/${noteFileName(i, step.name)}`), field('notePath'));
    guard(run.notesDir === null || step.kind === 'setup' ? step.notePath === null : step.notePath !== null, field('notePath'));
    parseNoteMeta(step.note, guard, field('note'));
    guard(text(step.agentName) && step.agentName.length <= 64, field('agentName'));
    checkAgentAssignment(step, guard, field);
    guard(object(step.repeat), field('repeat'));
    guard(['once', 'until_complete', 'loop_back'].includes(step.repeat.mode), field('repeat.mode'));
    const loops = step.repeat.mode === 'loop_back';
    guard(!loops || !step.approval, field('approval'));
    // A loop names the earlier step it returns to; no other repeat has a target.
    guard(loops ? integer(step.repeat.toStepIndex) && step.repeat.toStepIndex < i : step.repeat.toStepIndex === undefined, field('repeat.toStepIndex'));
    guard(step.repeat.mode === 'once' ? step.repeat.max === undefined : integer(step.repeat.max) && step.repeat.max >= 1 && step.repeat.max <= 100, field('repeat.max'));
    guard(step.extraRounds === undefined || (integer(step.extraRounds) && step.extraRounds >= 0 && step.extraRounds <= 100), field('extraRounds'));
    // A step that runs once can never carry a grant, matching the store's rule.
    if (step.repeat.mode === 'once') guard((step.extraRounds ?? 0) === 0, field('extraRounds'));
    guard(integer(step.roundsCompleted) && (loops ? step.roundsCompleted < step.repeat.max + (step.extraRounds ?? 0) : step.roundsCompleted === 0), field('roundsCompleted'));
    checkPhaseBudget(step, guard, field);
    checkOwnerChecks(step, guard, field);
    guard(STEP_STATUSES.includes(step.status), field('status'));
    guard(nullable(step.sessionId, session), field('sessionId'));
    guard(Array.isArray(step.priorSessionIds) && step.priorSessionIds.every(session), field('priorSessionIds'));
    guard(integer(step.attempt), field('attempt'));
    guard(integer(step.iteration), field('iteration'));
    guard(nullable(step.detail, value => text(value) && value.length <= 2000), field('detail'));
    guard(nullable(step.startedAt, stamp), field('startedAt'));
    guard(nullable(step.finishedAt, stamp), field('finishedAt'));
    // The time the step has worked over all its starts. A backend older than this client does not send it, and the
    // phone reads runs with this parser from such a backend too; the task view, which shows it, requires it.
    guard(step.elapsedMs === undefined || (integer(step.elapsedMs) && step.elapsedMs >= 0), field('elapsedMs'));
  });
  guard(run.approvalRequest === null || object(run.approvalRequest), 'approvalRequest');
  if (run.status === 'awaiting_approval') {
    const approval = run.approvalRequest;
    guard(object(approval), 'approvalRequest');
    guard(integer(approval.stepIndex) && approval.stepIndex === run.currentStepIndex, 'approvalRequest.stepIndex');
    guard(text(approval.stepName) && approval.stepName === run.steps[approval.stepIndex].name, 'approvalRequest.stepName');
    parseNoteMeta(approval.note, guard, 'approvalRequest.note');
    guard(run.steps[approval.stepIndex].status === 'awaiting_approval', 'approvalRequest');
  } else guard(run.approvalRequest === null, 'approvalRequest');
  guard(object(run.worktree), 'worktree');
  guard(text(run.worktree.path) && run.worktree.path.startsWith('/') && !/[\x00-\x1f\x7f]/.test(run.worktree.path), 'worktree.path');
  guard(text(run.worktree.branch) && run.worktree.branch.length <= 256, 'worktree.branch');
  guard(nullable(run.worktree.baseCommit, value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)), 'worktree.baseCommit');
  guard(['not_created', 'present', 'removed', 'removal_blocked', 'external', 'released'].includes(run.worktree.state), 'worktree.state');
  guard(['present', 'external', 'removal_blocked'].includes(run.worktree.state) || run.progress === null, 'progress');
  guard(nullable(run.worktree.detail, value => text(value) && value.length <= 2000), 'worktree.detail');
  guard(object(run.actions), 'actions');
  for (const action of ['stop', 'resume', 'continue', 'cleanup', 'answer', 'approve', 'sendBack']) guard(typeof run.actions[action] === 'boolean', `actions.${action}`);
  const inputRequest = parseInputRequest(run, index);
  // Only a request the agent signalled can be answered from here.
  // A backend older than this client does not send it; the phone reads such a backend too.
  guard(run.actions.finish === undefined || typeof run.actions.finish === 'boolean', 'actions.finish');
  guard(run.actions.answer === (run.status === 'needs_input' && inputRequest !== null), 'actions.answer');
  guard(run.actions.approve === (run.status === 'awaiting_approval'), 'actions.approve');
  guard(run.actions.sendBack === (run.status === 'awaiting_approval'), 'actions.sendBack');
  guard(stamp(run.createdAt), 'createdAt');
  guard(stamp(run.updatedAt), 'updatedAt');
  guard(nullable(run.finishedAt, stamp) && (!['complete', 'stopped', 'error'].includes(run.status) || run.finishedAt !== null), 'finishedAt');
  // The pause a grant would extend. A backend older than this client does not send it.
  if (run.limitPause !== undefined && run.limitPause !== null) {
    const pause = run.limitPause;
    const field = name => `limitPause.${name}`;
    guard(object(pause), 'limitPause');
    guard(integer(pause.stepIndex) && pause.stepIndex < run.steps.length, field('stepIndex'));
    guard(text(pause.stepName) && pause.stepName.length <= 64, field('stepName'));
    // Only a capped repeat can pause at its limit; a step that runs once never pauses.
    guard(['loop_back', 'until_complete'].includes(pause.repeatMode), field('repeatMode'));
    // A loop names the earlier step it returns to; no other repeat has a target.
    guard(pause.repeatMode === 'loop_back'
      ? integer(pause.toStepIndex) && pause.toStepIndex < pause.stepIndex
      : pause.toStepIndex === undefined, field('toStepIndex'));
    guard(integer(pause.maxRounds) && pause.maxRounds >= 1 && pause.maxRounds <= 100, field('maxRounds'));
    guard(integer(pause.extraRounds) && pause.extraRounds >= 0 && pause.extraRounds <= 100, field('extraRounds'));
    guard(integer(pause.roundsCompleted) && pause.roundsCompleted >= 0, field('roundsCompleted'));
    guard(integer(pause.attempt) && pause.attempt >= 0, field('attempt'));
    checkLimitUpgrade(run, guard);
    // Which limit the pause reached, and at a phase limit the grant it binds to. Older backends send neither.
    if (pause.limit !== undefined) guard(pause.limit === null || LIMIT_KINDS.includes(pause.limit), field('limit'));
    if (pause.limit === 'phase') {
      guard(isRoundsPerPhase(pause.roundsPerPhase), field('roundsPerPhase'));
      guard(integer(pause.phaseGranted) && pause.phaseGranted <= 100, field('phaseGranted'));
      // The title is the paused step's phase budget title, which that budget's check bounds.
      guard(typeof pause.phaseTitle === 'string' && pause.phaseTitle === run.steps[pause.stepIndex]?.phaseBudget?.title, field('phaseTitle'));
      guard(pause.phaseAllowance === pause.roundsPerPhase + pause.phaseGranted, field('phaseAllowance'));
    } else {
      for (const name of ['roundsPerPhase', 'phaseGranted', 'phaseTitle', 'phaseAllowance']) guard(pause[name] === undefined, field(name));
    }
  }
  return run;
}

const DECISION_TEXT_MAX = 4000;

/**
 * One request an agent settled itself: what it listed and the answer typed for it.
 * A failure names the record and field, never what was asked or answered.
 */
export function parseDecision(decision) {
  const identity = Number.isSafeInteger(decision?.id) ? ` ${decision.id}` : '';
  const guard = (condition, field) => {
    if (!condition) throw new PipelineApiError(`Invalid decision${identity} field ${field}`);
  };
  guard(object(decision), 'decision');
  const { id, stepIndex, stepName, pass, questions, truncated, answer, createdAt } = decision;
  guard(Number.isSafeInteger(id) && id >= 1, 'id');
  guard(integer(stepIndex) && stepIndex <= 32, 'stepIndex');
  guard(text(stepName) && stepName.length <= 64, 'stepName');
  guard(integer(pass) && pass >= 1 && pass <= 100, 'pass');
  guard(text(questions) && questions.length <= DECISION_TEXT_MAX, 'questions');
  guard(typeof truncated === 'boolean', 'truncated');
  guard(text(answer) && answer.length <= DECISION_TEXT_MAX, 'answer');
  guard(stamp(createdAt), 'createdAt');
  return { id, stepIndex, stepName, pass, questions, truncated, answer, createdAt };
}

/** A page of GET /runs/:id/decisions: its decisions, whether more follow, and how many there are in all. */
export function parseDecisionPage(body) {
  const guard = (condition, field) => {
    if (!condition) throw new PipelineApiError(`Invalid decisions response field ${field}`);
  };
  guard(object(body), 'body');
  guard(Array.isArray(body.data), 'data');
  guard(object(body.page), 'page');
  const { currentPage, size, totalElements, totalPages, hasNextPage } = body.page;
  guard(integer(currentPage), 'page.currentPage');
  guard(integer(size) && size >= 1, 'page.size');
  guard(integer(totalElements), 'page.totalElements');
  guard(integer(totalPages), 'page.totalPages');
  guard(typeof hasNextPage === 'boolean', 'page.hasNextPage');
  return { decisions: body.data.map(parseDecision), hasNextPage, total: totalElements };
}

/** What the owner answered when an agent asked; `questions` is null when the agent listed none. */
export function parseAnswerPage(body) {
  const guard = (condition, field) => { if (!condition) throw new PipelineApiError(`Invalid answers response field ${field}`); };
  guard(object(body), 'body');
  guard(Array.isArray(body.data), 'data');
  guard(object(body.page), 'page');
  guard(integer(body.page.totalElements), 'page.totalElements');
  return {
    answers: body.data.map((item, index) => {
      const field = name => `data[${index}].${name}`;
      guard(object(item), `data[${index}]`);
      guard(Number.isSafeInteger(item.id) && item.id >= 1, field('id'));
      guard(integer(item.stepIndex) && item.stepIndex <= 32, field('stepIndex'));
      guard(text(item.stepName) && item.stepName.length <= 64, field('stepName'));
      guard(integer(item.pass) && item.pass >= 1, field('pass'));
      guard(item.questions === null || (text(item.questions) && item.questions.length <= 4000), field('questions'));
      guard(text(item.answer) && item.answer.length <= 4000, field('answer'));
      guard(stamp(item.createdAt), field('createdAt'));
      return { id: item.id, stepIndex: item.stepIndex, stepName: item.stepName, pass: item.pass, questions: item.questions, answer: item.answer, createdAt: item.createdAt };
    }),
    total: body.page.totalElements,
  };
}

/** The owner's reviews of a run's steps: each an approval, or a send-back with its comment. */
export function parseReviewPage(body) {
  const guard = (condition, field) => { if (!condition) throw new PipelineApiError(`Invalid reviews response field ${field}`); };
  guard(object(body), 'body');
  guard(Array.isArray(body.data), 'data');
  guard(object(body.page), 'page');
  guard(typeof body.page.hasNextPage === 'boolean', 'page.hasNextPage');
  guard(integer(body.page.totalElements), 'page.totalElements');
  return {
    reviews: body.data.map((review, index) => {
      const field = name => `data[${index}].${name}`;
      guard(object(review), `data[${index}]`);
      guard(Number.isSafeInteger(review.id) && review.id >= 1, field('id'));
      guard(integer(review.stepIndex) && review.stepIndex <= 32, field('stepIndex'));
      guard(text(review.stepName) && review.stepName.length <= 64, field('stepName'));
      guard(integer(review.attempt) && review.attempt >= 1, field('attempt'));
      guard(['approved', 'sent_back'].includes(review.verdict), field('verdict'));
      guard(review.verdict === 'approved' ? review.comment === null : text(review.comment) && review.comment.length <= 4000, field('comment'));
      guard(stamp(review.createdAt), field('createdAt'));
      return { id: review.id, stepIndex: review.stepIndex, stepName: review.stepName, attempt: review.attempt, verdict: review.verdict, comment: review.comment, createdAt: review.createdAt };
    }),
    total: body.page.totalElements,
  };
}
