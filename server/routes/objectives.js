import express from 'express';
import { randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { ANSWER_ACTIONS } from '../../shared/owner-questions.mjs';
import { DEFAULT_WINDOW_DAYS } from '../pipelines/objective-projection.js';
import { RECORD_KINDS, RECORD_STATES, filterAndPageRecords } from '../pipelines/adaptive-visibility.js';
import { paginate, parseCollectionQuery } from './collection-query.js';

// Mounted in front of the pipelines router, whose catch-all answers 404 for any path it does not own.
const BASE = '/api/pipelines';
const RUN = `${BASE}/runs/:id/adaptive`;
const COHORT = `${BASE}/improvements/objectives`;
const ANSWERS = `${RUN}/answers`;
const PATHS = [RUN, `${RUN}/records`, `${RUN}/acceptance`, ANSWERS, COHORT];
const DECISIONS = ['accepted', 'withdrawn'];
const BODY_FIELDS = ['operationId', 'verificationId', 'revision', 'decision', 'reason'];
const COHORT_FIELDS = ['project', 'workflowId', 'purpose', 'from', 'to', 'windowDays', 'page', 'size', 'sort'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

class ObjectiveError extends Error {
  constructor(message, status, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}
const invalid = errors => new ObjectiveError('One or more fields failed validation.', 400, errors);
const unknownRun = () => new ObjectiveError('This run has no measured objective', 404);
const conflict = message => new ObjectiveError(message, 409);

function wholeNumber(raw, min, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** Runs the shared list-query parser once per field, so that every bad field is reported together. */
function listQuery(query, spec, errors) {
  const fieldError = (field, message) => Object.assign(new Error(message), { field });
  const parsed = {};
  for (const key of Object.keys(query)) {
    if (!['page', 'size', 'sort', ...spec.filters.map(filter => filter.name)].includes(key)) errors.push({ field: key, message: 'Unknown query field' });
  }
  for (const name of ['page', 'size', 'sort', ...spec.filters.map(filter => filter.name)]) {
    try {
      const one = parseCollectionQuery(query[name] === undefined ? {} : { [name]: query[name] }, spec, fieldError);
      if (name === 'page') parsed.page = one.page;
      else if (name === 'size') parsed.size = one.size;
      else if (name === 'sort') Object.assign(parsed, { field: one.field, direction: one.direction });
      else if (Object.hasOwn(one.filters, name)) parsed[name] = one.filters[name];
    } catch (error) {
      if (!error.field) throw error;
      errors.push({ field: error.field, message: error.message });
    }
  }
  return parsed;
}

const filter = (name, test, message, convert = value => value) => ({
  name,
  parse(value) {
    if (typeof value !== 'string' || !test(value)) throw Object.assign(new Error(message), { field: name });
    return convert(value);
  },
});

const RECORDS_SPEC = {
  sortFields: ['seq'],
  defaultSort: 'seq,asc',
  filters: [
    filter('kind', value => RECORD_KINDS.includes(value), `Use one of: ${RECORD_KINDS.join(', ')}`),
    filter('state', value => answerText(value, 40), 'Use a state of the selected kind'),
    filter('criterionId', value => answerText(value, 200), 'Use a criterion ID'),
    filter('memberId', value => answerText(value, 200), 'Use a member ID'),
    filter('round', value => wholeNumber(value, 1, Number.MAX_SAFE_INTEGER) !== null, 'Use a positive whole number', Number),
    filter('throughSeq', value => wholeNumber(value, 0, Number.MAX_SAFE_INTEGER) !== null, 'Use a whole number from 0', Number),
  ],
};
const stamp = name => filter(name, value => ISO.test(value) && Number.isFinite(Date.parse(value)), 'Use an ISO-8601 time with a zone',
  value => new Date(value).toISOString());
const COHORT_SPEC = {
  sortFields: ['registeredAt'],
  defaultSort: 'registeredAt,desc',
  filters: [
    filter('project', value => value.trim() !== '' && value.length <= 200, 'Name one project'),
    filter('workflowId', isUuid, 'Use the UUID of a workflow'),
    filter('purpose', value => ['work', 'eval'].includes(value), 'Use work or eval'),
    stamp('from'),
    stamp('to'),
    filter('windowDays', value => wholeNumber(value, 0, 365) !== null, 'Use an integer from 0 to 365', Number),
  ],
};

function parseAcceptance(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid([{ field: 'body', message: 'Send a JSON object' }]);
  }
  const errors = [];
  const require = (ok, field, message) => { if (!ok) errors.push({ field, message }); };
  for (const field of Object.keys(body)) require(BODY_FIELDS.includes(field), field, 'Unknown field');
  require(isUuid(body.operationId), 'operationId', 'Use a UUID for this attempt');
  require(isUuid(body.verificationId), 'verificationId', 'Use the ID of the verification shown');
  require(Number.isSafeInteger(body.revision) && body.revision > 0, 'revision', 'Use the revision shown');
  require(DECISIONS.includes(body.decision), 'decision', 'Use accepted or withdrawn');
  const reason = body.reason ?? null;
  require(reason === null
    ? body.decision !== 'withdrawn'
    : typeof reason === 'string' && reason.trim() !== '' && reason.length <= 1000, 'reason', 'Give a reason of up to 1,000 characters');
  if (errors.length) throw invalid(errors);
  return { operationId: body.operationId, verificationId: body.verificationId, revision: body.revision, decision: body.decision, reason };
}

const ANSWER_FIELDS = {
  operationId: [isUuid, 'Use a UUID for this attempt'],
  questionId: [value => answerText(value, 200) && !/[\r\n\t]/.test(value), 'Use the question ID shown'],
  generation: [positiveInteger, 'Use the generation shown'],
  revision: [positiveInteger, 'Use the revision shown'],
  answer: [value => answerText(value, 1000), 'Give an answer of 1 to 1,000 characters without control characters'],
};

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function answerText(value, maximum) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maximum
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

/** One decision: an answer in words, or the recommendation as it is shown. */
function parseAnswer(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid([{ field: 'body', message: 'Send a JSON object' }]);
  }
  const accepts = body.action === 'accept_recommendation';
  const errors = Object.keys(body).filter(field => field !== 'action' && !Object.hasOwn(ANSWER_FIELDS, field))
    .map(field => ({ field, message: 'Unknown field' }));
  if (Object.hasOwn(body, 'action') && !ANSWER_ACTIONS.includes(body.action)) errors.push({ field: 'action', message: `Use one of: ${ANSWER_ACTIONS.join(', ')}` });
  for (const [field, [check, message]] of Object.entries(ANSWER_FIELDS)) {
    if (field === 'answer' && accepts) {
      if (Object.hasOwn(body, 'answer')) errors.push({ field, message: 'Leave the answer out to accept the recommendation' });
      continue;
    }
    if (!Object.hasOwn(body, field) || !check(body[field])) errors.push({ field, message });
  }
  if (errors.length) throw invalid(errors);
  return body;
}

function ownerBrowser(req, _res, next) {
  // The private instance uses the same owner-browser check for both decisions.
  if (!req.get('Origin') || req.get('Sec-Fetch-Site') !== 'same-origin') {
    return next(new ObjectiveError('Record this decision in the owner browser.', 403));
  }
  next();
}

function noQuery(query) {
  const errors = Object.keys(query).map(field => ({ field, message: 'Unknown query field' }));
  if (errors.length) throw invalid(errors);
}

export function createObjectivesRouter({ runStore, projection, onAnswer }) {
  if (typeof runStore?.quality?.objectives?.appendAcceptance !== 'function') throw new TypeError('objectives router: runStore is required');
  if (typeof projection?.view !== 'function') throw new TypeError('objectives router: a projection is required');
  const router = express.Router();
  const handle = work => (req, res, next) => {
    try {
      work(req, res);
    } catch (error) {
      next(error);
    }
  };

  router.use(PATHS, (req, res, next) => {
    req.objectiveTraceId ??= randomUUID();
    res.set('X-Trace-Id', req.objectiveTraceId);
    next();
  });

  router.get(RUN, handle((req, res) => {
    noQuery(req.query);
    const view = projection.view(req.params.id);
    if (!view) throw unknownRun();
    res.json(view);
  }));

  router.get(`${RUN}/records`, handle((req, res) => {
    const errors = [];
    const query = listQuery(req.query, RECORDS_SPEC, errors);
    const records = projection.records(req.params.id);
    if (!records) throw unknownRun();
    if (query.state !== undefined && !RECORD_STATES[query.kind]?.includes(query.state)) {
      errors.push({ field: 'state', message: 'Use a state of the selected kind' });
    }
    if (errors.length) throw invalid(errors);
    res.json(filterAndPageRecords(records, query));
  }));

  router.post(`${RUN}/acceptance`, ownerBrowser, express.json({ limit: '512kb' }), handle((req, res) => {
    noQuery(req.query);
    // Everything from here to the append is synchronous, so two requests cannot both pass the checks.
    const runId = req.params.id;
    const state = projection.acceptanceState(runId);
    if (!state) throw unknownRun();
    const input = parseAcceptance(req.body);
    const answer = revision => ({ verificationId: input.verificationId, revision: revision + 1, decision: input.decision });
    const previous = state.operation(input.operationId);
    if (previous) {
      const same = ['verificationId', 'revision', 'decision', 'reason'].every(field => previous[field] === input[field]);
      if (!same) throw conflict('This operation ID was used for another decision');
      res.status(200).json(answer(previous.revision));
      return;
    }
    if (input.revision !== state.revision) throw conflict('The result changed. Read it again.');
    if (input.verificationId !== state.verification.id) throw conflict('This verification was superseded');
    if (state.verification.status !== 'verified') throw conflict('Only a verified result can be decided');
    if (input.decision === 'withdrawn' && state.owner.decision !== 'accepted') throw conflict('There is no acceptance to withdraw');
    try {
      runStore.quality.objectives.appendAcceptance(state.recordOn, {
        version: 1, objectiveId: state.objectiveId, ...input, candidateDigest: state.verification.candidateDigest,
      });
    } catch (error) {
      // The journal repeats the checks inside its transaction; its refusals name a status and a field.
      if (![400, 404, 409].includes(error.status)) throw error;
      throw new ObjectiveError(error.message, error.status, error.field ? [{ field: error.field, message: error.message }] : undefined);
    }
    res.status(201).json(answer(input.revision));
  }));

  router.post(ANSWERS, ownerBrowser, express.json({ limit: '16kb' }), handle((req, res) => {
    noQuery(req.query);
    const input = parseAnswer(req.body);
    const runId = req.params.id;
    const journal = runStore.quality.objectives;
    if (!isUuid(runId) || !journal.read(runId)) throw unknownRun();
    let result;
    try {
      result = journal.appendAnswer(runId, input);
    } catch (error) {
      if (error.status === 404) throw new ObjectiveError('This run has no matching question', 404);
      if (error.status === 409) throw conflict('This answer conflicts with an existing operation or a newer question. Read the question again.');
      if (error.status === 400) throw invalid([{ field: 'body', message: 'The answer is invalid' }]);
      throw error;
    }
    if (!result.replayed && onAnswer) {
      void Promise.resolve().then(() => onAnswer(runId)).catch(() => {
        console.warn(`[objectives] recovery answer delivery failed traceId=${req.objectiveTraceId}`);
      });
    }
    res.status(result.replayed ? 200 : 201).json({
      questionId: input.questionId, revision: result.revision, state: 'answered',
    });
  }));

  router.get(COHORT, handle((req, res) => {
    const errors = [];
    const query = listQuery(req.query, COHORT_SPEC, errors);
    const from = query.from ?? '1970-01-01T00:00:00.000Z';
    // The window is half open: an intake at this very moment still falls inside the default one.
    const to = query.to ?? '9999-12-31T23:59:59.999Z';
    if (!errors.length && from >= to) errors.push({ field: 'to', message: 'Use a time after from' });
    if (errors.length) throw invalid(errors);
    const result = projection.cohort({
      project: query.project, workflowId: query.workflowId, purpose: query.purpose ?? 'work', from, to,
      windowDays: query.windowDays ?? DEFAULT_WINDOW_DAYS,
    });
    const rows = result.data.map(row => ({ ...row, id: row.objectiveId }));
    const page = paginate(rows, query);
    res.json({ ...result, data: page.data.map(({ id, ...row }) => row), page: page.page });
  }));

  router.all(PATHS, (_req, res, next) => {
    res.set('Allow', 'GET, POST');
    next(new ObjectiveError('This method is not supported here', 405));
  });

  router.use((error, req, res, next) => {
    const path = req.originalUrl.split('?')[0];
    if (!/^\/api\/pipelines\/(runs\/[^/]+\/adaptive(\/|$)|improvements\/objectives$)/.test(path)) return next(error);
    const status = error instanceof ObjectiveError ? error.status
      : error.type === 'entity.parse.failed' ? 400 : error.type === 'entity.too.large' ? 413 : 500;
    const message = error instanceof ObjectiveError ? error.message
      : status === 500 ? 'The objective could not be read' : status === 413 ? 'Request body too large' : 'Malformed JSON body';
    const title = status === 400 ? 'Validation Error' : 'Objective Error';
    const traceId = req.objectiveTraceId ?? randomUUID();
    if (status === 500) console.error(`[objectives] request failed status=500 traceId=${traceId}`, error);
    else console.warn(`[objectives] request refused status=${status} traceId=${traceId} fields=${error.errors?.map(item => item.field).join(',') ?? ''}`);
    const errors = error.errors ?? (status === 400 ? [{ field: 'body', message }] : undefined);
    res.set('X-Trace-Id', traceId).status(status).type('application/problem+json').json({
      type: 'about:blank', title, status, detail: message, instance: path, error: title, message, path,
      timestamp: new Date().toISOString(), traceId, ...(errors ? { errors } : {}),
    });
  });

  return router;
}
