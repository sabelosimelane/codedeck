import { validateBenchmarkPage } from './benchmarkResponse';
import { teamScoreResponse } from '../../../shared/team-score-responses.mjs';
import { DESCRIPTION_MAX, WORKFLOW_KINDS, isDevelopmentProfileName, isUuid, validateWorkflowBody, isProgressFilePath, validateRunInputField, checkSettingsErrors } from '../../../shared/pipeline-definitions.mjs';
import { isUuidV4, validatePackage } from '../../../shared/workflow-package.mjs';
import { parseAgentReliability } from './agentReliability';
import { parseAgentPlugin } from './agentPlugins';
import { parseResumeCause } from '../../../shared/resume-cause.mjs';
import { isAdaptivePolicy } from '../../../shared/adaptive-workflow.mjs';

const BASE = '/api/pipelines';

export class PipelineApiError extends Error {
  constructor(message, { status = 0, errors = [], reservation = null, code = null, host = null, results = null } = {}) {
    super(message);
    this.name = 'PipelineApiError';
    this.status = status;
    this.errors = Array.isArray(errors) ? errors : [];
    this.reservation = reservation;
    if (code) this.code = code;
    if (host) this.host = host;
    if (results) this.results = results;
  }
}

async function readBody(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

/** One call to a path under /api/pipelines; a refusal throws with its status. Also used by objectiveApi.js. */
export async function pipelinesRequest(path, options) {
  return request(path, options);
}

async function request(path, { expectedStatus, ...options } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    ...(options.body !== undefined && !(options.body instanceof FormData)
      ? {
          headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
          body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
        }
      : {}),
  });
  if (!response.ok) {
    const body = await readBody(response);
    throw new PipelineApiError(
      body.message || body.error || `Pipelines request failed (${response.status})`,
      {
        status: response.status,
        errors: body.errors,
        reservation: body.reservation,
        code: body.code,
        host: body.host,
        results: body.results,
      },
    );
  }
  if (expectedStatus !== undefined && response.status !== expectedStatus) {
    throw new PipelineApiError(`Unexpected pipelines response status (${response.status})`, { status: response.status });
  }
  return expectedStatus === 204 ? {} : readBody(response);
}

async function listAll(path, { signal, query = {}, onPage } = {}) {
  const records = [];
  for (let page = 0; ; page++) {
    const params = new URLSearchParams({ page: String(page), size: '100', ...query });
    const body = await request(`${path}?${params}`, { signal });
    if (!Array.isArray(body?.data)) throw new PipelineApiError('Invalid pipelines response field data');
    if (typeof body.page?.hasNextPage !== 'boolean') throw new PipelineApiError('Invalid pipelines response field page.hasNextPage');
    onPage?.(body);
    records.push(...body.data);
    if (!body.page.hasNextPage) return records;
  }
}

export function listWorkflows({ signal } = {}) {
  return listAll('/workflows', { signal });
}

/** What saved path workflows could continue from inside one worktree. Reads only. */
export function worktreeSuggestions({ project, worktreePath, host }, { signal } = {}) {
  const query = new URLSearchParams({ project, worktreePath });
  if (host) query.set('host', host);
  return request(`/worktree-suggestions?${query}`, { signal });
}

/** Resolve a pasted spec or todo before it can enter a workflow request. */
export async function listWorktreeMatches({ project, host, workflowId, input }, { signal } = {}) {
  const check = (ok, field) => { if (!ok) throw new PipelineApiError(`Invalid worktree lookup field ${field}`); };
  const name = value => typeof value === 'string' && value.trim() && value.length <= 200;
  const validInput = value => !validateRunInputField(value, { mode: 'path' }) && value.trim();
  check(name(project), 'project');
  check(host === undefined || name(host), 'host');
  check(isUuid(workflowId), 'workflowId');
  check(validInput(input), 'input');
  let index = 0;
  const matches = await listAll('/worktree-matches', {
    signal, query: { project, workflowId, input, ...(host === undefined ? {} : { host }), sort: 'path,asc' },
    onPage({ page, data }) {
      check(page.currentPage === index++, 'page.currentPage');
      check(page.size === 100, 'page.size');
      check(Number.isSafeInteger(page.totalElements) && page.totalElements >= data.length, 'page.totalElements');
      check(page.totalPages === Math.ceil(page.totalElements / page.size), 'page.totalPages');
      check(page.hasNextPage === (index < page.totalPages), 'page.hasNextPage');
    },
  });
  return matches.map((entry, i) => {
    check(typeof entry?.path === 'string' && entry.path.startsWith('/') && !entry.path.includes('\0'), `${i}.path`);
    check(isProgressFilePath(entry.progressFile, 512), `${i}.progressFile`);
    check(validInput(entry.input) && !entry.input.startsWith('/') && !entry.input.split('/').includes('..'), `${i}.input`);
    return { path: entry.path, input: entry.input, progressFile: entry.progressFile };
  });
}

export function listRoles({ signal } = {}) {
  return listAll('/roles', { signal });
}

export function saveRole(id, fields) {
  return id === null ? request('/roles', { method: 'POST', body: fields })
    : request(itemPath('roles', id), { method: 'PUT', body: fields });
}

export function deleteRole(id) {
  return request(itemPath('roles', id), { method: 'DELETE', expectedStatus: 204 });
}

export function listTeams({ signal } = {}) {
  return listAll('/teams', { signal });
}

