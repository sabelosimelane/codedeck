import { reviewedEffortSource } from '../pipelines/effort-reviews.js';
import { createRepairReviews, validateReview } from '../pipelines/repair-reviews.js';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { CrewSettingsError } from '../crew-settings.js';
import { assignmentAt, pinnedAssignment, qualityReport, deliveryOrigins } from '../pipelines/crew-quality.js';
import { checkedOutcome, scoreStarters } from '../pipelines/crew-starters.js';
import { InvalidVerificationEvidence, verificationRequests } from '../pipelines/verification-requests.js';
import { qualityDimensions, validateQualityPage } from '../../shared/crew-quality.mjs';
import { validateStarterPage } from '../../shared/crew-starters.mjs';
import { DEVELOPMENT_PROFILE_RULE, isDevelopmentProfileName, isUuid } from '../../shared/pipeline-definitions.mjs';
import { crewStatuses, isCrewRunId, validateCrewEffortPage } from '../../shared/crew-performance.mjs';
import { DEFAULT_SIZE, MAX_SIZE, paginate, parseCollectionQuery } from './collection-query.js';

const BASE = '/api/crew-settings';
const PERFORMANCE = '/api/crew-performance';
const QUALITY = PERFORMANCE + '/quality';
const REVIEW = QUALITY + '/review';
const EFFORT = PERFORMANCE + '/effort';

/** `limits.active: must be …` as the field it names and what is wrong with it. */
function fieldErrors(problems) {
  return problems.map((problem) => {
    const at = problem.indexOf(': ');
    return at === -1 ? { field: 'settings', message: problem } : { field: problem.slice(0, at), message: problem.slice(at + 2) };
  });
}

const fieldError = (field, message) => new CrewSettingsError('One or more fields failed validation.', 400, [`${field}: ${message}`]);

function performanceQuery(req, effort, quality = false) {
  const query = req.query;
  const problems = [];
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
    problems.push('body: GET does not accept a body');
  }
  const allowed = ['page', 'size', 'sort', ...(effort || quality ? ['crewRunId', 'workflowRunId'] : ['status']),
    ...(quality ? ['workflowId', 'revision', 'purpose', 'source'] : [])];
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
  const field = effort ? 'errorMs' : 'createdAt';
  const { sort = field + ',desc', status = null, crewRunId = null, workflowRunId = null } = query;
  const fields = quality ? [field, 'id'] : [field];
  if (!fields.some(key => sort === key + ',asc' || sort === key + ',desc'))
    problems.push('sort: Use ' + fields.join(' or ') + ' with asc or desc');
  const { source = null } = query;
  if (quality && ![null, 'internal', 'verifier', 'work', 'pending', ...qualityDimensions].includes(source))
    problems.push('source: Use internal, verifier, pending, work, crew, team, agent, member or model');
  let filter;
  if (quality && ['workflowId', 'revision', 'purpose'].some(key => Object.hasOwn(query, key))) {
    if (crewRunId !== null || workflowRunId !== null) problems.push('query: Choose a revision or a single run');
    if (!isUuid(query.workflowId)) problems.push('workflowId: Use a workflow UUID');
    if (!['work', 'eval'].includes(query.purpose)) problems.push('purpose: Use work or eval');
    const revision = integer('revision', 1, Number.MAX_SAFE_INTEGER);
    if (revision === undefined) problems.push('revision: Supply a workflow revision');
    filter = { workflowId: query.workflowId, revision, purpose: query.purpose };
  } else if (effort || quality) {
    filter = { crewRunId, workflowRunId };
    if (crewRunId !== null && !isCrewRunId(crewRunId)) problems.push('crewRunId: Use a crew run UUID');
    if (workflowRunId !== null && !isUuid(workflowRunId)) problems.push('workflowRunId: Use a workflow run UUID');
    if ((crewRunId === null) === (workflowRunId === null)) problems.push('query: Supply exactly one run ID');
  } else if (status !== null && !crewStatuses.includes(status)) problems.push('status: Use a valid run status');
  if (problems.length) throw new CrewSettingsError('One or more fields failed validation.', 400, problems);
  return { page, size, direction: sort.split(',')[1], ...(filter ?? { status }), ...(quality ? { source, field: sort.split(',')[0] } : {}) };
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
    return { ...result, ...assignmentAt({ run, history }, stepIndex, attempt) };
  });
  return validateCrewEffortPage({ ...snapshot, data });
}

