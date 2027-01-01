import { checkedEstimate } from './staffing-estimate.mjs';

/** Read-only performance snapshots from the program and the HTTP API. */
import { recoveryProblem } from './objective-records.mjs';
import { isUuid } from './pipeline-definitions.mjs';

export const crewStatuses = Object.freeze([
  'preparing', 'working', 'asking', 'reporting', 'reported', 'paused', 'failed', 'finished',
]);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
export const isCrewRunId = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

function check(condition, field) {
  if (!condition) throw new Error('Invalid crew performance ' + field);
}

// Project only public fields. Extra program data must never reach the browser.
function checkedTotals(row, requireField) {
  const { tokens, costUsd } = row;
  const result = { tokens, costUsd };
  for (const key of ['closed', 'unresolved', 'failed', 'timedOut', 'stopped', 'limited',
    'effortMs', 'errorMs', 'tokenTurns', 'costTurns']) {
    requireField(count(row[key]), key);
    result[key] = row[key];
  }
  requireField(row.failed + row.timedOut + row.stopped + row.limited <= row.closed, 'closed');
  requireField(row.errorMs <= row.effortMs, 'errorMs');
  requireField(row.tokenTurns <= row.closed, 'tokenTurns');
  requireField(row.costTurns <= row.closed, 'costTurns');
  requireField(row.tokenTurns === 0 ? tokens === null : count(tokens), 'tokens');
  requireField(row.costTurns === 0 ? costUsd === null : Number.isFinite(costUsd) && costUsd >= 0, 'costUsd');
  return result;
}

function checkedRun(row, requireField) {
  const { id, phase, status, staffing, createdAt } = row;
  requireField(isCrewRunId(id), 'id');
  requireField(phase === null || (typeof phase === 'string' && phase.length > 0 && phase.length <= 2000
    && !/[\0\n\r]/.test(phase)), 'phase');
  requireField(crewStatuses.includes(status), 'status');
  requireField(['self', 'fixed'].includes(staffing), 'staffing');
  requireField(timestamp(createdAt), 'createdAt');
  const result = { id, phase, status, staffing, createdAt, ...checkedTotals(row, requireField) };
  for (const key of ['rounds', 'pieces', 'merged', 'repairs', 'releases', 'conflicts', 'checkFailures',
    'reopenings', 'finishRefusals', 'activeMs', 'parallelMs', 'peak']) {
    requireField(count(row[key]), key);
    result[key] = row[key];
  }
  requireField(row.rounds >= 1, 'rounds');
  requireField(row.merged <= row.pieces, 'merged');
  requireField(row.repairs <= row.pieces, 'repairs');
  requireField(row.activeMs <= row.effortMs, 'activeMs');
  requireField(row.parallelMs <= row.activeMs, 'parallelMs');
  requireField(row.peak <= row.closed, 'peak');
  return result;
}

const effortLevels = {
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  cursor: [],
  grok: ['low', 'medium', 'high', 'xhigh', 'max'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  opencode: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};

export const isCrewProvider = provider => typeof provider === 'string' && Object.hasOwn(effortLevels, provider);

function checkedMember(row, requireField) {
  const { crewRunId, workflowRunId, stepIndex, attempt, round, memberId, provider, model, effort } = row;
  requireField(isCrewRunId(crewRunId), 'crewRunId');
  requireField(workflowRunId === null || isUuid(workflowRunId), 'workflowRunId');
  requireField(workflowRunId === null ? stepIndex === null : count(stepIndex) && stepIndex <= 32, 'stepIndex');
  requireField(workflowRunId === null ? attempt === null : positive(attempt), 'attempt');
  requireField(positive(round), 'round');
  requireField(typeof memberId === 'string' && /^(m[1-9]\d*|reporter)$/.test(memberId), 'memberId');
  requireField(provider === null || isCrewProvider(provider), 'provider');
  requireField(provider === null ? model === null
    : typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model), 'model');
  requireField(effort === null || (provider !== null && effortLevels[provider].includes(effort)), 'effort');
  return { crewRunId, workflowRunId, stepIndex, attempt, round, memberId, provider, model, effort,
    ...checkedTotals(row, requireField) };
}

