/** Role evals: the backend owns every field; every response is checked before display. */

const FALLBACK = 'Something went wrong. Please try again.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const KINDS = ['developer', 'reviewer', 'tester'];
const STATES = ['draft', 'ready', 'retired'];
const RUN_STATES = ['queued', 'running', 'scoring', 'passed', 'failed', 'error', 'cancelled'];
const RUN_REASONS = [
  'check_failed', 'tick_mismatch', 'signal_mismatch', 'time_limit', 'asked_owner', 'agent_failed',
  'setup_failed', 'agent_dialog', 'agent_unavailable', 'case_unreadable', 'scoring_failed',
  'interrupted', 'cancelled',
];
const SIGNALS = ['COMPLETE', 'CONTINUE'];
const EXPECTS = ['pass', 'fail'];
const CHECK_ID = /^[A-Za-z0-9_-]{1,40}$/;
const stamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const text = (value) => typeof value === 'string' && value.trim().length > 0;

export class EvalApiError extends Error {
  constructor(message, { status = 0, errors = [] } = {}) {
    super(message);
    this.name = 'EvalApiError';
    this.status = status;
    this.errors = Array.isArray(errors) ? errors : [];
  }
}

function parseCheck(check, index) {
  const identity = typeof check?.id === 'string' ? check.id : `index ${index}`;
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval check ${identity} field ${field}`); };
  guard(check !== null && typeof check === 'object' && !Array.isArray(check), 'check');
  guard(typeof check.id === 'string' && CHECK_ID.test(check.id), 'id');
  guard(text(check.label) && check.label.length <= 120, 'label');
  guard(typeof check.command === 'string' && check.command.length >= 1 && check.command.length <= 2000, 'command');
  guard(typeof check.patch === 'boolean', 'patch');
  guard(EXPECTS.includes(check.expect), 'expect');
  guard(EXPECTS.includes(check.before), 'before');
  guard(typeof check.required === 'boolean', 'required');
  guard(Number.isInteger(check.timeoutSec) && check.timeoutSec >= 5 && check.timeoutSec <= 3600, 'timeoutSec');
  return {
    id: check.id, label: check.label, command: check.command, patch: check.patch,
    expect: check.expect, before: check.before, required: check.required, timeoutSec: check.timeoutSec,
  };
}

function parseTick(tick, index) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval tick index ${index} field ${field}`); };
  guard(tick !== null && typeof tick === 'object' && !Array.isArray(tick), 'tick');
  guard(typeof tick.task === 'string' && tick.task.length >= 1 && tick.task.length <= 1000, 'task');
  guard(['ticked', 'unticked'].includes(tick.expect), 'expect');
  return { task: tick.task, expect: tick.expect };
}

