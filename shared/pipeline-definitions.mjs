import { roundLimitErrors, roundOverrideErrors } from './round-limits.mjs';
import { parseLaunchCommand } from './agent-presets.mjs';

const SINGLE_LINE = /[\x00-\x1f\x7f]/;
const MULTI_LINE = /[\x00-\x08\x0b-\x1f\x7f]/;
/** Descriptive run input may include LF; other controls (NUL, tab, escape, …) are refused. */
const DESCRIPTIVE_INPUT = /[\x00-\x09\x0b-\x1f\x7f]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REQUEST_ID_RE = /^[\w-]{1,128}$/;
const COMPOSED_PROMPT_MAX = 16384;
const PROGRESS_CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const RUN_INPUT_MAX = 4096;
export const RUN_TIMEOUT_LIMITS = Object.freeze({
  agentReadySeconds: Object.freeze({ min: 10, max: 3600, default: 120 }),
  resetSettleSeconds: Object.freeze({ min: 5, max: 600, default: 15 }),
  finalSignalIdleSeconds: Object.freeze({ min: 5, max: 600, default: 24 }),
  lostPromptSeconds: Object.freeze({ min: 5, max: 600, default: 30 }),
  stallWarningMinutes: Object.freeze({ min: 1, max: 240, default: 15 }),
});
export const DEFAULT_RUN_TIMEOUTS = Object.freeze(Object.fromEntries(
  Object.entries(RUN_TIMEOUT_LIMITS).map(([field, limit]) => [field, limit.default]),
));

export function validateRunTimeouts(value) {
  const errors = [];
  if (!isPlainObject(value)) {
    add(errors, 'timeouts', 'A timeouts object is required');
    return errors;
  }
  for (const field of Object.keys(value)) {
    if (!Object.hasOwn(RUN_TIMEOUT_LIMITS, field)) add(errors, `timeouts.${field}`, 'Unknown field');
  }
  for (const [field, { min, max }] of Object.entries(RUN_TIMEOUT_LIMITS)) {
    if (!Number.isInteger(value[field]) || value[field] < min || value[field] > max) {
      add(errors, `timeouts.${field}`, `Use an integer from ${min} to ${max}`);
    }
  }
  return errors;
}

/** CRLF and lone CR become LF before validation and persistence. */
export function normalizeRunInput(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Path input when the Progress file setting includes `{input}`; otherwise descriptive
 * (no Progress file, or a fixed Progress file path).
 */
export function runInputMode(progressFile) {
  return typeof progressFile === 'string' && progressFile.includes('{input}') ? 'path' : 'descriptive';
}

/** Null when valid; otherwise a field error message for `input`. */
export function validateRunInputField(input, { mode = 'descriptive' } = {}) {
  const pathMode = mode === 'path';
  const message = pathMode
    ? `Use 0–${RUN_INPUT_MAX} characters on one line without control characters`
    : `Use 0–${RUN_INPUT_MAX} characters without unsafe control characters`;
  if (typeof input !== 'string') return message;
  const normalized = normalizeRunInput(input);
  const pattern = pathMode ? SINGLE_LINE : DESCRIPTIVE_INPUT;
  if (normalized.length > RUN_INPUT_MAX || pattern.test(normalized)) return message;
  return null;
}

export function isProgressFilePath(value, max = 300) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || PROGRESS_CONTROL.test(value)
    || value.startsWith('/') || value.startsWith('~') || value.includes('\\') || !/\.md$/i.test(value)) return false;
  return value.split('/').every(segment => segment !== '' && segment !== '..');
}

export function isProgressFileTemplate(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 300
    && !PROGRESS_CONTROL.test(value)
    && isProgressFilePath(value.replaceAll('{input}', 'x.md'), Infinity);
}

function add(errors, field, message) {
  errors.push({ field, message });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknown(errors, body, allowed) {
  if (!isPlainObject(body)) {
    add(errors, 'body', 'A JSON object is required');
    return false;
  }
  for (const field of Object.keys(body)) {
    if (!allowed.includes(field)) add(errors, field, 'Unknown field');
  }
  return true;
}

function requireSingleLine(errors, field, value, { min, max, label }) {
  if (typeof value !== 'string') {
    add(errors, field, `${label} is required`);
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max || SINGLE_LINE.test(value)) {
    add(errors, field, `Use ${min}–${max} characters on one line without control characters`);
  }
}

function requireNonBlankSingleLine(errors, field, value, { max, label }) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || SINGLE_LINE.test(value)) {
    add(errors, field, `${label} must contain 1–${max} characters on one line without control characters`);
  }
}

function requireRevision(errors, revision, required) {
  if (revision === undefined) {
    if (required) add(errors, 'revision', 'revision is required');
    return;
  }
  if (!Number.isInteger(revision) || revision < 1) {
    add(errors, 'revision', 'Use a whole number of 1 or more');
  }
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isRunRequestId(value) {
  return typeof value === 'string' && REQUEST_ID_RE.test(value);
}

function teamMemberField(member, field, previousMembers) {
  if (Object.hasOwn(member, field)) return member[field];
  return teamMemberForRole({ members: previousMembers }, member.role)?.[field];
}

export function teamMemberFallbackId(member, previousMembers) {
  return teamMemberField(member, 'fallbackAgentId', previousMembers);
}

export function teamMemberEffort(member, field, previousMembers) {
  if (field === 'fallbackEffort' && member.fallbackAgentId === null && !Object.hasOwn(member, field)) return undefined;
  return teamMemberField(member, field, previousMembers);
}

export function validateTeamBody(body, { revisionRequired = false, current, allowFallbackClear = true, allowEffortClear = revisionRequired } = {}) {
  const errors = [];
  if (!isPlainObject(body)) return [{ field: 'body', message: 'A JSON object is required' }];
  if (Object.keys(body).some(key => !['name', 'members', 'revision'].includes(key))) add(errors, 'body', 'Unknown field');
  requireSingleLine(errors, 'name', body.name, { min: 1, max: 64, label: 'Team name' });
  requireRevision(errors, body.revision, revisionRequired);
  if (!Array.isArray(body.members) || body.members.length < 1 || body.members.length > 32) {
    add(errors, 'members', 'Choose 1–32 team members');
    return errors;
  }
  const roles = new Set();
  body.members.forEach((member, index) => {
    const field = `members[${index}]`;
    if (!isPlainObject(member)) return add(errors, field, 'A member object is required');
    if (Object.keys(member).some(key => !['role', 'agentId', 'fallbackAgentId', 'effort', 'fallbackEffort'].includes(key))) add(errors, field, 'Unknown field');
    requireSingleLine(errors, `${field}.role`, member.role, { min: 1, max: ROLE_MAX, label: 'Role' });
    if (typeof member.role === 'string') {
      const role = member.role.trim().toLowerCase();
      if (roles.has(role)) add(errors, `${field}.role`, 'Each role can appear only once');
      roles.add(role);
    }
    if (!isUuid(member.agentId)) add(errors, `${field}.agentId`, 'Choose an existing agent');
    const fallbackAgentId = typeof member.role === 'string'
      ? teamMemberFallbackId(member, current?.members)
      : member.fallbackAgentId;
    for (const key of ['effort', 'fallbackEffort']) {
      if (!Object.hasOwn(member, key)) continue;
      const value = member[key];
      if (value === null && allowEffortClear) continue;
      if (typeof value !== 'string' || !value.trim() || value.length > 16 || PROGRESS_CONTROL.test(value)) {
        add(errors, `${field}.${key}`, 'Use 1–16 characters on one line without control characters');
      } else if (key === 'fallbackEffort' && !isUuid(fallbackAgentId)) {
        add(errors, `${field}.${key}`, 'Choose a fallback agent before setting its effort');
      }
    }
    if ((fallbackAgentId === null && allowFallbackClear) || (fallbackAgentId === undefined && !Object.hasOwn(member, 'fallbackAgentId'))) return;
    if (!isUuid(fallbackAgentId)) add(errors, `${field}.fallbackAgentId`, 'Choose an existing agent');
    else if (isUuid(member.agentId) && member.agentId.toLowerCase() === fallbackAgentId.toLowerCase()) {
      add(errors, `${field}.fallbackAgentId`, 'Choose an agent different from the primary agent');
    }
  });
  return errors;
}

export function validateRoleBody(body, { revisionRequired = false } = {}) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['name', 'description', 'revision'])) return errors;
  requireSingleLine(errors, 'name', body.name, { min: 1, max: ROLE_MAX, label: 'Role name' });
  optionalLine(errors, 'description', body.description, DESCRIPTION_MAX);
  requireRevision(errors, body.revision, revisionRequired);
  return errors;
}

