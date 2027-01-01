import express from 'express';
import { randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { DEFAULT_SIZE, MAX_SIZE } from './collection-query.js';

// Who held the Develop step of a run, and what its checks found (rotating developers spec §10, §11).
// Mounted in front of the pipelines router, whose catch-all answers 404 for any path it does not own.
const BASE = '/api/pipelines/runs/:id';
const MAX_PAGE = 100000;

const oneOf = (...values) => ({ accepts: value => values.includes(value), message: `Use one of ${values.join(', ')}` });
const LISTS = {
  turns: {
    sortField: 'turn',
    valueOf: row => row.turn,
    filters: { kind: oneOf('build', 'repair', 'repair_and_build'), agentId: { accepts: isUuid, message: 'Use the UUID of an agent' } },
    read: (runStore, runId) => runStore.turns.list(runId),
    present: ({ id, turn, stepIndex, kind, reason, phase, agentId, agentName, agentRevision, agentEffort, builtPhases, startedAt, endedAt, endReason }) => ({
      id, turn, stepIndex, kind, reason, phase, agent: { id: agentId, name: agentName, revision: agentRevision, effort: agentEffort },
      builtPhases, startedAt, endedAt, endReason,
    }),
  },
  checks: {
    sortField: 'createdAt',
    valueOf: row => Date.parse(row.createdAt),
    filters: { kind: oneOf('planned', 'recheck', 'final'), result: oneOf('passed', 'repairs') },
    read: (runStore, runId) => runStore.turns.listChecks(runId),
    present: ({ id, stepIndex, attempt, kind, result, covered, reopened, createdAt }) => ({ id, stepIndex, attempt, kind, result, covered, reopened, createdAt }),
  },
};

class RunTurnsError extends Error {
  constructor(message, status, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

/** Every field is checked and every failure reported at once. */
function parseQuery(query, { sortField, filters }) {
  const errors = [];
  for (const key of Object.keys(query)) {
    if (!['page', 'size', 'sort'].includes(key) && !Object.hasOwn(filters, key)) errors.push({ field: key.slice(0, 100), message: 'Unknown query field' });
  }
  const wholeNumber = (field, fallback, min, max) => {
    const raw = query[field];
    if (raw === undefined) return fallback;
    const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!(value >= min && value <= max)) errors.push({ field, message: `Use an integer from ${min} to ${max}` });
    return value;
  };
  const page = wholeNumber('page', 0, 0, MAX_PAGE);
  const size = wholeNumber('size', DEFAULT_SIZE, 1, MAX_SIZE);
  const wanted = [];
  for (const [field, { accepts, message }] of Object.entries(filters)) {
    if (query[field] === undefined) continue;
    if (!accepts(query[field])) errors.push({ field, message });
    wanted.push([field, query[field]]);
  }
  const sort = query.sort ?? `${sortField},asc`;
  if (![`${sortField},asc`, `${sortField},desc`].includes(sort)) errors.push({ field: 'sort', message: `Sort by ${sortField} with asc or desc` });
  if (errors.length > 0) throw new RunTurnsError('One or more fields failed validation.', 400, errors);
  return { page, size, wanted, descending: sort === `${sortField},desc` };
}

function paginate(rows, { page, size, wanted, descending }, { valueOf, present }) {
  const matching = rows.filter(row => wanted.every(([field, value]) => row[field] === value))
    .sort((a, b) => (descending ? valueOf(b) - valueOf(a) : valueOf(a) - valueOf(b)) || a.id - b.id);
  return {
    data: matching.slice(page * size, (page + 1) * size).map(present),
    page: {
      currentPage: page,
      size,
      totalElements: matching.length,
      totalPages: Math.ceil(matching.length / size),
      hasNextPage: (page + 1) * size < matching.length,
    },
  };
}

export function createRunTurnsRouter({ runStore }) {
  if (typeof runStore?.get !== 'function' || typeof runStore.turns?.list !== 'function' || typeof runStore.turns.listChecks !== 'function') {
    throw new Error('run turns router: a run store with its turns is required');
  }
  const router = express.Router();

  for (const [name, list] of Object.entries(LISTS)) {
    router.all(`${BASE}/${name}`, (req, res, next) => {
      req.runTurnsTraceId = randomUUID();
      res.set('X-Trace-Id', req.runTurnsTraceId);
      if (req.method !== 'GET') {
        res.set('Allow', 'GET');
        throw new RunTurnsError(`Use GET to read the ${name} of a run`, 405);
      }
      next();
    });
    router.get(`${BASE}/${name}`, (req, res) => {
      const { id } = req.params;
      if (!isUuid(id) || !runStore.get(id)) throw new RunTurnsError('Run not found', 404);
      const query = parseQuery(req.query, list);
      res.json(paginate(list.read(runStore, id), query, list));
    });
  }

  router.use((error, req, res, next) => {
    // Set only for this router's own paths.
    const traceId = req.runTurnsTraceId;
    if (traceId === undefined) return next(error);
    const status = error instanceof RunTurnsError ? error.status : 500;
    const message = status === 500 ? 'The turns and checks of this run could not be read' : error.message;
    const title = status === 400 ? 'Validation Error' : 'Run Turns Error';
    if (status === 500) console.error(`[run-turns] request failed status=500 traceId=${traceId}`, error);
    else console.warn(`[run-turns] request failed status=${status} traceId=${traceId} fields=${JSON.stringify(error.errors?.map(e => e.field) ?? [])}`);
    res.status(status).type('application/problem+json').json({
      type: 'about:blank',
      title,
      status,
      detail: message,
      error: title,
      message,
      path: req.originalUrl.split('?')[0],
      timestamp: new Date().toISOString(),
      traceId,
      ...(error.errors ? { errors: error.errors } : {}),
    });
  });

  return router;
}
