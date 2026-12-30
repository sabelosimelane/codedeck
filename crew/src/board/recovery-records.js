/**
 * The repair ledger as the board journal carries it, and the line the host puts in a brief.
 * Every field is checked when it is written and when it is read.
 */
import { demand, isObject } from '../guard.js';
import { eventData } from './accountability.js';
import { pathProblem } from './paths.js';
import { OWNER_QUESTION_DETAIL, OWNER_QUESTION_KINDS, PATTERNS, READY_KIND, RECOVERY_KINDS, STAFFING_DETAIL } from './rows.js';

export const KINDS = RECOVERY_KINDS;
export const JOURNAL_KINDS = [...KINDS, ...OWNER_QUESTION_KINDS, READY_KIND];
export const DECISION_KINDS = ['technical', 'intake', 'behaviour', 'acceptance', 'permission', 'conflict', 'expansion'];
export const OWNER_ACTIONS = ['answer', 'accept_recommendation'];
export const protectedKind = kind => DECISION_KINDS.includes(kind) && kind !== 'technical';
/** What an owner may answer: escaped, it still fits a detail. */
export const MOST_ANSWER = 2000;
/** The items one record lists; `total` counts them all. */
export const MOST_ITEMS = 100;
export const MOST_REASONS = 30;
export const ITEM_STATES = ['ready', 'building', 'held', 'later', 'stuck', 'built'];
/** The cases a rule collects over its attempts and other names. */
const MOST_CASES = 100;
export const isAnswer = value => prose(MOST_ANSWER)(value);

const whole = (least, most = Number.MAX_SAFE_INTEGER) => value => Number.isSafeInteger(value) && value >= least && value <= most;
const matching = pattern => value => typeof value === 'string' && pattern.test(value);
const oneOf = (...choices) => value => choices.includes(value);
const nullable = check => (value, at) => value === null || check(value, at);
const string = (most, control) => value => typeof value === 'string' && value.trim() !== '' && value.length <= most && !control.test(value);
const line = most => string(most, /[\x00-\x1f\x7f]/);
// Questions, answers and reasons may run over several lines.
const prose = most => string(most, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/);
const list = (least, most, check, identity = entry => entry) => (value, at) => {
  if (!Array.isArray(value) || value.length < least || value.length > most) return false;
  value.forEach((entry, index) => demand(check(entry, `${at}[${index}]`), `${at}[${index}] is invalid`));
  demand(new Set(value.map(identity)).size === value.length, `${at} must not name one entry twice`);
  return true;
};

function exact(fields) {
  return (value, at) => {
    demand(isObject(value), `${at} must be an object`);
    for (const [field, valid] of Object.entries(fields)) {
      demand(Object.hasOwn(value, field), `${at}.${field} is missing`);
      demand(valid(value[field], `${at}.${field}`), `${at}.${field} is invalid`);
    }
    demand(Object.keys(value).length === Object.keys(fields).length, `${at} contains unexpected fields`);
    return true;
  };
}