export const AGENT_ASSIGNMENT_SOURCES = ['workflow', 'team', 'trial', 'override', 'setup', 'fallback'];

export function teamMemberForRole(team, role) {
  if (!team || !Array.isArray(team.members) || typeof role !== 'string' || !role.trim()) return undefined;
  const target = role.trim().toLowerCase();
  return team.members.find(member => typeof member.role === 'string' && member.role.trim().toLowerCase() === target);
}

/** Unique canonical role names required by a list of workflow nodes (in first-seen order). */
export function requiredWorkflowRoles(nodes) {
  if (!Array.isArray(nodes)) return [];
  const seen = new Set();
  const roles = [];
  for (const node of nodes) {
    const role = typeof node?.role === 'string' ? node.role.trim() : '';
    if (!role) continue;
    const key = role.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      roles.push(role);
    }
  }
  return roles;
}

/** Required roles from `nodes` that `team` does not staff. */
export function missingTeamRoles(nodes, team) {
  const required = requiredWorkflowRoles(nodes);
  if (!team || !Array.isArray(team.members)) return required;
  const staffed = new Set(team.members.map(member => (typeof member.role === 'string' ? member.role.trim().toLowerCase() : '')).filter(Boolean));
  return required.filter(role => !staffed.has(role.toLowerCase()));
}

/** True when `team` defines an agent for every role required by `nodes`. */
export function isTeamCompatible(nodes, team) {
  return Boolean(team) && missingTeamRoles(nodes, team).length === 0;
}

/** A renamed Developer step (for example Fix) still implements changes. */
export function isDevelopmentStep(node) {
  return node.name.trim().toLowerCase() === 'develop' || node.role.trim().toLowerCase() === 'developer';
}

export function assignedAgentId(node, team, overrides) {
  if (overrides && Object.hasOwn(overrides, node.name)) {
    const override = overrides[node.name];
    return typeof override === 'string' ? override : override.agentId;
  }
  if (team && node.role) return teamMemberForRole(team, node.role)?.agentId ?? null;
  return null;
}

export function validateAgentBody(body, { revisionRequired = false } = {}) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['name', 'launchCommand', 'resetCommand', 'revision'])) return errors;
  requireSingleLine(errors, 'name', body.name, { min: 1, max: 64, label: 'name' });
  requireNonBlankSingleLine(errors, 'launchCommand', body.launchCommand, { max: 2048, label: 'launchCommand' });
  if (typeof body.launchCommand === 'string' && parseLaunchCommand(body.launchCommand)?.effort) {
    add(errors, 'launchCommand', 'Effort is chosen on the team, not the agent');
  }
  requireNonBlankSingleLine(errors, 'resetCommand', body.resetCommand, { max: 256, label: 'resetCommand' });
  requireRevision(errors, body.revision, revisionRequired);
  return errors;
}

// Which fields each repeat mode takes. `loop_back` sends the run back to an earlier node.
const REPEAT_FIELDS = {
  once: ['mode'],
  until_complete: ['mode', 'max'],
  loop_back: ['mode', 'to', 'max', 'roundsPerPhase', 'roundOverrides'],
};
const REPEAT_KNOWN = ['mode', 'to', 'max', 'roundsPerPhase', 'roundOverrides'];

export function workflowOverrideErrors(repeat, prefix) {
  if (!Object.hasOwn(repeat, 'roundOverrides')) return [];
  const path = prefix + '.roundOverrides';
  if (repeat.mode !== 'loop_back') return [{ field: path, message: 'Overrides require a loop' }];
  const errors = roundOverrideErrors(repeat.roundOverrides, path);
  if (!errors.length && Object.hasOwn(repeat.roundOverrides, 'roundsPerPhase') && !Object.hasOwn(repeat, 'roundsPerPhase')) {
    add(errors, path + '.roundsPerPhase', 'Enable rounds per phase before overriding them');
  }
  return errors;
}

export function workflowOverridesOf(repeat) {
  return Object.hasOwn(repeat, 'roundOverrides') ? { roundOverrides: { ...repeat.roundOverrides } } : {};
}

function validateRepeat(errors, prefix, repeat) {
  if (!isPlainObject(repeat)) {
    add(errors, `${prefix}.repeat`, 'A repeat object is required');
    return;
  }
  const allowed = REPEAT_FIELDS[repeat.mode];
  if (!allowed) {
    add(errors, `${prefix}.repeat.mode`, 'Choose once, until_complete or loop_back');
    return;
  }
  for (const field of Object.keys(repeat)) {
    if (allowed.includes(field)) continue;
    add(errors, `${prefix}.repeat.${field}`, REPEAT_KNOWN.includes(field)
      ? `${field} is not allowed when mode is ${repeat.mode}`
      : 'Unknown field');
  }
  if (allowed.includes('max') && (!Number.isInteger(repeat.max) || repeat.max < 1 || repeat.max > 100)) {
    add(errors, `${prefix}.repeat.max`, 'Use a whole number from 1 to 100');
  }
  if (allowed.includes('roundOverrides')) errors.push(...workflowOverrideErrors(repeat, prefix + '.repeat'));
  if (!Object.hasOwn(repeat, 'roundsPerPhase') || !allowed.includes('roundsPerPhase')) return;
  if (!isRoundsPerPhase(repeat.roundsPerPhase)) {
    add(errors, `${prefix}.repeat.roundsPerPhase`, 'Use a whole number from 1 to 10');
  } else if (Number.isInteger(repeat.max) && repeat.max < repeat.roundsPerPhase) {
    add(errors, `${prefix}.repeat.max`, `Allow at least the ${repeat.roundsPerPhase} rounds of one phase`);
  }
}

