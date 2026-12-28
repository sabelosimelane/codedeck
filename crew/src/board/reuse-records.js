/** Investigation, cancellation and focused check records carried by the board event journal. */
import { validateCheck } from '../check-identity.js';
import { demand, isObject } from '../guard.js';
import { validateEvidence, validateHypothesis } from '../investigation.js';
import { eventData } from './accountability.js';
import { changedFile } from './paths.js';
import { PATTERNS, REUSE_KINDS, STAFFING_DETAIL } from './rows.js';

export const KINDS = REUSE_KINDS;

const whole = minimum => value => Number.isSafeInteger(value) && value >= minimum;
const matching = pattern => value => typeof value === 'string' && pattern.test(value);
const oneOf = (...choices) => value => choices.includes(value);
const nullable = check => (value, at) => value === null || check(value, at);
const list = (check, maximum = Infinity) => value => Array.isArray(value) && value.length <= maximum
  && new Set(value).size === value.length && value.every(check);
const line = maximum => value => typeof value === 'string' && value.length <= maximum && value.trim() !== ''
  && !/[\x00-\x1f\x7f]/.test(value);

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
const hId = matching(/^H[1-9]\d*$/);
const eId = matching(/^E[1-9]\d*$/);
const sId = matching(/^S[1-9]\d*$/);
const cId = matching(/^C[1-9]\d*$/);
const member = matching(PATTERNS.member);
const pieceId = matching(PATTERNS.piece);
const digest = matching(PATTERNS.sha256);
const git = matching(PATTERNS.git);
const bool = oneOf(true, false);
const symptom = matching(/^T[1-9]\d*(?:\.[a-z][a-z0-9-]{0,63})?$/);
const changed = list(oneOf('test', 'fixture', 'dependency', 'configuration', 'toolchain', 'environment', 'risk', 'coverage', 'base', 'dependency_map'));
const link = nullable(exact({
  workflowRunId: matching(PATTERNS.uuid), stepIndex: value => count(value) && value <= 32, attempt: positive,
}));
const identity = exact({
  tree: git, material: digest, base: git, test: digest, fixtures: digest, configuration: digest,
  toolchain: digest, environment: digest, dependencies: nullable(digest), map: nullable(list(changedFile)),
  risk: matching(/^[a-z][a-z0-9-]{0,63}$/), coverage: digest,
});
const comparison = nullable(exact({ from: digest, to: digest, files: list(changedFile), digest }));
const service = oneOf('service');
const memberOrService = actor => service(actor) || member(actor);
const schemas = {
  hypothesis: [hId, member, { pieceId, hypothesis: validateHypothesis }],
  hypothesis_state: [hId, memberOrService, {
    state: oneOf('open', 'confirmed', 'refuted', 'inconclusive', 'redundant'), generation: positive,
    evidenceId: nullable(eId), by: nullable(hId), explains: list(symptom, 10),
  }],
  evidence: [eId, member, {
    evidence: validateEvidence, digest, ok: bool,
    reason: oneOf('contrast', 'trace', 'unproven', 'missing_receipt', 'unstable', 'wrong_result', 'wrong_case', 'different_inputs', 'competing'),
  }],
  stop_requested: [sId, member, { memberId: member, turn: positive, pieceId, generation: positive, hypothesisId: nullable(hId), by: hId }],
  stop_unconfirmed: [sId, service, { reason: line(300), elapsedMs: count }],
  stop_confirmed: [sId, service, { via: oneOf('no_turn', 'turn_ended', 'restart'), elapsedMs: count, tailTokens: nullable(count) }],
  piece_cancelled: [pieceId, member, { memberId: nullable(member), generation: count, hypothesisId: hId, by: hId }],
  assumption: [pieceId, member, { hypothesisId: hId }],
  check_run: [cId, member, {
    request: validateCheck, key: digest, identity, why: oneOf('first', 'repeat', 'invalidated', 'no_credit'), previous: nullable(cId), changed,
  }],
  check_result: [cId, service, {
    result: oneOf('pass', 'fail', 'skip', 'error', 'interrupted'), exitCode: nullable(Number.isSafeInteger),
    durationMs: nullable(count), stable: bool,
  }],
  check_use: [cId, member, { how: oneOf('reused', 'attached', 'stale'), changed, comparison }],
};

function checkDetail(kind, value, at) {
  exact({ version: oneOf(1), link, round: positive, ...schemas[kind][2] })(value, at);
  if (kind === 'evidence') {
    demand(value.ok === ['contrast', 'trace'].includes(value.reason), `${at}.reason does not match ok`);
  }
  if (kind === 'check_result') {
    demand(value.durationMs !== null || value.result === 'interrupted', `${at}.durationMs must be known except for an interrupted check`);
  }
  if (kind === 'check_use') {
    demand(value.how === 'stale' || value.changed.length === 0, `${at}.changed must be empty for a reused or attached check`);
  }
}

export function detailOf(kind, fields) {
  demand(KINDS.includes(kind), 'reuse record kind is invalid');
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
  checkDetail(kind, value, at);
  return value;
}