export function saveTeam(id, fields) {
  return id === null ? request('/teams', { method: 'POST', body: fields })
    : request(itemPath('teams', id), { method: 'PUT', body: fields });
}

export function deleteTeam(id) {
  return request(itemPath('teams', id), { method: 'DELETE' });
}

/** Every saved agent's lost-prompt counts over the last `days` days, checked row by row. */
export async function listAgentReliability({ days = 14, signal } = {}) {
  const rows = await listAll('/agent-reliability', { signal, query: { days: String(days) } });
  return rows.map(parseAgentReliability);
}

/** The Claude Code plugins installed on the backend's machine. */
export async function listAgentPlugins({ signal } = {}) {
  const rows = await listAll('/agent-plugins', { signal });
  return rows.map(parseAgentPlugin);
}

export function listAgents({ signal } = {}) {
  return listAll('/agents', { signal });
}

function itemPath(collection, id) {
  return `/${collection}/${encodeURIComponent(id)}`;
}

export function getAgent(id, { signal } = {}) {
  return request(itemPath('agents', id), { signal });
}

export function createAgent(fields, { signal } = {}) {
  return request('/agents', { method: 'POST', body: fields, signal });
}

export function updateAgent(id, fields, { signal } = {}) {
  return request(itemPath('agents', id), { method: 'PUT', body: fields, signal });
}

export function deleteAgent(id, { signal } = {}) {
  return request(itemPath('agents', id), { method: 'DELETE', signal });
}

export function getWorkflow(id, { signal } = {}) {
  return request(itemPath('workflows', id), { signal });
}

export function createWorkflow(fields, { signal } = {}) {
  return request('/workflows', { method: 'POST', body: fields, signal });
}

export function updateWorkflow(id, fields, { signal } = {}) {
  return request(itemPath('workflows', id), { method: 'PUT', body: fields, signal });
}

export function deleteWorkflow(id, { signal } = {}) {
  return request(itemPath('workflows', id), { method: 'DELETE', signal });
}

const BUILT_IN_STATUSES = ['new', 'linked', 'dismissed'];

/** One shipped built-in with whether this install linked or dismissed it (§5.3, §7). */
function isBuiltinRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
  if (typeof row.id !== 'string' || row.id.length < 1 || row.id.length > 64 || !BUILT_IN_ID_RE.test(row.id)) return false;
  if (typeof row.name !== 'string' || row.name.trim() === '') return false;
  if (!WORKFLOW_KINDS.includes(row.kind)) return false;
  if (typeof row.description !== 'string') return false;
  if (!Number.isInteger(row.version) || row.version < 1 || row.version > IMPORT_SOURCE_VERSION_MAX) return false;
  if (!BUILT_IN_STATUSES.includes(row.status)) return false;
  // A linked row names the workflow; any other row names none.
  if (row.status === 'linked') return isUuid(row.workflowId);
  return row.workflowId === null;
}

/** Every built-in shipped with CodeDeck with whether this install linked or dismissed it. */
export async function listBuiltinWorkflows({ signal } = {}) {
  const rows = await listAll('/builtin-workflows', { signal });
  if (!rows.every(isBuiltinRow)) throw new PipelineApiError('Invalid built-in workflows from the pipelines API');
  return rows;
}

/** Link a shipped built-in as a new workflow; the 201 carries a §4.4 source view. */
export async function addBuiltinWorkflow(id, { signal } = {}) {
  const body = await request(`/builtin-workflows/${encodeURIComponent(id)}/additions`, { method: 'POST', signal });
  // The addition is a linked built-in of the requested id; steps carry roles only.
  if (!isImportWorkflow(body)
    || body.source.kind !== 'builtin'
    || body.source.id !== id) {
    throw new PipelineApiError('Invalid built-in workflow from the pipelines API');
  }
  return body;
}

/** Dismiss a new built-in so it is never offered again (§5.3). */
export function dismissBuiltinWorkflow(id, { signal } = {}) {
  return request(`/builtin-workflows/${encodeURIComponent(id)}/dismissals`, { method: 'POST', signal, expectedStatus: 204 });
}

/** The package file of a workflow, as the export endpoint writes it. */
export async function exportWorkflow(id, { signal } = {}) {
  const body = await request(`${itemPath('workflows', id)}/export`, { signal });
  const [firstError] = validatePackage(body);
  if (firstError) throw new PipelineApiError(`Invalid workflow package from the pipelines API: ${firstError.field}`);
  return body;
}

const IMPORT_MODES = ['new', 'name-clash', 'update', 'up-to-date'];

function isPreviewTarget(target) {
  if (target === null || typeof target !== 'object' || Array.isArray(target) || !IMPORT_MODES.includes(target.mode)) {
    return false;
  }
  if (target.mode === 'new') {
    return Object.keys(target).every(key => key === 'mode');
  }
  if (!isUuid(target.workflowId)) return false;
  if (target.mode === 'up-to-date') {
    return Object.keys(target).every(key => key === 'mode' || key === 'workflowId');
  }
  if (!Number.isInteger(target.revision) || target.revision < 1) return false;
  if (target.mode === 'name-clash') {
    return typeof target.suggestedName === 'string' && target.suggestedName.trim().length > 0
      && Object.keys(target).every(key => ['mode', 'workflowId', 'revision', 'suggestedName'].includes(key));
  }
  return Number.isInteger(target.fromVersion) && target.fromVersion >= 1
    && Object.keys(target).every(key => ['mode', 'workflowId', 'revision', 'fromVersion'].includes(key));
}

