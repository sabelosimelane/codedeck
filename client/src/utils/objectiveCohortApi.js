import { isRunRequestId, isUuid } from '../../../shared/pipeline-definitions.mjs';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const duration = (value) => Number.isFinite(value) && value >= 0;
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const timestamp = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value));

function check(valid, field) {
  if (!valid) throw new TypeError('Invalid objective cohort field ' + field);
}

function checkCounts(value, path, fields) {
  check(object(value), path);
  for (const field of fields) check(count(value[field]), path + '.' + field);
}

function checkCoverage(value, path) {
  checkCounts(value, path, ['observed', 'eligible']);
  check(value.observed <= value.eligible, path + '.observed');
}

function checkOutcome(outcome, path) {
  check(object(outcome), path);
  const { verification, owner, reopenings } = outcome;
  check(object(verification), path + '.verification');
  check(verification.id === null || text(verification.id), path + '.verification.id');
  check(['verified', 'deferred', 'blocked', 'none'].includes(verification.status), path + '.verification.status');
  check(verification.at === null || timestamp(verification.at), path + '.verification.at');
  check(
    verification.candidateDigest === null ||
      (typeof verification.candidateDigest === 'string' && /^[a-f0-9]{64}$/i.test(verification.candidateDigest)),
    path + '.verification.candidateDigest',
  );
  check(object(owner), path + '.owner');
  check(['accepted', 'withdrawn', 'unknown'].includes(owner.decision), path + '.owner.decision');
  check(owner.at === null || timestamp(owner.at), path + '.owner.at');
  check(owner.reason === null || text(owner.reason), path + '.owner.reason');
  check(Array.isArray(reopenings), path + '.reopenings');
  for (const [index, reopening] of reopenings.entries()) {
    const entry = path + '.reopenings[' + index + ']';
    check(object(reopening), entry);
    check(text(reopening.id), entry + '.id');
    check(isUuid(reopening.sourceRun), entry + '.sourceRun');
    check(timestamp(reopening.at), entry + '.at');
    check(['low', 'medium', 'high', 'critical'].includes(reopening.severity), entry + '.severity');
  }
}

function checkObjective(row, path) {
  checkCounts(row, path, ['required', 'verified', 'missed', 'unverified']);
  check(row.runId === null || isUuid(row.runId), path + '.runId');
  check(row.runId === null ? isRunRequestId(row.objectiveId) : isUuid(row.objectiveId), path + '.objectiveId');
  check(Array.isArray(row.runIds), path + '.runIds');
  for (const [index, id] of row.runIds.entries()) check(isUuid(id), path + '.runIds[' + index + ']');
  check(text(row.project), path + '.project');
  check(['work', 'eval'].includes(row.purpose), path + '.purpose');
  check(timestamp(row.registeredAt), path + '.registeredAt');
  check(timestamp(row.asOf), path + '.asOf');
  check([null, 'phase', 'whole_change'].includes(row.scope), path + '.scope');
  check(count(row.scopeRevision), path + '.scopeRevision');
  check(['open', 'complete', 'failed', 'stopped', 'refused'].includes(row.state), path + '.state');
  check(row.ready === null, path + '.ready');
  check(row.held === null, path + '.held');
  for (const key of ['activeMs', 'agentMs', 'ownerWaitMs']) check(duration(row[key]), path + '.' + key);
  check(row.wallMs === null || duration(row.wallMs), path + '.wallMs');
  check(object(row.roles), path + '.roles');
  for (const role of ['implementation', 'verification', 'diagnosis', 'coordination', 'setup']) {
    check(duration(row.roles[role]), path + '.roles.' + role);
  }
  for (const name of ['timingCoverage', 'tokenCoverage', 'costCoverage']) {
    checkCoverage(row[name], path + '.' + name);
  }
  check(row.totalTokens === null || count(row.totalTokens), path + '.totalTokens');
  check(Array.isArray(row.costs), path + '.costs');
  for (const [index, cost] of row.costs.entries()) {
    const entry = path + '.costs[' + index + ']';
    check(object(cost), entry);
    check(typeof cost.currency === 'string' && /^[A-Z]{3}$/.test(cost.currency), entry + '.currency');
    check(duration(cost.amount), entry + '.amount');
  }
  check(typeof row.complete === 'boolean', path + '.complete');
  checkOutcome(row.outcome, path + '.outcome');
}

function validateCohort(body) {
  check(object(body), 'response');
  check(timestamp(body.asOf), 'asOf');
  check(count(body.windowDays) && body.windowDays <= 365, 'windowDays');
  const { summary, data, page } = body;
  checkCounts(summary, 'summary', [
    'eligible', 'verified', 'ownerAccepted', 'ownerWithdrawn', 'ownerUnknown', 'reopened', 'unfinished', 'unsuccessful',
  ]);
  checkCounts(summary.items, 'summary.items', ['met', 'missed', 'unverified']);
  check(duration(summary.agentMs), 'summary.agentMs');
  check(duration(summary.activeMs), 'summary.activeMs');
  checkCoverage(summary.timingCoverage, 'summary.timingCoverage');
  checkCoverage(summary.tokenCoverage, 'summary.tokenCoverage');
  check(summary.totalTokens === null || count(summary.totalTokens), 'summary.totalTokens');
  const { ratio } = summary;
  checkCounts(ratio, 'summary.ratio', ['denominator', 'eligible', 'mature']);
  check(['complete', 'undefined', 'incomplete', 'immature'].includes(ratio.status), 'summary.ratio.status');
  check(ratio.status !== 'complete' || ratio.denominator > 0, 'summary.ratio.denominator');
  check(duration(ratio.numeratorMs), 'summary.ratio.numeratorMs');
  check(ratio.status === 'complete' ? duration(ratio.agentMsPerAccepted) : ratio.agentMsPerAccepted === null,
    'summary.ratio.agentMsPerAccepted');
  check(Array.isArray(data), 'data');
  for (const [index, row] of data.entries()) checkObjective(row, 'data[' + index + ']');
  checkCounts(page, 'page', ['currentPage', 'size', 'totalElements', 'totalPages']);
  check(page.size >= 1 && page.size <= 100, 'page.size');
  check(page.totalPages === Math.ceil(page.totalElements / page.size), 'page.totalPages');
  check(page.hasNextPage === (page.currentPage + 1 < page.totalPages), 'page.hasNextPage');
  return body;
}

export async function objectiveCohort({ workflowId, purpose = 'work', page, size, signal }) {
  const query = new URLSearchParams({ purpose, page, size, sort: 'registeredAt,desc' });
  if (workflowId) query.set('workflowId', workflowId);
  const response = await fetch('/api/pipelines/improvements/objectives?' + query, { signal });
  const body = await response.json();
  if (!response.ok) {
    const detail = text(body?.detail) ? body.detail : 'Objective cohort request failed (' + response.status + ')';
    throw Object.assign(new Error(detail), { status: response.status });
  }
  return validateCohort(body);
}
