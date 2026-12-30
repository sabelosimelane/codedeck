/** The journal records of one measured objective, checked where they are written and where they are read. */
import { QUESTION_ID, ANSWER_ACTIONS, isAffectedList, questionProblem } from './owner-questions.mjs';
import { isUuid, objectiveStartErrors } from './pipeline-definitions.mjs';

export const OBJECTIVE_KINDS = Object.freeze(['objective', 'measurement', 'acceptance']);
/** What Verify reused and what it had to do again. Kept beside those records, and no part of the figures. */
export const REUSE_KIND = 'reuse';
/** What the board of members recorded about a rule it repairs, and what the owner answered to a question about it. No part of the figures either. */
export const RECOVERY_KIND = 'recovery';
export const ANSWER_KIND = 'answer';
/** A question a step asked its owner without a board, and what became of it. The board's own are recovery records. */
export const CLARIFICATION_KIND = 'clarification';
/** The one criterion of a request whose documents list none: the request itself. */
export const REQUEST_CRITERION = 'request';

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = max => value => typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const words = value => typeof value === 'string' && value.trim() !== '' && value.length <= 1000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const flag = value => typeof value === 'boolean';
const oneOf = (...values) => value => values.includes(value);
const orNull = rule => value => value === null || rule(value);

function demand(ok, name, field) {
  if (!ok) throw new TypeError(`Invalid ${name} ${field}`);
}

function checkFields(name, body, rules) {
  demand(plain(body), name, 'record: expected an object');
  for (const field of Object.keys(body)) demand(Object.hasOwn(rules, field), name, `field ${field}: not expected`);
  for (const [field, rule] of Object.entries(rules)) demand(Object.hasOwn(body, field) && rule(body[field]), name, field);
}

const CRITERION = { id: text(512), risk: orNull(text(64)) };
const OBJECTIVE = {
  version: oneOf(1), objectiveId: isUuid, relation: oneOf('intake', 'continuation', 'scope'), predecessorRunId: orNull(isUuid),
  purpose: oneOf('work', 'eval'), workflowId: isUuid, workflowRevision: positive, sourceDigest: sha256, policyDigest: sha256,
  scopeRevision: positive, intent: oneOf('deliver', 'diagnose'), criteria: value => Array.isArray(value) && value.length > 0, registeredAt: time,
};

function checkObjective(body) {
  checkFields('objective', body, OBJECTIVE);
  body.criteria.forEach((item, index) => checkFields(`objective criteria[${index}]`, item, CRITERION));
  demand(new Set(body.criteria.map(item => item.id)).size === body.criteria.length, 'objective', 'criteria: each id once');
  if (body.relation === 'intake') demand(body.predecessorRunId === null, 'objective', 'predecessorRunId: an intake has none');
  if (body.relation === 'continuation') demand(body.predecessorRunId !== null, 'objective', 'predecessorRunId: a continuation names one');
}

const RECEIPT = {
  version: oneOf(1), objectiveId: isUuid, sourceId: text(200), sourceSeq: count, source: oneOf('host', 'member'), phase: oneOf('opened', 'closed'),
  container: flag, role: oneOf('implementation', 'verification', 'diagnosis', 'coordination', 'setup'),
  stepIndex: value => count(value) && value <= 32, attempt: positive, boardId: orNull(text(200)), round: orNull(positive),
  memberId: orNull(text(64)), turn: orNull(positive), sessionKey: orNull(sha256), startedAt: orNull(time), endedAt: orNull(time), outcome: orNull(text(64)),
  usage: orNull(plain), cost: orNull(plain), missing: Array.isArray, supersedes: orNull(text(200)),
};
const COUNTERS = ['input', 'output', 'cacheRead', 'reasoning'];
const USAGE = { basis: oneOf('delta', 'cumulative'), shared: flag, ...Object.fromEntries(COUNTERS.map(name => [name, orNull(count)])) };
const COST = { amount: value => Number.isFinite(value) && value >= 0, currency: value => typeof value === 'string' && /^[A-Z]{3}$/.test(value) };
const MISSING = { field: text(64), reason: text(200) };
const MEMBER_FIELDS = ['boardId', 'round', 'memberId', 'turn'];