export const MAX_ROUNDS_PER_PHASE = 10;
export const isRoundsPerPhase = value => Number.isInteger(value) && value >= 1 && value <= MAX_ROUNDS_PER_PHASE;
/** A loop repeat's rounds per phase as a spread: `{ roundsPerPhase }` when it has one, else `{}`. */
export const roundsPerPhaseOf = repeat => (Object.hasOwn(repeat, 'roundsPerPhase') ? { roundsPerPhase: repeat.roundsPerPhase } : {});

const PHASE_BUDGET_FIELDS = ['position', 'number', 'title', 'startRound', 'granted'];
const FINAL_CHECKS = Object.freeze({ position: 0, number: 0, title: 'Final checks' });
const wholeAtLeast = (value, min) => Number.isSafeInteger(value) && value >= min;

/**
 * The path of the field of a loop step's persisted phase budget that breaks its invariants
 * (`phaseBudget.title`, or `phaseBudget` for a value that is not an object), or null when it
 * is null or whole.
 */
export function phaseBudgetProblem(value) {
  if (value === null) return null;
  if (!isPlainObject(value)) return 'phaseBudget';
  const unknown = Object.keys(value).find(key => !PHASE_BUDGET_FIELDS.includes(key));
  if (unknown !== undefined) return `phaseBudget.${unknown}`;
  // Final checks is position 0 and number 0; a phase of the plan is position 1 or later.
  if (!wholeAtLeast(value.position, 0)) return 'phaseBudget.position';
  if (!wholeAtLeast(value.number, 0)) return 'phaseBudget.number';
  if (typeof value.title !== 'string' || value.title.length > 120) return 'phaseBudget.title';
  if (!wholeAtLeast(value.startRound, 0)) return 'phaseBudget.startRound';
  if (!wholeAtLeast(value.granted, 0) || value.granted > 100) return 'phaseBudget.granted';
  return null;
}

/**
 * The budget for the phase a loop is in, read as the round after `roundsCompleted` rounds closes.
 * `phase` is the plan's current phase ({ position, number, title }), or null once every task is
 * ticked (Final checks). The same phase keeps its budget and grants. When the phase changed, the
 * closing round finished the earlier phase, so the new budget starts with the next round; the
 * first budget a loop settles includes the closing round.
 */
export function settlePhaseBudget(held, phase, roundsCompleted) {
  const current = phase === null ? FINAL_CHECKS : phase;
  if (held && held.position === current.position && held.number === current.number && held.title === current.title) return held;
  return { position: current.position, number: current.number, title: current.title,
    startRound: held ? roundsCompleted + 1 : roundsCompleted, granted: 0 };
}

/**
 * The budget after a passed check that closes the round after `roundsCompleted` rounds: the phase
 * the loop is in (null for Final checks) gets all its rounds again from the next round, without
 * the rounds granted before.
 */
export function restartPhaseBudget(phase, roundsCompleted) {
  const { position, number, title } = phase === null ? FINAL_CHECKS : phase;
  return { position, number, title, startRound: roundsCompleted + 1, granted: 0 };
}

/** The completed rounds that count towards the overall ceiling: all but the checks that passed. */
export const countedRounds = step => step.roundsCompleted - (step.checksPassed ?? 0);

/**
 * Which limit the round of a loop's closing step that is ending now reaches: 'overall' (the
 * step's max with the rounds granted at it), 'phase' (the current phase's rounds with the rounds
 * granted to it, when the step has rounds per phase and a settled budget), or null when another
 * round may run. The overall ceiling is checked first and leaves out the checks that passed. Not for
 * a round that closes with a passed check: that one uses nothing up.
 */
export function loopLimitReached(repeat, step) {
  const rounds = step.roundsCompleted + 1;
  if (countedRounds(step) + 1 >= repeat.max + (step.extraRounds ?? 0)) return 'overall';
  const budget = step.phaseBudget ?? null;
  if (!isRoundsPerPhase(repeat.roundsPerPhase) || budget === null) return null;
  // Previously launched loops retain their pinned rules until an explicit upgrade.
  if (budget.position === 0 && repeat.noProgressRounds !== undefined) return null;
  return rounds - budget.startRound >= repeat.roundsPerPhase + budget.granted ? 'phase' : null;
}

const nodeNameKey = node => (isPlainObject(node) && typeof node.name === 'string' ? node.name.trim().toLowerCase() : '');

/**
 * The index of the node that node `index` loops back to, or -1 when its repeat names no
 * earlier node. Names match as node names are compared for uniqueness: trimmed, any case.
 */
export function loopTargetIndex(nodes, index) {
  const repeat = nodes[index]?.repeat;
  if (!isPlainObject(repeat) || repeat.mode !== 'loop_back' || typeof repeat.to !== 'string') return -1;
  const wanted = repeat.to.trim().toLowerCase();
  if (wanted === '') return -1;
  const target = nodes.findIndex(node => nodeNameKey(node) === wanted);
  return target >= 0 && target < index ? target : -1;
}

const isDevelopmentNode = node => isPlainObject(node) && typeof node.name === 'string' && typeof node.role === 'string' && isDevelopmentStep(node);

/**
 * The Develop step that hands over for checks and the step that checks it, with the shape they make:
 * `paced` (Develop repeats, so the run can be checked after every N phases), `each_phase` (one pass per
 * round, so every phase is checked already), or null where neither fits. Reads the nodes of a workflow
 * and the steps of a run, whose loops name their target by index. Every step that loops back verifies.
 */
