import express from 'express';
import { randomUUID } from 'node:crypto';
import { rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvalCaseError, normalizeManifest, validateCreateBody } from '../../shared/eval-cases.mjs';
import { EVAL_BATCH_STATES } from '../evals/run-store.js';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { normalizeProject, getProjectLocation } from '../project-config.js';
import { readStoredRepositories } from '../project-repositories.js';
import { buildCaseFiles, listCaseFiles, readCaseFile } from '../evals/case-files.js';
import { caseDraftErrors, readCaseDraft } from '../evals/case-draft.js';
import { validateCase } from '../evals/validation.js';
import { parseCollectionQuery, paginate } from './collection-query.js';

const BASE = '/api/evals';
const QUALIFICATION_FILTERS = [
  { name: 'role', parse: (raw) => { if (typeof raw !== 'string' || !raw || raw.length > 32) throw fieldError('role', 'Use a role name'); return raw; } },
  { name: 'agentId', parse: (raw) => { if (!isUuid(raw)) throw fieldError('agentId', 'Use a saved agent UUID'); return raw; } },
];
const BATCH_FILTERS = [...QUALIFICATION_FILTERS, {
  name: 'state', parse: (raw) => { if (!EVAL_BATCH_STATES.includes(raw)) throw fieldError('state', 'Use a batch state'); return raw; },
}];
const SORT_FIELDS = ['updatedAt', 'name'];
const RUN_SORT_FIELDS = ['createdAt', 'ordinal'];
const RUN_STATES = ['queued', 'running', 'scoring', 'passed', 'failed', 'error', 'cancelled'];
const RUN_FILTERS = [
  { name: 'batchId', parse: (raw) => { if (!isUuid(raw)) throw fieldError('batchId', 'Use a batch UUID'); return raw; } },
  { name: 'caseId', parse: (raw) => { if (!isUuid(raw)) throw fieldError('caseId', 'Use a case UUID'); return raw; } },
  { name: 'state', parse: (raw) => { if (!RUN_STATES.includes(raw)) throw fieldError('state', `Use one of ${RUN_STATES.join(', ')}`); return raw; } },
];
const FILTERS = [
  { name: 'role', parse: (raw) => { if (typeof raw !== 'string' || !raw) throw fieldError('role', 'Use a role name'); return raw; } },
  { name: 'project', parse: (raw) => { if (typeof raw !== 'string' || !raw) throw fieldError('project', 'Use a project name'); return raw; } },
  { name: 'state', parse: (raw) => { if (!['draft', 'ready', 'retired'].includes(raw)) throw fieldError('state', 'Use one of draft, ready, retired'); return raw; } },
  { name: 'kind', parse: (raw) => { if (!['developer', 'reviewer', 'tester'].includes(raw)) throw fieldError('kind', 'Use one of developer, reviewer, tester'); return raw; } },
];

/** An eval request refused with an HTTP status. */
export class EvalHttpError extends Error {
  constructor(status, message, options = {}) {
    super(message, options);
    this.status = status;
    if (options.errors) this.errors = options.errors;
  }
}

const fieldError = (field, message) => new EvalHttpError(400, 'One or more fields failed validation.', { errors: [{ field, message }] });

function requireBody(body, allowed) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw fieldError('body', `Use an object with ${allowed.join(' and ')}`);
  const unknown = Object.keys(body).filter((field) => !allowed.includes(field));
  if (unknown.length) throw new EvalHttpError(400, 'One or more fields failed validation.', { errors: unknown.map((field) => ({ field, message: 'Unknown field' })) });
  return body;
}

export const EVAL_CASES_ROOT = path.join(os.homedir(), '.codedeck', 'evals', 'cases');
export const EVAL_WORK_ROOT = path.join(os.homedir(), '.codedeck', 'evals', 'work');

/**
 * The checkout a case is cut from: the project's own repository by its folder
 * name, or one of the project's other repositories. Unknown projects and
 * repositories refuse with 404; remote projects with 409.
 */
