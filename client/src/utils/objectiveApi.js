import { isUuid } from '../../../shared/pipeline-definitions.mjs';
import { PipelineApiError, pipelinesRequest } from './pipelinesApi';

export const ROLE_NAMES = ['implementation', 'verification', 'diagnosis', 'coordination', 'setup'];
export const REASON_MAX = 1000;
const DECISIONS = ['accepted', 'withdrawn'];
export const ANSWER_MAX = 1000;
const HOLD_REASONS = ['specialist_failed', 'no_specialist', 'owner_attempt_failed'];
const HOLD_STATES = ['open', 'answered', 'applied', 'superseded'];
const STAGES = ['repair', 'redesign', 'specialist', 'owner'];
const RESULTS = ['merged', 'failed', 'unable', 'verified'];
const QUESTION_KINDS = ['intake', 'behaviour', 'acceptance', 'permission', 'conflict', 'expansion'];
const QUESTION_STATES = ['open', 'answered', 'applied', 'superseded'];
const ACTIONS = ['answer', 'accept_recommendation'];
const DELIVERY = ['working', 'waiting', 'complete', 'failed', 'stopped'];

const nonBlank = value => typeof value === 'string' && value.trim() !== '';
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const orNull = test => value => value === null || test(value);
const oneOf = (...values) => value => values.includes(value);

function check(ok, field) {
  if (!ok) throw new PipelineApiError(`Invalid objective response: ${field}`);
}
function fields(value, rules, prefix = '') {
  for (const [name, test] of Object.entries(rules)) check(test(value?.[name]), `${prefix}${name}`);
}
function list(value, field) {
  check(Array.isArray(value), field);
  return value;
}
function runPath(runId) {
  if (!nonBlank(runId)) throw new PipelineApiError('Objective request: runId is required');
  return `/runs/${encodeURIComponent(runId)}/adaptive`;
}

const OBJECTIVE = {
  objectiveId: nonBlank, runId: nonBlank, project: nonBlank, purpose: oneOf('work', 'eval'), revision: positive,
  registeredAt: stamp, asOf: stamp, scope: oneOf('phase', 'whole_change', null), scopeRevision: orNull(count),
  state: oneOf('open', 'complete', 'failed', 'stopped', 'refused'),
  required: count, verified: count, missed: count, unverified: count, ready: orNull(count), held: orNull(count),
  activeMs: amount, agentMs: amount, wallMs: orNull(amount), ownerWaitMs: amount,
  totalTokens: orNull(count), complete: value => typeof value === 'boolean',
};

function texts(value, field) {
  list(value, field).forEach((item, i) => check(nonBlank(item), `${field}[${i}]`));
}

function distinct(value, field) {
  texts(value, field);
  check(new Set(value).size === value.length, field);
}

const HOLD = {
  questionId: nonBlank, boardId: nonBlank, boardQuestionId: nonBlank, ruleId: nonBlank, key: nonBlank, risk: orNull(nonBlank),
  generation: positive, revision: positive, reason: oneOf(...HOLD_REASONS), question: nonBlank,
  state: oneOf(...HOLD_STATES), answer: orNull(nonBlank), seq: positive, createdAt: stamp,
};
const ATTEMPT = {
  n: positive, stage: oneOf(...STAGES), assignee: orNull(nonBlank), approach: orNull(nonBlank),
  result: orNull(oneOf(...RESULTS)), evidence: orNull(nonBlank),
};

/** An older server sends no `holds`: that reads as none. */
function parseHolds(value) {
  if (value === undefined) return [];
  list(value, 'holds').forEach((hold, i) => {
    const at = `holds[${i}].`;
    fields(hold, HOLD, at);
    texts(hold.options, `${at}options`);
    texts(hold.remaining, `${at}remaining`);
    list(hold.attempts, `${at}attempts`).forEach((item, j) => fields(item, ATTEMPT, `${at}attempts[${j}].`));
    check(hold.scope === null || typeof hold.scope === 'object', `${at}scope`);
    if (hold.scope !== null) for (const name of ['pieces', 'dependants', 'free']) texts(hold.scope[name], `${at}scope.${name}`);
  });
  return value;
}