async function qualityData(scope, service, store, notes, monitor, reviews, effortReviewDirectory) {
  const contexts = new Map();
  function context(id) {
    if (!contexts.has(id)) contexts.set(id, { run: store.get(id), history: store.participation(id), notes, development: new Map(),
      attemptDurations: () => store.attemptDurations(id) });
    return contexts.get(id);
  }
  const records = [];
  let asOf;
  if (scope.crewRunId) {
    const local = await service.quality(scope);
    const source = { ...local, pieces: local.pieces.map(piece => ({ ...piece })) };
    for (const piece of source.pieces) if (piece.workflowRunId) context(piece.workflowRunId);
    const related = [];
    records.push({ source, workflowRunId: null, verified: false, requests: [], related });
    // Resolve paths against the entire workflow before restricting origins to this board.
    for (const [workflowRunId, { run }] of contexts) {
      if (!run) continue;
      const requests = verificationRequests(run, notes);
      const reviewed = reviews?.references(workflowRunId, scope.crewRunId);
      const jobs = new Map(source.pieces.filter(p => p.internal && p.workflowRunId === workflowRunId
        && p.crewRunId === scope.crewRunId).map(p => [p.pieceId, p]));
      if (!requests.length && !reviewed && !jobs.size) continue;
      const evidence = await service.quality({ workflowRunId, crewRunId: null });
      // Reviewed historical findings live under the workflow ID. Bring only
      // the scoped evidence back to this board, without charging it for other boards.
      if (reviewed || jobs.size) {
        for (const piece of evidence.pieces) {
          if (piece.crewRunId === scope.crewRunId) {
            const job = jobs.get(piece.pieceId);
            if (job && piece.findingEvidence) job.findingEvidence = piece.findingEvidence;
            continue;
          }
          if (!piece.internal) {
            related.push(piece);
            continue;
          }
          if (!reviewed) continue;
          const decision = reviews.latest(piece.crewRunId + '/' + piece.pieceId);
          if (decision?.originals.some(ref => ref.startsWith(scope.crewRunId + '/'))) source.pieces.push(piece);
        }
      }
      records.push({ source: evidence, workflowRunId, requests, board: scope.crewRunId });
    }
    asOf = new Date().toISOString();
  } else {
    const snapshot = monitor.read();
    if (!snapshot) throw new CrewSettingsError('Performance measurements are not ready yet', 503);
    asOf = snapshot.asOf;
    const batch = Boolean(scope.workflowId);
    let selected;
    if (batch) {
      const group = snapshot.groups.find(({ card }) => card.workflowId === scope.workflowId
        && card.revision === scope.revision && card.purpose === scope.purpose);
      selected = group ? group.runs.filter(row => row.window === 'current') : [];
    } else {
      const outcome = snapshot.groups.flatMap(group => group.runs).find(row => row.id === scope.workflowRunId);
      selected = [outcome ?? { id: scope.workflowRunId }];
    }
    const queries = selected.map(({ id }) => ({ workflowRunId: id, crewRunId: null }));
    const sources = batch ? (queries.length ? await service.quality(queries) : []) : [await service.quality(scope)];
    for (const [index, outcome] of selected.entries()) {
      const { run } = context(outcome.id);
      if (!run && !batch) throw new CrewSettingsError('Workflow run not found', 404);
      // The monitor samples every ten seconds. A single active run can advance
      // without changing its open outcome. Settled cohorts must stay on one sample.
      const advanced = !batch && outcome.window === 'other' && outcome.quality === 'open'
        && ['pending', 'running'].includes(outcome.status) && run?.status === outcome.status
        && Date.parse(run.updatedAt) > Date.parse(outcome.updatedAt);
      if (!run || (outcome.status !== undefined && run.status !== outcome.status)
        || (outcome.stopReason !== undefined && run.stopReason !== outcome.stopReason)
        || (outcome.updatedAt !== undefined && run.updatedAt !== outcome.updatedAt && !advanced)) {
        throw new CrewSettingsError('Workflow measurements changed. Refresh the report.', 503);
      }
      if (advanced) asOf = new Date().toISOString();
      records.push({ workflowRunId: run.id, source: sources[index], verified: outcome.quality === 'verified',
        requests: verificationRequests(run, notes) });
    }
  }
  for (const record of records) {
    if (!record.workflowRunId) continue;
    const obligations = notes?.verificationObligations?.(record.workflowRunId) ?? [];
    // A historical link allocates effort only. It cannot establish Git authorship.
    if (record.requests.length) record.deliveryOrigins = await deliveryOrigins(context(record.workflowRunId).run,
      record.source.pieces, record.requests, obligations);
    if (effortReviewDirectory !== undefined)
      record.source = reviewedEffortSource(effortReviewDirectory, record, obligations);
  }
  return { records, contexts, asOf };
}