export function resolveEvalCheckout(loadProjects, { project, repository }) {
  const raw = loadProjects().find((candidate) => candidate.name === project);
  if (!raw) throw new EvalHttpError(404, 'Project not found');
  const normalized = normalizeProject(raw);
  const location = getProjectLocation(normalized, 'local');
  if (!location) throw new EvalHttpError(409, 'Eval cases are only available for local projects.');
  if (repository === path.basename(location.path)) return location.path;
  const others = readStoredRepositories({ name: normalized.name, repositories: location.repositories });
  const match = others.find((entry) => entry.name === repository);
  if (!match) throw new EvalHttpError(404, 'Repository not found');
  return match.path;
}

/**
 * Whether the body's patch texts or notes differ from the files on disk. The manifest
 * keeps only a patch's presence and a note's size, so a changed patch with the same
 * presence, or a note of the same length, is invisible to a manifest comparison (Spec §8.1).
 */
function caseFilesDiffer(casesRoot, caseId, value) {
  const differs = (name, text) => {
    try {
      return !readCaseFile(casesRoot, caseId, name).equals(Buffer.from(text, 'utf8'));
    } catch {
      return true;
    }
  };
  if (value.seed?.patch !== undefined && differs('seed.patch', value.seed.patch)) return true;
  if (value.solution?.patch !== undefined && differs('solution.patch', value.solution.patch)) return true;
  for (const [id, text] of Object.entries(value.checkPatches)) {
    if (differs(`checks/${id}.patch`, text)) return true;
  }
  for (const note of value.notes) {
    if (differs(`notes/${note.name}`, note.content)) return true;
  }
  return false;
}

