/** Read-only performance snapshots from the program and the HTTP API. */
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

export const effortLevels = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  opencode: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
};

function checkedMember(row, requireField) {
  const { crewRunId, workflowRunId, stepIndex, attempt, round, memberId, provider, model, effort } = row;
  requireField(isCrewRunId(crewRunId), 'crewRunId');
  requireField(workflowRunId === null || isUuid(workflowRunId), 'workflowRunId');
  requireField(workflowRunId === null ? stepIndex === null : count(stepIndex) && stepIndex <= 32, 'stepIndex');
  requireField(workflowRunId === null ? attempt === null : positive(attempt), 'attempt');
  requireField(positive(round), 'round');
  requireField(typeof memberId === 'string' && /^(m[1-9]\d*|reporter)$/.test(memberId), 'memberId');
  requireField(provider === null || (typeof provider === 'string' && Object.hasOwn(effortLevels, provider)), 'provider');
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