/** A preview workflow is a definition: every field validated, every node carrying a role. */
function isPreviewWorkflow(workflow) {
  if (workflow === null || typeof workflow !== 'object' || Array.isArray(workflow)) return false;
  if (Object.hasOwn(workflow, 'revision')) return false;
  if (validateWorkflowBody(workflow, { template: true }).length) return false;
  return workflow.nodes.every(node => node !== null && typeof node === 'object'
    && typeof node.role === 'string' && node.role.trim() !== '');
}

/** Import previews carry no comparison yet: every staged mode previews with an empty change list until Phase 3 implements the §6.2 shape. */
function isPreviewChanges(changes) {
  return Array.isArray(changes) && changes.length === 0;
}

/** What importing a package file would do on this install, before anything is written. */
export async function previewImport(pkg, { signal } = {}) {
  const body = await request('/workflow-imports/previews', { method: 'POST', body: { package: pkg }, signal });
  if (body === null || typeof body !== 'object' || Array.isArray(body)
    || !isPreviewTarget(body.target)
    || !isPreviewWorkflow(body.workflow)
    || !isPreviewChanges(body.changes)
    || !Array.isArray(body.missingRoles)
    || !body.missingRoles.every(role => typeof role === 'string' && role.trim() !== '')
    || (body.newRoles !== undefined && (!Array.isArray(body.newRoles)
      || !body.newRoles.every(role => typeof role === 'string' && role.trim() !== '')))) {
    throw new PipelineApiError('Invalid import preview from the pipelines API');
  }
  return body;
}

const IMPORT_SOURCE_KINDS = ['local', 'builtin', 'imported'];
const BUILT_IN_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IMPORT_SOURCE_VERSION_MAX = 2 ** 31 - 1;
const IMPORT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const IMPORT_TIMESTAMP_PARTS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

export function isImportTimestamp(value) {
  if (typeof value !== 'string' || !IMPORT_TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) return false;
  // Date.parse rolls an impossible date over (Feb 30 becomes Mar 2), so the
  // calendar components must form a real date on their own.
  const parts = IMPORT_TIMESTAMP_PARTS.exec(value);
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return Boolean(daysInMonth) && day >= 1 && day <= daysInMonth
    && Number(parts[4]) <= 23 && Number(parts[5]) <= 59 && Number(parts[6]) <= 59;
}

/** The `source` view of a workflow response (§4.4): kind, id, version and the read-only fields agree. */
function isImportSource(source) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return false;
  const { kind, id, version, latestVersion, updateAvailable, updatedToVersionAt, shipped } = source;
  if (!IMPORT_SOURCE_KINDS.includes(kind)) return false;
  if (kind === 'local') {
    if (id !== null || version !== null || latestVersion !== null || updateAvailable !== false || shipped !== null) {
      return false;
    }
  } else if (kind === 'imported') {
    if (!isUuidV4(id)) return false;
    if (!Number.isInteger(version) || version < 1 || version > IMPORT_SOURCE_VERSION_MAX) return false;
    if (latestVersion !== null || updateAvailable !== false || shipped !== null) return false;
  } else {
    if (typeof id !== 'string' || id.length < 1 || id.length > 64 || !BUILT_IN_ID_RE.test(id)) return false;
    if (!Number.isInteger(version) || version < 1 || version > IMPORT_SOURCE_VERSION_MAX) return false;
    if (typeof updateAvailable !== 'boolean' || typeof shipped !== 'boolean') return false;
    if (!shipped) {
      if (latestVersion !== null || updateAvailable !== false) return false;
    } else {
      if (!Number.isInteger(latestVersion) || latestVersion < 1 || latestVersion > IMPORT_SOURCE_VERSION_MAX) return false;
      if (updateAvailable !== (latestVersion > version)) return false;
    }
  }
  if (updatedToVersionAt !== null && !isImportTimestamp(updatedToVersionAt)) return false;
  return true;
}

/** The created workflow of an import (§7–8): a full workflow record with a §4.4 source view. */
function isImportWorkflow(body, { targetMode = null, pkgSource = null } = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  if (!isUuid(body.id)) return false;
  if (!isImportSource(body.source)) return false;
  if (!isImportTimestamp(body.createdAt) || !isImportTimestamp(body.updatedAt)) return false;
  const { id: _id, source: _source, createdAt: _createdAt, updatedAt: _updatedAt, ...definition } = body;
  if (validateWorkflowBody(definition, { revisionRequired: true }).length) return false;
  // The receipt is a persisted record, not a write body: WorkflowList parses it
  // with parseWorkflow, so fields the write validator lets callers omit must be
  // present here in their stored form.
  if (typeof definition.description !== 'string' || definition.description.length > DESCRIPTION_MAX
    || /[\x00-\x1f\x7f]/.test(definition.description)) return false;
  if (!WORKFLOW_KINDS.includes(definition.kind)) return false;
  if (definition.progressFile !== null
    && (typeof definition.progressFile !== 'string' || definition.progressFile.trim() === '')) return false;
  const nodesOk = definition.nodes.every(node => node !== null && typeof node === 'object' && !Array.isArray(node)
    && typeof node.role === 'string' && node.role.trim() !== ''
    && node.agentId === undefined
    && typeof node.readOnly === 'boolean'
    && typeof node.approval === 'boolean'
    && typeof node.askOwner === 'boolean'
    && (node.enabled === undefined || typeof node.enabled === 'boolean'));
  if (!nodesOk) return false;
  if (targetMode === 'new') {
    if (body.source.kind !== 'imported') return false;
    if (pkgSource === null || typeof pkgSource !== 'object' || Array.isArray(pkgSource)
      || typeof pkgSource.id !== 'string' || !Number.isInteger(pkgSource.version)
      || body.source.id !== pkgSource.id || body.source.version !== pkgSource.version) {
      return false;
    }
  }
  return true;
}