function checkedAssignment(row, requireField) {
  const result = checkedMember(row, requireField);
  for (const key of ['agent', 'team', 'originTeam']) {
    const id = row[key + 'Id'];
    const revision = row[key + 'Revision'];
    const name = row[key + 'Name'];
    requireField(id === null || (row.workflowRunId !== null && isUuid(id)
      && (key !== 'team' || row.agentId !== null)), key + 'Id');
    requireField(id === null ? revision === null : positive(revision), key + 'Revision');
    requireField(name === null || (id !== null && typeof name === 'string' && name.trim() !== ''
      && name.length <= 64 && !/[\x00-\x1f\x7f]/.test(name)), key + 'Name');
    result[key + 'Id'] = id;
    result[key + 'Revision'] = revision;
    result[key + 'Name'] = name;
  }
  return result;
}

export function checkedPage(value, project, identity) {
  check(object(value), 'response');
  check(timestamp(value.asOf), 'asOf');
  check(object(value.page), 'page');
  const { currentPage, size, totalElements, totalPages, hasNextPage } = value.page;
  check(count(currentPage) && currentPage <= 100000, 'page.currentPage');
  check(count(size) && size >= 1 && size <= 100, 'page.size');
  check(count(totalElements), 'page.totalElements');
  check(totalPages === Math.ceil(totalElements / size), 'page.totalPages');
  check(hasNextPage === (currentPage + 1 < totalPages), 'page.hasNextPage');
  const expected = Math.max(0, Math.min(size, totalElements - currentPage * size));
  check(Array.isArray(value.data) && value.data.length === expected, 'data');
  const data = Array.from(value.data, (row, index) => {
    check(object(row), `data[${index}]`);
    return project(row, (ok, field) => check(ok, `data[${index}].${field}`));
  });
  check(new Set(data.map(identity)).size === data.length, 'data ids');
  return { asOf: value.asOf, data, page: { currentPage, size, totalElements, totalPages, hasNextPage } };
}

const memberKey = row => JSON.stringify([row.crewRunId, row.round, row.memberId, row.workflowRunId,
  row.stepIndex, row.attempt, row.provider, row.model, row.effort]);
export const validateCrewPerformancePage = value => checkedPage(value, checkedRun, row => row.id);
export const validateCrewEffortSource = value => checkedPage(value, checkedMember, memberKey);
export const validateCrewEffortPage = value => checkedPage(value, checkedAssignment, memberKey);

const TURN_OUTCOMES = ['ok', 'failed', 'timed_out', 'stopped', 'usage_limit'];
const SHARED_FIGURES = ['none', 'tokens', 'cost', 'both'];
const MEMBER_WORK = ['piece', 'repair', 'split', 'reporter'];
const SESSION_KEY = /^[0-9a-f]{64}$/;