export function plannedCheckSteps(nodes) {
  if (!Array.isArray(nodes)) return null;
  const on = index => isPlainObject(nodes[index]) && nodes[index].enabled !== false && isPlainObject(nodes[index].repeat);
  for (let checkIndex = 1; checkIndex < nodes.length; checkIndex += 1) {
    if (!on(checkIndex) || nodes[checkIndex].repeat.mode !== 'loop_back') continue;
    const { repeat } = nodes[checkIndex];
    const target = Number.isInteger(repeat.toStepIndex) ? repeat.toStepIndex : loopTargetIndex(nodes, checkIndex);
    if (target < 0) continue;
    for (let developIndex = target; developIndex < checkIndex; developIndex += 1) {
      if (!on(developIndex) || !isDevelopmentNode(nodes[developIndex])) continue;
      const { mode } = nodes[developIndex].repeat;
      if (mode === 'until_complete') return { shape: 'paced', developIndex, checkIndex };
      if (mode === 'once' && Object.hasOwn(repeat, 'roundsPerPhase')) return { shape: 'each_phase', developIndex, checkIndex };
    }
  }
  return null;
}

/** Which check settings a workflow takes: `paced`, `each_phase` or null. The only place that decides it. */
export const plannedCheckShape = nodes => plannedCheckSteps(nodes)?.shape ?? null;

export const MAX_PHASES_PER_CHECK = 20;
export const CHECK_DEFAULTS = Object.freeze({ everyPhases: 3, verifyRepairs: true });
const CHECK_FIELDS = Object.keys(CHECK_DEFAULTS);
export const isPhasesPerCheck = value => Number.isInteger(value) && value >= 1 && value <= MAX_PHASES_PER_CHECK;

/** The errors of check settings. `required` are the fields that must be there; a field that is there is always checked. */
export function checkSettingsErrors(value, { required = CHECK_FIELDS, prefix = 'checks' } = {}) {
  const errors = [];
  if (!isPlainObject(value)) {
    add(errors, prefix, 'Use an object with everyPhases and verifyRepairs');
    return errors;
  }
  for (const key of Object.keys(value)) if (!CHECK_FIELDS.includes(key)) add(errors, `${prefix}.${key}`, 'Unknown field');
  const wanted = field => required.includes(field) || Object.hasOwn(value, field);
  if (wanted('everyPhases') && !isPhasesPerCheck(value.everyPhases)) add(errors, `${prefix}.everyPhases`, `Use a whole number from 1 to ${MAX_PHASES_PER_CHECK}`);
  if (wanted('verifyRepairs') && typeof value.verifyRepairs !== 'boolean') add(errors, `${prefix}.verifyRepairs`, 'Use true or false');
  return errors;
}

export const NO_PLANNED_CHECKS = 'Planned checks need a Develop step and a later step that loops back to it';
export const CHECKED_EACH_PHASE = 'This workflow already checks after every phase';

/** The errors of check settings on a workflow of this shape. */
export function checksShapeErrors(shape, value, prefix = 'checks') {
  if (shape === null) return [{ field: prefix, message: NO_PLANNED_CHECKS }];
  if (shape === 'each_phase' && isPlainObject(value) && Object.hasOwn(value, 'everyPhases')) return [{ field: `${prefix}.everyPhases`, message: CHECKED_EACH_PHASE }];
  return [];
}

/** Saved check settings as a workflow of this shape keeps them, after its steps changed; null when it keeps none. */
export function checksForShape(shape, saved) {
  if (shape === null || saved === null) return null;
  if (shape === 'each_phase') return { verifyRepairs: saved.verifyRepairs };
  return { everyPhases: saved.everyPhases ?? CHECK_DEFAULTS.everyPhases, verifyRepairs: saved.verifyRepairs };
}

/**
 * The check settings to store with these nodes: the ones given, none for null and, where they were left
 * out, what still fits of the ones already saved. Null when there is nothing to store.
 */
export const checksToSave = (nodes, given, saved = null) => checksForShape(plannedCheckShape(nodes), given === undefined ? saved : given);

/** The check settings a run uses: each field from its start, else the workflow, else the default. Null where none fit. */
export function resolveRunChecks(shape, saved, requested) {
  if (shape === null) return null;
  const merged = { ...CHECK_DEFAULTS, ...saved, ...requested };
  return { everyPhases: shape === 'each_phase' ? 1 : merged.everyPhases, verifyRepairs: merged.verifyRepairs };
}

/** A loop runs its nodes in order, round after round; two loops may not share a node. */
function validateLoops(errors, nodes) {
  const loops = [];
  nodes.forEach((node, index) => {
    if (!isPlainObject(node) || !isPlainObject(node.repeat) || node.repeat.mode !== 'loop_back') return;
    const field = `nodes[${index}].repeat.to`;
    const target = loopTargetIndex(nodes, index);
    if (target < 0) {
      add(errors, field, 'Choose an earlier node to loop back to');
      return;
    }
    if (node.enabled !== false && isPlainObject(nodes[target]) && nodes[target].enabled === false) {
      add(errors, field, 'Choose an enabled earlier node to loop back to');
      return;
    }
    // Every loop found so far ends before this node, so they overlap when this one starts inside it.
    const clash = loops.find(loop => target <= loop.end);
    if (clash) {
      add(errors, field, `Loops cannot share a node; this one overlaps the loop that ends at ${nodes[clash.end].name.trim()}`);
      return;
    }
    loops.push({ start: target, end: index });
  });
}

/** What a workflow is for. It groups workflows and templates; it never changes how a run behaves. */
export const WORKFLOW_KINDS = Object.freeze(['build', 'bugfix', 'troubleshoot', 'review', 'other']);
export const WORKFLOW_KIND_LABELS = Object.freeze({ build: 'Build', bugfix: 'Bug fix', troubleshoot: 'Troubleshoot', review: 'Review', other: 'Other' });
export const DESCRIPTION_MAX = 280;
export const ROLE_MAX = 32;

function optionalLine(errors, field, value, max) {
  if (value !== undefined && (typeof value !== 'string' || value.trim().length > max || SINGLE_LINE.test(value))) {
    add(errors, field, `Use up to ${max} characters on one line without control characters`);
  }
}

/**
 * A workflow or saved template: both define steps by their required role only;
 * concrete agents are supplied by a compatible team when a run starts.
 */
