import { roundLimitErrors } from '../../../shared/round-limits.mjs';
import { validateRoleBody, validateTeamBody, isBranchName, isUuid, loopTargetIndex, isRoundsPerPhase, workflowOverrideErrors, workflowOverridesOf, roundsPerPhaseOf, WORKFLOW_KINDS, RUN_TIMEOUT_LIMITS, agentPluginsOffErrors, checkSettingsErrors } from '../../../shared/pipeline-definitions.mjs';
import { isUuidV4 } from '../../../shared/workflow-package.mjs';
import { PipelineApiError, getPipelineSettings, isImportTimestamp as isTimestamp, listAgents, listRoles, listStepPresets, listTemplates, listWorkflows } from './pipelinesApi';

// Responses are an edge: every field of an agent, workflow and settings response is checked before use.
// Failures name the record and field, never a command's or prompt's content.

function invalid(kind, field, id) {
  return new PipelineApiError(`Invalid ${kind} from the pipelines API: ${field}${isUuid(id) ? ` (id ${id})` : ''}`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRevision(value) {
  return Number.isInteger(value) && value >= 1;
}

const SOURCE_KINDS = ['local', 'builtin', 'imported'];
const BUILT_IN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The read-only source of a workflow response (§4.4): where its definition came from. */
function parseSource(record, id) {
  const source = record.source;
  if (!isObject(source)) throw invalid('workflow', 'source', id);
  const { kind, id: sourceId, version, latestVersion, updateAvailable, updatedToVersionAt, shipped } = source;
  if (!SOURCE_KINDS.includes(kind)) throw invalid('workflow', 'source.kind', id);
  if (kind === 'local') {
    if (sourceId !== null) throw invalid('workflow', 'source.id', id);
    if (version !== null) throw invalid('workflow', 'source.version', id);
    if (latestVersion !== null) throw invalid('workflow', 'source.latestVersion', id);
    if (updateAvailable !== false) throw invalid('workflow', 'source.updateAvailable', id);
    if (shipped !== null) throw invalid('workflow', 'source.shipped', id);
  } else if (kind === 'imported') {
    if (!isUuidV4(sourceId)) throw invalid('workflow', 'source.id', id);
    if (!Number.isInteger(version) || version < 1 || version > 2 ** 31 - 1) throw invalid('workflow', 'source.version', id);
    if (latestVersion !== null) throw invalid('workflow', 'source.latestVersion', id);
    if (updateAvailable !== false) throw invalid('workflow', 'source.updateAvailable', id);
    if (shipped !== null) throw invalid('workflow', 'source.shipped', id);
  } else {
    if (typeof sourceId !== 'string' || sourceId.length < 1 || sourceId.length > 64 || !BUILT_IN_ID.test(sourceId)) {
      throw invalid('workflow', 'source.id', id);
    }
    if (!Number.isInteger(version) || version < 1 || version > 2 ** 31 - 1) throw invalid('workflow', 'source.version', id);
    if (typeof shipped !== 'boolean') throw invalid('workflow', 'source.shipped', id);
    if (typeof updateAvailable !== 'boolean') throw invalid('workflow', 'source.updateAvailable', id);
    if (!shipped) {
      if (latestVersion !== null) throw invalid('workflow', 'source.latestVersion', id);
      if (updateAvailable !== false) throw invalid('workflow', 'source.updateAvailable', id);
    } else {
      if (!Number.isInteger(latestVersion) || latestVersion < 1 || latestVersion > 2 ** 31 - 1) {
        throw invalid('workflow', 'source.latestVersion', id);
      }
      if (updateAvailable !== (latestVersion > version)) throw invalid('workflow', 'source.updateAvailable', id);
    }
  }
  if (updatedToVersionAt !== null && !isTimestamp(updatedToVersionAt)) throw invalid('workflow', 'source.updatedToVersionAt', id);
  return { kind, id: sourceId, version, latestVersion, updateAvailable, updatedToVersionAt, shipped };
}

export function parseRole(record) {
  if (!isObject(record)) throw invalid('role', 'record');
  const { id, name, description, revision, createdAt, updatedAt } = record;
  if (!isUuid(id)) throw invalid('role', 'id');
  const [error] = validateRoleBody({ name, description, revision }, { revisionRequired: true });
  if (error) throw invalid('role', error.field, id);
  if (typeof description !== 'string') throw invalid('role', 'description', id);
  if (!isTimestamp(createdAt)) throw invalid('role', 'createdAt', id);
  if (!isTimestamp(updatedAt)) throw invalid('role', 'updatedAt', id);
  return { id, name, description, revision, createdAt, updatedAt };
}

export function parseTeam(record) {
  if (!isObject(record)) throw invalid('team', 'record');
  const { id, name, members, revision, createdAt, updatedAt } = record;
  if (!isUuid(id)) throw invalid('team', 'id');
  const [error] = validateTeamBody({ name, members, revision }, { revisionRequired: true, allowFallbackClear: false, allowEffortClear: false });
  if (error) throw invalid('team', error.field, id);
  if (!isTimestamp(createdAt)) throw invalid('team', 'createdAt', id);
  if (!isTimestamp(updatedAt)) throw invalid('team', 'updatedAt', id);
  return { id, name, members, revision, createdAt, updatedAt };
}

export function parseAgent(record) {
  if (!isObject(record)) throw invalid('agent', 'agent');
  const { id, name, launchCommand, resetCommand, revision, createdAt, updatedAt } = record;
  if (!isUuid(id)) throw invalid('agent', 'id');
  if (!isText(name)) throw invalid('agent', 'name', id);
  if (!isText(launchCommand)) throw invalid('agent', 'launchCommand', id);
  if (!isText(resetCommand)) throw invalid('agent', 'resetCommand', id);
  if (!isRevision(revision)) throw invalid('agent', 'revision', id);
  if (!isTimestamp(createdAt)) throw invalid('agent', 'createdAt', id);
  if (!isTimestamp(updatedAt)) throw invalid('agent', 'updatedAt', id);
  return { id, name, launchCommand, resetCommand, revision, createdAt, updatedAt };
}

function parseRepeat(nodes, index, id) {
  const path = `nodes[${index}]`;
  const { repeat } = nodes[index];
  if (!isObject(repeat)) throw invalid('workflow', `${path}.repeat`, id);
  if (!['once', 'until_complete', 'loop_back'].includes(repeat.mode)) throw invalid('workflow', `${path}.repeat.mode`, id);
  const loops = repeat.mode === 'loop_back';
  if (workflowOverrideErrors(repeat, path + '.repeat').length) throw invalid('workflow', path + '.repeat.roundOverrides', id);
  // A loop names an earlier node of the workflow; no other repeat has a target.
  if (loops ? loopTargetIndex(nodes, index) < 0 : repeat.to !== undefined) throw invalid('workflow', `${path}.repeat.to`, id);
  if (repeat.mode === 'once') {
    if (repeat.max !== undefined) throw invalid('workflow', `${path}.repeat.max`, id);
    return { mode: 'once' };
  }
  if (!Number.isInteger(repeat.max) || repeat.max < 1 || repeat.max > 100) {
    throw invalid('workflow', `${path}.repeat.max`, id);
  }
  // Rounds per phase belongs to a loop only, within one ceiling's worth of rounds.
  if (repeat.roundsPerPhase !== undefined && !(loops && isRoundsPerPhase(repeat.roundsPerPhase) && repeat.max >= repeat.roundsPerPhase)) {
    throw invalid('workflow', `${path}.repeat.roundsPerPhase`, id);
  }
  return loops ? { mode: 'loop_back', to: repeat.to, max: repeat.max, ...roundsPerPhaseOf(repeat), ...workflowOverridesOf(repeat) } : { mode: 'until_complete', max: repeat.max };
}

const isLine = (value, max) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

function parseNode(nodes, index, id, kind = 'workflow') {
  const node = nodes[index];
  const path = `nodes[${index}]`;
  if (!isObject(node)) throw invalid(kind, path, id);
  if (!isText(node.name)) throw invalid(kind, `${path}.name`, id);
  if (!isText(node.role) || !isLine(node.role, 32)) throw invalid(kind, `${path}.role`, id);
  if (node.agentId !== undefined) throw invalid(kind, `${path}.agentId`, id);
  if (!isText(node.prompt)) throw invalid(kind, `${path}.prompt`, id);
  if (typeof node.readOnly !== 'boolean') throw invalid(kind, `${path}.readOnly`, id);
  if (typeof node.approval !== 'boolean' || (node.repeat?.mode === 'loop_back' && node.approval)) throw invalid(kind, `${path}.approval`, id);
  // Whether this step's questions always come to the owner, also when agents decide.
  if (typeof node.askOwner !== 'boolean') throw invalid(kind, `${path}.askOwner`, id);
  if (node.enabled !== undefined && typeof node.enabled !== 'boolean') throw invalid(kind, `${path}.enabled`, id);
  return { name: node.name, role: node.role, askOwner: node.askOwner, prompt: node.prompt, repeat: parseRepeat(nodes, index, id), readOnly: node.readOnly, approval: node.approval, ...(node.enabled === false ? { enabled: false } : {}) };
}

function parseDefinition(record, kind, withSource) {
  if (!isObject(record)) throw invalid(kind, kind);
  const { id, name, description, agentsDecide, progressFile, revision, nodes, createdAt, updatedAt } = record;
  if (!isUuid(id)) throw invalid(kind, 'id');
  if (!isText(name)) throw invalid(kind, 'name', id);
  // What the workflow is for; it groups workflows and never changes how a run behaves.
  if (!WORKFLOW_KINDS.includes(record.kind)) throw invalid(kind, 'kind', id);
  if (!isLine(description, 280)) throw invalid(kind, 'description', id);
  // Whether the workflow's agents settle their own questions instead of pausing for the owner.
  if (typeof agentsDecide !== 'boolean') throw invalid(kind, 'agentsDecide', id);
  if (progressFile !== null && !isText(progressFile)) throw invalid(kind, 'progressFile', id);
  if (!isRevision(revision)) throw invalid(kind, 'revision', id);
  if (!isTimestamp(createdAt)) throw invalid(kind, 'createdAt', id);
  if (!isTimestamp(updatedAt)) throw invalid(kind, 'updatedAt', id);
  if (!Array.isArray(nodes) || nodes.length < 1) throw invalid(kind, 'nodes', id);
  // When the run is checked; absent where nothing was set. A workflow checked after every phase has only verifyRepairs.
  if (record.checks !== undefined) {
    const [error] = checkSettingsErrors(record.checks, { required: ['verifyRepairs'] });
    if (error) throw invalid(kind, error.field, id);
  }
  const source = withSource ? parseSource(record, id) : undefined;
  return { id, name, kind: record.kind, description, agentsDecide, progressFile, revision, nodes: nodes.map((_node, index) => parseNode(nodes, index, id, kind)), ...(record.checks && { checks: { ...record.checks } }), ...(withSource ? { source } : {}), createdAt, updatedAt };
}

export function parseWorkflow(record) {
  return parseDefinition(record, 'workflow', true);
}

/** A workflow template the owner saved: a workflow definition without source metadata. */
export function parseTemplate(record) {
  return parseDefinition(record, 'template', false);
}

/** A step the owner saved: a named prompt with its role and options, never a loop. */
export function parseStepPreset(record) {
  const kind = 'saved step';
  if (!isObject(record)) throw invalid(kind, 'step');
  const { id, name, role, prompt, repeat, readOnly, approval, askOwner, revision, createdAt, updatedAt } = record;
  if (!isUuid(id)) throw invalid(kind, 'id');
  if (!isText(name)) throw invalid(kind, 'name', id);
  if (!isText(role) || !isLine(role, 32)) throw invalid(kind, 'role', id);
  if (!isText(prompt)) throw invalid(kind, 'prompt', id);
  if (!isObject(repeat) || !['once', 'until_complete'].includes(repeat.mode)) throw invalid(kind, 'repeat.mode', id);
  if (repeat.mode === 'until_complete' && (!Number.isInteger(repeat.max) || repeat.max < 1 || repeat.max > 100)) throw invalid(kind, 'repeat.max', id);
  if (typeof readOnly !== 'boolean') throw invalid(kind, 'readOnly', id);
  if (typeof approval !== 'boolean') throw invalid(kind, 'approval', id);
  if (typeof askOwner !== 'boolean') throw invalid(kind, 'askOwner', id);
  if (!isRevision(revision)) throw invalid(kind, 'revision', id);
  if (!isTimestamp(createdAt)) throw invalid(kind, 'createdAt', id);
  if (!isTimestamp(updatedAt)) throw invalid(kind, 'updatedAt', id);
  return { id, name, role, prompt, repeat: repeat.mode === 'once' ? { mode: 'once' } : { mode: 'until_complete', max: repeat.max }, readOnly, approval, askOwner, revision, createdAt, updatedAt };
}

export function parseSettings(record) {
  if (!isObject(record)) throw invalid('settings', 'settings');
  const { setupAgentId, setupEffort, defaultBaseBranch, revision, timeouts } = record;
  if (setupAgentId !== null && !isUuid(setupAgentId)) throw invalid('settings', 'setupAgentId');
  if (setupEffort !== null && (typeof setupEffort !== 'string' || !setupEffort.trim() || setupEffort.length > 16 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(setupEffort) || setupAgentId === null)) throw invalid('settings', 'setupEffort');
  if (defaultBaseBranch !== null && !isBranchName(defaultBaseBranch)) throw invalid('settings', 'defaultBaseBranch');
  if (!isRevision(revision)) throw invalid('settings', 'revision');
  if (!isObject(timeouts)) throw invalid('settings', 'timeouts');
  for (const [field, { min, max }] of Object.entries(RUN_TIMEOUT_LIMITS)) {
    if (!Number.isInteger(timeouts[field]) || timeouts[field] < min || timeouts[field] > max) throw invalid('settings', `timeouts.${field}`);
  }
  for (const field of Object.keys(timeouts)) {
    if (!Object.hasOwn(RUN_TIMEOUT_LIMITS, field)) throw invalid('settings', `timeouts.${field}`);
  }
  // The Claude Code plugins switched off for the agents a run starts; the backend always sends the list.
  const [pluginIssue] = agentPluginsOffErrors(record.agentPluginsOff);
  if (pluginIssue) throw invalid('settings', pluginIssue.field);
  const settings = { setupAgentId, setupEffort, defaultBaseBranch, revision, timeouts: { ...timeouts }, agentPluginsOff: [...record.agentPluginsOff] };
  if (Object.hasOwn(record, 'roundLimits')) {
    const [issue] = roundLimitErrors(record.roundLimits);
    if (issue) throw invalid('settings', issue.field);
    settings.roundLimits = { ...record.roundLimits };
  }
  return settings;
}

const COMMIT_ID = /^[0-9a-f]{40}$/;
const WORKTREE_REASON_CODES = ['missing', 'unreadable', 'detached', 'in_use'];

function parseWorktreeReason(reason) {
  if (reason === null) return null;
  if (!isObject(reason)) throw invalid('worktree', 'reason');
  if (!WORKTREE_REASON_CODES.includes(reason.code)) throw invalid('worktree', 'reason.code');
  if (!isText(reason.message)) throw invalid('worktree', 'reason.message');
  return { code: reason.code, message: reason.message };
}

/** One entry of GET /worktrees. Failures name the field only, never the path. */
export function parseWorktree(record) {
  if (!isObject(record)) throw invalid('worktree', 'worktree');
  const { path, name, branch, head, current, dirty, selectable } = record;
  if (typeof path !== 'string' || !path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path)) throw invalid('worktree', 'path');
  if (!isText(name)) throw invalid('worktree', 'name');
  if (branch !== null && !isText(branch)) throw invalid('worktree', 'branch');
  if (typeof head !== 'string' || !COMMIT_ID.test(head)) throw invalid('worktree', 'head');
  if (typeof current !== 'boolean') throw invalid('worktree', 'current');
  if (dirty !== null && typeof dirty !== 'boolean') throw invalid('worktree', 'dirty');
  if (typeof selectable !== 'boolean') throw invalid('worktree', 'selectable');
  if (record.reason === undefined) throw invalid('worktree', 'reason');
  const reason = parseWorktreeReason(record.reason);
  // A worktree is selectable exactly when nothing refuses it.
  if (selectable !== (reason === null)) throw invalid('worktree', 'selectable');
  return { path, name, branch, head, current, dirty, selectable, reason };
}

function parseWorktreeSuggestionProgress(record) {
  if (record === null) return null;
  const bad = field => invalid('worktree suggestion', `progress.${field}`);
  if (!isObject(record)) throw invalid('worktree suggestion', 'progress');
  const { phaseCount, tasksDone, tasksTotal, phase } = record;
  if (!Number.isInteger(phaseCount) || phaseCount < 0) throw bad('phaseCount');
  if (!Number.isInteger(tasksDone) || tasksDone < 0) throw bad('tasksDone');
  if (!Number.isInteger(tasksTotal) || tasksTotal < 0 || tasksDone > tasksTotal) throw bad('tasksTotal');
  if (phase === null) return { phaseCount, tasksDone, tasksTotal, phase: null };
  if (!isObject(phase)) throw bad('phase');
  if (!Number.isInteger(phase.number) || phase.number < 0) throw bad('phase.number');
  if (!Number.isInteger(phase.position) || phase.position < 1 || phase.position > phaseCount) throw bad('phase.position');
  if (typeof phase.title !== 'string') throw bad('phase.title');
  return { phaseCount, tasksDone, tasksTotal, phase: { number: phase.number, position: phase.position, title: phase.title } };
}

/** GET /worktree-suggestions: saved path workflows that could continue from a worktree's files. */
export function parseWorktreeSuggestions(record) {
  if (!isObject(record)) throw invalid('worktree suggestions', 'response');
  if (typeof record.worktreePath !== 'string' || !record.worktreePath.startsWith('/')) throw invalid('worktree suggestions', 'worktreePath');
  if (!Array.isArray(record.suggestions)) throw invalid('worktree suggestions', 'suggestions');
  const suggestions = record.suggestions.map((entry, index) => {
    const bad = field => invalid('worktree suggestion', `${index}.${field}`);
    if (!isObject(entry)) throw bad('suggestion');
    if (!isUuid(entry.workflowId)) throw bad('workflowId');
    if (!isText(entry.workflowName)) throw bad('workflowName');
    if (!isText(entry.input)) throw bad('input');
    if (!isText(entry.progressFile)) throw bad('progressFile');
    if (typeof entry.modifiedAt !== 'string' || !Number.isFinite(Date.parse(entry.modifiedAt))) throw bad('modifiedAt');
    return {
      workflowId: entry.workflowId,
      workflowName: entry.workflowName,
      input: entry.input,
      progressFile: entry.progressFile,
      modifiedAt: entry.modifiedAt,
      progress: parseWorktreeSuggestionProgress(entry.progress),
    };
  });
  return { worktreePath: record.worktreePath, suggestions };
}

const PLAN_ROLES = ['this', 'minor', 'todo'];

/** The POST /run-plans response: where a run's todo is and what its Repositories line asks for. */
export function parseRunPlan(record) {
  const bad = field => new Error(`Invalid run plan field ${field}`);
  if (!isObject(record)) throw bad('plan');
  const { progressFile, input, foundIn, problem } = record;
  if (progressFile !== null && !isText(progressFile)) throw bad('progressFile');
  if (!isText(input)) throw bad('input');
  if (foundIn !== null && !isText(foundIn)) throw bad('foundIn');
  if (problem !== null && !isText(problem)) throw bad('problem');
  if (record.repositories !== null && !Array.isArray(record.repositories)) throw bad('repositories');
  const repositories = record.repositories === null ? null : record.repositories.map((entry, index) => {
    const at = `repositories[${index}]`;
    if (!isObject(entry)) throw bad(at);
    if (!isText(entry.repository)) throw bad(`${at}.repository`);
    if (!PLAN_ROLES.includes(entry.role)) throw bad(`${at}.role`);
    // Only another repository's own todo has a path.
    if (entry.role === 'todo' ? !isText(entry.todo) : entry.todo !== null) throw bad(`${at}.todo`);
    if (entry.input !== null && !isText(entry.input)) throw bad(`${at}.input`);
    if (typeof entry.listed !== 'boolean') throw bad(`${at}.listed`);
    if (entry.present !== null && typeof entry.present !== 'boolean') throw bad(`${at}.present`);
    return { repository: entry.repository, role: entry.role, todo: entry.todo, input: entry.input, listed: entry.listed, present: entry.present };
  });
  // A todo written in Main and never committed: where it is, and the uncommitted paths that would move with it.
  if (record.uncommitted !== null && !isObject(record.uncommitted)) throw bad('uncommitted');
  if (record.uncommitted !== null && foundIn !== null) throw bad('uncommitted');
  const uncommitted = record.uncommitted === null ? null : (() => {
    const { repository, paths, more } = record.uncommitted;
    if (!isText(repository)) throw bad('uncommitted.repository');
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every(isText)) throw bad('uncommitted.paths');
    if (!Number.isInteger(more) || more < 0) throw bad('uncommitted.more');
    return { repository, paths: [...paths], more };
  })();
  return { progressFile, input, foundIn, problem, repositories, uncommitted };
}