/** An eval run as §7.5 spells it; the stored row never leaks by accident. */
function runView(row) {
  return {
    id: row.id,
    batchId: row.batchId,
    caseId: row.caseId,
    caseRevision: row.caseRevision,
    ordinal: row.ordinal,
    retryOf: row.retryOf,
    state: row.state,
    reason: row.reason,
    pipelineRunId: row.pipelineRunId,
    activeMs: row.activeMs,
    results: row.results,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

/** The response shape is spelled out so a stored column never leaks by accident. */
function caseView(row, files) {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    kind: row.kind,
    project: row.project,
    repository: row.repository,
    state: row.state,
    revision: row.revision,
    manifest: row.manifest,
    files,
    validation: row.validation,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createEvalsRouter({
  caseStore,
  pipelineRunStore = null,
  noteStore = null,
  readRunClock = null,
  runStore = null,
  batches = null,
  findProject = null,
  resolveCheckout = null,
  loadProjects = null,
  findRole = null,
  casesRoot = EVAL_CASES_ROOT,
  workRoot = EVAL_WORK_ROOT,
  countRuns = null,
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof caseStore?.get !== 'function' || typeof caseStore?.create !== 'function') throw new TypeError('evals router requires caseStore');
  if (runStore !== null && typeof runStore?.listRuns !== 'function') throw new TypeError('evals router requires a run store with listRuns');
  const countRunsFn = countRuns ?? (async (caseId) => runStore?.countByCase(caseId) ?? 0);
  const resolve = resolveCheckout ?? ((input) => resolveEvalCheckout(loadProjects, input));
  if (typeof resolve !== 'function') throw new TypeError('evals router requires resolveCheckout or loadProjects');

  const view = (row) => caseView(row, listCaseFiles(casesRoot, row.id));

  const checkoutFor = (project, repository) => {
    if (findProject && !findProject(project)) throw new EvalHttpError(404, 'Project not found');
    const checkout = resolve({ project, repository });
    try {
      if (!statSync(checkout).isDirectory()) throw new EvalHttpError(404, 'Repository not found');
    } catch (error) {
      if (error instanceof EvalHttpError) throw error;
      throw new EvalHttpError(404, 'Repository not found');
    }
    return checkout;
  };

  const router = express.Router();
  const route = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  router.use(BASE, (req, res, next) => {
    req.evalsTraceId = randomUUID();
    res.set('X-Trace-Id', req.evalsTraceId);
    next();
  });
  router.use(BASE, express.json({ limit: '8mb' }));

  if (pipelineRunStore) {
    router.post(`${BASE}/case-drafts`, route(async (req, res) => {
      const errors = caseDraftErrors(req.body);
      if (errors.length) throw new EvalHttpError(400, 'One or more fields failed validation.', { errors });
      const run = pipelineRunStore.get(req.body.runId);
      if (!run) throw new EvalHttpError(404, 'Pipeline run not found.');
      res.json(await readCaseDraft(run, req.body, { loadProjects, readRunClock, noteStore }));
    }));
  }

  router.get(`${BASE}/cases`, route((req, res) => {
    const query = parseCollectionQuery(req.query, { sortFields: SORT_FIELDS, defaultSort: 'updatedAt,desc', filters: FILTERS }, fieldError);
    const { role, project, state, kind } = query.filters;
    const rows = caseStore.list().filter((row) => (role === undefined || row.role === role)
      && (project === undefined || row.project === project)
      && (state === undefined || row.state === state)
      && (kind === undefined || row.kind === kind));
    const page = paginate(rows, query);
    res.json({ data: page.data.map(view), page: page.page });
  }));

  router.post(`${BASE}/cases`, route(async (req, res) => {
    let value;
    try {
      value = validateCreateBody(requireBody(req.body, [
        'name', 'role', 'kind', 'project', 'repository', 'sourceCommit', 'seed', 'seedCommitted',
        'solution', 'hidden', 'prompt', 'readOnly', 'progressFile', 'notes', 'setup', 'checks',
        'checkPatches', 'ticks', 'signal', 'referenceSec', 'timeLimitSec',
      ]));
    } catch (error) {
      if (error instanceof EvalCaseError) throw new EvalHttpError(400, error.message, { errors: error.errors });
      throw error;
    }
    if (findRole) {
      const role = findRole(value.role);
      if (!role || role.name !== value.role) throw fieldError('role', 'Use the name of an existing role');
    }
    const checkoutPath = checkoutFor(value.project, value.repository);
    const id = randomUUID();
    await buildCaseFiles({ checkoutPath, value, casesRoot, caseId: id });
    try {
      const created = caseStore.create({
        id, name: value.name, role: value.role, kind: value.kind,
        project: value.project, repository: value.repository, manifest: normalizeManifest(value),
      });
      res.status(201).json(view(created));
    } catch (error) {
      rmSync(path.join(casesRoot, id), { recursive: true, force: true });
      throw error;
    }
  }));

  router.get(`${BASE}/cases/:id`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new EvalHttpError(404, 'Eval case not found');
    const found = caseStore.get(req.params.id);
    if (!found) throw new EvalHttpError(404, 'Eval case not found');
    res.json(view(found));
  }));

  router.put(`${BASE}/cases/:id`, route(async (req, res) => {
    if (!isUuid(req.params.id)) throw new EvalHttpError(404, 'Eval case not found');
    const body = requireBody(req.body, [
      'name', 'role', 'kind', 'project', 'repository', 'sourceCommit', 'seed', 'seedCommitted',
      'solution', 'hidden', 'prompt', 'readOnly', 'progressFile', 'notes', 'setup', 'checks',
      'checkPatches', 'ticks', 'signal', 'referenceSec', 'timeLimitSec', 'revision',
    ]);
    if (!Number.isInteger(body.revision)) throw fieldError('revision', 'Use the revision the case was read at');
    let value;
    try {
      const { revision: _revision, ...rest } = body;
      value = validateCreateBody(rest);
    } catch (error) {
      if (error instanceof EvalCaseError) throw new EvalHttpError(400, error.message, { errors: error.errors });
      throw error;
    }
    const current = caseStore.get(req.params.id);
    if (!current) throw new EvalHttpError(404, 'Eval case not found');
    // A stale request must not touch the case or its files: refuse before anything is built.
    if (current.revision !== body.revision) {
      throw new EvalHttpError(409, `eval_cases row ${current.id}: revision conflict`);
    }
    const identityErrors = [];
    if (current.project !== value.project) identityErrors.push({ field: 'project', message: 'A case stays with the project it was cut from' });
    if (current.repository !== value.repository) identityErrors.push({ field: 'repository', message: 'A case stays with the repository it was cut from' });
    if (current.role !== value.role) identityErrors.push({ field: 'role', message: 'A case keeps the role it was created for' });
    if (current.kind !== value.kind) identityErrors.push({ field: 'kind', message: 'A case keeps the kind it was created with' });
    if (identityErrors.length > 0) {
      throw new EvalHttpError(400, 'One or more fields failed validation.', { errors: identityErrors });
    }
    const nameTaken = caseStore.list().some((row) => row.id !== current.id
      && row.role.toLowerCase() === current.role.toLowerCase()
      && row.name.toLowerCase() === value.name.toLowerCase());
    if (nameTaken) {
      throw new EvalHttpError(409, `eval_cases: a case named ${value.name} already exists for role ${current.role}`);
    }
    const manifest = normalizeManifest(value);
    const manifestChanged = JSON.stringify(manifest) !== JSON.stringify(current.manifest);
    const filesChanged = manifestChanged ? false : caseFilesDiffer(casesRoot, current.id, value);
    // The checkout is resolved only when something is rebuilt, so renaming a case whose
    // project has since been removed still works (Spec §4.1).
    if (manifestChanged || filesChanged) {
      const checkoutPath = checkoutFor(value.project, value.repository);
      await buildCaseFiles({ checkoutPath, value, casesRoot, caseId: current.id });
    }
    res.json(view(caseStore.update(current.id, { name: value.name, manifest, revision: body.revision, filesChanged })));
  }));

  router.put(`${BASE}/cases/:id/state`, route((req, res) => {
    if (!isUuid(req.params.id)) throw new EvalHttpError(404, 'Eval case not found');
    const body = requireBody(req.body, ['state', 'revision']);
    if (body.state !== 'retired' && body.state !== 'draft') throw fieldError('state', 'Use retired or draft');
    if (!Number.isInteger(body.revision)) throw fieldError('revision', 'Use the revision the case was read at');
    const found = caseStore.get(req.params.id);
    if (!found) throw new EvalHttpError(404, 'Eval case not found');
    res.json(view(caseStore.setState(found.id, { state: body.state, revision: body.revision })));
  }));

  router.delete(`${BASE}/cases/:id`, route(async (req, res) => {
    if (!isUuid(req.params.id)) throw new EvalHttpError(404, 'Eval case not found');
    const found = caseStore.get(req.params.id);
    if (!found) throw new EvalHttpError(404, 'Eval case not found');
    if (await countRunsFn(found.id) > 0) throw new EvalHttpError(409, 'Eval case has eval runs and cannot be deleted.');
    rmSync(path.join(casesRoot, found.id), { recursive: true, force: true });
    caseStore.remove(found.id);
    res.status(204).end();
  }));

  router.post(`${BASE}/cases/:id/validations`, route(async (req, res) => {
    if (!isUuid(req.params.id)) throw new EvalHttpError(404, 'Eval case not found');
    const found = caseStore.get(req.params.id);
    if (!found) throw new EvalHttpError(404, 'Eval case not found');
    if (found.state === 'retired') throw new EvalHttpError(409, 'A retired case cannot be validated.');
    const record = await validateCase({
      casesRoot, caseId: found.id, kind: found.kind, manifest: found.manifest,
      revision: found.revision, workRoot: path.join(workRoot, `${found.id}-${randomUUID()}`), now,
    });
    const stored = caseStore.setValidation(found.id, { validation: record, revision: found.revision });
    res.json(stored.validation);
  }));

  router.get(`${BASE}/runs`, route((req, res) => {
    if (!runStore) throw new EvalHttpError(404, 'Eval run not found');
    const query = parseCollectionQuery(req.query, { sortFields: RUN_SORT_FIELDS, defaultSort: 'createdAt,desc', filters: RUN_FILTERS }, fieldError);
    const { batchId, caseId, state } = query.filters;
    const rows = runStore.listRuns().filter((row) => (batchId === undefined || row.batchId === batchId)
      && (caseId === undefined || row.caseId === caseId)
      && (state === undefined || row.state === state));
    // `eval_runs` stores no `created_at` column (§4.6): a run's creation time is when it
    // started, and a still-queued run has none yet and sorts last under the default
    // newest-first order. The field stays `createdAt` because §6 names that sort.
    const sortable = query.field === 'createdAt'
      ? rows.map((row) => ({ ...row, createdAt: row.startedAt }))
      : rows;
    const page = paginate(sortable, query);
    res.json({ data: page.data.map(runView), page: page.page });
  }));

  router.get(`${BASE}/runs/:id`, route((req, res) => {
    if (!runStore || !isUuid(req.params.id)) throw new EvalHttpError(404, 'Eval run not found');
    const found = runStore.getRun(req.params.id);
    if (!found) throw new EvalHttpError(404, 'Eval run not found');
    res.json(runView(found));
  }));

  if (batches) {
    const batchId = (req) => {
      if (!isUuid(req.params.id)) throw new EvalHttpError(404, 'Eval batch not found.');
      return req.params.id;
    };
    router.get(`${BASE}/batches`, route((req, res) => {
      const query = parseCollectionQuery(req.query, { sortFields: ['createdAt'], defaultSort: 'createdAt,desc', filters: BATCH_FILTERS }, fieldError);
      const rows = batches.list().filter((row) => Object.entries(query.filters).every(([field, value]) => row[field] === value));
      const page = paginate(rows, query);
      res.json({ data: page.data.map(batches.view), page: page.page });
    }));
    router.post(`${BASE}/batches`, route((req, res) => {
      res.status(201).json({ data: batches.start(req.body) });
    }));
    router.get(`${BASE}/batches/:id`, route((req, res) => {
      const found = batches.get(batchId(req));
      if (!found) throw new EvalHttpError(404, 'Eval batch not found.');
      res.json(batches.view(found));
    }));
    router.post(`${BASE}/batches/:id/cancellation`, route(async (req, res) => {
      if (req.body !== undefined) requireBody(req.body, []);
      res.json(await batches.cancel(batchId(req)));
    }));
    router.get(`${BASE}/qualifications`, route((req, res) => {
      const query = parseCollectionQuery(req.query, { sortFields: ['role'], defaultSort: 'role,asc', filters: QUALIFICATION_FILTERS }, fieldError);
      const rows = batches.qualifications(query.filters).map((row) => ({
        ...row, id: [row.agentId, row.effort ?? ''].join(':'),
      }));
      const page = paginate(rows, query, 'agentName');
      res.json({ data: page.data.map(({ id: _id, ...row }) => row), page: page.page });
    }));
  }

  router.use(BASE, (_req, _res, next) => next(new EvalHttpError(404, 'Evals endpoint not found')));

  router.use((error, req, res, next) => {
    if (!req.originalUrl.startsWith(BASE)) return next(error);
    const status = error instanceof EvalHttpError ? error.status
      : typeof error?.status === 'number' && [400, 404, 409, 422].includes(error.status) ? error.status
      : error?.type === 'entity.parse.failed' ? 400
      : error?.type === 'entity.too.large' ? 413 : 500;
    const message = error?.type === 'entity.parse.failed' ? 'Malformed JSON body'
      : error?.type === 'entity.too.large' ? 'Request body too large'
      : status < 500 ? error.message : 'Eval request failed';
    const title = status === 400 ? 'Validation Error' : 'Eval Error';
    const traceId = req.evalsTraceId ?? randomUUID();
    if (status >= 500) console.error(`[evals] request failed status=${status} traceId=${traceId}`, error.cause ?? error);
    else console.warn(`[evals] request failed status=${status} traceId=${traceId} path=${req.route?.path ?? BASE} fields=${error.errors?.map(({ field }) => field).join(',') ?? ''}`);
    const errors = Array.isArray(error?.errors) && error.errors.length > 0 ? error.errors : [{ field: 'body', message }];
    res.status(status).type('application/problem+json').json({
      type: 'about:blank', title, status, detail: message, error: title, message,
      timestamp: new Date().toISOString(), path: req.originalUrl.split('?')[0], traceId,
      ...(status === 400 || Array.isArray(error.errors) ? { errors } : {}),
    });
  });

  return router;
}