function checkedActivity(row, workflowRunId, requireField) {
  const { seq, phase, crewRunId, stepIndex, attempt, round, memberId, turn, provider, model, effort, work, sessionKey,
    startedAt, endedAt, outcome, inputTokens, outputTokens, costUsd, shared } = row;
  requireField(phase === 'opened' || phase === 'closed', 'phase');
  requireField(isCrewRunId(crewRunId), 'crewRunId');
  requireField(row.workflowRunId === workflowRunId, 'workflowRunId');
  requireField(count(stepIndex) && stepIndex <= 32, 'stepIndex');
  requireField(positive(attempt), 'attempt');
  requireField(positive(round), 'round');
  requireField(typeof memberId === 'string' && /^(m[1-9]\d*|reporter)$/.test(memberId), 'memberId');
  requireField(positive(turn), 'turn');
  requireField(provider === null || isCrewProvider(provider), 'provider');
  requireField(provider === null ? model === null
    : typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model), 'model');
  requireField(effort === null || (provider !== null && effortLevels[provider].includes(effort)), 'effort');
  requireField(work === null || MEMBER_WORK.includes(work), 'work');
  requireField(sessionKey === null || (typeof sessionKey === 'string' && SESSION_KEY.test(sessionKey)), 'sessionKey');
  requireField(timestamp(startedAt), 'startedAt');
  if (phase === 'opened') {
    for (const [key, value] of Object.entries({ endedAt, outcome, inputTokens, outputTokens, costUsd })) {
      requireField(value === null, key);
    }
  } else {
    requireField(timestamp(endedAt) && endedAt >= startedAt, 'endedAt');
    requireField(TURN_OUTCOMES.includes(outcome), 'outcome');
    requireField(inputTokens === null || count(inputTokens), 'inputTokens');
    requireField(outputTokens === null || count(outputTokens), 'outputTokens');
    requireField(costUsd === null || (Number.isFinite(costUsd) && costUsd >= 0), 'costUsd');
  }
  requireField(SHARED_FIGURES.includes(shared), 'shared');
  // The application outside the adapter names the run of members by its board.
  return { seq, phase, boardId: crewRunId, workflowRunId, stepIndex, attempt, round, memberId, turn, provider, model, effort, work,
    sessionKey, startedAt, endedAt, outcome, inputTokens, outputTokens, costUsd, shared };
}

const STAFFING_CODES = {
  recruit: ['gain'],
  wake: ['idle_peer'],
  attach: ['related_piece'],
  keep: ['not_open', 'uncovered', 'cycle', 'dependency', 'path_conflict', 'turn_limit', 'requester_free', 'no_basis', 'stale_estimate',
    'minutes_limit', 'token_usage_unknown', 'token_limit', 'active_limit', 'total_limit', 'usage_limit', 'no_gain'],
};
const STAFFING_RESULTS = ['merged', 'start_failed', 'released', 'cancelled'];
const matching = (pattern, value) => typeof value === 'string' && pattern.test(value);
const isPieceId = value => matching(/^P(0|[1-9]\d*)$/, value);
const isMemberId = value => matching(/^(m[1-9]\d*|reporter)$/, value);
const oneLine = (value, most) => typeof value === 'string' && value.trim() !== '' && value.length <= most && !/[\x00-\x1f\x7f]/.test(value);
const distinct = values => new Set(values).size === values.length;

function checkedStaffing(row, workflowRunId, requireField) {
  const { seq, at, phase, crewRunId, stepIndex, attempt, round, decisionId, requester, action, code, config, pieceId, memberId,
    withoutMs, withMs, gainMs, addedAgentMs, result, elapsedMs } = row;
  requireField(timestamp(at), 'at');
  requireField(phase === 'decided' || phase === 'observed', 'phase');
  requireField(isCrewRunId(crewRunId), 'crewRunId');
  requireField(row.workflowRunId === workflowRunId, 'workflowRunId');
  requireField(count(stepIndex) && stepIndex <= 32, 'stepIndex');
  requireField(positive(attempt), 'attempt');
  requireField(positive(round), 'round');
  requireField(matching(/^D[1-9]\d*$/, decisionId), 'decisionId');
  requireField(isMemberId(requester) || byService(requester), 'requester');
  requireField(typeof action === 'string' && Object.hasOwn(STAFFING_CODES, action), 'action');
  const staffs = action === 'recruit' || action === 'wake';
  // Only a member that was recruited or woken has something to observe.
  requireField(phase === 'decided' || staffs, 'action');
  requireField(STAFFING_CODES[action].includes(code), 'code');
  requireField(matching(/^[a-z0-9-]{1,32}$/, config) || (config === null && !staffs), 'config');
  requireField(isPieceId(pieceId), 'pieceId');
  requireField(action === 'keep' ? memberId === null
    : (isMemberId(memberId) && !(staffs && memberId === requester)) || (memberId === null && action === 'attach'), 'memberId');
  requireField(row.estimate === null ? !staffs : action !== 'attach', 'estimate');
  const estimate = row.estimate === null ? null : checkedEstimate(row.estimate, requireField);
  if ([withoutMs, withMs, gainMs, addedAgentMs].every(value => value === null)) {
    requireField(!staffs, 'gainMs');
  } else {
    requireField(count(withoutMs) && action !== 'attach', 'withoutMs');
    requireField(count(withMs), 'withMs');
    requireField(Number.isSafeInteger(gainMs) && gainMs === withoutMs - withMs && (!staffs || gainMs > 0)
      && (code !== 'no_gain' || gainMs <= 0), 'gainMs');
    requireField(count(addedAgentMs), 'addedAgentMs');
  }
  requireField(phase === 'decided' ? result === null : STAFFING_RESULTS.includes(result), 'result');
  requireField(phase === 'decided' ? elapsedMs === null : count(elapsedMs), 'elapsedMs');
  // The application outside the adapter names the run of members by its board.
  return { seq, at, phase, boardId: crewRunId, workflowRunId, stepIndex, attempt, round, decisionId, requester, action, code, config, pieceId,
    memberId, estimate, withoutMs, withMs, gainMs, addedAgentMs, result, elapsedMs };
}