function parseManifest(manifest, caseId) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval case ${caseId} field manifest.${field}`); };
  guard(manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest), 'manifest');
  guard(typeof manifest.sourceCommit === 'string' && COMMIT.test(manifest.sourceCommit), 'sourceCommit');
  guard(manifest.seed === null || (typeof manifest.seed === 'object'
    && ((manifest.seed.patch === true) || (COMMIT.test(manifest.seed.from ?? '') && COMMIT.test(manifest.seed.to ?? '')))), 'seed');
  guard(typeof manifest.seedCommitted === 'boolean', 'seedCommitted');
  guard(manifest.solution === null || manifest.solution === undefined || (typeof manifest.solution === 'object'
    && ((manifest.solution.patch === true) || (COMMIT.test(manifest.solution.from ?? '') && COMMIT.test(manifest.solution.to ?? '')))), 'solution');
  guard(typeof manifest.prompt === 'string' && manifest.prompt.length >= 1 && manifest.prompt.length <= 20000, 'prompt');
  guard(typeof manifest.readOnly === 'boolean', 'readOnly');
  guard(manifest.progressFile === null || (typeof manifest.progressFile === 'string' && manifest.progressFile.length > 0), 'progressFile');
  guard(Array.isArray(manifest.notes) && manifest.notes.every((note) => typeof note?.name === 'string' && Number.isInteger(note?.bytes)), 'notes');
  guard(typeof manifest.setup === 'boolean', 'setup');
  guard(Array.isArray(manifest.checks) && manifest.checks.length >= 1, 'checks');
  guard(Array.isArray(manifest.ticks), 'ticks');
  guard(manifest.signal === null || ['COMPLETE', 'CONTINUE'].includes(manifest.signal), 'signal');
  guard(typeof manifest.hiddenCommit === 'string' && COMMIT.test(manifest.hiddenCommit), 'hiddenCommit');
  guard(Array.isArray(manifest.hiddenPaths), 'hiddenPaths');
  guard(Number.isInteger(manifest.referenceSec), 'referenceSec');
  guard(Number.isInteger(manifest.timeLimitSec), 'timeLimitSec');
  return {
    ...manifest,
    checks: manifest.checks.map(parseCheck),
    ticks: manifest.ticks.map(parseTick),
    notes: manifest.notes.map((note) => ({ name: note.name, bytes: note.bytes })),
  };
}

function parseFile(file, caseId) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval case ${caseId} field files.${field}`); };
  guard(typeof file?.name === 'string' && file.name.length > 0, 'name');
  guard(Number.isInteger(file?.bytes) && file.bytes >= 0, 'bytes');
  return { name: file.name, bytes: file.bytes };
}

/** An eval case as the backend sends it, with every field checked. */
export function parseEvalCase(evaluation, index = 0) {
  const identity = typeof evaluation?.id === 'string' ? evaluation.id : `index ${index}`;
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval case ${identity} field ${field}`); };
  guard(evaluation !== null && typeof evaluation === 'object' && !Array.isArray(evaluation), 'case');
  guard(typeof evaluation.id === 'string' && UUID.test(evaluation.id), 'id');
  guard(text(evaluation.name) && evaluation.name.length <= 80, 'name');
  guard(text(evaluation.role) && evaluation.role.length <= 32, 'role');
  guard(KINDS.includes(evaluation.kind), 'kind');
  guard(text(evaluation.project), 'project');
  guard(text(evaluation.repository), 'repository');
  guard(STATES.includes(evaluation.state), 'state');
  guard(Number.isSafeInteger(evaluation.revision) && evaluation.revision >= 1, 'revision');
  guard(Array.isArray(evaluation.files), 'files');
  guard(evaluation.validation === null || (evaluation.validation !== null && typeof evaluation.validation === 'object'), 'validation');
  guard(stamp(evaluation.createdAt), 'createdAt');
  guard(stamp(evaluation.updatedAt), 'updatedAt');
  return {
    id: evaluation.id, name: evaluation.name, role: evaluation.role, kind: evaluation.kind,
    project: evaluation.project, repository: evaluation.repository, state: evaluation.state,
    revision: evaluation.revision, manifest: parseManifest(evaluation.manifest, evaluation.id),
    files: evaluation.files.map((file) => parseFile(file, evaluation.id)),
    validation: evaluation.validation === null ? null : parseEvalValidation(evaluation.validation),
    createdAt: evaluation.createdAt, updatedAt: evaluation.updatedAt,
  };
}

function parseOutcome(entry, record) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval validation field ${field}`); };
  guard(typeof entry?.checkId === 'string' && CHECK_ID.test(entry.checkId), 'checkId');
  guard(EXPECTS.includes(entry?.expected) && EXPECTS.includes(entry?.observed), 'observed');
  guard(entry?.exitCode === null || Number.isInteger(entry?.exitCode), 'exitCode');
  guard(Number.isInteger(entry?.ms) && entry.ms >= 0, 'ms');
  guard(typeof entry?.timedOut === 'boolean', 'timedOut');
  void record;
  return { checkId: entry.checkId, expected: entry.expected, observed: entry.observed, exitCode: entry.exitCode, ms: entry.ms, timedOut: entry.timedOut };
}