/** What one turn or step attempt measured. A figure that is not known is null with its reason; a zero was observed. */
export function validateReceipt(body) {
  const name = 'measurement';
  checkFields(name, body, RECEIPT);
  const { usage, cost, startedAt, endedAt, phase, source } = body;
  if (usage) checkFields('measurement usage', usage, USAGE);
  if (cost) checkFields('measurement cost', cost, COST);
  body.missing.forEach((item, index) => checkFields(`measurement missing[${index}]`, item, MISSING));
  for (const field of MEMBER_FIELDS) demand((body[field] !== null) === (source === 'member'), name, `${field}: only and always given for a member`);
  demand(!body.container || source === 'host', name, 'container: only a host receipt can hold members');
  demand(body.supersedes !== body.sourceId, name, 'supersedes: a receipt cannot replace itself');
  demand(startedAt === null || endedAt === null || endedAt >= startedAt, name, 'endedAt: precedes startedAt');
  if (phase === 'opened') for (const field of ['endedAt', 'outcome', 'usage', 'cost']) demand(body[field] === null, name, `${field}: not known while a turn is open`);
  if (usage) {
    for (const [part, whole] of [['cacheRead', 'input'], ['reasoning', 'output']])
      demand(usage[part] === null || usage[whole] === null || usage[part] <= usage[whole], name, `usage.${part}: exceeds usage.${whole}`);
  }
  const figures = { startedAt, endedAt, usage, cost, ...(usage && Object.fromEntries(COUNTERS.map(field => [`usage.${field}`, usage[field]]))) };
  const explained = body.missing.map(item => item.field);
  demand(new Set(explained).size === explained.length, name, 'missing: each field once');
  for (const field of explained) demand(field === 'outcome' ? body.outcome === null : Object.hasOwn(figures, field) && figures[field] === null, name, `missing: ${field} is not absent`);
  for (const [field, value] of Object.entries(figures)) demand(value !== null || explained.includes(field), name, `${field}: needs a reason in missing`);
  return body;
}

const ACCEPTANCE = {
  version: oneOf(1), objectiveId: isUuid, operationId: isUuid, verificationId: isUuid, candidateDigest: sha256, revision: positive,
  decision: oneOf('accepted', 'withdrawn'), reason: orNull(words),
};

const REUSE = {
  version: oneOf(1), objectiveId: isUuid, stepIndex: value => count(value) && value <= 32, attempt: positive, candidateDigest: sha256, snapshotDigest: sha256,
  previousCandidateDigest: orNull(sha256), entries: value => Array.isArray(value) && value.length > 0,
};
const REUSE_REASONS = ['requirement', 'base', 'source', 'test', 'contract', 'risk', 'evidence', 'finding', 'outcome', 'missing', 'purpose'];
const REUSE_ENTRY = {
  checkId: text(512), eventId: orNull(isUuid), decision: oneOf('reused', 'invalidated', 'no_credit'),
  reasons: value => Array.isArray(value) && value.every(reason => REUSE_REASONS.includes(reason)) && new Set(value).size === value.length,
};

function checkReuse(body) {
  checkFields(REUSE_KIND, body, REUSE);
  demand(body.previousCandidateDigest !== body.candidateDigest, REUSE_KIND, 'previousCandidateDigest: is the candidate itself');
  body.entries.forEach((entry, index) => {
    const name = `reuse entries[${index}]`;
    checkFields(name, entry, REUSE_ENTRY);
    demand((entry.decision === 'reused') === (entry.reasons.length === 0), name, 'reasons: given for every check that is not reused, and only then');
    demand(entry.decision !== 'reused' || entry.eventId !== null, name, 'eventId: a reused check names its record');
  });
  demand(new Set(body.entries.map(entry => entry.checkId)).size === body.entries.length, REUSE_KIND, 'entries: each check once');
}

const LONGEST_ANSWER = 1000;
/** Typed into a terminal later on, so it may break lines but hold no other control character. */
export const isOwnerAnswer = value => words(value) && value.length <= LONGEST_ANSWER && !/[\x00-\x09\x0b-\x1f\x7f]/.test(value);