export function validateWorkflowBody(body, { revisionRequired = false } = {}) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['name', 'description', 'kind', 'agentsDecide', 'progressFile', 'nodes', 'checks', 'revision'])) return errors;
  requireSingleLine(errors, 'name', body.name, { min: 1, max: 64, label: 'name' });
  optionalLine(errors, 'description', body.description, DESCRIPTION_MAX);
  if (body.kind !== undefined && !WORKFLOW_KINDS.includes(body.kind)) add(errors, 'kind', `Choose one of ${WORKFLOW_KINDS.join(', ')}`);
  requireRevision(errors, body.revision, revisionRequired);
  // Whether agents settle their own questions during a run instead of pausing for the owner.
  if (typeof body.agentsDecide !== 'boolean') add(errors, 'agentsDecide', 'Use true or false');
  if (body.progressFile !== undefined && body.progressFile !== null && (
    (typeof body.progressFile === 'string' && PROGRESS_CONTROL.test(body.progressFile))
    || !isProgressFileTemplate(typeof body.progressFile === 'string' ? body.progressFile.trim() : body.progressFile)
  )) {
    add(errors, 'progressFile', 'Use a relative Markdown path of 1–300 characters inside the worktree');
  }

  if (!Array.isArray(body.nodes) || body.nodes.length < 1 || body.nodes.length > 32) {
    add(errors, 'nodes', 'Configure 1–32 nodes');
    return errors;
  }

  const seenNames = new Set();
  body.nodes.forEach((node, index) => {
    const prefix = `nodes[${index}]`;
    if (!isPlainObject(node)) {
      add(errors, prefix, 'A node object is required');
      return;
    }
    for (const field of Object.keys(node)) {
      if (!['name', 'role', 'prompt', 'repeat', 'readOnly', 'approval', 'askOwner', 'enabled'].includes(field)) {
        add(errors, `${prefix}.${field}`, 'Unknown field');
      }
    }
    // Every step requires a structured role; a compatible team supplies the agent at run start.
    requireSingleLine(errors, `${prefix}.role`, node.role, { min: 1, max: ROLE_MAX, label: 'Role' });
    if (typeof node.name !== 'string' || !node.name.trim() || node.name.trim().length > 64 || SINGLE_LINE.test(node.name)) {
      add(errors, `${prefix}.name`, 'Use 1–64 characters on one line without control characters');
    } else {
      const key = node.name.trim().toLowerCase();
      if (seenNames.has(key)) add(errors, `${prefix}.name`, 'Node names must be unique within the workflow');
      seenNames.add(key);
    }
    if (
      typeof node.prompt !== 'string'
      || !node.prompt.trim()
      || node.prompt.length > 8192
      || MULTI_LINE.test(node.prompt)
    ) {
      add(errors, `${prefix}.prompt`, 'Use 1–8192 characters without terminal control codes');
    }
    validateRepeat(errors, prefix, node.repeat);
    // `askOwner`: this step's questions always come to the owner, also when agents decide.
    for (const flag of ['readOnly', 'approval', 'askOwner', 'enabled']) {
      if (node[flag] !== undefined && typeof node[flag] !== 'boolean') add(errors, `${prefix}.${flag}`, 'Use true or false');
    }
    if (node.approval === true && node.repeat?.mode === 'loop_back') add(errors, `${prefix}.approval`, 'A step that closes a loop cannot wait for approval');
  });
  if (body.nodes.every(node => isPlainObject(node) && node.enabled === false)) {
    add(errors, 'nodes', 'Enable at least one node');
  }
  validateLoops(errors, body.nodes);
  // Left out, a saved workflow keeps its values; null takes them away.
  if (body.checks !== undefined && body.checks !== null) {
    const shape = plannedCheckShape(body.nodes);
    const misfits = isPlainObject(body.checks) ? checksShapeErrors(shape, body.checks) : [];
    errors.push(...misfits);
    if (shape !== null || misfits.length === 0) {
      const named = new Set(misfits.map(error => error.field));
      errors.push(...checkSettingsErrors(body.checks, { required: shape === 'each_phase' ? ['verifyRepairs'] : CHECK_FIELDS }).filter(error => !named.has(error.field)));
    }
  }

  return errors;
}

/** A saved step: a named prompt with its options, copied into a workflow when inserted. */
export function validateStepPresetBody(body, { revisionRequired = false } = {}) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['name', 'role', 'prompt', 'repeat', 'readOnly', 'approval', 'askOwner', 'enabled', 'revision'])) return errors;
  requireSingleLine(errors, 'name', body.name, { min: 1, max: 64, label: 'name' });
  requireSingleLine(errors, 'role', body.role, { min: 1, max: ROLE_MAX, label: 'Role' });
  requireRevision(errors, body.revision, revisionRequired);
  if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 8192 || MULTI_LINE.test(body.prompt)) {
    add(errors, 'prompt', 'Use 1–8192 characters without terminal control codes');
  }
  const repeatErrors = [];
  validateRepeat(repeatErrors, 'step', body.repeat);
  // A loop names another step of its workflow, which a step on its own does not have.
  if (body.repeat?.mode === 'loop_back') add(errors, 'repeat.mode', 'Choose once or until_complete; a loop is set in the workflow');
  else for (const error of repeatErrors) add(errors, error.field.replace(/^step\./, ''), error.message);
  for (const flag of ['readOnly', 'approval', 'askOwner', 'enabled']) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') add(errors, flag, 'Use true or false');
  }
  return errors;
}

export const BRANCH_NAME_RULE = 'Use a Git branch name of 1–200 characters, such as main or release/2.1';

/**
 * A local branch name a task can start from, by Git's own rules for a ref name (git check-ref-format):
 * no space, control character or any of ~^:?*[\\, no "..", "@{" or "//", no part starting with "." or
 * ending in ".lock", and not starting with "-" so that it can never be read as an option.
 */
export function isBranchName(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) return false;
  if (value === '@' || value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.')) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(value) || value.includes('..') || value.includes('@{') || value.includes('//')) return false;
  return value.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
}

/** Names accepted when creating a branch from a detached worktree. */
export function isNewWorktreeBranch(value) {
  return isBranchName(value) && value !== 'HEAD' && !/[<>;$\x60|&]/.test(value);
}

// A Claude Code plugin as its settings name it (name@marketplace). The characters are the ones a
// launch command can carry unquoted, since the list is typed into a shell.
export const PLUGIN_ID_RULE = 'Use name@marketplace with letters, digits and . _ - only, at most 100 characters each side';
export const AGENT_PLUGINS_OFF_MAX = 20;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}@[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isPluginId(value) {
  return typeof value === 'string' && PLUGIN_ID.test(value);
}

/** What is wrong with a list of plugins switched off for the agents a run starts; empty when nothing is. */
export function agentPluginsOffErrors(value) {
  if (!Array.isArray(value)) return [{ field: 'agentPluginsOff', message: 'Use a list of plugins' }];
  if (value.length > AGENT_PLUGINS_OFF_MAX) return [{ field: 'agentPluginsOff', message: `Use at most ${AGENT_PLUGINS_OFF_MAX} plugins` }];
  const errors = [];
  value.forEach((id, index) => {
    if (!isPluginId(id)) errors.push({ field: `agentPluginsOff[${index}]`, message: PLUGIN_ID_RULE });
    else if (value.indexOf(id) !== index) errors.push({ field: `agentPluginsOff[${index}]`, message: 'This plugin is already in the list' });
  });
  return errors;
}

export function validateSettingsBody(body) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['setupAgentId', 'setupEffort', 'defaultBaseBranch', 'revision', 'timeouts', 'roundLimits', 'agentPluginsOff'])) return errors;
  if (body.setupAgentId !== null && !isUuid(body.setupAgentId)) {
    add(errors, 'setupAgentId', 'Use null or a UUID of an existing agent');
  }
  if (body.setupEffort !== null && (
    typeof body.setupEffort !== 'string' || !body.setupEffort.trim() || body.setupEffort.length > 16 || PROGRESS_CONTROL.test(body.setupEffort)
  )) add(errors, 'setupEffort', 'Use null or a supported effort of 1–16 characters');
  if (body.setupAgentId === null && body.setupEffort != null) add(errors, 'setupEffort', 'Choose a setup agent before setting its effort');
  // The branch a new task of a run is cut from when the run names none; null cuts it from what Main is on.
  if (body.defaultBaseBranch !== null && !isBranchName(body.defaultBaseBranch)) {
    add(errors, 'defaultBaseBranch', `${BRANCH_NAME_RULE}, or null for the branch Main is on`);
  }
  requireRevision(errors, body.revision, true);
  errors.push(...validateRunTimeouts(body.timeouts));
  if (Object.hasOwn(body, 'roundLimits')) errors.push(...roundLimitErrors(body.roundLimits));
  // A client that does not know the list leaves it out, and it stays as saved.
  if (Object.hasOwn(body, 'agentPluginsOff')) errors.push(...agentPluginsOffErrors(body.agentPluginsOff));
  return errors;
}

