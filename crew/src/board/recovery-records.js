/**
 * The repair ledger as the board journal carries it, and the line the host puts in a brief.
 * Every field is checked when it is written and when it is read.
 */
import { demand, isObject } from '../guard.js';
import { eventData } from './accountability.js';
import { PATTERNS, RECOVERY_KINDS, STAFFING_DETAIL } from './rows.js';

export const KINDS = RECOVERY_KINDS;
/** What an owner may answer: escaped, it still fits a detail. */
export const MOST_ANSWER = 2000;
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
  recovery_scope: [value => value === 'board', service, {
    ready: count, held: count, holds: list(0, 30, exact({ ruleId: rule, pieces, dependants: pieces, free: pieces }), entry => entry.ruleId),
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
}

export function detailOf(kind, fields) {
  demand(KINDS.includes(kind), 'recovery record kind is invalid');
  demand(isObject(fields), `${kind} detail must be an object`);
  const value = { version: 1, ...fields };
  checkDetail(kind, value, kind);
  const detail = JSON.stringify(value);
  demand(detail.length <= STAFFING_DETAIL, `${kind} detail must not exceed ${STAFFING_DETAIL} characters`);
  return detail;
}

export function checkedRecord(row) {
  const { kind, subject, actor } = row;
  const at = `events row ${row.id}: ${kind}`;
  demand(KINDS.includes(kind), `${at} kind is invalid`);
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