/** Applies an import preview choice; a new workflow is created, nothing is renamed in place. */
export async function importWorkflow(pkg, target, { signal } = {}) {
  const body = await request('/workflow-imports', { method: 'POST', body: { package: pkg, target }, signal });
  if (!isImportWorkflow(body, { targetMode: target?.mode, pkgSource: pkg?.source })) {
    throw new PipelineApiError('Invalid import response from the pipelines API');
  }
  return body;
}

/**
 * What the agent of one step would be sent, composed by the backend with the functions a run
 * uses. `workflow` is the draft without agents; nothing is saved.
 */
export function previewPrompt({ workflow, nodeIndex, input }, { signal } = {}) {
  return request('/prompt-previews', { method: 'POST', body: { workflow, nodeIndex, input }, signal });
}

/** What a run of this workflow with this input would work from: where its todo is and which repositories it names. Reads only. */
export function planRun({ workflowId, project, input, host }, { signal } = {}) {
  return request('/run-plans', {
    method: 'POST',
    body: {
      workflowId,
      project,
      input,
      ...(host === undefined ? {} : { host }),
    },
    signal,
  });
}

/** Workflow templates the owner saved; the built-in ones are shared code, not records. */
export function listTemplates({ signal } = {}) {
  return listAll('/templates', { signal });
}

export function createTemplate(fields, { signal } = {}) {
  return request('/templates', { method: 'POST', body: fields, signal });
}

export function deleteTemplate(id, { signal } = {}) {
  return request(itemPath('templates', id), { method: 'DELETE', signal });
}

/** Steps the owner saved for reuse; inserting one copies it into a workflow. */
export function listStepPresets({ signal } = {}) {
  return listAll('/step-presets', { signal });
}

export function createStepPreset(fields, { signal } = {}) {
  return request('/step-presets', { method: 'POST', body: fields, signal });
}

export function deleteStepPreset(id, { signal } = {}) {
  return request(itemPath('step-presets', id), { method: 'DELETE', signal });
}

export function getPipelineSettings({ signal } = {}) {
  return request('/settings', { signal });
}

// roundLimits and agentPluginsOff may be left out: the backend then keeps the saved value.
export function updatePipelineSettings({ setupAgentId, setupEffort, defaultBaseBranch, revision, timeouts, roundLimits, agentPluginsOff }, { signal } = {}) {
  return request('/settings', { method: 'PUT', body: { setupAgentId, setupEffort, defaultBaseBranch, revision, timeouts, roundLimits, agentPluginsOff }, signal });
}

export function preflightProject(project, { host, signal } = {}) {
  const params = new URLSearchParams({ project, ...(host ? { host } : {}) });
  return request(`/preflight?${params}`, { signal });
}

/** Every working tree of the project's repository: its home checkout and linked worktrees. */
export function listWorktrees(project, { host, signal } = {}) {
  return listAll('/worktrees', { signal, query: { project, ...(host ? { host } : {}) } });
}

export function listOpenRuns({ project, signal } = {}) {
  const query = { open: 'true' };
  if (project) query.project = project;
  return listAll('/runs', { signal, query });
}

export function getRun(runId, { signal } = {}) {
  return request(`/runs/${encodeURIComponent(runId)}`, { signal });
}

/**
 * Where the run works is one of: `newTask` (a task created for it; `{ title }` when the owner
 * typed one, `{}` to have it named from the run's work), `taskId` (an open
 * task) or `worktreePath` (an existing working tree, such as Main). `startIn` names the repository
 * of the task the run starts in, for a project with several.
 */
