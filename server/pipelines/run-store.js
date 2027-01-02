import { STOP_REASONS } from '../../shared/resume-cause.mjs';
import { createTestTiming } from './test-timing.js';
import { createRunTurnStore, stepCheckProblem } from './run-turn-store.js';
import { validateHandoffState } from '../terminal-handoff-state.js';
import { REVIEW_CAPABILITIES } from './review-scope.js';
import { createRunAudit } from './run-audit.js';
import { repairBudget } from './repair-budget.js';
import { createQualityStore } from './quality-store.js';
import { checkedAssignment, createTeamAttribution } from './team-attribution.js';
import { upgradeCursorPresetCommand } from '../../shared/agent-presets.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { checkSettingsErrors, countedRounds, plannedCheckShape, isDevelopmentProfileName, isUuid, isProgressFilePath, isRoundsPerPhase, phaseBudgetProblem, roundsPerPhaseOf } from '../../shared/pipeline-definitions.mjs';
import { validateAttachmentManifest } from './attachments.js';
import { validateInputRequest } from './input-request.js';
import { obligationsFile, validateAdaptiveBlock } from '../../shared/adaptive-workflow.mjs';

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const SINGLE_LINE = /[\x00-\x1f\x7f]/;
const MULTI_LINE = /[\x00-\x08\x0b-\x1f\x7f]/;
/** Run input may include LF; other controls stay refused. */
const RUN_INPUT = /[\x00-\x09\x0b-\x1f\x7f]/;
const REQUEST_ID_RE = /^[\w-]{1,128}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const ABS_PATH_RE = /^\//;

const RUN_STATUSES = new Set([
  'pending', 'running', 'needs_input', 'limit_paused', 'awaiting_approval',
  'interrupted', 'stopped', 'error', 'complete',
]);
const STEP_STATUSES = new Set([
  'pending', 'launching', 'running', 'needs_input', 'awaiting_approval',
  'complete', 'limit_reached', 'limit_accepted', 'failed', 'stopped', 'interrupted',
]);
// `external` is a worktree the owner chose that existed before the run; CodeDeck never removes it.
// `released` means the run no longer uses that worktree; nothing was removed.
const WORKTREE_STATES = new Set(['not_created', 'present', 'removed', 'removal_blocked', 'external', 'released']);
const INTERRUPTIBLE = new Set(['pending', 'running', 'needs_input']);

function fieldError(id, field, message) {
  throw new Error(`pipeline_runs row ${id} field ${field}: ${message}`);
}

function requireIso(id, field, value, { allowNull = false } = {}) {
  if (value === null && allowNull) return null;
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) {
    fieldError(id, field, 'must be an ISO-8601 timestamp');
  }
  return value;
}

function nextRevision(id, current, now) {
  const stamp = requireIso(id, 'updated_at', now);
  return new Date(Math.max(Date.parse(stamp), Date.parse(current) + 1)).toISOString();
}

function requireString(id, field, value, { min = 1, max, singleLine = true, allowEmpty = false } = {}) {
  if (typeof value !== 'string') fieldError(id, field, 'must be a string');
  if (allowEmpty && value.length === 0) {
    if (singleLine && SINGLE_LINE.test(value)) fieldError(id, field, 'invalid');
    return value;
  }
  const pattern = singleLine ? SINGLE_LINE : MULTI_LINE;
  if ((!allowEmpty && !value.trim()) || value.length < min || (max != null && value.length > max) || pattern.test(value)) {
    fieldError(id, field, 'invalid');
  }
  return value;
}

