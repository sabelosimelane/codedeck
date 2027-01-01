/**
 * The journal of staffing decisions: one event for each decision, and at most one for what came of a
 * member that was recruited or woken. Every field is checked when it is written and when it is read.
 */
import { validateEstimate } from '../admission.js';
import { demand, isObject } from '../guard.js';
import { eventData } from './accountability.js';
import { PATTERNS, STAFFING_DETAIL } from './rows.js';

export const DECISION = 'staffing_decision';
export const OUTCOME = 'staffing_outcome';

const VERSION = 1;
const SUBJECT = /^D[1-9]\d*$/;
const CONFIG = /^[a-z0-9-]{1,32}$/;
const CODES = {
  recruit: ['gain'],
  wake: ['idle_peer'],
  attach: ['related_piece'],
  keep: ['not_open', 'uncovered', 'cycle', 'dependency', 'path_conflict', 'turn_limit', 'requester_free', 'no_basis', 'stale_estimate',
    'minutes_limit', 'token_usage_unknown', 'token_limit', 'active_limit', 'total_limit', 'usage_limit', 'no_gain'],
};
const RESULTS = ['merged', 'start_failed', 'released', 'cancelled'];
const DECISION_FIELDS = ['version', 'link', 'round', 'action', 'code', 'config', 'pieceId', 'memberId', 'requestDigest', 'boardDigest',
  'estimate', 'withoutMs', 'withMs', 'gainMs', 'addedAgentMs'];
const OUTCOME_FIELDS = ['version', 'result', 'elapsedMs'];
const PROJECTION = ['withoutMs', 'withMs', 'gainMs', 'addedAgentMs'];

const whole = (value, least) => Number.isSafeInteger(value) && value >= least;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
export const staffs = action => action === 'recruit' || action === 'wake';

function checkFields(value, fields, label) {
  demand(isObject(value), `${label} detail must be an object`);
  for (const field of fields) demand(Object.hasOwn(value, field), `${label} ${field} is missing`);
  demand(Object.keys(value).length === fields.length, `${label} detail must have no other fields`);
  demand(value.version === VERSION, `${label} version must be ${VERSION}`);
}

function checkLink(link, label) {
  if (link === null) return;
  demand(isObject(link) && Object.keys(link).length === 3, `${label} link must have three fields or be null`);
  demand(matches(PATTERNS.uuid, link.workflowRunId), `${label} link.workflowRunId must be a UUID`);
  demand(whole(link.stepIndex, 0) && link.stepIndex <= 32, `${label} link.stepIndex must be a whole number from 0 to 32`);
  demand(whole(link.attempt, 1), `${label} link.attempt must be a whole number of at least 1`);
}

function checkProjection(value, label) {
  const { action, code, withoutMs, withMs, gainMs } = value;
  if (PROJECTION.every(field => value[field] === null)) {
    demand(!staffs(action), `${label} gainMs must be set for ${action}`);
    return;
  }
  demand(action !== 'attach', `${label} withoutMs, withMs, gainMs and addedAgentMs must be null for attach`);
  for (const field of ['withoutMs', 'withMs', 'addedAgentMs']) demand(whole(value[field], 0), `${label} ${field} must be a whole number of at least 0`);
  demand(Number.isSafeInteger(gainMs) && gainMs === withoutMs - withMs, `${label} gainMs must be withoutMs less withMs`);
  if (staffs(action)) demand(gainMs > 0, `${label} gainMs must be above 0 for ${action}`);
  if (code === 'no_gain') demand(gainMs <= 0, `${label} gainMs must not be above 0 for no_gain`);
}

function checkDecision(value, label) {
  checkFields(value, DECISION_FIELDS, label);
  const { link, round, action, code, config, pieceId, memberId, estimate } = value;
  checkLink(link, label);
  demand(whole(round, 1), `${label} round must be a whole number of at least 1`);
  demand(typeof action === 'string' && Object.hasOwn(CODES, action), `${label} action must be one of ${Object.keys(CODES).join(', ')}`);
  demand(CODES[action].includes(code), `${label} code must be one of ${action}`);
  demand(matches(CONFIG, config) || (config === null && !staffs(action)), `${label} config must be the name of a member of the profile`);
  demand(matches(PATTERNS.piece, pieceId), `${label} pieceId must be the id of a piece`);
  if (action === 'keep') demand(memberId === null, `${label} memberId must be null for keep`);
  else demand(matches(PATTERNS.member, memberId) || (memberId === null && action === 'attach'), `${label} memberId must be the id of a member`);
  for (const field of ['requestDigest', 'boardDigest']) demand(matches(PATTERNS.sha256, value[field]), `${label} ${field} must be a SHA-256`);
  if (action === 'attach') demand(estimate === null, `${label} estimate must be null for attach`);
  else if (estimate !== null || staffs(action)) validateEstimate(estimate, `${label} estimate`);
  checkProjection(value, label);
  return value;
}

function checkOutcome(value, label) {
  checkFields(value, OUTCOME_FIELDS, label);
  demand(RESULTS.includes(value.result), `${label} result must be one of ${RESULTS.join(', ')}`);
  demand(whole(value.elapsedMs, 0), `${label} elapsedMs must be a whole number of at least 0`);
  return value;
}

/** One order of the fields, whatever order the caller has. */
function written(kind, names, check, fields) {
  demand(isObject(fields), `${kind} detail must be an object`);
  const given = check({ version: VERSION, ...fields }, kind);
  const detail = JSON.stringify(Object.fromEntries(names.map(name => [name, given[name]])));
  demand(detail.length <= STAFFING_DETAIL, `${kind} detail must not exceed ${STAFFING_DETAIL} characters`);
  return detail;
}

export const decisionDetail = fields => written(DECISION, DECISION_FIELDS, checkDecision, fields);
export const outcomeDetail = fields => written(OUTCOME, OUTCOME_FIELDS, checkOutcome, fields);

function checkEvent(event, kind) {
  demand(isObject(event) && event.kind === kind, `expected an event of kind ${kind}`);
  const label = `events row ${event.id}: ${kind}`;
  demand(matches(SUBJECT, event.subject), `${label} subject must be the id of a decision`);
  return label;
}

export function checkedDecision(event) {
  const label = checkEvent(event, DECISION);
  demand(event.actor === 'service' || matches(PATTERNS.member, event.actor), `${label} actor must be a member or service`);
  const value = checkDecision(eventData(event), label);
  demand(!staffs(value.action) || value.memberId !== event.actor, `${label} memberId must not be the member that asked`);
  return value;
}

export function checkedOutcome(event) {
  const label = checkEvent(event, OUTCOME);
  demand(event.actor === 'service', `${label} actor must be the service`);
  return checkOutcome(eventData(event), label);
}