export function startRun({ requestId, workflowId, project, input, worktreePath, taskId, newTask, startIn, teamId, stepOverrides, developmentOptOut, developmentProfile, disabledSteps, verificationRoles, checks, host, skipSync, moveMainChanges, preflight, files = [] }, { signal } = {}) {
  if (!Array.isArray(files)) throw new TypeError('Workflow files must be an array');
  if (developmentOptOut !== undefined && typeof developmentOptOut !== 'boolean') throw new TypeError('developmentOptOut must be a boolean');
  if (developmentProfile !== undefined && !isDevelopmentProfileName(developmentProfile)) throw new TypeError('developmentProfile must be the name of a profile');
  const [badChecks] = checks === undefined ? [] : checkSettingsErrors(checks, { required: [] });
  if (badChecks) throw new TypeError(`${badChecks.field}: ${badChecks.message}`);
  const fields = {
    requestId, workflowId, project, input, teamId, stepOverrides,
    ...(developmentOptOut && { developmentOptOut }),
    ...(developmentProfile !== undefined && { developmentProfile }),
    ...(verificationRoles !== undefined && {verificationRoles}),
    ...(checks !== undefined && { checks }),
    ...(disabledSteps === undefined ? {} : { disabledSteps }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(newTask === undefined ? {} : { newTask }),
    ...(startIn === undefined ? {} : { startIn }),
    ...(host === undefined ? {} : { host }),
    ...(skipSync === undefined ? {} : { skipSync }),
    ...(preflight === undefined ? {} : { preflight }),
    ...(moveMainChanges === undefined ? {} : { moveMainChanges }),
  };
  if (files.length === 0) return request('/runs', { method: 'POST', body: fields, signal });
  const body = new FormData();
  body.append('run', JSON.stringify(fields));
  for (const file of files) {
    if (!(file instanceof File)) throw new TypeError('Workflow attachment must be a File');
    body.append('files', file);
  }
  return request('/runs', { method: 'POST', body, signal });
}

function postAction(runId, action, { signal } = {}) {
  return request(`/runs/${encodeURIComponent(runId)}/${action}`, { method: 'POST', signal });
}

export function changeRunTeam(runId, assignment) {
  return request(`/runs/${encodeURIComponent(runId)}/team`, { method: 'PUT', body: assignment });
}

export function stopRun(runId, options) {
  return postAction(runId, 'stop', options);
}

/** The owner finishes a run paused at its closing verification step with items still open. */
export function finishRun(runId, options) {
  return postAction(runId, 'finish', options);
}

export function resumeRun(runId, options) {
  return postAction(runId, 'resume', options);
}

export function continueRun(runId, grant, { signal } = {}) {
  if (grant === undefined) return postAction(runId, 'continue', { signal });
  if (!grant || typeof grant !== 'object' || !Number.isInteger(grant.stepIndex) || !Number.isInteger(grant.roundsCompleted)
    || !Number.isInteger(grant.extraRounds) || (grant.phaseGranted !== undefined && !Number.isInteger(grant.phaseGranted))) {
    throw new PipelineApiError('grant must name the paused step, its completed rounds and the grants already taken');
  }
  const { stepIndex, roundsCompleted, extraRounds, phaseGranted } = grant;
  return request(`/runs/${encodeURIComponent(runId)}/continue`, { method: 'POST', body: { stepIndex, roundsCompleted, extraRounds, ...(phaseGranted === undefined ? {} : { phaseGranted }) }, signal });
}

export function approveRun(runId, options) {
  return postAction(runId, 'approve', options);
}

export function sendBackRun(runId, comment, { signal } = {}) {
  if (typeof comment !== 'string' || !comment.trim() || comment.length > 4000 || /[\x00-\x09\x0b-\x1f\x7f]/.test(comment)) throw new PipelineApiError('comment must be 1–4000 characters without control characters other than new lines');
  return request(`/runs/${encodeURIComponent(runId)}/send-back`, { method: 'POST', body: { comment }, signal });
}

/** Types the owner's answer into the terminal of an agent that signalled NEEDS_INPUT. */
export function answerRun(runId, answer, { signal } = {}) {
  if (typeof answer !== 'string' || !answer.trim()) throw new PipelineApiError('answer must be a non-empty string');
  return request(`/runs/${encodeURIComponent(runId)}/answer`, { method: 'POST', body: { answer }, signal });
}

const DECISIONS_PAGE_SIZE = 50;

/** One page of the requests a run's agents settled themselves, in the order they were settled. */
const requireStepIndex = stepIndex => {
  if (stepIndex !== undefined && (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 32)) throw new PipelineApiError('stepIndex must be an integer from 0 to 32');
};

export function listRunDecisions(runId, page, { signal, stepIndex } = {}) {
  if (!Number.isSafeInteger(page) || page < 0) throw new PipelineApiError('page must be a whole number of 0 or more');
  requireStepIndex(stepIndex);
  const params = new URLSearchParams({ page: String(page), size: String(DECISIONS_PAGE_SIZE), sort: 'createdAt,asc' });
  if (stepIndex !== undefined) params.set('stepIndex', String(stepIndex));
  return request(`/runs/${encodeURIComponent(runId)}/decisions?${params}`, { signal });
}

/** What the owner answered when an agent asked, oldest first; `stepIndex` narrows it to one step. */
export function listRunAnswers(runId, { signal, stepIndex } = {}) {
  requireStepIndex(stepIndex);
  const params = new URLSearchParams({ page: '0', size: '100', sort: 'createdAt,asc' });
  if (stepIndex !== undefined) params.set('stepIndex', String(stepIndex));
  return request(`/runs/${encodeURIComponent(runId)}/answers?${params}`, { signal });
}

/** The owner's approvals and send-backs of a run, oldest first; `stepIndex` narrows them to one step. */
export function listRunReviews(runId, { signal, stepIndex } = {}) {
  requireStepIndex(stepIndex);
  const params = new URLSearchParams({ page: '0', size: '100', sort: 'createdAt,asc' });
  if (stepIndex !== undefined) params.set('stepIndex', String(stepIndex));
  return request(`/runs/${encodeURIComponent(runId)}/reviews?${params}`, { signal });
}

/** All audit events for a run's step, oldest first. */
export async function listRunAudit(runId, stepIndex) {
  if (typeof runId !== 'string' || !runId.trim()) throw new PipelineApiError('Audit requires a run id');
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 32) throw new PipelineApiError('Audit requires a step index');
  const rows = await listAll(`/runs/${encodeURIComponent(runId)}/audit`, {query:{sort:'id,asc',stepIndex:String(stepIndex)}});
  for (const row of rows) {
    if (!row || row.runId !== runId || row.stepIndex !== stepIndex || !Number.isSafeInteger(row.id) || row.id < 1
      || !Number.isInteger(row.attempt) || row.attempt < 0 || !Number.isInteger(row.pass) || row.pass < 0
      || !['kind','host','worktreePath','agentName','createdAt'].every(key => typeof row[key] === 'string' && row[key].trim())
      || !Number.isFinite(Date.parse(row.createdAt)) || !['model','effort','sessionId','detail'].every(key => row[key] === null || typeof row[key] === 'string')) {
      throw new PipelineApiError('Invalid audit event');
    }
    if (row.kind === 'resume') {
      try {
        parseResumeCause(row.detail);
      } catch {
        throw new PipelineApiError(`Invalid audit event ${row.id}: invalid resume cause`);
      }
    }
  }
  return rows;
}