/** The GET /preflight response for a project. */
export function parsePreflight(record) {
  if (!isObject(record)) throw invalid('preflight', 'preflight');
  const { project, eligible, branch, head, dirty } = record;
  if (!isText(project)) throw invalid('preflight', 'project');
  if (typeof eligible !== 'boolean') throw invalid('preflight', 'eligible');
  if (!Array.isArray(record.reasons)) throw invalid('preflight', 'reasons');
  const reasons = record.reasons.map((reason, index) => {
    if (!isObject(reason)) throw invalid('preflight', `reasons[${index}]`);
    if (!isText(reason.code)) throw invalid('preflight', `reasons[${index}].code`);
    if (!isText(reason.message)) throw invalid('preflight', `reasons[${index}].message`);
    return { code: reason.code, message: reason.message };
  });
  // A project is eligible exactly when nothing stands in the way.
  if (eligible !== (reasons.length === 0)) throw invalid('preflight', 'eligible');
  if (branch !== null && !isText(branch)) throw invalid('preflight', 'branch');
  if (head !== null && (typeof head !== 'string' || !COMMIT_ID.test(head))) throw invalid('preflight', 'head');
  if (dirty !== null && typeof dirty !== 'boolean') throw invalid('preflight', 'dirty');
  return { project, eligible, reasons, branch, head, dirty };
}

export async function loadDefinitions({ signal } = {}) {
  const [agents, roles, workflows, settings, templates, stepPresets] = await Promise.all([
    listAgents({ signal }),
    listRoles({ signal }),
    listWorkflows({ signal }),
    getPipelineSettings({ signal }),
    listTemplates({ signal }),
    listStepPresets({ signal }),
  ]);
  return {
    agents: agents.map(parseAgent),
    roles: roles.map(parseRole),
    workflows: workflows.map(parseWorkflow),
    settings: parseSettings(settings),
    templates: templates.map(parseTemplate),
    stepPresets: stepPresets.map(parseStepPreset),
  };
}