async function qualityPage({ page, size, direction, source: filter, field, ...scope }, readQuality, reviews) {
  const { records, contexts, asOf } = await readQuality(scope);
  const { rows, summary } = qualityReport(records, contexts, filter, reviews?.latest);
  return validateQualityPage({ asOf, source: filter, summary, ...paginate(rows, { page, size, direction, field }) });
}

const starterQuery = {
  sortFields: ['name'], defaultSort: 'name,asc',
  filters: [{ name: 'profile', parse: (value) => {
    if (!isDevelopmentProfileName(value)) throw fieldError('profile', DEVELOPMENT_PROFILE_RULE);
    return value;
  } }],
};

/**
 * `GET` and `PUT /api/crew-settings`: whether crews are switched on and their profiles. The crew
 * program validates every field and holds the revision; this passes on what it says.
 * `GET /api/crew-settings/models`: the models each CLI offers, one entry for each CLI.
 * `GET /api/crew-settings/starters`: the agents of a profile as they take turns to start a run, how
 * often the independent check sent their runs back, and which of them is not holding its place.
 * `PUT /api/crew-performance/quality/review`: save a versioned decision about an observed repair.
 * `GET /api/crew-performance/effort`: member measurements linked to exact assignment attempts.
 * `GET /api/crew-performance`: a page of local run measurements, computed by the crew program.
 */