export function listRunNotes(runId, page, { signal, stepIndex } = {}) {
  if (!Number.isSafeInteger(page) || page < 0) throw new PipelineApiError('page must be a whole number of 0 or more');
  if (stepIndex !== undefined && (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex > 32)) throw new PipelineApiError('stepIndex must be an integer from 0 to 32');
  const params = new URLSearchParams({ page: String(page), size: '50', sort: 'createdAt,desc' });
  if (stepIndex !== undefined) params.set('stepIndex', String(stepIndex));
  return request(`/runs/${encodeURIComponent(runId)}/notes?${params}`, { signal });
}

/**
 * Close run (or, for a run with a worktree of its own, clean it up). The answer is the run with
 * `terminalsClosed` and `terminalsNotClosed`: which of the run's terminals the backend closed, and which it could not.
 */
export async function cleanupRun(runId, options) {
  const closed = await postAction(runId, 'cleanup', options);
  for (const field of ['terminalsClosed', 'terminalsNotClosed']) {
    if (!Array.isArray(closed?.[field]) || !closed[field].every(id => typeof id === 'string' && id.trim() !== '')) {
      throw new PipelineApiError(`Invalid close run response: ${field}`);
    }
  }
  return closed;
}

export function improvementDashboard(query, signal) {
  return Promise.all([
    listAll('/improvements/outcomes', { query, signal }),
    listAll('/improvements/proposals', { query, signal }),
    listAll('/improvements/calls', { query, signal }),
    request('/improvements/status', { signal }),
  ]);
}
export function improvementEvidence(id, signal) {
  return request(itemPath('improvements/outcomes', id), { signal });
}
export function improvementAction(path, body) {
  return request('/improvements/' + path, { method: 'POST', body });
}
export function configureReviewer(body) {
  return request('/improvements/model', { method: 'PUT', body });
}

const teamBase = '/improvements/teams';
export function teamImprovementDashboard(signal) {
  return Promise.all([
    listAll(teamBase + '/scorecards', { signal }).then(teamScoreResponse.scorecards),
    listAll(teamBase + '/trials', { signal }).then(teamScoreResponse.trials),
  ]);
}
export function teamScoreRuns(cardId, signal) {
  return listAll(teamBase + '/runs', { signal, query: { cardId } }).then(teamScoreResponse.runs);
}
export function teamRunEvidence(id, signal) {
  return request(itemPath('improvements/teams/runs', id), { signal }).then(teamScoreResponse.detail);
}
export function teamRunHistory(id, signal) {
  return listAll(itemPath('improvements/teams/runs', id) + '/history', { signal }).then(teamScoreResponse.history);
}
export function correctDeliveryVerdict(id, body) {
  return request(itemPath('improvements/teams/runs', id) + '/corrections', { method: 'POST', body }).then(teamScoreResponse.detail);
}
export function decideTeamTrial(id, body) {
  return request(itemPath('improvements/teams/trials', id) + '/decision', { method: 'POST', body }).then(teamScoreResponse.trial);
}

/** A launch decision covers all dependency pages of a single preview. */
const SHA256 = /^[a-f0-9]{64}$/;
const isText = value => typeof value === 'string' && value.trim() !== '';
const atLeast = (value, least) => Number.isSafeInteger(value) && value >= least;

function previewField(condition, field) {
  if (!condition) throw new PipelineApiError(`Invalid dependency preview field ${field}`);
}

/** The identities of the chosen files, as sent and as the preview answers them. */
function checkAttachments(list, at) {
  previewField(Array.isArray(list), at);
  list.forEach((item, i) => {
    previewField(item !== null && typeof item === 'object', `${at}[${i}]`);
    previewField(isText(item.name), `${at}[${i}].name`);
    previewField(atLeast(item.sizeBytes, 0), `${at}[${i}].sizeBytes`);
    previewField(typeof item.digest === 'string' && SHA256.test(item.digest), `${at}[${i}].digest`);
  });
}

