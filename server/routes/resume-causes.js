import express from 'express';
import { randomUUID } from 'node:crypto';
import { RESUME_CAUSE_ROWS, RESUME_CAUSES_MAX_DAYS, RESUME_CAUSES_MIN_DAYS } from '../pipelines/resume-causes.js';
import { DEFAULT_SIZE, MAX_SIZE } from './collection-query.js';

// Mounted in front of the pipelines router, whose catch-all answers 404 for any path it does not own.
const BASE = '/api/pipelines/resume-causes';
const SORT_FIELDS = ['resumes', 'kind'];
const DEFAULT_SORT = 'resumes,desc';
const DEFAULT_DAYS = 14;
const MAX_PAGE = 100000;
const FIELDS = ['page', 'size', 'sort', 'days', 'kind'];

class ResumeCausesError extends Error {
  constructor(message, status, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

/** Every field is checked and every failure reported at once. */
function parseQuery(query) {
  const errors = [];
  for (const key of Object.keys(query)) {
    if (!FIELDS.includes(key)) errors.push({ field: key, message: 'Unknown query field' });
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
  const days = wholeNumber('days', DEFAULT_DAYS, RESUME_CAUSES_MIN_DAYS, RESUME_CAUSES_MAX_DAYS);
  if (query.kind !== undefined && !RESUME_CAUSE_ROWS.includes(query.kind)) {
    errors.push({ field: 'kind', message: `Use one of ${RESUME_CAUSE_ROWS.join(', ')}` });
  }
  const sort = query.sort ?? DEFAULT_SORT;
  const [field, direction, extra] = typeof sort === 'string' ? sort.split(',') : [];
  if (!SORT_FIELDS.includes(field) || !['asc', 'desc'].includes(direction) || extra !== undefined) {
    errors.push({ field: 'sort', message: `Sort by ${SORT_FIELDS.join(' or ')} with asc or desc` });
  }
  if (errors.length > 0) throw new ResumeCausesError('One or more fields failed validation.', 400, errors);
  return { page, size, days, kind: query.kind, field, direction };
}

function paginate(rows, { page, size, field, direction }) {
  const byKind = (a, b) => a.kind.localeCompare(b.kind);
  const byField = field === 'resumes' ? (a, b) => a.resumes - b.resumes : byKind;
  const sorted = [...rows].sort((a, b) => (direction === 'desc' ? byField(b, a) : byField(a, b)) || byKind(a, b));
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

export function createResumeCausesRouter({ service }) {
  if (!service || typeof service.list !== 'function') throw new Error('resume causes router: a service with list() is required');
  const router = express.Router();

  router.use(BASE, (req, res, next) => {
    req.resumeCausesTraceId = randomUUID();
    res.set('X-Trace-Id', req.resumeCausesTraceId);
    next();
  });

  router.get(BASE, (req, res, next) => {
    // Express dispatches HEAD here too. Let the method guard below handle it.
    if (req.method !== 'GET') return next();
    try {
      const query = parseQuery(req.query);
      res.json(paginate(service.list({ days: query.days, kind: query.kind }), query));
    } catch (error) {
      next(error);
    }
  });

  router.all(BASE, (_req, res, next) => {
    res.set('Allow', 'GET');
    next(new ResumeCausesError('Use GET to read resume causes', 405));
  });
  router.use(BASE, (_req, _res, next) => next(new ResumeCausesError('Resume causes endpoint not found', 404)));

  router.use((error, req, res, next) => {
    // Set only for this router's own paths.
    const traceId = req.resumeCausesTraceId;
    if (traceId === undefined) return next(error);
    const status = error instanceof ResumeCausesError ? error.status : 500;
    const message = status === 500 ? 'Resume causes could not be read' : error.message;
    const title = status === 400 ? 'Validation Error' : 'Resume Causes Error';
    if (status === 500) console.error(`[resume-causes] request failed status=500 traceId=${traceId}`, error);
    else console.warn(`[resume-causes] request failed status=${status} traceId=${traceId} fields=${error.errors?.map(e => e.field).join(',') ?? ''}`);
    res.status(status).type('application/problem+json').json({
      type: 'about:blank',
      title,
      status,
      detail: message,
      error: title,
      message,
      path: req.path,
      timestamp: new Date().toISOString(),
      traceId,
      ...(error.errors ? { errors: error.errors } : {}),
    });
  });

  return router;
}