export function createCrewSettingsRouter({ service, pipelineRunStore, noteStore, performanceMonitor, db, effortReviewDirectory } = {}) {
  if (!['read', 'save', 'models', 'performance', 'effort'].every(name => typeof service?.[name] === 'function')) {
    throw new Error('crew settings router: a service with read(), save(), models(), performance() and effort() is required');
  }
  const router = express.Router();
  const reviews = db && createRepairReviews(db);
  const readQuality = scope => qualityData(scope, service, pipelineRunStore, noteStore, performanceMonitor, reviews, effortReviewDirectory);
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

  router.use([BASE, PERFORMANCE], (req, res, next) => {
    req.crewSettingsTraceId = randomUUID();
    req.crewPerformance = req.baseUrl.toLowerCase() === PERFORMANCE;
    res.set('X-Trace-Id', req.crewSettingsTraceId);
    next();
  });
  router.use(BASE, express.json({ limit: '256kb' }));

  router.put(
    REVIEW,
    express.json({ limit: '256kb' }),
    route(async (req, res) => {
      if (Object.keys(req.query).length) throw fieldError('query', 'A review takes no query fields');
      const decision = validateReview(req.body);
      if (!reviews) throw new CrewSettingsError('Review journal unavailable', 503);
      const { workflowRunId, crewRunId, repairId } = decision;
      const { records, contexts } = await readQuality({ workflowRunId, crewRunId });
      // Resolve inside the same scope and against the same journal as the dashboard.
      const current = qualityReport(records, contexts, null, reviews.latest);
      if (!current.rows.some((r) => r.id === repairId && r.workflowRunId === workflowRunId))
        throw new CrewSettingsError('Repair not found', 404);
      const { rows } = qualityReport(records, contexts, null, (id) =>
        id === repairId ? { ...decision, version: decision.version + 1 } : reviews.latest(id),
      );
      const row = rows.find((r) => r.id === repairId);
      if (!row) throw new CrewSettingsError('Repair not found', 404);
      if (
        decision.originals.length &&
        (!row.original ||
          ![row.original, ...row.additionalOriginals].every((p) => pinnedAssignment(row.workflowRunId, p)))
      )
        throw fieldError(
          'originals',
          'Use documented earlier work in this scope with a pinned assignment and the correct role',
        );
      res.set('Cache-Control', 'no-store').json(reviews.save(decision));
    }),
  );
  router.all(REVIEW, (_req, res, next) => {
    res.set('Allow', 'PUT');
    next(new CrewSettingsError('Use PUT to review a repair', 405));
  });
  router.get(QUALITY, route(async (req, res, next) => {
    if (req.method !== 'GET') return next();
    const query = performanceQuery(req, false, true);
    const result = await qualityPage(query, readQuality, reviews);
    res.set('Cache-Control', 'no-store').json(result);
  }));
  router.get([PERFORMANCE, EFFORT], route(async (req, res, next) => {
    if (req.method !== 'GET') return next();
    const effort = req.path.toLowerCase().replace(/\/$/, '') === EFFORT;
    const query = performanceQuery(req, effort);
    const result = effort ? effortPage(await service.effort(query), pipelineRunStore) : await service.performance(query);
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
  router.get(`${BASE}/starters`, route(async (req, res, next) => {
    if (req.method !== 'GET') return next();
    const query = parseCollectionQuery(req.query, starterQuery, fieldError);
    const { profile } = query.filters;
    if (profile === undefined) throw fieldError('profile', 'Name a crew profile');
    if (typeof pipelineRunStore?.get !== 'function' || typeof noteStore?.list !== 'function') {
      throw new Error('crew starters: a run store and note store are required');
    }
    const reply = await service.starters({ profile });
    const rows = scoreStarters(reply, id => checkedOutcome(pipelineRunStore.get(id), noteStore));
    res.set('Cache-Control', 'no-store')
      .json(validateStarterPage({ asOf: reply.asOf, profile, rotation: reply.rotation, ...paginate(rows, query) }));
  }));
  router.all(`${BASE}/starters`, (_req, res, next) => {
    res.set('Allow', 'GET');
    next(new CrewSettingsError('Use GET to read who starts the runs', 405));
  });
  router.use(BASE, (_req, _res, next) => next(new CrewSettingsError('Crew settings endpoint not found', 404)));

  router.use((error, req, res, next) => {
    const traceId = req.crewSettingsTraceId;
    if (traceId === undefined) return next(error);
    const unreadableBody = error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large';
    const status = error instanceof CrewSettingsError || unreadableBody ? error.status : 500;
    const failure = req.crewPerformance ? 'Crew performance could not be read' : 'The crew settings could not be read or saved';
    const message = error instanceof InvalidVerificationEvidence ? error.detail
      : status === 500 ? failure : unreadableBody ? 'The request body is not valid JSON of at most 256 KB' : error.message;
    const title = status === 400 ? 'Validation Error' : req.crewPerformance ? 'Crew Performance Error' : 'Crew Settings Error';
    const errors = error.problems?.length ? fieldErrors(error.problems)
      : status === 400 && unreadableBody ? [{ field: 'body', message }] : [];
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