/** The Adaptive block of a preview, every field checked before the owner is shown it. */
function checkAdaptive(block, sent) {
  const object = (value, field) => previewField(value !== null && typeof value === 'object', field);
  const phaseNumber = value => value === null || atLeast(value, 0);
  object(block, 'adaptive');
  previewField(isAdaptivePolicy(block.policy), 'adaptive.policy');
  previewField(['deliver', 'diagnose'].includes(block.intent), 'adaptive.intent');
  previewField(block.progressFile === null || isText(block.progressFile), 'adaptive.progressFile');
  if (block.phase !== null) {
    object(block.phase, 'adaptive.phase');
    previewField(atLeast(block.phase.number, 0), 'adaptive.phase.number');
    previewField(isText(block.phase.heading), 'adaptive.phase.heading');
  }
  previewField(atLeast(block.obligationCount, 0), 'adaptive.obligationCount');
  previewField(Array.isArray(block.obligations) && block.obligations.length === Math.min(50, block.obligationCount), 'adaptive.obligations');
  block.obligations.forEach((item, i) => {
    object(item, `adaptive.obligations[${i}]`);
    previewField(isText(item.id), `adaptive.obligations[${i}].id`);
    previewField(isText(item.text), `adaptive.obligations[${i}].text`);
    previewField(phaseNumber(item.phase), `adaptive.obligations[${i}].phase`);
  });
  checkAttachments(block.attachments, 'adaptive.attachments');
  const identity = list => JSON.stringify(list.map(item => [item.name, item.sizeBytes, item.digest]));
  previewField(identity(block.attachments) === identity(sent), 'adaptive.attachments');
  object(block.profile, 'adaptive.profile');
  previewField(isText(block.profile.name), 'adaptive.profile.name');
  object(block.profile.limits, 'adaptive.profile.limits');
  const { limits } = block.profile;
  for (const field of ['active', 'total', 'minutes', 'turnMinutes', 'turnsPerPiece']) {
    previewField(atLeast(limits[field], 1), `adaptive.profile.limits.${field}`);
  }
  previewField(limits.tokens === null || atLeast(limits.tokens, 1), 'adaptive.profile.limits.tokens');
  object(block.verifier, 'adaptive.verifier');
  previewField(isText(block.verifier.name), 'adaptive.verifier.name');
  return block;
}

export async function previewDependencies(body, signal) {
  // Only an Adaptive workflow sends attachment identities, and only it is answered with its block.
  const adaptivePreview = body?.attachments !== undefined;
  if (adaptivePreview) checkAttachments(body.attachments, 'attachments');
  let adaptive;
  const data = [];
  const ids = new Set();
  let first;
  for (let i=0; ; i++) {
    const result = await request('/runs/preflight?page=' + i + '&size=20', {method:'POST',body,signal});
    const page = result?.page;
    if (!page || page.currentPage !== i || page.size !== 20 ||
      !Number.isSafeInteger(page.totalElements) || page.totalElements < 0 ||
      page.totalPages !== Math.ceil(page.totalElements / 20) || page.hasNextPage !== (i+1 < page.totalPages) ||
      !Number.isSafeInteger(result.pendingCount) || result.pendingCount < 0 || result.pendingCount > page.totalElements ||
      result.ready !== (result.pendingCount === 0) ||
      typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest) ||
      !Array.isArray(result.data) || result.data.length !== Math.min(20,page.totalElements-i*20)) {
      throw new PipelineApiError('Invalid dependency preview page');
    }
    if (adaptivePreview && !first) adaptive = checkAdaptive(result.adaptive, body.attachments);
    first ??= result;
    if (result.digest !== first.digest || page.totalElements !== first.page.totalElements || result.pendingCount !== first.pendingCount)
      throw new PipelineApiError('Dependencies changed. Rescan before starting.');
    for (const row of result.data) {
      if (!['id','label','source','check','reason'].every(k=>typeof row?.[k]==='string' && row[k].trim()) ||
          typeof row.critical !== 'boolean' || typeof row.available !== 'boolean' || ids.has(row.id))
        throw new PipelineApiError('Invalid dependency record');
      ids.add(row.id);
      data.push(row);
    }
    if (!page.hasNextPage) return {digest:first.digest, ready:first.ready, pendingCount:first.pendingCount,data,
      ...(adaptivePreview && { adaptive })};
  }
}

const REVIEW_REASONS = new Set(['phases_remaining', 'reopened', 'last_phase', 'all_ticked', 'unphased', 'plan_unreadable', 'repairs', 'planned']);
const FINDING_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

/** Field errors of one review step of GET /runs/:id/quality (Spec §7); empty when it is well formed. */
function reviewStepErrors(step, at) {
  if (step === null || typeof step !== 'object') return [`${at} must be an object`];
  const errors = [];
  const check = (ok, field) => { if (!ok) errors.push(`${at}.${field}`); };
  check(Number.isInteger(step.stepIndex) && step.stepIndex >= 0, 'stepIndex');
  check(nonEmpty(step.stepName), 'stepName');
  check(Number.isInteger(step.attempt) && step.attempt >= 1, 'attempt');
  check(['independent', 'combined'].includes(step.capability), 'capability');
  check(['phase', 'whole_change'].includes(step.scope), 'scope');
  check(REVIEW_REASONS.has(step.reason), 'reason');
  check(typeof step.completionBlocked === 'boolean', 'completionBlocked');
  check(step.phase === null || (Number.isInteger(step.phase?.number) && typeof step.phase.title === 'string'), 'phase');
  check(typeof step.independent === 'boolean', 'independent');
  check(['fresh', 'reused'].includes(step.context), 'context');
  check(step.scope !== 'whole_change' || step.independent === true ? (step.limitation === null || nonEmpty(step.limitation)) : nonEmpty(step.limitation), 'limitation');
  check(step.candidateDigest === null || /^[a-f0-9]{64}$/.test(step.candidateDigest), 'candidateDigest');
  check(typeof step.initialRecorded === 'boolean', 'initialRecorded');
  check(typeof step.reconciled === 'boolean', 'reconciled');
  check(step.invalidated === null || typeof step.invalidated === 'boolean', 'invalidated');
  if (!Array.isArray(step.findings)) errors.push(`${at}.findings`);
  else step.findings.forEach((finding, index) => {
    if (!FINDING_SEVERITIES.has(finding?.severity) || !['location', 'consequence', 'check'].every((key) => nonEmpty(finding[key]))) {
      errors.push(`${at}.findings[${index}]`);
    }
  });
  return errors;
}

