import { qualityPage, pinnedAssignment } from '../pipelines/crew-quality.js';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { CrewSettingsError } from '../crew-settings.js';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { crewStatuses, isCrewRunId, validateCrewEffortPage } from '../../shared/crew-performance.mjs';
import { DEFAULT_SIZE, MAX_SIZE, paginate, parseCollectionQuery } from './collection-query.js';

const BASE = '/api/crew-settings';
const PERFORMANCE = '/api/crew-performance';
const QUALITY = PERFORMANCE + '/quality';
const EFFORT = PERFORMANCE + '/effort';

/** `limits.active: must be …` as the field it names and what is wrong with it. */
function fieldErrors(problems) {
  return problems.map((problem) => {
    const at = problem.indexOf(': ');
    return at === -1 ? { field: 'settings', message: problem } : { field: problem.slice(0, at), message: problem.slice(at + 2) };
  });
}

const fieldError = (field, message) => new CrewSettingsError('One or more fields failed validation.', 400, [`${field}: ${message}`]);

function performanceQuery(req, effort, quality) {
  const query = req.query;
  const problems = [];
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
    problems.push('body: GET does not accept a body');
  }
  const allowed = ['page', 'size', 'sort', ...(effort ? ['crewRunId', 'workflowRunId'] : ['status'])];
  if (quality) {
    allowed.push('source');
    if (query.source !== undefined && !['work','internal','verifier'].includes(query.source)) {
      problems.push('source: Use work, internal or verifier');
    }
  }
  if (Object.keys(query).some(key => !allowed.includes(key))) {
    problems.push('query: Allowed fields are ' + allowed.join(', '));
  }
  function integer(key, min, max, initial) {
    const raw = query[key];
    if (raw === undefined) return initial;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      problems.push(`${key}: Use an integer from ${min} to ${max}`);
    }
    return Number(raw);
  }
  const page = integer('page', 0, 100000, 0);
  const size = integer('size', 1, MAX_SIZE, DEFAULT_SIZE);
  const field = quality ? 'id' : effort ? 'errorMs' : 'createdAt';
  const { sort = field + ',desc', status = null, crewRunId = null, workflowRunId = null } = query;
  if (![field + ',asc', field + ',desc'].includes(sort)) problems.push(`sort: Use ${field},asc or ${field},desc`);
  if (effort) {
    if (crewRunId !== null && !isCrewRunId(crewRunId)) problems.push('crewRunId: Use a crew run UUID');
    if (workflowRunId !== null && !isUuid(workflowRunId)) problems.push('workflowRunId: Use a workflow run UUID');
    if ((crewRunId === null) === (workflowRunId === null)) problems.push('query: Supply exactly one run ID');
  } else if (status !== null && !crewStatuses.includes(status)) problems.push('status: Use a valid run status');
  if (problems.length) throw new CrewSettingsError('One or more fields failed validation.', 400, problems);
  return { page, size, ...(quality ? {source:query.source ?? null} : {}), direction: sort.split(',')[1], ...(effort ? { crewRunId, workflowRunId } : { status }) };
}

// The journal and run store validate persisted fields on read. Names are available only
// when the pinned definition or team origin has the exact recorded identity and revision.
function effortPage(snapshot, store) {
  const runs = new Map();
  const data = snapshot.data.map(row => {
    const { workflowRunId: id, stepIndex, attempt } = row;
    const result = { ...row, agentId: null, agentRevision: null, agentName: null,
      teamId: null, teamRevision: null, teamName: null,
      originTeamId: null, originTeamRevision: null, originTeamName: null };
    if (id === null) return result;
    if (!runs.has(id)) {
      if (typeof store?.participation !== 'function' || typeof store.get !== 'function') {
        throw new Error('crew performance: pipeline run store is required for a linked run');
      }
      runs.set(id, { history: store.participation(id), run: store.get(id) });
    }
    const { history, run } = runs.get(id);
    result.originTeamId = history.teamId;
    result.originTeamRevision = history.teamRevision;
    result.originTeamName = history.teamName;
    return { ...result, ...pinnedAssignment(row, history, run) };
  });
  return validateCrewEffortPage({ ...snapshot, data });
}

/**
 * `GET` and `PUT /api/crew-settings`: whether crews are switched on and their profiles. The crew
 * program validates every field and holds the revision; this passes on what it says.
 * `GET /api/crew-settings/models`: the models each CLI offers, one entry for each CLI.
 * `GET /api/crew-performance/quality`: original work and repair attribution.
 * `GET /api/crew-performance/effort`: member measurements linked to exact assignment attempts.
 * `GET /api/crew-performance`: a page of local run measurements, computed by the crew program.
 */
export function createCrewSettingsRouter({ service, pipelineRunStore, pipelineNoteStore } = {}) {
  if (!['read', 'save', 'models', 'performance', 'effort'].every(name => typeof service?.[name] === 'function')) {
    throw new Error('crew settings router: a service with read(), save(), models(), performance() and effort() is required');
  }
  const router = express.Router();
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

  router.use([BASE, PERFORMANCE], (req, res, next) => {
    req.crewSettingsTraceId = randomUUID();
    req.crewPerformance = req.baseUrl.toLowerCase() === PERFORMANCE;
    res.set('X-Trace-Id', req.crewSettingsTraceId);
    next();
  });
  router.use(BASE, express.json({ limit: '256kb' }));

  router.get([PERFORMANCE, EFFORT, QUALITY], route(async (req, res, next) => {
    if (req.method !== 'GET') return next();
    const quality = req.path.toLowerCase().replace(/\/$/, '') === QUALITY;
    const effort = quality || req.path.toLowerCase().replace(/\/$/, '') === EFFORT;
    const query = performanceQuery(req, effort, quality);
    const result = quality ? await qualityPage(query, service, pipelineRunStore, pipelineNoteStore)
      : effort ? effortPage(await service.effort(query), pipelineRunStore) : await service.performance(query);
    res.set('Cache-Control', 'no-store').json(result);
  }));
  router.all([PERFORMANCE, EFFORT, QUALITY], (_req, res, next) => {
    res.set('Allow', 'GET');
    next(new CrewSettingsError('Use GET to read crew performance', 405));
  });
  router.use(PERFORMANCE, (_req, _res, next) => next(new CrewSettingsError('Crew performance endpoint not found', 404)));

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
    const failure = req.crewPerformance ? 'Crew performance could not be read' : 'The crew settings could not be read or saved';
    const message = status === 500 ? failure : unreadableBody ? 'The request body is not valid JSON of at most 256 KB' : error.message;
    const title = status === 400 ? 'Validation Error' : req.crewPerformance ? 'Crew Performance Error' : 'Crew Settings Error';
    const errors = error.problems?.length ? fieldErrors(error.problems) : [];
    if (req.crewPerformance) {
      const log = status === 500 ? console.error : console.warn;
      log(`[${PERFORMANCE}] request failed status=${status} traceId=${traceId} fields=${errors.map(e => e.field).join(',')}`);
    } else if (status === 500) console.error(`[crew-settings] request failed status=500 traceId=${traceId} reason=${error?.message}`);
    else console.warn(`[crew-settings] request failed status=${status} traceId=${traceId}`);
    res.status(status).type('application/problem+json').json({
      type: 'about:blank', title, status, detail: message, error: title, message,
      path: req.path, timestamp: new Date().toISOString(), traceId,
      ...(errors.length ? { errors } : {}),
    });
  });

  return router;
}