/** A repository is known by its folder name. */
export function isRepositoryName(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 100 && !SINGLE_LINE.test(value) && !value.includes('/') && value !== '.' && value !== '..';
}

/** The name of a saved profile for automatic development. It is written into a command, so nothing else may be in it. */
export const DEVELOPMENT_PROFILE_RULE = 'Use 1 to 32 of a-z, 0-9 and -';

export function isDevelopmentProfileName(value) {
  return typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value);
}

function validateAssignments(body, errors) {
  if (Object.hasOwn(body, 'developmentOptOut') && typeof body.developmentOptOut !== 'boolean') {
    add(errors, 'developmentOptOut', 'Use true or false');
  }
  if (body.teamId !== undefined && !isUuid(body.teamId)) add(errors, 'teamId', 'Choose an existing team');
  if (body.stepOverrides !== undefined) {
    if (!isPlainObject(body.stepOverrides) || Object.keys(body.stepOverrides).length > 32) {
      add(errors, 'stepOverrides', 'Use an object mapping up to 32 step names to agents');
    } else {
      for (const [step, override] of Object.entries(body.stepOverrides)) {
        requireSingleLine(errors, 'stepOverrides', step, { min: 1, max: 64, label: 'Step name' });
        if (typeof override === 'string') {
          if (!isUuid(override)) add(errors, 'stepOverrides', 'Choose an existing agent for each step override');
        } else if (isPlainObject(override)) {
          for (const key of Object.keys(override)) if (!['agentId', 'effort'].includes(key)) add(errors, 'stepOverrides', 'Unknown step override field');
          if (!isUuid(override.agentId)) add(errors, 'stepOverrides', 'Choose an existing agent for each step override');
          if (!Object.hasOwn(override, 'effort') || (override.effort !== null && (
            typeof override.effort !== 'string' || !override.effort.trim() || override.effort.length > 16 || PROGRESS_CONTROL.test(override.effort)
          ))) add(errors, 'stepOverrides', 'Use null or an effort of 1–16 characters for each step override');
        } else add(errors, 'stepOverrides', 'Choose an existing agent for each step override');
      }
    }
  }
}

// A later loop can revisit a step before the current one. Its next agent takes over on re-entry.
export function firstReassignableStep(steps, current) {
  return steps.slice(current).reduce((first, step) => step.repeat.mode === 'loop_back'
    ? Math.min(first, step.repeat.toStepIndex) : first, current);
}

const LIVE_ASSIGNMENT_STATUSES = new Set(['pending', 'running', 'needs_input', 'awaiting_approval', 'limit_paused']);

export const isLiveAssignmentStatus = status => LIVE_ASSIGNMENT_STATUSES.has(status);

export function liveAgentChangeTiming(status, definitions, progress, current, index) {
  if (!LIVE_ASSIGNMENT_STATUSES.has(status) || definitions[index]?.kind !== 'node') return null;
  const step = progress[index];
  if (index >= current) return index > current || step.status === 'pending' ? 'dispatch' : 'pass';
  // A loop comes back while its cap (with the rounds the owner granted) has room, and a loop
  // paused at that cap comes back when the owner grants one more round.
  const canRevisit = definitions.some((candidate, candidateIndex) => candidateIndex >= current
    && candidate.repeat.mode === 'loop_back'
    && candidate.repeat.toStepIndex <= index
    && ((status === 'limit_paused' && candidateIndex === current)
      || loopLimitReached(candidate.repeat, progress[candidateIndex]) === null));
  return canRevisit ? 'round' : null;
}

export function validateTeamChange(body) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['expectedUpdatedAt', 'teamId', 'stepOverrides', 'developmentOptOut', 'nextIteration'])) return errors;
  if (Object.hasOwn(body, 'nextIteration') && body.nextIteration !== true) {
    add(errors, 'nextIteration', 'Use true to change the next iteration');
  }
  const stamp = body.expectedUpdatedAt;
  if (typeof stamp !== 'string' || Number.isNaN(Date.parse(stamp)) || new Date(stamp).toISOString() !== stamp) {
    add(errors, 'expectedUpdatedAt', 'Use the timestamp of the run being edited');
  }
  validateAssignments(body, errors);
  if (!Object.hasOwn(body, 'developmentOptOut') && body.teamId === undefined && (!isPlainObject(body.stepOverrides) || !Object.keys(body.stepOverrides).length)) {
    add(errors, 'teamId', 'Choose a team or override a step');
  }
  return errors.map(error => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.field)
    ? error
    : { ...error, field: 'body' });
}

/** The start field that has a run measured as one objective, or as more work on that of an earlier run. */
export function objectiveStartErrors(value) {
  const errors = [];
  if (!isPlainObject(value)) {
    add(errors, 'objective', 'Use an object with version and continuesRunId');
    return errors;
  }
  for (const key of Object.keys(value)) if (!['version', 'continuesRunId'].includes(key)) add(errors, `objective.${key}`, 'Unknown field');
  if (value.version !== 'objective-v1') add(errors, 'objective.version', 'Use objective-v1');
  if (value.continuesRunId !== null && !isUuid(value.continuesRunId)) add(errors, 'objective.continuesRunId', 'Use the UUID of an earlier run, or null');
  return errors;
}

/**
 * `requireTeam` is for new starts only: reservations saved before teams were required are read
 * back through this validator and must stay readable.
 */