/** A stored validation (§7.3) as the backend sends it. */
export function parseEvalValidation(validation) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval validation field ${field}`); };
  guard(validation !== null && typeof validation === 'object' && !Array.isArray(validation), 'validation');
  guard(Number.isInteger(validation.revision) && validation.revision >= 1, 'validation.revision');
  guard(stamp(validation.at), 'validation.at');
  guard(typeof validation.passed === 'boolean', 'validation.passed');
  guard(Array.isArray(validation.before), 'validation.before');
  guard(validation.after === null || Array.isArray(validation.after), 'validation.after');
  guard(Array.isArray(validation.problems) && validation.problems.every((entry) => typeof entry === 'string'), 'validation.problems');
  return {
    revision: validation.revision, at: validation.at, passed: validation.passed,
    before: validation.before.map((entry) => parseOutcome(entry, validation)),
    after: validation.after === null ? null : validation.after.map((entry) => parseOutcome(entry, validation)),
    problems: [...validation.problems],
  };
}

async function request(path, { method = 'GET', body, signal } = {}) {
  let response;
  try {
    response = await fetch(`/api/evals${path}`, {
      method, signal,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch (failure) {
    if (failure?.name === 'AbortError') throw failure;
    throw new EvalApiError('Server unreachable');
  }
  if (method === 'DELETE' && response.status === 204) return {};
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new EvalApiError(FALLBACK, { status: response.status });
  }
  if (!response.ok) {
    throw new EvalApiError(
      typeof payload?.message === 'string' && payload.message ? payload.message : FALLBACK,
      { status: response.status, errors: payload?.errors },
    );
  }
  return payload;
}

/** Every eval case, newest first, with the backend's filters in the query. */
export async function listEvalCases({ role, project, state, kind, signal } = {}) {
  const query = new URLSearchParams({ size: '100' });
  if (role) query.set('role', role);
  if (project) query.set('project', project);
  if (state) query.set('state', state);
  if (kind) query.set('kind', kind);
  const evaluations = [];
  for (let page = 0; ; page += 1) {
    query.set('page', String(page));
    const body = await request(`/cases?${query}`, { signal });
    if (!Array.isArray(body?.data) || typeof body?.page?.hasNextPage !== 'boolean') throw new EvalApiError('Invalid eval cases response');
    body.data.forEach((entry, index) => evaluations.push(parseEvalCase(entry, index)));
    if (!body.page.hasNextPage) return evaluations;
  }
}

export async function getEvalCase(id) {
  return parseEvalCase(await request(`/cases/${id}`));
}

export async function createEvalCase(body) {
  return parseEvalCase(await request('/cases', { method: 'POST', body }));
}

export async function updateEvalCase(id, body) {
  return parseEvalCase(await request(`/cases/${id}`, { method: 'PUT', body }));
}

export async function setEvalCaseState(id, { state, revision }) {
  return parseEvalCase(await request(`/cases/${id}/state`, { method: 'PUT', body: { state, revision } }));
}

export async function deleteEvalCase(id) {
  await request(`/cases/${id}`, { method: 'DELETE' });
}

export async function validateEvalCase(id) {
  return parseEvalValidation(await request(`/cases/${id}/validations`, { method: 'POST' }));
}

function parseResultCheck(check, runId, index) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval run ${runId} field results.checks[${index}].${field}`); };
  guard(check !== null && typeof check === 'object' && !Array.isArray(check), 'check');
  guard(typeof check.checkId === 'string' && CHECK_ID.test(check.checkId), 'checkId');
  guard(EXPECTS.includes(check?.expected) && EXPECTS.includes(check?.observed), 'observed');
  guard(check?.exitCode === null || Number.isInteger(check?.exitCode), 'exitCode');
  guard(Number.isInteger(check?.ms) && check.ms >= 0, 'ms');
  guard(typeof check?.timedOut === 'boolean', 'timedOut');
  guard(typeof check?.tail === 'string', 'tail');
  return {
    checkId: check.checkId, expected: check.expected, observed: check.observed,
    exitCode: check.exitCode, ms: check.ms, timedOut: check.timedOut, tail: check.tail,
  };
}