/** One page of a journal of the program, read on from `afterSeq`. Its rows are numbered upwards. */
function checkedJournalPage(name, value, { workflowRunId, afterSeq, size }, project) {
  const field = part => `${name} ${part}`;
  check(object(value), field('response'));
  check(timestamp(value.asOf), field('asOf'));
  check(value.afterSeq === afterSeq, field('afterSeq'));
  check(count(value.throughSeq) && value.throughSeq >= afterSeq, field('throughSeq'));
  check(typeof value.hasMore === 'boolean', field('hasMore'));
  check(Array.isArray(value.data) && value.data.length <= size && (!value.hasMore || value.data.length > 0), field('data'));
  let previous = afterSeq;
  const data = value.data.map((row, index) => {
    const at = field(`data[${index}]`);
    check(object(row), at);
    check(count(row.seq) && row.seq > previous && row.seq <= value.throughSeq, at + '.seq');
    previous = row.seq;
    return project(row, workflowRunId, (ok, part) => check(ok, `${at}.${part}`), at);
  });
  return { asOf: value.asOf, afterSeq, throughSeq: value.throughSeq, hasMore: value.hasMore, data };
}

/** One page of ordered member activity of a workflow run, from the program. */
export const validateCrewActivityPage = (value, request) => checkedJournalPage('activity', value, request, checkedActivity);

/** One page of the staffing decisions of a workflow run and what came of them, from the program. */
export function validateCrewStaffingPage(value, request) {
  const page = checkedJournalPage('staffing', value, request, checkedStaffing);
  const seen = new Set();
  page.data.forEach(({ boardId, decisionId, phase }, index) => {
    const key = [boardId, decisionId, phase].join(' ');
    check(!seen.has(key), `staffing data[${index}].decisionId`);
    seen.add(key);
  });
  return page;
}

// The application validates the CLI wire format without importing the board package.
const reuseId = prefix => value => matching(new RegExp(`^${prefix}[1-9]\\d*$`), value);
const hypothesisId = reuseId('H');
const evidenceId = reuseId('E');
const stopId = reuseId('S');
const checkId = reuseId('C');
const nullable = validate => (value, at) => value === null || validate(value, at);
const options = (...choices) => value => choices.includes(value);
const line = length => value => oneLine(value, length);
const hex = value => matching(/^[0-9a-f]{64}$/, value);
const gitHash = value => matching(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, value);
const key = value => matching(/^[a-z][a-z0-9-]{0,63}$/, value);
const flag = value => typeof value === 'boolean';
const file = value => typeof value === 'string' && value.length <= 2000 && value.trim() !== ''
  && !/[\x00-\x1f\x7f]/.test(value) && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
const pathEntry = value => value === './' || (typeof value === 'string' && value.length <= 512
  && !/[*?\\]/.test(value) && file(value.endsWith('/') ? value.slice(0, -1) : value));
const array = (test, max = Infinity, min = 0) => value => Array.isArray(value) && value.length >= min && value.length <= max
  && distinct(value) && value.every(test);