export async function getRunQuality(runId, { signal } = {}) {
  const quality = await request(`/runs/${encodeURIComponent(runId)}/quality`, { signal });
  if (!Array.isArray(quality?.review?.steps)) throw new PipelineApiError('Invalid run quality from the pipelines API: review');
  const errors = quality.review.steps.flatMap((step, index) => reviewStepErrors(step, `review.steps[${index}]`));
  if (!Array.isArray(quality.deferrableChecks)) errors.push('deferrableChecks');
  else quality.deferrableChecks.forEach((item, index) => {
    const at = `deferrableChecks[${index}]`;
    if (!nonEmpty(item?.id)) errors.push(`${at}.id`);
    if (!['requirement', 'dependency', 'check'].includes(item?.kind)) errors.push(`${at}.kind`);
    if (item?.outcome !== null && !nonEmpty(item?.outcome)) errors.push(`${at}.outcome`);
    if (item?.note !== null && !nonEmpty(item?.note)) errors.push(`${at}.note`);
    if (typeof item?.deferred !== 'boolean') errors.push(`${at}.deferred`);
  });
  if (errors.length > 0) throw new PipelineApiError(`Invalid run quality from the pipelines API: ${errors.join(', ')}`);
  return quality;
}

/** Records the owner's decision to defer one check of a run; answers the stored record. */
export async function deferRunCheck(runId, { checkId, reason }) {
  const stored = await request(`/runs/${encodeURIComponent(runId)}/quality/dispositions`, {
    method: 'POST',
    body: { checkId, reason },
  });
  const errors = ['id', 'runId', 'kind', 'checkId', 'action', 'reason', 'createdAt'].filter(field => !nonEmpty(stored?.[field]));
  if (!Number.isInteger(stored?.seq)) errors.push('seq');
  if (errors.length > 0) throw new PipelineApiError(`Invalid deferral from the pipelines API: ${errors.join(', ')}`);
  return stored;
}

export function listRunQualityRecords(runId, { page = 0, size = 20, sort = 'seq,asc', kind, checkId, status, includeLinked = true, signal } = {}) {
  const params = new URLSearchParams({
    page: String(page),
    size: String(size),
    sort,
    includeLinked: includeLinked ? 'true' : 'false',
  });
  if (kind) params.set('kind', kind);
  if (checkId) params.set('checkId', checkId);
  if (status) params.set('status', status);
  return request(`/runs/${encodeURIComponent(runId)}/quality/records?${params}`, { signal });
}

export async function findingHistory(id, filters, signal) {
  const path = '/improvements/quality';
  const source = { query: { sourceRun: id }, signal };
  const summary = new URLSearchParams({ ...filters, windowDays: '30', size: '1' });
  const gaps = new Set();
  function onPage(body) {
    if (!Object.hasOwn(body, 'gaps')) return;
    if (!Array.isArray(body.gaps) || !body.gaps.every(id => isUuid(id) && body.data.some(row => row.id === id))) {
      throw new PipelineApiError('Invalid evidence gap');
    }
    for (const id of body.gaps) gaps.add(id);
  }
  const [matches, outgoing, incoming, report] = await Promise.all([
    listAll(path, source),
    listAll(path + '/links', { ...source, onPage }),
    listAll(path + '/links', { onPage, query: { originRun: id }, signal }),
    request(path + '?' + summary, {signal}),
  ]);
  return { matches, outgoing, incoming, gaps, metrics: report.metrics };
}

export function benchmarkPage(evaluation, page, filter, signal) {
  const params = new URLSearchParams({ evaluation, page, size: 20, sort: 'id,asc' });
  if (filter) params.set('class', filter);
  return request('/improvements/quality/benchmarks?' + params, { signal })
    .then(body => validateBenchmarkPage(body, page, filter));
}

export async function previewBuiltinUpdate(workflow) {
  const preview = await request(itemPath('workflows', workflow.id) + '/builtin-update');
  if (!Number.isSafeInteger(preview?.revision) || preview.revision < 1 || preview.revision !== workflow.revision
    || !Number.isSafeInteger(preview.version) || preview.version !== workflow.source.latestVersion
    || preview.version <= workflow.source.version
    || typeof preview.digest !== 'string' || !/^[0-9a-f]{64}$/.test(preview.digest)
    || !(preview.conflict === null || (typeof preview.conflict === 'string' && preview.conflict.trim()))
    || !Array.isArray(preview.changes)
    || !preview.changes.every(change => typeof change?.field === 'string' && change.field.trim()
      && typeof change.before === 'string' && typeof change.after === 'string')) {
    throw new PipelineApiError('Invalid or outdated built-in update. Refresh the workflow list.');
  }
  return preview;
}

export async function applyBuiltinUpdate(id, preview) {
  const receipt = await request(itemPath('workflows', id) + '/builtin-update', {
    method: 'POST', body: { digest: preview.digest },
  });
  if (receipt?.revision !== preview.revision + 1 || receipt.version !== preview.version) {
    throw new PipelineApiError('Invalid update confirmation. Refresh the workflow list.');
  }
}