const CLARIFICATION = {
  questionId: nonBlank, boardId: nonBlank, boardQuestionId: nonBlank, generation: positive, revision: positive,
  kind: oneOf(...QUESTION_KINDS), state: oneOf(...QUESTION_STATES), prompt: nonBlank, recommendation: orNull(nonBlank),
  acceptable: value => typeof value === 'boolean', action: orNull(oneOf(...ACTIONS)), answer: orNull(nonBlank),
  seq: positive, createdAt: stamp,
};
const SUMMARY = {
  openQuestions: count, nextQuestionId: orNull(nonBlank), delivery: oneOf(...DELIVERY),
  requested: count, deferred: count, extraVerified: count,
};

const WORK = { boardId: nonBlank, recordedAt: stamp, waiting: orNull(oneOf('answers', 'limit', 'service')), total: count };
const WORK_ITEM = { id: nonBlank, text: nonBlank, state: oneOf('ready', 'building', 'held', 'later', 'stuck', 'built') };
const WORK_BUDGET = { minutesUsed: count, minutesLimit: positive, tokensUsed: count, tokensLimit: orNull(positive), unknownTurns: count };

/** What goes on and what waits, or null when the server does not say it or does not know it yet. */
function parseWork(work) {
  if (work === undefined || work === null) return;
  fields(work, WORK, 'work.');
  distinct(work.asked, 'work.asked');
  check((work.waiting === null) === (work.asked.length === 0), 'work.waiting');
  list(work.items, 'work.items').forEach((item, i) => {
    fields(item, WORK_ITEM, `work.items[${i}].`);
    for (const name of ['questionIds', 'ruleIds', 'after']) distinct(item[name], `work.items[${i}].${name}`);
  });
  check(work.total >= work.items.length, 'work.total');
  check(work.budget !== null && typeof work.budget === 'object', 'work.budget');
  fields(work.budget, WORK_BUDGET, 'work.budget.');
}

/** An older server sends no `clarifications`: then none of the question fields is read. */
function parseClarifications(body) {
  if (body.clarifications === undefined) return;
  list(body.clarifications, 'clarifications').forEach((item, i) => {
    const at = `clarifications[${i}].`;
    fields(item, CLARIFICATION, at);
    check(!item.acceptable || item.recommendation !== null, `${at}acceptable`);
    for (const name of ['options', 'targets', 'dependants', 'evidence']) texts(item[name], `${at}${name}`);
    check(item.targets.length > 0, `${at}targets`);
  });
  fields(body, SUMMARY);
  parseWork(body.work);
}

function parseObjective(body) {
  fields(body, OBJECTIVE);
  check(list(body.runIds, 'runIds').length > 0 && body.runIds.every(nonBlank), 'runIds');
  fields(body.roles, Object.fromEntries(ROLE_NAMES.map(role => [role, amount])), 'roles.');
  for (const name of ['timingCoverage', 'tokenCoverage', 'costCoverage']) {
    check(body[name] !== null && typeof body[name] === 'object', name);
    fields(body[name], { eligible: count }, `${name}.`);
    check(count(body[name].observed) && body[name].observed <= body[name].eligible, `${name}.observed`);
  }
  list(body.costs, 'costs').forEach((item, i) => fields(item, { currency: nonBlank, amount }, `costs[${i}].`));
  list(body.gaps, 'gaps').forEach((item, i) => fields(item, { sourceId: nonBlank, field: nonBlank, reason: nonBlank }, `gaps[${i}].`));
  fields(body.outcome?.verification, {
    id: orNull(nonBlank), status: oneOf('verified', 'deferred', 'blocked', 'none'), at: orNull(stamp), candidateDigest: orNull(nonBlank),
  }, 'outcome.verification.');
  fields(body.outcome?.owner, { decision: oneOf('accepted', 'withdrawn', 'unknown'), at: orNull(stamp), reason: orNull(nonBlank) }, 'outcome.owner.');
  list(body.outcome.reopenings, 'outcome.reopenings')
    .forEach((item, i) => fields(item, { id: nonBlank, sourceRun: nonBlank, at: stamp, severity: nonBlank }, `outcome.reopenings[${i}].`));
  parseHolds(body.holds);
  parseClarifications(body);
  return body;
}

export async function getRunObjective(runId, { signal } = {}) {
  return parseObjective(await pipelinesRequest(runPath(runId), { signal }));
}

export async function getRunHolds(runId, { signal } = {}) {
  const { ready, held, holds } = await getRunObjective(runId, { signal });
  return { ready, held, holds: holds ?? [] };
}