const count = whole(0);
const positive = whole(1);
const uuid = matching(PATTERNS.uuid);
const sha = matching(PATTERNS.sha256);
const rule = matching(/^R[1-9]\d*$/);
const piece = matching(PATTERNS.piece);
const member = matching(PATTERNS.member);
const question = matching(PATTERNS.question);
const unit = matching(PATTERNS.unit);
const key = line(300);
const risk = nullable(prose(1000));
const stage = oneOf('repair', 'redesign', 'specialist', 'owner');
const stepIndex = whole(0, 32);
const checkId = value => value === '@remaining-tasks' || matching(/^[a-zA-Z0-9_.:#-]{1,256}$/)(value);
const caseName = line(120);
const outcome = oneOf('pass', 'fail');
const result = oneOf('merged', 'failed', 'unable', 'verified');
const failure = exact({ stage, approach: line(500) });
const pieces = list(0, 100, piece);
const link = nullable(exact({ workflowRunId: uuid, stepIndex, attempt: positive }));
const linkTypes = { alias: key, check: checkId, issue: sha, piece };
const linkTarget = (value, at) => {
  exact({ type: oneOf(...Object.keys(linkTypes)), value: () => true })(value, at);
  demand(linkTypes[value.type](value.value), `${at}.value is invalid`);
  return true;
};

const diagnosis = {
  missed: prose(1000), approach: line(500), why: prose(1000), callers: prose(1000),
  regressions: list(1, MOST_CASES, exact({ case: caseName, test: line(200) }), entry => entry.case),
};
const unable = { reason: prose(1000), evidence: line(300) };
const reconcile = { rule, sameAs: nullable(rule), reason: prose(1000) };

const service = value => value === 'service';
const theirs = value => member(value) || service(value);
const owner = value => value === 'owner';
const ruleBasis = exact({
  type: oneOf('rule'), path: value => pathProblem(value) === null && !value.endsWith('/'),
  line: positive, quote: prose(1000),
});
const reversibleBasis = exact({ type: oneOf('reversible'), undo: prose(1000) });
const basis = (value, at) => (value?.type === 'rule' ? ruleBasis : reversibleBasis)(value, at);

// kind: [subject, actor, fields]
const schemas = {
  repair_chain: [rule, theirs, {
    key, risk, episode: positive, reopens: nullable(rule), source: oneOf('verify', 'crew'), originalOwner: nullable(member),
    used: whole(0, 3), priorFailed: list(0, 6, failure, entry => entry),
  }],
  repair_link: [rule, theirs, null],
  repair_example: [rule, theirs, { name: caseName, outcome, evidence: line(300) }],
  repair_attempt: [rule, theirs, { n: positive, stage, assignee: member, replaces: nullable(member), pieces }],
  repair_diagnosis: [rule, member, { digest: sha, ...diagnosis }],
  repair_outcome: [rule, theirs, { n: positive, result, evidence: line(300), reason: nullable(prose(1000)) }],
  repair_uncertain: [rule, theirs, { candidates: list(1, 30, rule) }],
  repair_reconciled: [rule, member, { sameAs: reconcile.sameAs, reason: reconcile.reason }],
  repair_pending: [rule, theirs, { stage: oneOf('specialist'), shortfall: oneOf('total', 'minutes', 'tokens'), questionId: nullable(question) }],
  repair_hold: [rule, theirs, {
    generation: positive, reason: oneOf('specialist_failed', 'no_specialist', 'owner_attempt_failed'), questionId: question,
    question: prose(1000), options: list(0, 6, line(200)), remaining: list(0, MOST_CASES, caseName),
    // How many attempts were used; what each was is in its own records.
    attempts: count,
  }],
  repair_answer: [rule, owner, {
    questionId: question, generation: positive, operationId: nullable(uuid), answer: isAnswer, via: oneOf('host', 'terminal'),
  }],
  owner_question: [question, theirs, {
    generation: positive, kind: oneOf(...DECISION_KINDS, 'service'), prompt: prose(1000),
    recommendation: nullable(prose(1000)), options: list(0, 6, prose(200)),
    targets: list(1, 50, line(200)), dependants: list(0, 50, line(200)),
    evidence: list(0, 10, line(300)), basis: nullable(basis),
  }],
  owner_answer: [question, owner, {
    generation: positive, operationId: nullable(uuid), action: oneOf(...OWNER_ACTIONS),
    answer: isAnswer, via: oneOf('host', 'terminal'),
  }],
  owner_superseded: [question, theirs, { generation: positive, reason: prose(1000) }],
  recovery_scope: [value => value === 'board', service, {
    ready: count, held: count, holds: list(0, 30, exact({ ruleId: rule, pieces, dependants: pieces, free: pieces }), entry => entry.ruleId),
  }],
  ready_scope: [value => value === 'board', service, {
    // Why the round waits for the owner, with the questions that were put; null while it works.
    waiting: nullable(oneOf('answers', 'limit', 'service')), asked: list(0, MOST_REASONS, question), total: count,
    items: list(0, MOST_ITEMS, exact({
      id: unit, text: line(200), state: oneOf(...ITEM_STATES),
      questionIds: list(0, MOST_REASONS, question), ruleIds: list(0, MOST_REASONS, rule), after: list(0, MOST_REASONS, unit),
    }), entry => entry.id),
    budget: exact({ minutesUsed: count, minutesLimit: positive, tokensUsed: count, tokensLimit: nullable(positive), unknownTurns: count }),
  }],
};

function checkDetail(kind, value, at) {
  const shared = { version: oneOf(1), link, round: positive };
  // A link's value is checked by what it links.
  if (kind === 'repair_link') {
    const { version, link: scope, round, ...target } = value;
    exact(shared)({ version, link: scope, round }, at);
    linkTarget(target, at);
  } else exact({ ...shared, ...schemas[kind][2] })(value, at);
  if (kind === 'owner_question') {
    const technical = value.kind === 'technical';
    demand(technical === (value.basis !== null), `${at}.basis is required exactly for technical questions`);
    demand(!technical || value.recommendation !== null, `${at}.recommendation is required for technical questions`);
    demand(!value.targets.some(id => value.dependants.includes(id)), `${at}.targets and dependants must not overlap`);
    demand(value.kind !== 'service' || (value.targets.length === 1 && value.targets[0] === 'request'),
      `${at}.targets must be request for a service question`);
  }
  if (kind === 'ready_scope') {
    demand((value.waiting === null) === (value.asked.length === 0), `${at}.waiting is given exactly when questions were put`);
    demand(value.total >= value.items.length, `${at}.total must count every item`);
  }
  if (kind === 'owner_answer') {
    demand((value.operationId === null) === (value.via === 'terminal'), `${at}.operationId is required exactly for host answers`);
    demand(value.via === 'host' || value.action === 'answer', `${at}.action must be answer at the terminal`);
  }
}

export function detailOf(kind, fields) {
  demand(JOURNAL_KINDS.includes(kind), 'recovery record kind is invalid');
  demand(isObject(fields), `${kind} detail must be an object`);
  const value = { version: 1, ...fields };
  checkDetail(kind, value, kind);
  const detail = JSON.stringify(value);
  const limit = ['owner_question', READY_KIND].includes(kind) ? OWNER_QUESTION_DETAIL : STAFFING_DETAIL;
  demand(detail.length <= limit, `${kind} detail must not exceed ${limit} characters`);
  return detail;
}

export function checkedRecord(row) {
  const { kind, subject, actor } = row;
  const at = `events row ${row.id}: ${kind}`;
  demand(JOURNAL_KINDS.includes(kind), `${at} kind is invalid`);
  const [validSubject, validActor] = schemas[kind];
  demand(validSubject(subject), `${at} subject is invalid`);
  demand(validActor(actor), `${at} actor is invalid`);
  const value = eventData(row);
  demand(isObject(value), `${at} must be an object`);
  checkDetail(kind, value, at);
  return value;
}

const checked = (fields, label) => (value, at = label) => {
  exact(fields)(value, at);
  return value;
};
export const validateDiagnosis = checked({ rule, ...diagnosis }, 'diagnose');
export const validateUnable = checked(unable, 'unable');
export const validateReconcile = checked(reconcile, 'reconcile');

/** The parsed `REPAIR_RECOVERY` object of a brief. */
export const validateRecoveryLine = checked({
  version: oneOf(1), workflowRunId: uuid, objectiveId: uuid, stepIndex, attempt: positive,
  rules: list(0, 50, exact({
    key, checkIds: list(0, 50, checkId), issueIds: list(0, 50, sha), risk,
    cases: list(0, MOST_CASES, exact({ name: caseName, outcome }), entry => entry.name),
    prior: nullable(exact({ episode: positive, used: whole(0, 3), failed: list(0, 6, failure, entry => entry) })),
  }), entry => entry.key),
  verified: list(0, 100, key),
}, 'REPAIR_RECOVERY');
