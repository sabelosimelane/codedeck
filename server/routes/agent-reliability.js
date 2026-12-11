import express from 'express';
import { randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { RELIABILITY_MAX_DAYS, RELIABILITY_MIN_DAYS } from '../pipelines/agent-reliability.js';
import { DEFAULT_SIZE, MAX_SIZE } from './collection-query.js';

// Mounted in front of the pipelines router, whose catch-all answers 404 for any path it does not own.
const BASE = '/api/pipelines/agent-reliability';
const SORT_FIELDS = ['agentName', 'lostPromptRate'];
const DEFAULT_DAYS = 14;
const FIELDS = ['page', 'size', 'sort', 'agentId', 'days'];

class ReliabilityError extends Error {
  constructor(message, status, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

function wholeNumber(raw, min, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** Every field is checked and every failure reported at once. */
function parseQuery(query) {
  const errors = [];
  for (const key of Object.keys(query)) {
    if (!FIELDS.includes(key)) errors.push({ field: key, message: 'Unknown query field' });
  }
  const page = query.page === undefined ? 0 : wholeNumber(query.page, 0, 100000);
  if (page === null) errors.push({ field: 'page', message: 'Use an integer from 0 to 100000' });
  const size = query.size === undefined ? DEFAULT_SIZE : wholeNumber(query.size, 1, MAX_SIZE);
  if (size === null) errors.push({ field: 'size', message: `Use an integer from 1 to ${MAX_SIZE}` });
  const days = query.days === undefined ? DEFAULT_DAYS : wholeNumber(query.days, RELIABILITY_MIN_DAYS, RELIABILITY_MAX_DAYS);
  if (days === null) errors.push({ field: 'days', message: `Use an integer from ${RELIABILITY_MIN_DAYS} to ${RELIABILITY_MAX_DAYS}` });
  if (query.agentId !== undefined && (typeof query.agentId !== 'string' || !isUuid(query.agentId))) {
    errors.push({ field: 'agentId', message: 'Use the UUID of a saved agent' });
  }
  const [field, direction, extra] = typeof query.sort === 'string' ? query.sort.split(',') : [];
  const sortOk = query.sort === undefined
    || (SORT_FIELDS.includes(field) && ['asc', 'desc'].includes(direction) && extra === undefined);
  if (!sortOk) errors.push({ field: 'sort', message: `Sort by ${SORT_FIELDS.join(' or ')} with asc or desc` });
  if (errors.length > 0) throw new ReliabilityError('One or more fields failed validation.', 400, errors);
  return {
    page, size, days, agentId: query.agentId,
    field: query.sort === undefined ? 'agentName' : field,
    direction: query.sort === undefined ? 'asc' : direction,
  };
}

// A rate is compared as a number; an agent with no passes has none and sorts lowest.
function compare(field) {
  if (field === 'lostPromptRate') return (a, b) => (a.lostPromptRate ?? -1) - (b.lostPromptRate ?? -1);
  return (a, b) => a.agentName.localeCompare(b.agentName);
}

function paginate(rows, { page, size, field, direction }) {
  const byField = compare(field);
  const sorted = [...rows].sort((a, b) =>
    (direction === 'desc' ? -byField(a, b) : byField(a, b)) || a.agentId.localeCompare(b.agentId));
  return {
    data: sorted.slice(page * size, (page + 1) * size),
    page: {
      currentPage: page,
      size,
      totalElements: rows.length,
      totalPages: Math.ceil(rows.length / size),
      hasNextPage: (page + 1) * size < rows.length,
    },
  };
}

export function createAgentReliabilityRouter({ service }) {
  if (!service || typeof service.list !== 'function') throw new Error('agent reliability router: a service with list() is required');
  const router = express.Router();

  router.use(BASE, (req, res, next) => {
    req.reliabilityTraceId = randomUUID();
    res.set('X-Trace-Id', req.reliabilityTraceId);
    next();
  });

  router.get(BASE, (req, res, next) => {
    try {
      const query = parseQuery(req.query);
      res.json(paginate(service.list({ days: query.days, agentId: query.agentId }), query));
    } catch (error) {
      next(error);
    }
  });

  router.all(BASE, (_req, res, next) => {
    res.set('Allow', 'GET');
    next(new ReliabilityError('Use GET to read agent reliability', 405));
  });
  router.use(BASE, (_req, _res, next) => next(new ReliabilityError('Agent reliability endpoint not found', 404)));

  router.use((error, req, res, next) => {
    if (!req.originalUrl.startsWith(BASE)) return next(error);
    const status = error instanceof ReliabilityError ? error.status : 500;
    const message = status === 500 ? 'Agent reliability could not be read' : error.message;
    const title = status === 400 ? 'Validation Error' : 'Agent Reliability Error';
    const traceId = req.reliabilityTraceId ?? randomUUID();
    if (status === 500) console.error(`[agent-reliability] request failed status=500 traceId=${traceId}`, error);
    else console.warn(`[agent-reliability] request failed status=${status} traceId=${traceId} fields=${error.errors?.map(e => e.field).join(',') ?? ''}`);
    res.status(status).type('application/problem+json').json({
      type: 'about:blank',
      title,
      status,
      detail: message,
      error: title,
      message,
      path: BASE,
      timestamp: new Date().toISOString(),
      traceId,
      ...(error.errors ? { errors: error.errors } : {}),
    });
  });

  return router;
}