// The repair records of a board. A rule answers null, or the path of the first field that is wrong.
const leaf = test => (value, at) => (test(value) ? null : at);
const optional = rule => (value, at) => (value === null ? null : rule(value, at));
const id = pattern => leaf(value => typeof value === 'string' && pattern.test(value));
const choice = (...values) => leaf(oneOf(...values));
const said = leaf(value => typeof value === 'string' && value.trim() !== '' && value.length <= 4000 && !value.includes('\0'));
const natural = leaf(positive);
const listed = (rule, { once = false } = {}) => (value, at) => {
  if (!Array.isArray(value) || value.length > 1000 || (once && new Set(value).size !== value.length)) return at;
  for (const [index, item] of value.entries()) {
    const wrong = rule(item, `${at}[${index}]`);
    // A list of plain values is refused as a whole.
    if (wrong) return once ? at : wrong;
  }
  return null;
};
const shape = rules => (value, at) => {
  if (!plain(value)) return at;
  for (const [field, rule] of Object.entries(rules)) {
    const wrong = Object.hasOwn(value, field) ? rule(value[field], `${at}.${field}`) : `${at}.${field}`;
    if (wrong) return wrong;
  }
  const extra = Object.keys(value).find(field => !Object.hasOwn(rules, field));
  return extra === undefined ? null : `${at}.${extra}`;
};

const ruleId = id(/^R[1-9]\d*$/);
const boardQuestionId = id(QUESTION_ID);
const memberId = id(/^(m[1-9]\d*|reporter)$/);
const unitId = id(/^(T[1-9]\d*|B1)$/);
const pieceIds = listed(id(/^P(0|[1-9]\d*)$/), { once: true });
const stage = choice('repair', 'redesign', 'specialist', 'owner');
const result = choice('merged', 'failed', 'unable', 'verified');
const byBoard = (value, at) => (value === 'service' ? null : memberId(value, at));
// The questions of a run whose owner decisions are protected, on a board or in the notes of a step.
const byAsker = (value, at) => (value === 'verifier' ? null : byBoard(value, at));
const QUESTION_BODIES = {
  owner_question: [boardQuestionId, byAsker, (value, at) => {
    const wrong = questionProblem(value);
    return wrong === null ? null : `${at}.${wrong}`;
  }],
  owner_answer: [boardQuestionId, choice('owner'), shape({
    generation: natural, operationId: optional(leaf(isUuid)), action: choice(...ANSWER_ACTIONS), answer: said, via: choice('host', 'terminal'),
  })],
  owner_superseded: [boardQuestionId, byAsker, shape({ generation: natural, reason: said })],
};
export const QUESTION_KINDS = Object.freeze(Object.keys(QUESTION_BODIES));
const RECOVERY_BODIES = {
  ...QUESTION_BODIES,
  repair_chain: [ruleId, byBoard, {
    key: said, risk: optional(said), episode: natural, reopens: optional(ruleId), source: choice('verify', 'board'), originalOwner: optional(memberId),
    used: leaf(value => count(value) && value <= 3), priorFailed: listed(shape({ stage, approach: said })),
  }],
  repair_link: [ruleId, byBoard, { type: choice('alias', 'check', 'issue', 'piece'), value: said }],
  repair_example: [ruleId, byBoard, { name: said, outcome: choice('fail', 'pass'), evidence: said }],
  repair_attempt: [ruleId, byBoard, { n: natural, stage, assignee: memberId, replaces: optional(memberId), pieces: pieceIds }],
  repair_diagnosis: [ruleId, byBoard, {
    digest: leaf(sha256), missed: said, approach: said, why: said, callers: (value, at) => (Array.isArray(value) ? listed(said)(value, at) : said(value, at)),
    regressions: listed(shape({ case: said, test: said })),
  }],
  repair_outcome: [ruleId, byBoard, { n: natural, result, evidence: said, reason: optional(said) }],
  repair_uncertain: [ruleId, byBoard, { candidates: listed(ruleId, { once: true }) }],
  repair_reconciled: [ruleId, byBoard, { sameAs: optional(ruleId), reason: said }],
  repair_pending: [ruleId, byBoard, { stage: choice('specialist'), shortfall: choice('total', 'minutes', 'tokens'), questionId: optional(boardQuestionId) }],
  repair_hold: [ruleId, byBoard, {
    generation: natural, reason: choice('specialist_failed', 'no_specialist', 'owner_attempt_failed'), questionId: boardQuestionId, question: said,
    options: listed(said), remaining: listed(said),
    attempts: leaf(count),
  }],
  repair_answer: [ruleId, choice('owner'), {
    questionId: boardQuestionId, generation: natural, operationId: optional(leaf(isUuid)), answer: said, via: choice('host', 'terminal'),
  }],
  recovery_scope: [choice('board'), byBoard, {
    ready: leaf(count), held: leaf(count), holds: listed(shape({ ruleId, pieces: pieceIds, dependants: pieceIds, free: pieceIds })),
  }],
  // What goes on, what waits and why, and what the members have used, where the owner's decisions are protected.
  ready_scope: [choice('board'), byBoard, {
    waiting: optional(choice('answers', 'limit', 'service')), asked: listed(boardQuestionId, { once: true }), total: leaf(count),
    items: listed(shape({
      id: unitId, text: said, state: choice('ready', 'building', 'held', 'later', 'stuck', 'built'),
      questionIds: listed(boardQuestionId, { once: true }), ruleIds: listed(ruleId, { once: true }), after: listed(unitId, { once: true }),
    })),
    budget: shape({
      minutesUsed: leaf(count), minutesLimit: natural, tokensUsed: leaf(count), tokensLimit: optional(natural), unknownTurns: leaf(count),
    }),
  }],
};