function wireFields(fields) {
  return (value, at) => {
    const field = name => `${at}.${name}`;
    check(object(value), at);
    for (const [name, valid] of Object.entries(fields)) {
      check(Object.hasOwn(value, name) && valid(value[name], field(name)), field(name));
    }
    check(Object.keys(value).length === Object.keys(fields).length, at);
    return true;
  };
}

const symptoms = (min = 0) => array(value => matching(/^T[1-9]\d*(?:\.[a-z][a-z0-9-]{0,63})?$/, value), 10, min);
const probe = wireFields({ file: pathEntry, name: line(300) });
const hypothesis = wireFields({
  cause: wireFields({ key, claim: line(300) }), symptoms: symptoms(1), prediction: line(300), probe, control: probe,
  falsifier: line(300), stop: line(300), purpose: options('cause', 'control'), paths: array(pathEntry, 40, 1),
  separate: nullable(wireFields({ from: hypothesisId, prerequisite: line(300) })),
});
const bases = {
  contrast: wireFields({ kind: options('contrast'), failing: checkId, control: checkId }),
  trace: wireFields({ kind: options('trace'), receipt: checkId, rulesOut: array(hypothesisId, 10) }),
  correlation: wireFields({ kind: options('correlation') }),
  assertion: wireFields({ kind: options('assertion') }),
};
const evidence = wireFields({
  hypothesis: hypothesisId, relation: options('supports', 'contradicts', 'inconclusive'), explains: symptoms(),
  basis: (value, at) => object(value) && Object.hasOwn(bases, value.kind) && bases[value.kind](value, at),
  observation: line(500), paths: array(pathEntry, 10),
});
const focusedRequest = wireFields({
  runner: options('node', 'vitest', 'pytest'), cwd: value => pathEntry(value) && value.endsWith('/'),
  file: pathEntry, name: line(300), risk: key, purpose: options('focused', 'repeat'),
  reason: nullable(line(300)), reads: array(pathEntry, 20),
});
const identity = wireFields({
  tree: gitHash, material: hex, base: gitHash, test: hex, fixtures: hex, configuration: hex,
  toolchain: hex, environment: hex, dependencies: nullable(hex), map: nullable(array(file)), risk: key, coverage: hex,
});
const changed = array(options('test', 'fixture', 'dependency', 'configuration', 'toolchain', 'environment', 'risk', 'coverage', 'base', 'dependency_map'));
const comparison = wireFields({ from: hex, to: hex, files: array(file), digest: hex });
const byService = options('service');
const reuseBodies = {
  hypothesis: [hypothesisId, isMemberId, wireFields({ pieceId: isPieceId, hypothesis })],
  hypothesis_state: [hypothesisId, actor => byService(actor) || isMemberId(actor), wireFields({
    state: options('open', 'confirmed', 'refuted', 'inconclusive', 'redundant'), generation: positive,
    evidenceId: nullable(evidenceId), by: nullable(hypothesisId), explains: symptoms(),
  })],
  evidence: [evidenceId, isMemberId, wireFields({
    evidence, digest: hex, ok: flag,
    reason: options('contrast', 'trace', 'unproven', 'missing_receipt', 'unstable', 'wrong_result', 'wrong_case', 'different_inputs', 'competing'),
  })],
  stop_requested: [stopId, isMemberId, wireFields({
    memberId: isMemberId, turn: positive, pieceId: isPieceId, generation: positive, hypothesisId: nullable(hypothesisId), by: hypothesisId,
  })],
  stop_unconfirmed: [stopId, byService, wireFields({ reason: line(300), elapsedMs: count })],
  stop_confirmed: [stopId, byService, wireFields({
    via: options('no_turn', 'turn_ended', 'restart'), elapsedMs: count, tailTokens: nullable(count),
  })],
  piece_cancelled: [isPieceId, isMemberId, wireFields({
    memberId: nullable(isMemberId), generation: count, hypothesisId, by: hypothesisId,
  })],
  assumption: [isPieceId, isMemberId, wireFields({ hypothesisId })],
  check_run: [checkId, isMemberId, wireFields({
    request: focusedRequest, key: hex, identity, why: options('first', 'repeat', 'invalidated', 'no_credit'), previous: nullable(checkId), changed,
  })],
  check_result: [checkId, byService, wireFields({
    result: options('pass', 'fail', 'skip', 'error', 'interrupted'), exitCode: nullable(Number.isSafeInteger),
    durationMs: nullable(count), stable: flag,
  })],
  check_use: [checkId, isMemberId, wireFields({
    how: options('reused', 'attached', 'stale'), changed, comparison: nullable(comparison),
  })],
};