function requireAbsPath(id, field, value) {
  if (typeof value !== 'string' || !ABS_PATH_RE.test(value) || SINGLE_LINE.test(value) || !value.trim()) {
    fieldError(id, field, 'must be an absolute path');
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Domain fields are checked at preflight. Reject a lossy JSON conversion at the storage boundary.
function snapshotBody(id, snapshot) {
  if (!isPlainObject(snapshot) || Object.keys(snapshot).length !== 2 ||
      !Object.hasOwn(snapshot, 'body') || !Object.hasOwn(snapshot, 'digest')) {
    fieldError(id, 'qualitySnapshot', 'expected digest and body');
  }
  if (typeof snapshot.digest !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.digest)) {
    fieldError(id, 'qualitySnapshot.digest', 'expected SHA-256 hex');
  }
  if (!isPlainObject(snapshot.body) || !Object.keys(snapshot.body).length) {
    fieldError(id, 'qualitySnapshot.body', 'expected a nonempty object');
  }
  let json;
  try {
    json = JSON.stringify(snapshot.body);
    if (json && isDeepStrictEqual(JSON.parse(json), snapshot.body)) return json;
  } catch {
    fieldError(id, 'qualitySnapshot.body', 'cannot encode as JSON');
  }
  fieldError(id, 'qualitySnapshot.body', 'expected lossless JSON');
}

// A run's snapshot names the step a loop returns to by its index among the run's steps.
const REPEAT_FIELDS = {
  once: ['mode'],
  until_complete: ['mode', 'max'],
  loop_back: ['mode', 'toStepIndex', 'max', 'roundsPerPhase', 'noProgressRounds'],
};
const REPEAT_KNOWN = ['mode', 'toStepIndex', 'max', 'roundsPerPhase'];

function validateRepeat(id, prefix, repeat, index) {
  if (!isPlainObject(repeat)) fieldError(id, prefix, 'must be an object');
  const allowed = REPEAT_FIELDS[repeat.mode];
  if (!allowed) fieldError(id, `${prefix}.mode`, 'invalid');
  for (const key of Object.keys(repeat)) {
    if (allowed.includes(key)) continue;
    fieldError(id, `${prefix}.${key}`, REPEAT_KNOWN.includes(key) ? `forbidden for ${repeat.mode}` : 'unknown field');
  }
  if (repeat.mode === 'once') return { mode: 'once' };
  if (repeat.mode === 'loop_back'
    && (!Number.isInteger(repeat.toStepIndex) || repeat.toStepIndex < 0 || repeat.toStepIndex >= index)) {
    fieldError(id, `${prefix}.toStepIndex`, 'must be the index of an earlier step');
  }
  if (!Number.isInteger(repeat.max) || repeat.max < 1 || repeat.max > 100) {
    fieldError(id, `${prefix}.max`, 'must be 1–100');
  }
  if (Object.hasOwn(repeat, 'roundsPerPhase') && !isRoundsPerPhase(repeat.roundsPerPhase)) fieldError(id, `${prefix}.roundsPerPhase`, 'must be an integer 1–10');
  const hasThreshold = Object.hasOwn(repeat, 'noProgressRounds');
  if (hasThreshold && (!Number.isInteger(repeat.noProgressRounds) || repeat.noProgressRounds < 2 || repeat.noProgressRounds > 100)) {
    fieldError(id, prefix + '.noProgressRounds', 'must be an integer 2–100');
  }
  return repeat.mode === 'loop_back'
    ? { mode: 'loop_back', toStepIndex: repeat.toStepIndex, max: repeat.max, ...roundsPerPhaseOf(repeat),
        ...(hasThreshold && { noProgressRounds: repeat.noProgressRounds }) }
    : { mode: 'until_complete', max: repeat.max };
}

/** A loop never starts at Setup, and two loops never share a step. */
function validateLoops(id, steps) {
  let lastLoopEnd = -1;
  steps.forEach((step, index) => {
    if (step.repeat.mode !== 'loop_back') return;
    const field = `definition.steps[${index}].repeat.toStepIndex`;
    if (steps[step.repeat.toStepIndex].kind === 'setup') fieldError(id, field, 'must not be the Setup step');
    if (step.repeat.toStepIndex <= lastLoopEnd) fieldError(id, field, `overlaps the loop that ends at step ${lastLoopEnd}`);
    lastLoopEnd = index;
  });
}

function validateDefinitionAgent(id, prefix, agent, { role, kind }, isFallback = false) {
  if (!isPlainObject(agent)) fieldError(id, prefix, 'must be an object');
  for (const key of Object.keys(agent)) {
    if (!['id', 'name', 'launchCommand', 'resetCommand', 'assignment'].includes(key) && !(key === 'fallbackAgent' && !isFallback)) {
      fieldError(id, prefix, 'unknown agent field');
    }
  }
  if (!isUuid(agent.id)) fieldError(id, `${prefix}.id`, 'must be a UUID');
  requireString(id, `${prefix}.name`, agent.name, { max: 64 });
  requireString(id, `${prefix}.launchCommand`, agent.launchCommand, { max: 2048 });
  requireString(id, `${prefix}.resetCommand`, agent.resetCommand, { max: 256 });
  if (isFallback && agent.assignment?.source !== 'fallback') {
    fieldError(id, `${prefix}.assignment.source`, 'must be fallback');
  }
  const assignment = Object.hasOwn(agent, 'assignment')
    ? checkedAssignment(id, agent.assignment, `${prefix}.assignment`) : undefined;
  if (assignment?.source === 'fallback' && (kind !== 'node' || !role.trim())) {
    fieldError(id, `${prefix}.assignment.source`, 'fallback requires a workflow step with a role');
  }
  let fallbackAgent;
  if (Object.hasOwn(agent, 'fallbackAgent')) {
    const field = `${prefix}.fallbackAgent`;
    if (assignment?.source !== 'team' || kind !== 'node' || !role.trim()) {
      fieldError(id, field, 'requires a team-supplied workflow step with a role');
    }
    fallbackAgent = validateDefinitionAgent(id, field, agent.fallbackAgent, { role, kind }, true);
    for (const key of ['teamId', 'teamRevision']) {
      if (fallbackAgent.assignment[key] !== assignment[key]) {
        fieldError(id, `${field}.assignment.${key}`, 'must match the primary assignment');
      }
    }
  }
  return {
    id: agent.id,
    name: agent.name.trim(),
    launchCommand: upgradeCursorPresetCommand(agent.launchCommand),
    resetCommand: agent.resetCommand,
    ...(assignment && { assignment }),
    ...(fallbackAgent && { fallbackAgent }),
  };
}

function validateDefinitionStep(id, index, step) {
  const prefix = `definition.steps[${index}]`;
  if (!isPlainObject(step)) fieldError(id, prefix, 'must be an object');
  for (const key of Object.keys(step)) {
    if (!['kind', 'name', 'role', 'prompt', 'repeat', 'agent', 'readOnly', 'approval', 'askOwner', 'inspectCleanCommit', 'reviewCapability', 'testCapability', 'suiteCapability', 'commitCapability', 'nextAgent', 'nextAgentRound'].includes(key)) {
      fieldError(id, `${prefix}.${key}`, 'unknown field');
    }
  }
  if (Object.hasOwn(step, 'nextAgentRound') && (step.nextAgentRound !== true || !step.nextAgent || step.kind !== 'node')) {
    fieldError(id, `${prefix}.nextAgentRound`, 'requires true and a queued node agent');
  }
  if (step.kind !== 'setup' && step.kind !== 'node') {
    fieldError(id, `${prefix}.kind`, 'must be setup or node');
  }
  if (typeof step.readOnly !== 'boolean') fieldError(id, `${prefix}.readOnly`, 'must be true or false');
  if (typeof step.approval !== 'boolean') fieldError(id, `${prefix}.approval`, 'must be true or false');
  if (typeof step.askOwner !== 'boolean') fieldError(id, `${prefix}.askOwner`, 'must be true or false');
  if (Object.hasOwn(step, 'inspectCleanCommit') && (step.inspectCleanCommit !== true || step.kind !== 'node'
    || step.name !== 'Commit' || step.repeat?.mode !== 'once' || step.askOwner || step.readOnly)) {
    fieldError(id, `${prefix}.inspectCleanCommit`, 'must mark a standard commit-only node');
  }
  // The review capability pinned at launch (Spec §5.2): absent on runs started before it existed.
  if (Object.hasOwn(step, 'suiteCapability') && (step.suiteCapability !== 'changed-repositories-v1' || step.testCapability !== 'test-v1')) {
    fieldError(id, `${prefix}.suiteCapability`, 'expected changed-repositories-v1 on a verification step');
  }
  if (Object.hasOwn(step, 'commitCapability') && (step.commitCapability !== 'commit-v1' || step.kind !== 'node' || step.repeat?.mode === 'loop_back')) {
    fieldError(id, `${prefix}.commitCapability`, 'expected commit-v1 on a non-loop node');
  }
  if (Object.hasOwn(step, 'testCapability') && (step.testCapability !== 'test-v1' || step.kind !== 'node' || (step.repeat?.mode !== 'loop_back' && step.role !== 'Tester'))) {
    fieldError(id, `${prefix}.testCapability`, 'expected test-v1 on a verification step');
  }
  if (Object.hasOwn(step, 'reviewCapability') && (!REVIEW_CAPABILITIES.includes(step.reviewCapability) || step.kind !== 'node')) {
    fieldError(id, `${prefix}.reviewCapability`, `must be one of ${REVIEW_CAPABILITIES.join(', ')} on a node`);
  }
  if (step.kind === 'setup' && (step.readOnly || step.approval || step.askOwner)) fieldError(id, prefix, 'Setup flags must be false');
  // What the step is there to do, as its workflow named it; empty when it named none.
  if (typeof step.role !== 'string' || step.role.length > 32 || SINGLE_LINE.test(step.role)) fieldError(id, `${prefix}.role`, 'must be up to 32 characters on one line');
  if (step.repeat?.mode === 'loop_back' && step.approval) fieldError(id, `${prefix}.approval`, 'a loop closer cannot wait for approval');
  return {
    kind: step.kind,
    readOnly: step.readOnly,
    approval: step.approval,
    name: requireString(id, `${prefix}.name`, step.name, { max: 64 }).trim(),
    role: step.role,
    askOwner: step.askOwner,
    ...(step.inspectCleanCommit === true ? { inspectCleanCommit: true } : {}),
    ...(Object.hasOwn(step, 'suiteCapability') ? {suiteCapability: step.suiteCapability} : {}),
    ...(Object.hasOwn(step, 'commitCapability') ? {commitCapability: step.commitCapability} : {}),
    ...(Object.hasOwn(step, 'testCapability') ? { testCapability: step.testCapability } : {}),
    ...(Object.hasOwn(step, 'reviewCapability') ? { reviewCapability: step.reviewCapability } : {}),
    prompt: requireString(id, `${prefix}.prompt`, step.prompt, { max: 16384, singleLine: false }),
    repeat: validateRepeat(id, `${prefix}.repeat`, step.repeat, index),
    ...(step.nextAgentRound && { nextAgentRound: true }),
    ...(Object.hasOwn(step, 'nextAgent') && { nextAgent: validateDefinitionAgent(id, `${prefix}.nextAgent`, step.nextAgent, step) }),
    agent: validateDefinitionAgent(id, `${prefix}.agent`, step.agent, step),
  };
}

/**
 * The team a run is labelled with for the owner: the one it started with, or the one chosen for it
 * later. `changed` says the lineup was changed after the run started. Null when the run has no team.
 * This is a label only; what counts toward a team's score is kept in team_run_attribution.
 */
function validateTeamLabel(id, team) {
  if (team === null) return null;
  if (!isPlainObject(team)) fieldError(id, 'definition.team', 'must be null or an object');
  for (const key of Object.keys(team)) {
    if (!['name', 'changed'].includes(key)) fieldError(id, `definition.team.${key}`, 'unknown field');
  }
  if (typeof team.name !== 'string' || !team.name.trim()) fieldError(id, 'definition.team.name', 'must not be blank');
  if (typeof team.changed !== 'boolean') fieldError(id, 'definition.team.changed', 'must be true or false');
  return { name: requireString(id, 'definition.team.name', team.name, { max: 64 }).trim(), changed: team.changed };
}

/** The pinned block of an adaptive run, and the notes folder its obligations are written to. */
function validateAdaptive(id, { adaptive, notesDir, progressFile }) {
  const [problem] = validateAdaptiveBlock(adaptive);
  if (problem) fieldError(id, `definition.adaptive.${problem.field}`, problem.message);
  if (notesDir === null) fieldError(id, 'definition.notesDir', 'is required for an adaptive run');
  const { intent, phases, obligations, obligationsDigest, decisions } = adaptive;
  const text = obligationsFile({ intent, progressFile, phases, obligations, decisions });
  if (createHash('sha256').update(text).digest('hex') !== obligationsDigest) {
    fieldError(id, 'definition.adaptive.obligationsDigest', 'does not match the obligations');
  }
}

function validateDefinition(id, definition) {
  if (!isPlainObject(definition)) fieldError(id, 'definition', 'must be an object');
  for (const key of Object.keys(definition)) {
    if (!['workflowId', 'workflowName', 'workflowRevision', 'agentsDecide', 'developmentOptOut', 'developmentProfile', 'progressFile', 'notesDir', 'inputMode', 'team', 'steps', 'closureCapability', 'adaptive', 'checks'].includes(key)) {
      fieldError(id, `definition.${key}`, 'unknown field');
    }
  }
  // Whether the workflow's agents settle their own questions instead of pausing for the owner.
  if (typeof definition.agentsDecide !== 'boolean') fieldError(id, 'definition.agentsDecide', 'must be true or false');
  if (Object.hasOwn(definition, 'developmentOptOut') && typeof definition.developmentOptOut !== 'boolean') {
    fieldError(id, 'definition.developmentOptOut', 'must be true or false');
  }
  // The profile chosen for this run's automatic development; without it the saved agent's own is used.
  if (Object.hasOwn(definition, 'developmentProfile') && !isDevelopmentProfileName(definition.developmentProfile)) {
    fieldError(id, 'definition.developmentProfile', 'must be the name of a profile');
  }
  if (definition.progressFile !== null && !isProgressFilePath(definition.progressFile, 512)) fieldError(id, 'definition.progressFile', 'must be null or a relative Markdown path');
  if (definition.notesDir !== null && (typeof definition.notesDir !== 'string' || !/^\.codedeck\/runs\/[0-9a-f]{8}$/.test(definition.notesDir))) fieldError(id, 'definition.notesDir', 'must be null or .codedeck/runs/ followed by eight lowercase hex characters');
  if (!isUuid(definition.workflowId)) fieldError(id, 'definition.workflowId', 'must be a UUID');
  requireString(id, 'definition.workflowName', definition.workflowName, { max: 64 });
  if (!Number.isInteger(definition.workflowRevision) || definition.workflowRevision < 1) {
    fieldError(id, 'definition.workflowRevision', 'must be ≥ 1');
  }
  // Older rows omit inputMode; they were always single-line and read as path.
  const inputMode = Object.hasOwn(definition, 'inputMode') ? definition.inputMode : 'path';
  if (inputMode !== 'descriptive' && inputMode !== 'path') {
    fieldError(id, 'definition.inputMode', 'must be descriptive or path');
  }
  if (!Array.isArray(definition.steps) || definition.steps.length < 1 || definition.steps.length > 33) {
    fieldError(id, 'definition.steps', 'must contain 1–33 steps');
  }
  const steps = definition.steps.map((step, index) => validateDefinitionStep(id, index, step));
  const misplaced = steps.findIndex((step, index) => step.inspectCleanCommit && (index === 0 || index !== steps.length - 1));
  if (misplaced >= 0) fieldError(id, `definition.steps[${misplaced}].inspectCleanCommit`, 'requires a preceding step and must be last');
  validateLoops(id, steps);
  // When Develop hands over for a check; without it the run ends Develop on COMPLETE alone.
  if (Object.hasOwn(definition, 'checks')) {
    const [problem] = checkSettingsErrors(definition.checks, { required: ['everyPhases', 'verifyRepairs'], prefix: 'definition.checks' });
    if (problem) fieldError(id, problem.field, problem.message);
    if (plannedCheckShape(steps) === null) fieldError(id, 'definition.checks', 'needs a check step that loops back to a Develop step');
  }
  if (Object.hasOwn(definition, 'closureCapability')) {
    const capability = definition.closureCapability;
    if (!['delivery-v1','report-v1','planning-v1'].includes(capability)
      || (capability === 'delivery-v1') !== steps.some(step => step.testCapability)
      || (capability === 'report-v1' && !steps.some(step => step.reviewCapability))) {
      fieldError(id, 'definition.closureCapability', 'expected a supported closure protocol matching the pinned steps');
    }
  }
  if (Object.hasOwn(definition, 'adaptive')) validateAdaptive(id, definition);
  return {
    workflowId: definition.workflowId,
    workflowName: definition.workflowName.trim(),
    workflowRevision: definition.workflowRevision,
    ...(Object.hasOwn(definition, 'closureCapability') && {closureCapability: definition.closureCapability}),
    agentsDecide: definition.agentsDecide,
    ...(Object.hasOwn(definition, 'developmentOptOut') && { developmentOptOut: definition.developmentOptOut }),
    ...(Object.hasOwn(definition, 'developmentProfile') && { developmentProfile: definition.developmentProfile }),
    ...(Object.hasOwn(definition, 'checks') && { checks: { everyPhases: definition.checks.everyPhases, verifyRepairs: definition.checks.verifyRepairs } }),
    progressFile: definition.progressFile,
    notesDir: definition.notesDir,
    inputMode,
    // A run stored before runs were labelled has no `team`; it reads as a run with no team.
    ...(Object.hasOwn(definition, 'team') && { team: validateTeamLabel(id, definition.team) }),
    // Pinned at launch for an adaptive run only; a run without it behaves as it always did.
    ...(Object.hasOwn(definition, 'adaptive') && { adaptive: definition.adaptive }),
    steps,
  };
}

function validateSessionId(id, field, sessionId, project) {
  if (sessionId === null) return null;
  if (typeof sessionId !== 'string' || !new RegExp(`^${escapeRegExp(project)}-\\d+$`).test(sessionId)) {
    fieldError(id, field, 'must match project-N');
  }
  return sessionId;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function validateStepProgress(id, index, step, project) {
  const prefix = `steps[${index}]`;
  if (!isPlainObject(step)) fieldError(id, prefix, 'must be an object');
  for (const key of Object.keys(step)) {
    if (!['status', 'sessionId', 'priorSessionIds', 'attempt', 'iteration', 'roundsCompleted', 'extraRounds', 'detail', 'startedAt', 'finishedAt', 'elapsedMs', 'quotaBlocked', 'quotaRestartPending', 'phaseBudget', 'limit', 'ownerChecks', 'checksPassed', 'check'].includes(key)) {
      fieldError(id, `${prefix}.${key}`, 'unknown field');
    }
  }
  if (!STEP_STATUSES.has(step.status)) fieldError(id, `${prefix}.status`, 'invalid');
  if (!Array.isArray(step.priorSessionIds)) fieldError(id, `${prefix}.priorSessionIds`, 'must be an array');
  const priorSessionIds = step.priorSessionIds.map((sid, i) => {
    if (typeof sid !== 'string' || !new RegExp(`^${escapeRegExp(project)}-\\d+$`).test(sid)) {
      fieldError(id, `${prefix}.priorSessionIds[${i}]`, 'must match project-N');
    }
    return sid;
  });
  if (!Number.isInteger(step.attempt) || step.attempt < 0) {
    fieldError(id, `${prefix}.attempt`, 'must be ≥ 0');
  }
  if (!Number.isSafeInteger(step.iteration) || step.iteration < 0) {
    fieldError(id, `${prefix}.iteration`, 'must be a safe integer ≥ 0');
  }
  // How many rounds of its loop a step that loops back has finished and sent back to the start.
  if (!Number.isInteger(step.roundsCompleted) || step.roundsCompleted < 0) {
    fieldError(id, `${prefix}.roundsCompleted`, 'must be an integer ≥ 0');
  }
  // How many of those rounds were checks that passed while phases were still open.
  if (Object.hasOwn(step, 'checksPassed')
    && (!Number.isInteger(step.checksPassed) || step.checksPassed < 0 || step.checksPassed > step.roundsCompleted)) {
    fieldError(id, `${prefix}.checksPassed`, 'must be an integer from 0 to roundsCompleted');
  }
  // What the check under way covers and what was finished when it started.
  const checkProblem = Object.hasOwn(step, 'check') ? stepCheckProblem(step.check) : null;
  if (checkProblem !== null) fieldError(id, `${prefix}.${checkProblem}`, 'invalid');
  // How many extra rounds past its configured maximum the owner granted this step, one per pause.
  const extraRounds = Object.hasOwn(step, 'extraRounds') ? step.extraRounds : 0;
  if (!Number.isInteger(extraRounds) || extraRounds < 0 || extraRounds > 100) {
    fieldError(id, `${prefix}.extraRounds`, 'must be an integer 0–100');
  }
  // The current phase's round budget of a loop step with rounds per phase, and which limit the
  // step stopped at. Rows stored before phase budgets have neither and are upgraded to null.
  const phaseBudget = Object.hasOwn(step, 'phaseBudget') ? step.phaseBudget : null;
  const budgetProblem = phaseBudgetProblem(phaseBudget);
  if (budgetProblem !== null) {
    fieldError(id, `${prefix}.${budgetProblem}`, 'invalid');
  }
  const limit = Object.hasOwn(step, 'limit') ? step.limit : null;
  if (![null, 'phase', 'overall'].includes(limit)) fieldError(id, `${prefix}.limit`, 'must be null, phase or overall');
  if (limit === 'phase' && phaseBudget === null) fieldError(id, `${prefix}.limit`, 'phase needs a phase budget');
  // The time the step has worked over all its starts, in milliseconds; see addWorkedTime in run-machine.js.
  if (!Number.isInteger(step.elapsedMs) || step.elapsedMs < 0) {
    fieldError(id, `${prefix}.elapsedMs`, 'must be an integer ≥ 0');
  }
  let detail = step.detail;
  if (detail !== null) {
    detail = requireString(id, `${prefix}.detail`, detail, { max: 2000, singleLine: false, min: 0, allowEmpty: false });
  }
  // The checks a closing step is paused on because only the owner can settle them.
  const hasOwnerChecks = Object.hasOwn(step, 'ownerChecks');
  const ownerChecks = step.ownerChecks;
  if (hasOwnerChecks && (!Array.isArray(ownerChecks) || ownerChecks.length < 1 || ownerChecks.length > 200 ||
      new Set(ownerChecks).size !== ownerChecks.length ||
      ownerChecks.some(check => typeof check !== 'string' || !check.trim() || check.length > 256))) {
    fieldError(id, `${prefix}.ownerChecks`, 'must be 1 to 200 distinct non-empty check IDs');
  }
  if (Object.hasOwn(step, 'quotaRestartPending') && step.quotaRestartPending !== true) {
    fieldError(id, `${prefix}.quotaRestartPending`, 'must be true when present');
  }
  return {
    status: step.status,
    sessionId: validateSessionId(id, `${prefix}.sessionId`, step.sessionId, project),
    priorSessionIds,
    attempt: step.attempt,
    iteration: step.iteration,
    roundsCompleted: step.roundsCompleted,
    ...(Object.hasOwn(step, 'checksPassed') && { checksPassed: step.checksPassed }),
    ...(Object.hasOwn(step, 'check') && { check: structuredClone(step.check) }),
    extraRounds,
    detail,
    startedAt: requireIso(id, `${prefix}.startedAt`, step.startedAt, { allowNull: true }),
    finishedAt: requireIso(id, `${prefix}.finishedAt`, step.finishedAt, { allowNull: true }),
    elapsedMs: step.elapsedMs,
    phaseBudget: phaseBudget === null ? null : { ...phaseBudget },
    limit,
    ...(Object.hasOwn(step, 'quotaBlocked') && {
      quotaBlocked: requireString(id, `${prefix}.quotaBlocked`, step.quotaBlocked, { max: 256 }),
    }),
    ...(step.quotaRestartPending && { quotaRestartPending: true }),
    ...(hasOwnerChecks && { ownerChecks: [...ownerChecks] }),
  };
}

function validateRunRecord(id, record) {
  if (!isUuid(id)) fieldError(id ?? 'unknown', 'id', 'must be a UUID');
  if (typeof record.requestId !== 'string' || !REQUEST_ID_RE.test(record.requestId)) {
    fieldError(id, 'request_id', 'invalid');
  }
  if (!isUuid(record.workflowId)) fieldError(id, 'workflow_id', 'must be a UUID');
  requireString(id, 'project', record.project, { max: 256 });
  if (typeof record.input !== 'string' || record.input.length > 4096 || RUN_INPUT.test(record.input)) {
    fieldError(id, 'input', 'invalid');
  }
  if (!RUN_STATUSES.has(record.status)) fieldError(id, 'status', 'invalid');

  const stopReason = record.stopReason;
  if (record.status === 'stopped') {
    if (!STOP_REASONS.includes(stopReason)) fieldError(id, 'stop_reason', 'required when stopped');
  } else if (stopReason !== null) {
    fieldError(id, 'stop_reason', 'must be null unless stopped');
  }

  const error = record.error;
  if (record.status === 'error') {
    if (typeof error !== 'string' || !error.trim() || error.length > 2000 || MULTI_LINE.test(error)) {
      fieldError(id, 'error', 'required when status is error');
    }
  } else if (error !== null) {
    fieldError(id, 'error', 'must be null unless status is error');
  }

  const definition = validateDefinition(id, record.definition);
  // Only descriptive input may hold line breaks; path input (and older rows) stay one line.
  if (definition.inputMode === 'path' && record.input.includes('\n')) fieldError(id, 'input', 'must be one line for path input');
  if (!Array.isArray(record.steps) || record.steps.length !== definition.steps.length) {
    fieldError(id, 'steps', 'length must match definition steps');
  }
  if (!Number.isInteger(record.currentStepIndex)
    || record.currentStepIndex < 0
    || record.currentStepIndex >= record.steps.length) {
    fieldError(id, 'current_step_index', 'out of range');
  }

  const steps = record.steps.map((step, index) => validateStepProgress(id, index, step, record.project));
  steps.forEach((step, index) => {
    if (Object.hasOwn(step, 'ownerChecks') && !(record.status === 'stopped' && record.stopReason === 'no_progress' &&
        index === record.currentStepIndex && step.status === 'stopped')) {
      fieldError(id, `steps[${index}].ownerChecks`, 'only on the current step of a run stopped for no progress');
    }
    const { repeat } = definition.steps[index];
    const granted = step.extraRounds ?? 0;
    if (step.phaseBudget !== null && !Object.hasOwn(repeat, 'roundsPerPhase')) {
      fieldError(id, `steps[${index}].phaseBudget`, 'must be null for a step without rounds per phase');
    }
    if (Object.hasOwn(step, 'check') && repeat.mode !== 'loop_back') {
      fieldError(id, `steps[${index}].check`, 'only on a step that loops back');
    }
    if (Object.hasOwn(step, 'checksPassed') && repeat.mode !== 'loop_back') {
      fieldError(id, `steps[${index}].checksPassed`, 'only on a step that loops back');
    }
    if (repeat.mode === 'once') {
      if (step.roundsCompleted !== 0) fieldError(id, `steps[${index}].roundsCompleted`, 'must be 0 for a step that does not loop back');
      if (granted !== 0) fieldError(id, `steps[${index}].extraRounds`, 'must be 0 for a step that runs once');
    } else if (repeat.mode === 'until_complete') {
      if (step.roundsCompleted !== 0) fieldError(id, `steps[${index}].roundsCompleted`, 'must be 0 for a step that does not loop back');
    } else if (countedRounds(step) >= repeat.max + granted) {
      fieldError(id, `steps[${index}].roundsCompleted`, `must be less than the maximum of ${repeat.max + granted} rounds`);
    }
  });
  requireAbsPath(id, 'home_path', record.homePath);
  requireAbsPath(id, 'worktree_path', record.worktreePath);
  requireString(id, 'worktree_branch', record.worktreeBranch, { max: 256 });

  let baseCommit = record.baseCommit;
  if (baseCommit !== null) {
    if (typeof baseCommit !== 'string' || !COMMIT_RE.test(baseCommit)) {
      fieldError(id, 'base_commit', 'must be null or a 40-hex commit id');
    }
  }
  if (!WORKTREE_STATES.has(record.worktreeState)) fieldError(id, 'worktree_state', 'invalid');
  let worktreeDetail = record.worktreeDetail;
  if (worktreeDetail !== null) {
    worktreeDetail = requireString(id, 'worktree_detail', worktreeDetail, {
      max: 2000,
      singleLine: false,
    });
  }

  // What the agent asked for; present only while the run waits on that request.
  if (record.inputRequest === undefined) fieldError(id, 'input_request', 'is required (null when the run is not waiting on a request)');
  let inputRequest;
  try {
    inputRequest = validateInputRequest(record.inputRequest);
  } catch (err) {
    fieldError(id, 'input_request', err.message);
  }
  if (inputRequest !== null && record.status !== 'needs_input') {
    fieldError(id, 'input_request', 'must be null unless status is needs_input');
  }

  // The task whose worktree the run works in; null for a run outside any task.
  if (record.taskId !== null && !isUuid(record.taskId)) fieldError(id, 'task_id', 'must be a UUID, or null when the run belongs to no task');

  // What the run is for: ordinary work, or a role-eval measurement (Spec §4.7).
  // Older callers omit it and get ordinary work.
  if (record.purpose === undefined) record.purpose = 'work';
  if (record.purpose !== 'work' && record.purpose !== 'eval') {
    fieldError(id, 'purpose', 'must be work or eval');
  }

  // Ordered attachment identities; older rows and attachment-free starts use [].
  // An explicit null is not a migrated empty manifest — omit the field or pass [].
  // Request-side validateAttachmentManifest(null) still defaults to [] for clients.
  if (record.attachments === null) {
    fieldError(id, 'attachments', 'must be an array');
  }
  let attachments;
  try {
    attachments = validateAttachmentManifest(record.attachments, { notesDir: definition.notesDir });
  } catch (err) {
    const message = err?.message || 'invalid';
    const field = message.startsWith('attachments') ? message.split(':')[0] : 'attachments';
    fieldError(id, field, message.includes(':') ? message.slice(message.indexOf(':') + 1).trim() : message);
  }

  let workflowState = record.workflowState ?? null;
  if (workflowState !== null) {
    if (!isPlainObject(workflowState)) fieldError(id, 'workflow_state', 'must be null or an object');
    if (!isPlainObject(workflowState.request)
      || typeof workflowState.status !== 'string'
      || typeof workflowState.phase !== 'string'
      || !Number.isInteger(workflowState.pass) || workflowState.pass < 0
      || (workflowState.identifier !== null && typeof workflowState.identifier !== 'string')
      || !Array.isArray(workflowState.passIdentifiers)
      || !Array.isArray(workflowState.issuedIdentifiers)) {
      fieldError(id, 'workflow_state', 'is malformed');
    }
    try {
      validateHandoffState(workflowState);
    } catch (err) {
      fieldError(id, 'workflow_state.' + (err.field ?? 'handoffRecovery'), err.message);
    }
    const { startAfterPass, maxIterations, ownerContext } = workflowState.request;
    if (startAfterPass !== undefined && (!Number.isInteger(startAfterPass) || startAfterPass < 1
      || !Number.isInteger(maxIterations) || maxIterations > 100 || startAfterPass >= maxIterations
      || startAfterPass > workflowState.pass)) {
      fieldError(id, 'workflow_state.request.startAfterPass', 'must identify a completed pass below the iteration limit');
    }
    if (ownerContext !== undefined && (typeof ownerContext !== 'string' || !ownerContext.trim()
      || ownerContext.length > 8200 || /[\x00-\x09\x0b-\x1f\x7f]/.test(ownerContext))) {
      fieldError(id, 'workflow_state.request.ownerContext', 'must be recorded owner feedback or an answer');
    }
    if (!['running', 'needs_input'].includes(record.status)) {
      workflowState = null;
    }
  }

  const finishedAt = requireIso(id, 'finished_at', record.finishedAt, { allowNull: true });
  if (['complete', 'stopped', 'error'].includes(record.status)) {
    if (finishedAt === null) fieldError(id, 'finished_at', 'required for terminal statuses');
  }

  return {
    id,
    requestId: record.requestId,
    workflowId: record.workflowId,
    purpose: record.purpose,
    project: record.project,
    host: typeof record.host === 'string' && record.host.trim() ? record.host.trim() : 'local',
    input: record.input,
    status: record.status,
    stopReason,
    currentStepIndex: record.currentStepIndex,
    error,
    definition,
    steps,
    homePath: record.homePath,
    worktreePath: record.worktreePath,
    worktreeBranch: record.worktreeBranch,
    baseCommit,
    worktreeState: record.worktreeState,
    worktreeDetail,
    inputRequest,
    taskId: record.taskId,
    attachments,
    workflowState,
    createdAt: requireIso(id, 'created_at', record.createdAt),
    updatedAt: requireIso(id, 'updated_at', record.updatedAt),
    finishedAt,
  };
}

function rowToRecord(row) {
  let definition;
  let steps;
  try {
    definition = JSON.parse(row.definition);
  } catch {
    fieldError(row.id, 'definition', 'must be valid JSON');
  }
  try {
    steps = JSON.parse(row.steps);
  } catch {
    fieldError(row.id, 'steps', 'must be valid JSON');
  }
  let inputRequest = null;
  if (row.input_request !== null) {
    try {
      inputRequest = JSON.parse(row.input_request);
    } catch {
      fieldError(row.id, 'input_request', 'must be valid JSON');
    }
    // A stored JSON null would read as "not asked" without ever having been written that way.
    if (inputRequest === null) fieldError(row.id, 'input_request', 'must be SQL NULL or a JSON object');
  }
  let attachments = [];
  if (row.attachments !== null && row.attachments !== undefined) {
    try {
      attachments = JSON.parse(row.attachments);
    } catch {
      fieldError(row.id, 'attachments', 'must be valid JSON');
    }
    // A stored JSON null is not a migrated empty manifest — only a JSON array is valid.
    if (attachments === null) fieldError(row.id, 'attachments', 'must be a JSON array');
  }
  let workflowState = null;
  if (row.workflow_state !== null && row.workflow_state !== undefined) {
    try {
      workflowState = JSON.parse(row.workflow_state);
    } catch {
      fieldError(row.id, 'workflow_state', 'must be valid JSON');
    }
    if (workflowState === null) fieldError(row.id, 'workflow_state', 'must be SQL NULL or a JSON object');
  }
  return validateRunRecord(row.id, {
    requestId: row.request_id,
    workflowId: row.workflow_id,
    purpose: row.purpose,
    project: row.project,
    host: row.host ?? 'local',
    input: row.input,
    status: row.status,
    stopReason: row.stop_reason,
    currentStepIndex: row.current_step_index,
    error: row.error,
    definition,
    steps,
    homePath: row.home_path,
    worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch,
    baseCommit: row.base_commit,
    worktreeState: row.worktree_state,
    worktreeDetail: row.worktree_detail,
    inputRequest,
    taskId: row.task_id,
    attachments,
    workflowState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  });
}

function persistValues(record) {
  return [
    record.id,
    record.requestId,
    record.workflowId,
    record.purpose,
    record.project,
    record.input,
    record.status,
    record.stopReason,
    record.currentStepIndex,
    record.error,
    JSON.stringify(record.definition),
    JSON.stringify(record.steps),
    record.homePath,
    record.worktreePath,
    record.worktreeBranch,
    record.baseCommit,
    record.worktreeState,
    record.worktreeDetail,
    record.createdAt,
    record.updatedAt,
    record.finishedAt,
    record.inputRequest === null ? null : JSON.stringify(record.inputRequest),
    record.taskId,
    JSON.stringify(record.attachments),
    record.workflowState === null ? null : JSON.stringify(record.workflowState),
    record.host ?? 'local',
  ];
}

function isUniqueConflict(err) {
  return err && (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(err.message));
}

export function createRunStore(db, { now = () => new Date().toISOString(), interruptOnStart = true } = {}) {
  if (!db) throw new Error('pipeline_runs: a database handle is required');
  db.exec(`
    CREATE TABLE IF NOT EXISTS pipeline_runs (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      workflow_id TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'work',
      project TEXT NOT NULL,
      input TEXT NOT NULL,
      status TEXT NOT NULL,
      stop_reason TEXT,
      current_step_index INTEGER NOT NULL,
      error TEXT,
      definition TEXT NOT NULL,
      steps TEXT NOT NULL,
      home_path TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      worktree_branch TEXT NOT NULL,
      base_commit TEXT,
      worktree_state TEXT NOT NULL,
      worktree_detail TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      input_request TEXT,
      task_id TEXT,
      attachments TEXT NOT NULL DEFAULT '[]',
      workflow_state TEXT,
      host TEXT NOT NULL DEFAULT 'local'
    );
    CREATE TABLE IF NOT EXISTS quality_snapshots (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL CHECK (ordinal > 0),
      digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
      body TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
      created_at TEXT NOT NULL,
      UNIQUE (run_id, ordinal)
    );
    CREATE TRIGGER IF NOT EXISTS quality_snapshots_no_update BEFORE UPDATE ON quality_snapshots
      BEGIN SELECT RAISE(ABORT, 'Quality snapshots are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS quality_snapshots_no_delete BEFORE DELETE ON quality_snapshots
      WHEN EXISTS (SELECT 1 FROM pipeline_runs WHERE id = OLD.run_id)
      BEGIN SELECT RAISE(ABORT, 'Quality snapshots are immutable'); END;
  `);
  // Databases created before input requests have no such column; their runs were not waiting on one.
  if (!db.prepare('PRAGMA table_info(pipeline_runs)').all().some(column => column.name === 'input_request')) {
    db.exec('ALTER TABLE pipeline_runs ADD COLUMN input_request TEXT');
  }
  // Runs stored before tasks existed belong to none.
  if (!db.prepare('PRAGMA table_info(pipeline_runs)').all().some(column => column.name === 'task_id')) {
    db.exec('ALTER TABLE pipeline_runs ADD COLUMN task_id TEXT');
  }
  // Runs stored before attachments existed have an empty manifest.
  if (!db.prepare('PRAGMA table_info(pipeline_runs)').all().some(column => column.name === 'attachments')) {
    db.exec(`ALTER TABLE pipeline_runs ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'`);
  }
  // Runs stored before live restart recovery existed have no persisted workflow pass state.
  if (!db.prepare('PRAGMA table_info(pipeline_runs)').all().some(column => column.name === 'workflow_state')) {
    db.exec('ALTER TABLE pipeline_runs ADD COLUMN workflow_state TEXT');
  }
  // Runs stored before cross-host workflows existed ran on the local host.
  if (!db.prepare('PRAGMA table_info(pipeline_runs)').all().some(column => column.name === 'host')) {
    db.exec("ALTER TABLE pipeline_runs ADD COLUMN host TEXT NOT NULL DEFAULT 'local'");
  }
  // Runs stored before role evals existed did ordinary work (Spec §4.7).
  if (!db.prepare('PRAGMA table_info(pipeline_runs)').all().some(column => column.name === 'purpose')) {
    db.exec("ALTER TABLE pipeline_runs ADD COLUMN purpose TEXT NOT NULL DEFAULT 'work'");
  }

  // Runs stored before step loops and agent decisions existed: the owner decided, and no loop
  // round had run. Their snapshots gain both facts once; nothing else about them changes.
  const upgradeStored = db.transaction(() => {
    const save = db.prepare('UPDATE pipeline_runs SET definition = ?, steps = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id, definition, steps FROM pipeline_runs').all()) {
      let definition;
      let steps;
      try {
        definition = JSON.parse(row.definition);
      } catch {
        fieldError(row.id, 'definition', 'must be valid JSON');
      }
      try {
        steps = JSON.parse(row.steps);
      } catch {
        fieldError(row.id, 'steps', 'must be valid JSON');
      }
      if (!isPlainObject(definition)) fieldError(row.id, 'definition', 'must be an object');
      if (!Array.isArray(steps)) fieldError(row.id, 'steps', 'must be an array');
      const lacksRounds = step => isPlainObject(step) && !Object.hasOwn(step, 'roundsCompleted');
      const lacksLoopAllowance = step => isPlainObject(step) && (!Object.hasOwn(step, 'extraRounds') || !Object.hasOwn(step, 'phaseBudget') || !Object.hasOwn(step, 'limit'));
      const lacksDecide = !Object.hasOwn(definition, 'agentsDecide');
      const lacksProgress = !Object.hasOwn(definition, 'progressFile');
      const lacksNotes = !Object.hasOwn(definition, 'notesDir');
      const lacksFlags = step => isPlainObject(step) && (!Object.hasOwn(step, 'readOnly') || !Object.hasOwn(step, 'approval') || !Object.hasOwn(step, 'role') || !Object.hasOwn(step, 'askOwner'));
      if (!lacksDecide && !lacksProgress && !lacksNotes && !steps.some(lacksRounds) && !steps.some(lacksLoopAllowance) && !definition.steps?.some(lacksFlags)) continue;
      save.run(
        JSON.stringify({ ...definition, ...(lacksDecide ? { agentsDecide: false } : {}), ...(lacksProgress ? { progressFile: null } : {}), ...(lacksNotes ? { notesDir: null } : {}), steps: definition.steps?.map(step => isPlainObject(step) ? { ...step, ...(!Object.hasOwn(step, 'readOnly') ? { readOnly: false } : {}), ...(!Object.hasOwn(step, 'approval') ? { approval: false } : {}), ...(!Object.hasOwn(step, 'role') ? { role: '' } : {}), ...(!Object.hasOwn(step, 'askOwner') ? { askOwner: false } : {}) } : step) }),
        JSON.stringify(steps.map(step => (!isPlainObject(step) ? step : { ...(lacksRounds(step) ? { roundsCompleted: 0 } : {}), ...step, ...(!Object.hasOwn(step, 'extraRounds') ? { extraRounds: 0 } : {}), ...(!Object.hasOwn(step, 'phaseBudget') ? { phaseBudget: null } : {}), ...(!Object.hasOwn(step, 'limit') ? { limit: null } : {}) }))),
        row.id,
      );
    }
  });
  upgradeStored();

  // Continue at a limit used to leave the step reading `limit_reached` for good. A step the
  // run has moved past, or the last step of a complete run, had its limit accepted.
  const upgradeAcceptedLimits = db.transaction(() => {
    const save = db.prepare('UPDATE pipeline_runs SET steps = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id, status, current_step_index, steps FROM pipeline_runs').all()) {
      let steps;
      try { steps = JSON.parse(row.steps); } catch { fieldError(row.id, 'steps', 'must be valid JSON'); }
      if (!Array.isArray(steps)) fieldError(row.id, 'steps', 'must be an array');
      const accepted = (step, index) => isPlainObject(step) && step.status === 'limit_reached'
        && (index < row.current_step_index || row.status === 'complete');
      if (!steps.some(accepted)) continue;
      save.run(JSON.stringify(steps.map((step, index) => (accepted(step, index) ? { ...step, status: 'limit_accepted' } : step))), row.id);
    }
  });
  upgradeAcceptedLimits();

  // Steps stored before their working time was kept: only the last start and its end are known,
  // so a step that finished it gets that stretch and any other step gets none.
  const upgradeWorkedTime = db.transaction(() => {
    const save = db.prepare('UPDATE pipeline_runs SET steps = ? WHERE id = ?');
    for (const row of db.prepare('SELECT id, steps FROM pipeline_runs').all()) {
      let steps;
      try { steps = JSON.parse(row.steps); } catch { fieldError(row.id, 'steps', 'must be valid JSON'); }
      if (!Array.isArray(steps)) fieldError(row.id, 'steps', 'must be an array');
      const lacks = step => isPlainObject(step) && !Object.hasOwn(step, 'elapsedMs');
      if (!steps.some(lacks)) continue;
      const lastStretch = (step) => {
        const worked = Date.parse(step.finishedAt) - Date.parse(step.startedAt);
        return Number.isInteger(worked) && worked >= 0 ? worked : 0;
      };
      save.run(JSON.stringify(steps.map(step => (lacks(step) ? { ...step, elapsedMs: lastStretch(step) } : step))), row.id);
    }
  });
  upgradeWorkedTime();

  const read = db.prepare('SELECT * FROM pipeline_runs WHERE id = ?');
  const readByRequest = db.prepare('SELECT * FROM pipeline_runs WHERE request_id = ?');
  const readAll = db.prepare('SELECT * FROM pipeline_runs ORDER BY created_at DESC, id DESC');
  const readActive = db.prepare(
    "SELECT * FROM pipeline_runs WHERE status IN ('pending', 'running', 'needs_input', 'awaiting_approval', 'limit_paused') ORDER BY created_at DESC, id DESC"
  );
  const insert = db.prepare(`
    INSERT INTO pipeline_runs (
      id, request_id, workflow_id, purpose, project, input, status, stop_reason, current_step_index,
      error, definition, steps, home_path, worktree_path, worktree_branch, base_commit,
      worktree_state, worktree_detail, created_at, updated_at, finished_at, input_request, task_id,
      attachments, workflow_state, host
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateStmt = db.prepare(`
    UPDATE pipeline_runs SET
      request_id = ?, workflow_id = ?, purpose = ?, project = ?, input = ?, status = ?, stop_reason = ?,
      current_step_index = ?, error = ?, definition = ?, steps = ?, home_path = ?,
      worktree_path = ?, worktree_branch = ?, base_commit = ?, worktree_state = ?,
      worktree_detail = ?, created_at = ?, updated_at = ?, finished_at = ?, input_request = ?, task_id = ?,
      attachments = ?, workflow_state = ?, host = ?
    WHERE id = ?
  `);
  const rewriteHostStmt = db.prepare('UPDATE pipeline_runs SET host = ? WHERE lower(host) = lower(?)');

  const recordCache = new Map();
  const sameRawRow = (a, b) => {
    for (const key in a) if (a[key] !== b[key]) return false;
    return true;
  };
  const deepFreeze = value => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
  };
  const hydrateRow = row => {
    const cached = recordCache.get(row.id);
    if (cached && sameRawRow(cached.raw, row)) return cached.record;
    const record = deepFreeze(rowToRecord(row));
    recordCache.set(row.id, { raw: row, record });
    return record;
  };

  const get = id => {
    if (!isUuid(id)) throw new Error('pipeline_runs: id must be a UUID');
    const row = read.get(id);
    if (!row) {
      recordCache.delete(id);
      return null;
    }
    const record = hydrateRow(row);
    if (record.id !== id) {
      throw new Error(`pipeline_runs row ${id} field id: persisted identity does not match key`);
    }
    return structuredClone(record);
  };

  const write = record => {
    const values = persistValues(record);
    updateStmt.run(...values.slice(1), record.id);
    return get(record.id);
  };

  const audit = createRunAudit(db);
  const markInterruptedRow = (row, stamp) => {
    if (!INTERRUPTIBLE.has(row.status)) return false;
    let steps;
    try {
      steps = JSON.parse(row.steps);
    } catch {
      fieldError(row.id, 'steps', 'must be valid JSON');
    }
    if (!Array.isArray(steps) || row.current_step_index < 0 || row.current_step_index >= steps.length) {
      fieldError(row.id, 'current_step_index', 'out of range');
    }
    const updatedAt = nextRevision(row.id, row.updated_at, stamp);
    audit.append(get(row.id), {kind:'interrupted',detail:'Controller could not reattach'}, updatedAt);
    const nextSteps = steps.map((step, index) => (
      index === row.current_step_index ? { ...step, status: 'interrupted' } : step
    ));
    db.prepare(`
      UPDATE pipeline_runs
      SET status = 'interrupted', steps = ?, updated_at = ?, input_request = NULL, workflow_state = NULL
      WHERE id = ?
    `).run(JSON.stringify(nextSteps), updatedAt, row.id);
    return true;
  };

  const interruptUnfinished = db.transaction(() => {
    const rows = db.prepare('SELECT id, status, current_step_index, steps, updated_at FROM pipeline_runs').all();
    const stamp = now();
    for (const row of rows) {
      markInterruptedRow(row, stamp);
    }
  });
  if (interruptOnStart) interruptUnfinished();

  const markInterrupted = db.transaction((id) => {
    if (!isUuid(id)) throw new Error('pipeline_runs: id must be a UUID');
    const row = read.get(id);
    if (!row) throw new Error(`pipeline_runs row ${id}: not found`);
    markInterruptedRow(row, now());
    return get(id);
  });

  const attribution = createTeamAttribution(db);
  const quality = createQualityStore(db, { now });
  const turns = createRunTurnStore(db, { now });
  const saveSnapshot = db.prepare(`INSERT INTO quality_snapshots(id,run_id,ordinal,digest,body,created_at)
    VALUES(?,?,1,?,?,?)`);
  const create = db.transaction((input, context) => {
    const id = input?.id === undefined ? randomUUID() : input.id;
    if (!isUuid(id)) throw new Error('pipeline_runs: id must be a UUID');
    const stamp = now();
    const record = validateRunRecord(id, { ...input, createdAt: stamp, updatedAt: stamp });
    const origin = context && record.purpose === 'work' ? attribution.prepare(record, context) : null;
    try {
      insert.run(...persistValues(origin?.trialId ? validateRunRecord(id, record) : record));
    } catch (err) {
      if (isUniqueConflict(err)) throw new Error('pipeline_runs: requestId already exists');
      throw err;
    }
    audit.append(record, {kind:'created',detail:null}, stamp);
    if (origin) attribution.save(id, origin);
    if (Object.hasOwn(input, 'qualitySnapshot')) {
      const snapshot = input.qualitySnapshot;
      const body = snapshotBody(id, snapshot);
      saveSnapshot.run(randomUUID(), id, snapshot.digest, body, stamp);
    }
    // In the same transaction: a run that is measured is never stored without its objective.
    if (input.objective !== undefined) quality.objectives.open(id, input.objective);
    return get(id);
  });
  return {
    get,
    quality,
    turns,
    markInterrupted,
    testTiming: createTestTiming(db),
    auditPage: audit.page,
    verificationAttempts: audit.verificationAttempts,
    acceptedVerificationAttempts: audit.acceptedVerificationAttempts,
    repairAssignmentAttempt: audit.repairAssignmentAttempt,
    acceptedRepairContinue: audit.acceptedRepairContinue,
    repairBudget(runId, verifierIndex, at, convergence = null) {
      return repairBudget(audit.timingEvents(runId), verifierIndex, at, convergence);
    },
    lastAuditDetail: audit.lastDetail,
    lastAuditDetailOf: audit.lastDetailOf,
    lastAuditKindOf: audit.lastKindOf,
    recordAudit(id, kind, detail = null) { audit.append(get(id), {kind,detail}, now()); },
    attribution: attribution.get,
    participation: attribution.participation,
    attemptDurations: attribution.attemptDurations,
    attributedIds: attribution.ids,
    recordAttempt(run) {
      if (run.purpose === 'work') attribution.recordAttempt(run);
    },
    getByRequestId(requestId) {
      if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
        throw new Error('pipeline_runs: requestId is invalid');
      }
      const row = readByRequest.get(requestId);
      if (!row) return null;
      return structuredClone(hydrateRow(row));
    },
    list() {
      const rows = readAll.all();
      const present = new Set();
      const records = rows.map(row => {
        present.add(row.id);
        return hydrateRow(row);
      });
      if (recordCache.size > present.size) {
        for (const id of recordCache.keys()) {
          if (!present.has(id)) recordCache.delete(id);
        }
      }
      return records;
    },
    listActive() {
      return readActive.all().map(hydrateRow);
    },
    create: create.immediate,
    update(id, patch, options) {
      const save = () => {
        const current = get(id);
        if (!current) throw new Error(`pipeline_runs row ${id}: not found`);
        if (options?.expectedUpdatedAt !== undefined && current.updatedAt !== options.expectedUpdatedAt) return null;
        const next = validateRunRecord(id, {
          ...current,
          ...patch,
          id,
          createdAt: current.createdAt,
          // The timestamp is also the edit revision, even for writes in the same millisecond.
          updatedAt: nextRevision(id, current.updatedAt, now()),
        });
        if (options?.audit) {
          const beginning = ['start', 'resume', 'agent_restarted', 'agent_switched'].includes(options.audit.kind);
          audit.append(beginning ? next : current, options.audit, next.updatedAt);
        }
        if (options?.mixed) attribution.markMixed(id, options.team);
        const { end, open, check } = options?.turns ?? {};
        if (check) {
          turns.appendCheck(id, check);
          const kind = check.result === 'repairs' ? 'check_repairs' : check.covered.length > 0 ? 'check_passed' : 'check_empty';
          audit.append(current, { kind, detail: `${check.kind}: ${check.covered.length} covered, ${check.reopened.length} reopened` }, next.updatedAt);
        }
        if (end) turns.end(id, end);
        if (open) {
          turns.open(id, open);
          const { turn, kind, reason, phase } = turns.current(id);
          audit.append(next, { kind: 'turn_started', detail: `Turn ${turn}: ${kind}, ${reason}${phase ? `, phase ${phase.number}` : ''}` }, next.updatedAt);
        }
        // A run closes in several places; its turn ends in this one. A stopped or failed run keeps it for Resume.
        const ended = next.status === 'complete' || ['released', 'removed'].includes(next.worktreeState);
        if (ended && turns.current(id)) turns.end(id, { builtPhases: [], endReason: 'run_ended' });
        return write(next);
      };
      return db.transaction(save).immediate();
    },
    rewriteHost(previousName, nextName) {
      if (previousName === nextName) return;
      rewriteHostStmt.run(nextName, previousName);
    },
  };
}