export async function getRunClarifications(runId, { signal } = {}) {
  const body = await getRunObjective(runId, { signal });
  const supported = body.clarifications !== undefined;
  const { verified, held } = body;
  if (!supported) {
    return { supported, clarifications: [], openQuestions: 0, nextQuestionId: null, delivery: null,
      requested: null, verified, held, deferred: null, extraVerified: null, work: null };
  }
  const { clarifications, openQuestions, nextQuestionId, delivery, requested, deferred, extraVerified } = body;
  return { supported, clarifications, openQuestions, nextQuestionId, delivery, requested, verified, held, deferred, extraVerified, work: body.work ?? null };
}

/**
 * Decides one version of one protected question: a typed answer, or its displayed recommendation.
 * A repeat with the same operationId and body answers the same.
 */
export async function answerClarification(runId, { operationId, questionId, generation, revision, answer, action }) {
  const path = `${runPath(runId)}/answers`;
  const require = (ok, field) => { if (!ok) throw new PipelineApiError(`Objective answer: ${field} is invalid`); };
  require(isUuid(operationId), 'operationId');
  require(nonBlank(questionId), 'questionId');
  require(positive(generation), 'generation');
  require(positive(revision), 'revision');
  require(action === undefined || action === 'accept_recommendation', 'action');
  require(action === undefined ? nonBlank(answer) && answer.length <= ANSWER_MAX : answer === undefined, 'answer');
  const decision = action === undefined ? { answer } : { action };
  const body = await pipelinesRequest(path, { method: 'POST', body: { operationId, questionId, generation, revision, ...decision } });
  fields(body, { questionId: value => value === questionId, revision: positive, state: value => value === 'answered' });
  return body;
}

/** Answers one open question of one generation; a repeat with the same operationId answers the same. */
export async function answerHold(runId, { operationId, questionId, generation, revision, answer }) {
  const path = `${runPath(runId)}/answers`;
  const require = (ok, field) => { if (!ok) throw new PipelineApiError(`Objective answer: ${field} is invalid`); };
  require(isUuid(operationId), 'operationId');
  require(nonBlank(questionId), 'questionId');
  require(positive(generation), 'generation');
  require(positive(revision), 'revision');
  require(nonBlank(answer) && answer.length <= ANSWER_MAX, 'answer');
  const body = await pipelinesRequest(path, { method: 'POST', body: { operationId, questionId, generation, revision, answer } });
  fields(body, { questionId: value => value === questionId, revision: positive, state: value => value === 'answered' });
  return body;
}

export async function listObjectiveRecords(runId, { page = 0, size = 20, sort = 'seq,asc', kind, throughSeq, signal } = {}) {
  const query = new URLSearchParams({ page: String(page), size: String(size), sort });
  if (kind !== undefined) query.set('kind', kind);
  if (throughSeq !== undefined) query.set('throughSeq', String(throughSeq));
  const body = await pipelinesRequest(`${runPath(runId)}/records?${query}`, { signal });
  list(body?.data, 'data').forEach((item, i) => fields(item, { id: nonBlank, seq: positive, kind: nonBlank, createdAt: stamp }, `data[${i}].`));
  fields(body.page, { currentPage: count, size: positive, totalElements: count, totalPages: count, hasNextPage: value => typeof value === 'boolean' }, 'page.');
  fields(body, { throughSeq: count });
  return body;
}

/** Records the owner's decision on one verified result; a repeat with the same operationId answers the same. */
export async function recordAcceptance(runId, { operationId, verificationId, revision, decision, reason }) {
  const path = `${runPath(runId)}/acceptance`;
  const require = (ok, field) => { if (!ok) throw new PipelineApiError(`Objective acceptance: ${field} is invalid`); };
  require(isUuid(operationId), 'operationId');
  require(nonBlank(verificationId), 'verificationId');
  require(positive(revision), 'revision');
  require(DECISIONS.includes(decision), 'decision');
  require(reason === undefined ? decision !== 'withdrawn' : nonBlank(reason) && reason.length <= REASON_MAX, 'reason');
  const body = await pipelinesRequest(path, {
    method: 'POST', body: { operationId, verificationId, revision, decision, ...(reason === undefined ? {} : { reason }) },
  });
  fields(body, { verificationId: value => value === verificationId, revision: positive, decision: value => value === decision });
  return body;
}