function checkedReuse(row, runId, requireField, label) {
  const { seq, at, kind, subject, actor, crewRunId, workflowRunId, stepIndex, attempt, round, body } = row;
  requireField(timestamp(at), 'at');
  requireField(typeof kind === 'string' && Object.hasOwn(reuseBodies, kind), 'kind');
  const [validSubject, validActor, validBody] = reuseBodies[kind];
  requireField(validSubject(subject), 'subject');
  requireField(validActor(actor), 'actor');
  requireField(isCrewRunId(crewRunId), 'crewRunId');
  requireField(workflowRunId === runId, 'workflowRunId');
  requireField(count(stepIndex) && stepIndex <= 32, 'stepIndex');
  requireField(positive(attempt), 'attempt');
  requireField(positive(round), 'round');
  validBody(body, `${label}.body`);
  if (kind === 'check_result') requireField(body.durationMs !== null || body.result === 'interrupted', 'body.durationMs');
  if (kind === 'check_use') requireField(body.how === 'stale' || body.changed.length === 0, 'body.changed');
  if (kind === 'evidence') requireField(body.ok === ['contrast', 'trace'].includes(body.reason), 'body.reason');
  return { seq, at, kind, subject, actor, boardId: crewRunId, workflowRunId, stepIndex, attempt, round, body };
}

export function validateCrewReusePage(value, request) {
  const page = checkedJournalPage('reuse', value, request, checkedReuse);
  check(page.throughSeq === (page.data.at(-1)?.seq ?? page.afterSeq), 'reuse throughSeq');
  check(!page.hasMore || page.data.length === request.size, 'reuse hasMore');
  return page;
}

function checkedRecovery(row, runId, requireField) {
  const { seq, at, kind, subject, actor, crewRunId, workflowRunId, stepIndex, attempt, round } = row;
  requireField(timestamp(at), 'at');
  requireField(isCrewRunId(crewRunId), 'crewRunId');
  requireField(workflowRunId === runId, 'workflowRunId');
  requireField(count(stepIndex) && stepIndex <= 32, 'stepIndex');
  requireField(positive(attempt), 'attempt');
  requireField(positive(round), 'round');
  let { body } = row;
  if (kind === 'repair_chain' && object(body)) {
    // The application calls the run of members a board, also as the source of a rule.
    requireField(body.source !== 'board', 'body.source');
    if (body.source === 'crew') body = { ...body, source: 'board' };
  }
  const wrong = recoveryProblem({ kind, subject, actor, body });
  requireField(wrong === null, wrong);
  return { seq, at, kind, subject, actor, boardId: crewRunId, workflowRunId, stepIndex, attempt, round, body };
}

/** One page of the repair records of a workflow run, from the program. */
export function validateCrewRecoveryPage(value, request) {
  const page = checkedJournalPage('recovery', value, request, checkedRecovery);
  check(page.throughSeq === (page.data.at(-1)?.seq ?? page.afterSeq), 'recovery throughSeq');
  return page;
}

/** What the program did with an answer of the owner to a question about a repair. */
export function validateCrewRecoveryReply(value) {
  if (!object(value)) throw new Error('crew recovery-answer: invalid reply');
  const { state, reason } = value;
  if (!['applied', 'replayed', 'offline', 'conflict'].includes(state)) throw new Error('crew recovery-answer: invalid state');
  if (reason !== null && (typeof reason !== 'string' || reason.trim() === '')) throw new Error('crew recovery-answer: invalid reason');
  return { state, reason };
}