function parseResultTick(tick, runId, index) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval run ${runId} field results.ticks[${index}].${field}`); };
  guard(tick !== null && typeof tick === 'object' && !Array.isArray(tick), 'tick');
  guard(typeof tick.task === 'string' && tick.task.length > 0, 'task');
  guard(['ticked', 'unticked'].includes(tick?.expected), 'expected');
  guard(tick?.actual === null || ['ticked', 'unticked'].includes(tick?.actual), 'actual');
  return { task: tick.task, expected: tick.expected, actual: tick.actual };
}

function parseResults(results, runId) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval run ${runId} field results.${field}`); };
  guard(results !== null && typeof results === 'object' && !Array.isArray(results), 'results');
  guard(results.signal === null || SIGNALS.includes(results.signal), 'signal');
  guard(Array.isArray(results.checks), 'checks');
  guard(Array.isArray(results.ticks), 'ticks');
  return {
    signal: results.signal,
    checks: results.checks.map((check, index) => parseResultCheck(check, runId, index)),
    ticks: results.ticks.map((tick, index) => parseResultTick(tick, runId, index)),
  };
}

/** An eval run (§7.5) as the backend sends it, with every field checked. */
export function parseEvalRun(run, index = 0) {
  const identity = typeof run?.id === 'string' ? run.id : `index ${index}`;
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid eval run ${identity} field ${field}`); };
  guard(run !== null && typeof run === 'object' && !Array.isArray(run), 'run');
  guard(typeof run.id === 'string' && UUID.test(run.id), 'id');
  guard(typeof run.batchId === 'string' && UUID.test(run.batchId), 'batchId');
  guard(typeof run.caseId === 'string' && UUID.test(run.caseId), 'caseId');
  guard(Number.isSafeInteger(run.caseRevision) && run.caseRevision >= 1, 'caseRevision');
  guard(Number.isSafeInteger(run.ordinal) && run.ordinal >= 1 && run.ordinal <= 3, 'ordinal');
  guard(run.retryOf === null || (typeof run.retryOf === 'string' && UUID.test(run.retryOf)), 'retryOf');
  guard(RUN_STATES.includes(run.state), 'state');
  guard(run.reason === null || RUN_REASONS.includes(run.reason), 'reason');
  guard(run.pipelineRunId === null || (typeof run.pipelineRunId === 'string' && UUID.test(run.pipelineRunId)), 'pipelineRunId');
  guard(run.activeMs === null || (Number.isInteger(run.activeMs) && run.activeMs >= 0), 'activeMs');
  guard(run.results === null || (typeof run.results === 'object' && !Array.isArray(run.results)), 'results');
  guard(run.startedAt === null || stamp(run.startedAt), 'startedAt');
  guard(run.finishedAt === null || stamp(run.finishedAt), 'finishedAt');
  return {
    id: run.id, batchId: run.batchId, caseId: run.caseId, caseRevision: run.caseRevision,
    ordinal: run.ordinal, retryOf: run.retryOf, state: run.state, reason: run.reason,
    pipelineRunId: run.pipelineRunId, activeMs: run.activeMs,
    results: run.results === null ? null : parseResults(run.results, run.id),
    startedAt: run.startedAt, finishedAt: run.finishedAt,
  };
}

/** Every eval run, newest first, with the backend's filters in the query. */
export async function listEvalRuns({ batchId, caseId, state, signal } = {}) {
  const query = new URLSearchParams({ size: '100' });
  if (batchId) query.set('batchId', batchId);
  if (caseId) query.set('caseId', caseId);
  if (state) query.set('state', state);
  const runs = [];
  for (let page = 0; ; page += 1) {
    query.set('page', String(page));
    const body = await request(`/runs?${query}`, { signal });
    if (!Array.isArray(body?.data) || typeof body?.page?.hasNextPage !== 'boolean') throw new EvalApiError('Invalid eval runs response');
    body.data.forEach((entry, index) => runs.push(parseEvalRun(entry, index)));
    if (!body.page.hasNextPage) return runs;
  }
}

export async function getEvalRun(id) {
  return parseEvalRun(await request(`/runs/${id}`));
}

const BATCH_STATES = ['queued', 'running', 'done', 'cancelled'];
const CASE_RESULTS = ['pending', 'passed', 'failed', 'incomplete'];
const QUALIFICATIONS = ['qualified', 'failed', 'incomplete', 'not_evaluated', 'evaluating', 'stale', 'too_few_cases'];
const nonnegative = (value) => Number.isFinite(value) && value >= 0;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function recordGuard(kind, identity) {
  return (condition, field) => {
    if (!condition) throw new EvalApiError(`Invalid eval ${kind} ${identity} field ${field}`);
  };
}

function parseBatchCase(entry, batchId, index) {
  const guard = recordGuard('batch', `${batchId} cases[${index}]`);
  guard(object(entry), 'case');
  guard(typeof entry.caseId === 'string' && UUID.test(entry.caseId), 'caseId');
  guard(Number.isSafeInteger(entry.revision) && entry.revision > 0, 'revision');
  guard(text(entry.name), 'name');
  guard(CASE_RESULTS.includes(entry.result), 'result');
  guard(count(entry.passedRuns), 'passedRuns');
  guard(count(entry.failedRuns), 'failedRuns');
  guard(count(entry.errorRuns), 'errorRuns');
  guard(entry.medianActiveMs === null || nonnegative(entry.medianActiveMs), 'medianActiveMs');
  return entry;
}

function parseBatch(batch, index = 0) {
  const guard = recordGuard('batch', typeof batch?.id === 'string' ? batch.id : `index ${index}`);
  guard(object(batch), 'batch');
  guard(typeof batch.id === 'string' && UUID.test(batch.id), 'id');
  guard(text(batch.role), 'role');
  guard(text(batch.agentId), 'agentId');
  guard(text(batch.agentName), 'agentName');
  guard(Number.isSafeInteger(batch.agentRevision) && batch.agentRevision > 0, 'agentRevision');
  guard(BATCH_STATES.includes(batch.state), 'state');
  guard(object(batch.profile), 'profile');
  guard(text(batch.profile.provider), 'profile.provider');
  guard(batch.profile.model === null || text(batch.profile.model), 'profile.model');
  guard(batch.profile.effort === null || text(batch.profile.effort), 'profile.effort');
  guard(batch.runsPerCase === 3, 'runsPerCase');
  guard(count(batch.estimatedSec), 'estimatedSec');
  guard(stamp(batch.createdAt), 'createdAt');
  guard(batch.finishedAt === null || stamp(batch.finishedAt), 'finishedAt');
  guard(Array.isArray(batch.cases), 'cases');
  batch.cases.forEach((entry, caseIndex) => parseBatchCase(entry, batch.id, caseIndex));
  return batch;
}

function parseQualification(row, index) {
  const guard = recordGuard('qualification', `index ${index}`);
  guard(object(row), 'row');
  guard(text(row.role), 'role');
  guard(text(row.agentId), 'agentId');
  guard(text(row.agentName), 'agentName');
  guard(row.effort === null || text(row.effort), 'effort');
  guard(QUALIFICATIONS.includes(row.qualification), 'qualification');
  guard(row.batchId === null || (typeof row.batchId === 'string' && UUID.test(row.batchId)), 'batchId');
  guard(row.at === null || stamp(row.at), 'at');
  guard(count(row.casesPassed), 'casesPassed');
  guard(count(row.casesTotal) && row.casesTotal >= row.casesPassed, 'casesTotal');
  guard(nonnegative(row.totalMedianActiveMs), 'totalMedianActiveMs');
  guard(count(row.readyCases), 'readyCases');
  guard(count(row.estimatedSec), 'estimatedSec');
  guard(typeof row.canEvaluate === 'boolean', 'canEvaluate');
  guard(row.canEvaluate ? row.cannotEvaluateReason === null : text(row.cannotEvaluateReason), 'cannotEvaluateReason');
  return row;
}

async function readCollection(path, filters, signal, parse) {
  const query = new URLSearchParams({ size: '100' });
  for (const [field, value] of Object.entries(filters)) {
    if (value) query.set(field, value);
  }
  const rows = [];
  for (let page = 0; ; page += 1) {
    query.set('page', String(page));
    const body = await request(`${path}?${query}`, { signal });
    if (!Array.isArray(body?.data) || typeof body?.page?.hasNextPage !== 'boolean') {
      throw new EvalApiError(`Invalid eval ${path.slice(1)} response`);
    }
    rows.push(...body.data.map(parse));
    if (!body.page.hasNextPage) return rows;
  }
}

export function listEvalBatches({ role, agentId, state, signal } = {}) {
  return readCollection('/batches', { role, agentId, state }, signal, parseBatch);
}

export function listEvalQualifications({ role, agentId, signal } = {}) {
  return readCollection('/qualifications', { role, agentId }, signal, parseQualification);
}

export async function createEvalCaseDraft({ runId, stepIndex, attempt }) {
  const draft = await request('/case-drafts', { method: 'POST', body: { runId, stepIndex, attempt } });
  const guard = (condition, field) => {
    if (!condition) throw new EvalApiError(`Invalid eval draft for run ${runId} field ${field}`);
  };
  guard(draft !== null && typeof draft === 'object' && !Array.isArray(draft), 'draft');
  guard(['Developer', 'Reviewer', 'Tester'].includes(draft.role), 'role');
  guard(KINDS.includes(draft.kind) && draft.kind === draft.role.toLowerCase(), 'kind');
  for (const field of ['project', 'repository', 'prompt']) guard(text(draft[field]), field);
  guard(typeof draft.sourceCommit === 'string' && COMMIT.test(draft.sourceCommit), 'sourceCommit');
  guard(draft.progressFile === null || text(draft.progressFile), 'progressFile');
  guard(typeof draft.readOnly === 'boolean', 'readOnly');
  guard(draft.setup === true, 'setup');
  guard(Number.isSafeInteger(draft.referenceSec) && draft.referenceSec > 0, 'referenceSec');
  guard(draft.timeLimitSec === Math.max(600, 2 * draft.referenceSec), 'timeLimitSec');
  guard(Array.isArray(draft.notes) && draft.notes.length <= 8, 'notes');
  const notes = draft.notes.map((note, index) => {
    guard(text(note?.name), `notes[${index}].name`);
    guard(typeof note?.content === 'string', `notes[${index}].content`);
    return { name: note.name, content: note.content };
  });
  const { role, kind, project, repository, prompt, readOnly, progressFile, referenceSec,
    timeLimitSec, sourceCommit, setup } = draft;
  return { role, kind, project, repository, prompt, readOnly, progressFile, referenceSec,
    timeLimitSec, sourceCommit, notes, setup };
}

export async function getEvalBatch(id, { signal } = {}) {
  return parseBatch(await request(`/batches/${id}`, { signal }));
}

export async function startEvalBatches({ agentId, effort, roles }) {
  const created = await request('/batches', { method: 'POST', body: { agentId, effort, roles } });
  if (!Array.isArray(created?.data)) throw new EvalApiError('Invalid eval batches response');
  return created.data.map(parseBatch);
}

export async function cancelEvalBatch(id) {
  return parseBatch(await request(`/batches/${id}/cancellation`, { method: 'POST' }));
}