export function validateRunStartBody(body, { inputMode = 'descriptive', requireTeam = true } = {}) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['requestId', 'workflowId', 'project', 'input', 'worktreePath', 'taskId', 'newTask', 'startIn', 'teamId', 'stepOverrides', 'developmentOptOut', 'developmentProfile', 'disabledSteps', 'verificationRoles', 'host', 'skipSync', 'moveMainChanges', 'objective', 'checks'])) return errors;
  // One field or both: what is left out comes from the workflow. Whether the workflow takes them is decided at the start.
  if (body.checks !== undefined) {
    if (isPlainObject(body.checks) && Object.keys(body.checks).length === 0) add(errors, 'checks', 'Give everyPhases, verifyRepairs or both, or leave checks out');
    else errors.push(...checkSettingsErrors(body.checks, { required: [] }));
  }
  if (body.objective !== undefined) errors.push(...objectiveStartErrors(body.objective));
  if (body.host !== undefined && (typeof body.host !== 'string' || !body.host.trim() || SINGLE_LINE.test(body.host))) {
    add(errors, 'host', 'Use a host name');
  }
  if (body.skipSync !== undefined && typeof body.skipSync !== 'boolean') {
    add(errors, 'skipSync', 'Use true or false');
  }
  if (body.moveMainChanges !== undefined && typeof body.moveMainChanges !== 'boolean') {
    add(errors, 'moveMainChanges', 'Use true or false');
  } else if (body.moveMainChanges === true && body.newTask === undefined) {
    add(errors, 'moveMainChanges', "Moving Main's uncommitted changes is only for a new task");
  }
  if (body.verificationRoles !== undefined) {
    if (!isPlainObject(body.verificationRoles) || Object.keys(body.verificationRoles).length > 32) {
      add(errors, 'verificationRoles', 'Map up to 32 steps to verification roles');
    } else {
      for (const [name, capability] of Object.entries(body.verificationRoles)) {
        requireSingleLine(errors, 'verificationRoles', name, { min: 1, max: 64, label: 'Step name' });
        if (!['review-v1','commit-v1'].includes(capability)) add(errors, 'verificationRoles', 'Unknown verification role');
      }
    }
  }
  if (body.disabledSteps !== undefined) {
    if (!Array.isArray(body.disabledSteps) || body.disabledSteps.length > 32) {
      add(errors, 'disabledSteps', 'Use an array of up to 32 step names');
    } else {
      const seen = new Set();
      for (const step of body.disabledSteps) {
        if (typeof step !== 'string' || !step.trim() || step.trim().length > 64 || SINGLE_LINE.test(step)) {
          add(errors, 'disabledSteps', 'Use 1–64 characters on one line without control characters');
          break;
        }
        const key = step.trim().toLowerCase();
        if (seen.has(key)) {
          add(errors, 'disabledSteps', 'Each disabled step can appear only once');
          break;
        }
        seen.add(key);
      }
    }
  }
  validateAssignments(body, errors);
  // Left out, the run uses the profile the saved agent for automatic development names.
  if (Object.hasOwn(body, 'developmentProfile')) {
    if (!isDevelopmentProfileName(body.developmentProfile)) add(errors, 'developmentProfile', DEVELOPMENT_PROFILE_RULE);
    else if (body.developmentOptOut === true) add(errors, 'developmentProfile', 'A run that opts out of automatic development has no profile for it');
  }
  if (requireTeam && body.teamId === undefined) add(errors, 'teamId', 'Choose a team');
  if (!isRunRequestId(body.requestId)) {
    add(errors, 'requestId', 'Use 1–128 letters, digits, underscores or hyphens');
  }
  if (!isUuid(body.workflowId)) add(errors, 'workflowId', 'Use a workflow UUID');
  if (typeof body.project !== 'string' || !body.project.trim() || SINGLE_LINE.test(body.project)) {
    add(errors, 'project', 'A project name is required');
  }
  const inputError = validateRunInputField(body.input, { mode: inputMode });
  if (inputError) add(errors, 'input', inputError);
  // Left out, the run gets a new worktree. Given, it names an existing worktree of the project.
  if (body.worktreePath !== undefined) {
    const value = body.worktreePath;
    if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 || SINGLE_LINE.test(value)) {
      add(errors, 'worktreePath', 'Use the absolute path of an existing worktree, 1–4096 characters on one line, or leave it out for a new worktree');
    }
  }
  // Where the run works: an existing task, a task created for it, or (above) a worktree by path.
  if (body.taskId !== undefined && !isUuid(body.taskId)) add(errors, 'taskId', 'Use a task UUID');
  if (body.newTask !== undefined) {
    const task = body.newTask;
    if (task === null || typeof task !== 'object' || Array.isArray(task)) {
      add(errors, 'newTask', 'Use an object, with a title when the owner typed one');
    } else {
      for (const key of Object.keys(task)) if (!['title', 'repositories', 'baseBranch'].includes(key)) add(errors, `newTask.${key}`, 'Unknown field');
      // The branch the new task is cut from and merges into; left out, the default base branch of the settings.
      if (Object.hasOwn(task, 'baseBranch') && !isBranchName(task.baseBranch)) add(errors, 'newTask.baseBranch', BRANCH_NAME_RULE);
      // The project's repositories the new task includes; left out, the project's own only (or the one the run starts in).
      if (Object.hasOwn(task, 'repositories') && (!Array.isArray(task.repositories) || task.repositories.length < 1 || task.repositories.length > 9
        || !task.repositories.every(isRepositoryName) || new Set(task.repositories).size !== task.repositories.length)) {
        add(errors, 'newTask.repositories', 'Use a list of 1–9 different repository names');
      }
      // No title: the task is called after the run's input and named from the run's work.
      if (Object.hasOwn(task, 'title') && (typeof task.title !== 'string' || task.title.trim().length < 1 || task.title.trim().length > 80 || SINGLE_LINE.test(task.title))) {
        add(errors, 'newTask.title', 'Use 1–80 characters on one line');
      }
    }
  }
  const places = ['worktreePath', 'taskId', 'newTask'].filter(field => body[field] !== undefined);
  if (places.length > 1) add(errors, places[1], `Use only one of ${places.join(', ')}`);
  // The repository of the task the run starts in: its current directory, and where its notes and progress file are.
  if (body.startIn !== undefined) {
    const listed = Array.isArray(body.newTask?.repositories) ? body.newTask.repositories : null;
    if (!isRepositoryName(body.startIn)) add(errors, 'startIn', 'Use the name of a repository of the task');
    else if (body.taskId === undefined && body.newTask === undefined) add(errors, 'startIn', 'Use it with a task; a run in a worktree named by path works in that worktree');
    else if (listed !== null && errors.every(error => error.field !== 'newTask.repositories') && !listed.includes(body.startIn)) add(errors, 'startIn', 'Use one of the repositories the new task includes');
  }
  return errors;
}

