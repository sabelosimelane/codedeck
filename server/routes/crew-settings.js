import express from 'express';
import { randomUUID } from 'node:crypto';
import { CrewSettingsError } from '../crew-settings.js';
import { paginate, parseCollectionQuery } from './collection-query.js';

const BASE = '/api/crew-settings';

/** `limits.active: must be …` as the field it names and what is wrong with it. */
function fieldErrors(problems) {
  return problems.map((problem) => {
    const at = problem.indexOf(': ');
    return at === -1 ? { field: 'settings', message: problem } : { field: problem.slice(0, at), message: problem.slice(at + 2) };
  });
}

const fieldError = (field, message) => new CrewSettingsError('One or more fields failed validation.', 400, [`${field}: ${message}`]);

/**
 * `GET` and `PUT /api/crew-settings`: whether crews are switched on and their profiles. The crew
 * program validates every field and holds the revision; this passes on what it says.
 * `GET /api/crew-settings/models`: the models each CLI offers, one entry for each CLI.
 */
export function createCrewSettingsRouter({ service } = {}) {
  if (!['read', 'save', 'models'].every(name => typeof service?.[name] === 'function')) {
    throw new Error('crew settings router: a service with read(), save() and models() is required');
  }
  const router = express.Router();
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

  router.use(BASE, (req, res, next) => {
    req.crewSettingsTraceId = randomUUID();
    res.set('X-Trace-Id', req.crewSettingsTraceId);
    next();
  });
  router.use(BASE, express.json({ limit: '256kb' }));

  router.get(BASE, route(async (req, res, next) => {
    if (req.method !== 'GET') return next();
    res.json(await service.read());
  }));
  router.put(BASE, route(async (req, res) => {
    res.json(await service.save(req.body ?? null));
  }));
  router.all(BASE, (_req, res, next) => {
    res.set('Allow', 'GET, PUT');
    next(new CrewSettingsError('Use GET to read the crew settings and PUT to save them', 405));
  });
  router.get(`${BASE}/models`, route(async (req, res, next) => {
    if (req.method !== 'GET') return next();
    const query = parseCollectionQuery(req.query, { sortFields: ['id'], defaultSort: 'id,asc' }, fieldError);
    res.json(paginate(await service.models(), query));
  }));
  router.all(`${BASE}/models`, (_req, res, next) => {
    res.set('Allow', 'GET');
    next(new CrewSettingsError('Use GET to read the models', 405));
  });
  router.use(BASE, (_req, _res, next) => next(new CrewSettingsError('Crew settings endpoint not found', 404)));

  router.use((error, req, res, next) => {
    const traceId = req.crewSettingsTraceId;
    if (traceId === undefined) return next(error);
    const unreadableBody = error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large';
    const status = error instanceof CrewSettingsError || unreadableBody ? error.status : 500;
    const message = status === 500 ? 'The crew settings could not be read or saved' : unreadableBody ? 'The request body is not valid JSON of at most 256 KB' : error.message;
    const title = status === 400 ? 'Validation Error' : 'Crew Settings Error';
    if (status === 500) console.error(`[crew-settings] request failed status=500 traceId=${traceId} reason=${error?.message}`);
    else console.warn(`[crew-settings] request failed status=${status} traceId=${traceId}`);
    res.status(status).type('application/problem+json').json({
      type: 'about:blank', title, status, detail: message, error: title, message,
      path: req.path, timestamp: new Date().toISOString(), traceId,
      ...(error.problems?.length ? { errors: fieldErrors(error.problems) } : {}),
    });
  });

  return router;
}