/** The path of the first field of one repair record that is wrong, or null. */
export function recoveryProblem({ kind, subject, actor, body }) {
  if (typeof kind !== 'string' || !Object.hasOwn(RECOVERY_BODIES, kind)) return 'kind';
  const [validSubject, validActor, rules] = RECOVERY_BODIES[kind];
  const wrong = validSubject(subject, 'subject') ?? validActor(actor, 'actor') ?? (typeof rules === 'function' ? rules : shape(rules))(body, 'body');
  if (wrong) return wrong;
  if (kind === 'repair_chain' && body.reopens === subject) return 'body.reopens';
  if (kind === 'repair_reconciled' && body.sameAs === subject) return 'body.sameAs';
  if (kind === 'ready_scope' && (body.waiting === null) !== (body.asked.length === 0)) return 'body.waiting';
  if (kind === 'ready_scope' && body.total < body.items.length) return 'body.total';
  // An answer given here is known by its operation; one typed into the terminal has none.
  if (['repair_answer', 'owner_answer'].includes(kind) && body.via === 'host' && body.operationId === null) return 'body.operationId';
  return null;
}

const RECOVERY = {
  version: oneOf(1), objectiveId: isUuid, boardId: isUuid, sourceSeq: positive, kind: value => typeof value === 'string', subject: value => typeof value === 'string',
  actor: value => typeof value === 'string', round: positive, stepIndex: value => count(value) && value <= 32, attempt: positive, at: time, body: plain,
};
const CLARIFICATION = {
  version: oneOf(1), objectiveId: isUuid, kind: oneOf(...QUESTION_KINDS), subject: value => typeof value === 'string',
  actor: value => typeof value === 'string', stepIndex: value => count(value) && value <= 32, attempt: positive, at: time, body: plain,
};
const ANSWER = {
  version: oneOf(1), objectiveId: isUuid, operationId: isUuid,
  questionId: value => typeof value === 'string' && isUuid(value.slice(0, 36)) && /^:Q[1-9]\d*$/.test(value.slice(36)),
  generation: positive, revision: positive, answer: isOwnerAnswer,
};
/** A decision about a protected question also keeps how it was made and all that it is about. */
const DECISION = { ...ANSWER, version: oneOf(2), action: oneOf(...ANSWER_ACTIONS), affectedIds: isAffectedList };

export function validateObjectiveRecord(kind, body) {
  if (kind === 'measurement') return validateReceipt(body);
  if (kind === 'objective') checkObjective(body);
  else if (kind === 'acceptance') {
    checkFields(kind, body, ACCEPTANCE);
    demand(body.decision === 'accepted' || body.reason !== null, kind, 'reason: a withdrawal needs one');
  } else if (kind === REUSE_KIND) checkReuse(body);
  else if (kind === ANSWER_KIND) checkFields(kind, body, body?.version === 2 ? DECISION : ANSWER);
  else if (kind === CLARIFICATION_KIND) {
    checkFields(kind, body, CLARIFICATION);
    const wrong = recoveryProblem(body);
    demand(wrong === null, kind, wrong);
  }
  else if (kind === RECOVERY_KIND) {
    checkFields(kind, body, RECOVERY);
    const wrong = recoveryProblem(body);
    demand(wrong === null, kind, wrong);
  }
  else throw new TypeError(`Unknown objective record kind ${kind}`);
  return body;
}

export function validateObjectiveStart(value) {
  const [error] = objectiveStartErrors(value);
  if (error) throw new TypeError(`${error.field}: ${error.message}`);
  return value;
}