/** The answer that accepts every recommendation an agent listed with its questions. */
export const ACCEPT_RECOMMENDATIONS_ANSWER = 'Proceed with your recommendations.';

/**
 * What an autonomous run ("Let agents decide") tells the developing agent when a repair is held after
 * automatic attempts failed. It is intentionally not a bare acceptance, so it counts as concrete
 * direction for one bounded autonomous retry.
 */
export const AUTONOMOUS_REPAIR_HOLD_ANSWER = 'Try once more with a different approach: re-read the failing cases, callers and earlier attempts from scratch, change the root-cause fix instead of repeating a failed approach, or revert to the earlier behaviour if the change cannot satisfy the rule.';

/** Maximum number of autonomous retries CodeDeck grants on a repair hold when agents decide. */
export const MAX_AUTONOMOUS_HOLD_RETRIES = 1;

/**
 * What a review or verification step is told when it asks: checking never waits for the owner. Fixed limits
 * stand in for the owner's caution, since a tester often asks before it starts something of its own.
 */
export const VERIFY_ALONE_ANSWER = 'Nobody answers during this run: decide yourself, with the option you would recommend, and go on. '
  + 'You may start whatever a check needs on this machine, such as a throw-away database or container on 127.0.0.1, test data, a test sign-in, a browser or a simulator, and remove only what you started yourself. '
  + 'Do not touch production, a real account or recipient, or data you did not create. '
  + 'Only for a check no agent here can do (it needs a physical device, a real account or recipient, or production), record it as not verified (a PROOF with outcome skip where this step writes PROOF lines), saying what you tried, what you verified instead, and exactly what the owner should do and expect. '
  + 'CodeDeck lists it for the owner to check after the run; it does not hold the run and never counts as passed. Then finish this pass and give your signal.';

// An answer is pasted into the agent's terminal: new lines are text, any other control
// character (an escape sequence could end the paste) is refused.
const ANSWER_CONTROL = /[\x00-\x09\x0b-\x1f\x7f]/;

/** Body of POST /runs/:id/answer: what the owner tells an agent that signalled NEEDS_INPUT. */
export function validateRunAnswerBody(body) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['answer'])) return errors;
  const { answer } = body;
  if (typeof answer !== 'string' || !answer.trim() || answer.length > 4000 || ANSWER_CONTROL.test(answer)) {
    add(errors, 'answer', 'Use 1–4000 characters; new lines are allowed, other control characters are not');
  }
  return errors;
}

/** Body of POST /runs/:id/finish: nothing. The owner's click is the whole decision. */
export function validateRunFinishBody(body) {
  const errors = [];
  rejectUnknown(errors, body === undefined ? {} : body, []);
  return errors;
}

export function validateRunApproveBody(body) {
  const errors = [];
  rejectUnknown(errors, body === undefined ? {} : body, []);
  return errors;
}

/**
 * Body of POST /runs/:id/continue: the pause the owner saw. Left out, a client from
 * before pause-bound grants still grants one round for the current pause. Given, both
 * fields must name the paused step and its completed rounds exactly.
 */
export function validateRunContinueBody(body) {
  const errors = [];
  if (body === undefined) return errors;
  if (!rejectUnknown(errors, body, ['stepIndex', 'roundsCompleted', 'extraRounds', 'phaseGranted'])) return errors;
  const { stepIndex, roundsCompleted, extraRounds, phaseGranted } = body;
  if (stepIndex !== undefined && (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 32)) {
    add(errors, 'stepIndex', 'Use the index of the paused step, 0–32');
  }
  if (roundsCompleted !== undefined && (!Number.isInteger(roundsCompleted) || roundsCompleted < 0)) {
    add(errors, 'roundsCompleted', 'Use the completed rounds of the paused step, 0 or more');
  }
  if (stepIndex === undefined !== (roundsCompleted === undefined)) {
    add(errors, stepIndex === undefined ? 'stepIndex' : 'roundsCompleted', 'Send both pause fields together, or neither');
  }
  // Grants already taken tell two pauses of the same step and rounds apart (an until_complete step).
  if (extraRounds !== undefined && (!Number.isInteger(extraRounds) || extraRounds < 0 || extraRounds > 100)) {
    add(errors, 'extraRounds', 'Use the grants already taken at the paused step, 0–100');
  } else if (extraRounds !== undefined && stepIndex === undefined) {
    add(errors, 'extraRounds', 'Send the grants taken with the paused step and its completed rounds');
  }
  // Rounds already granted to a phase tell two phase pauses of the same step and rounds apart.
  if (phaseGranted !== undefined && (!Number.isInteger(phaseGranted) || phaseGranted < 0 || phaseGranted > 100)) {
    add(errors, 'phaseGranted', 'Use the rounds already granted to the paused phase, 0–100');
  } else if (phaseGranted !== undefined && stepIndex === undefined) {
    add(errors, 'phaseGranted', 'Send the phase grants with the paused step and its completed rounds');
  }
  return errors;
}

export function validateRunSendBackBody(body) {
  const errors = [];
  if (!rejectUnknown(errors, body, ['comment'])) return errors;
  const { comment } = body;
  if (typeof comment !== 'string' || !comment.trim() || comment.length > 4000 || ANSWER_CONTROL.test(comment)) {
    add(errors, 'comment', 'Use 1–4000 characters; new lines are allowed, other control characters are not');
  }
  return errors;
}

/** Single-pass `{input}` replacement; optionally records a field error when over the engine limit. */
export function composePrompt(prompt, input, errors, field = 'input') {
  // Callback form inserts literally — a string replacement would interpret $&, $$, etc.
  const composed = String(prompt).replaceAll('{input}', () => String(input));
  if (errors && composed.length > COMPOSED_PROMPT_MAX) {
    add(errors, field, `Composed prompt must be at most ${COMPOSED_PROMPT_MAX} characters`);
  }
  return composed;
}

/**
 * The part that replaces {input} in a progress file template when `input` is the file's whole
 * path: `docs/{input}` and `docs/todos/plan.md` give `todos/plan.md`. Null when the input cannot be
 * read that way: the template has no single {input}, has nothing around it, or the input does not
 * begin and end as the template does with something in between.
 */
export function inputFromProgressFilePath(template, input) {
  if (typeof template !== 'string') throw new TypeError('progress file template must be a string');
  if (typeof input !== 'string') throw new TypeError('input must be a string');
  const pieces = template.split('{input}');
  if (pieces.length !== 2) return null;
  const [before, after] = pieces;
  const fixed = before.length + after.length;
  if (fixed === 0 || input.length <= fixed || !input.startsWith(before) || !input.endsWith(after)) return null;
  return input.slice(before.length, input.length - after.length);
}

export const PROMPT_COMPOSED_MAX = COMPOSED_PROMPT_MAX;
export const NO_PROGRESS_ROUNDS = 2;
