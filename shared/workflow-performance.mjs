import { STOP_REASONS } from './resume-cause.mjs';
import { isUuid } from './pipeline-definitions.mjs';

// Ordered by dashboard priority.
export const performanceLevels = Object.freeze(['action', 'watch', 'deferred', 'learning', 'stable']);

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const duration = (value) => Number.isFinite(value) && value >= 0;
const timestamp = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
  Number.isFinite(Date.parse(value));
const statuses = [
  'pending',
  'running',
  'needs_input',
  'limit_paused',
  'awaiting_approval',
  'interrupted',
  'stopped',
  'error',
  'complete',
];

function check(valid, field) {
  if (!valid) throw new TypeError('Invalid workflow performance field ' + field);
}

export function validatePerformanceCard(card, { period = false } = {}) {
  check(object(card), 'card');
  check(isUuid(card.workflowId), 'workflowId');
  check(['delivery', 'report', 'replay', 'evaluation'].includes(card.mode), 'mode');
  for (const field of ['findings', 'openExceptions', 'resolvedExceptions']) check(count(card[field]), field);
  check(typeof card.currentRevision === 'boolean', 'currentRevision');
  check(Array.isArray(card.incidents), 'incidents');
  for (const item of card.incidents) {
    check(object(item), 'incidents entry');
    check(isUuid(item.runId), 'incidents.runId');
    for (const field of ['step', 'reason', 'action']) check(text(item[field]), 'incidents.' + field);
    check(
      ['provider', 'agent', 'workflow', 'infrastructure', 'verification', 'owner'].includes(item.cause),
      'incidents.cause',
    );
    check(typeof item.live === 'boolean', 'incidents.live');
  }
  check(count(card.revision) && card.revision > 0, 'revision');
  check(['work', 'eval'].includes(card.purpose), 'purpose');
  check(text(card.name) && card.name.length <= 64, 'name');
  for (const key of [
    'total',
    'active',
    'waiting',
    'interrupted',
    'userStops',
    'settled',
    'completed',
    'verified',
    'risks',
    'unknown',
    'timed',
    'looped',
  ]) {
    check(count(card[key]), key);
  }
  check(card.active + card.waiting + card.interrupted + card.userStops + card.settled <= card.total, 'total');
  check(period || card.settled <= 10, 'settled');
  check(card.completed <= card.settled, 'completed');
  check(card.verified + card.risks + card.unknown === card.completed, 'verified/risks/unknown');
  check(card.looped <= card.settled, 'looped');
  check(card.timed <= card.completed, 'timed');
  for (const key of ['medianActiveMs', 'medianWaitMs']) {
    check(card.timed ? duration(card[key]) : card[key] === null, key);
  }
  check(card.baselineMs === null || (card.timed >= 5 && duration(card.baselineMs)), 'baselineMs');
  check(performanceLevels.includes(card.level), 'level');
  check(text(card.reason), 'reason');
  check(text(card.action), 'action');
  const k = card.kaizen;
  check(object(k), 'kaizen');
  check(
    k.previousRevision === null ||
      (count(k.previousRevision) && k.previousRevision > 0 && k.previousRevision < card.revision),
    'kaizen.previousRevision',
  );
  check(count(k.escapes) && k.escapes <= card.total, 'kaizen.escapes');
  check(count(k.loopRounds) && k.loopRounds >= card.looped, 'kaizen.loopRounds');
  for (const key of ['bottleneck', 'hypothesis', 'target', 'assessment', 'followUp'])
    check(text(k[key]), 'kaizen.' + key);
  check(
    ['baseline', 'learning', 'improved', 'regressed', 'mixed', 'steady'].includes(k.verdict) &&
      (k.verdict === 'baseline') === (k.previousRevision === null),
    'kaizen.verdict',
  );
  return card;
}

export function validatePerformanceRun(run) {
  check(object(run), 'run');
  check(isUuid(run.id), 'id');
  check(count(run.findings), 'findings');
  check(typeof run.reportDelivered === 'boolean', 'reportDelivered');
  check(Array.isArray(run.exceptions), 'exceptions');
  for (const item of run.exceptions) {
    check(object(item), 'exceptions entry');
    check(text(item.id), 'exceptions.id');
    check(text(item.label), 'exceptions.label');
    check(['owner', 'baseline', 'deferred'].includes(item.kind), 'exceptions.kind');
    check(['open', 'resolved'].includes(item.state), 'exceptions.state');
  }
  check(statuses.includes(run.status), 'status');
  check(
    run.status === 'stopped'
      ? STOP_REASONS.includes(run.stopReason)
      : run.stopReason === null,
    'stopReason',
  );
  check(timestamp(run.updatedAt), 'updatedAt');
  check(
    run.status === 'complete' || run.reportDelivered
      ? ['verified', 'risk', 'unknown'].includes(run.quality)
      : run.quality === 'open',
    'quality',
  );
  check(run.activeMs === null || count(run.activeMs), 'activeMs');
  check(run.activeMs === null ? run.waitMs === null : count(run.waitMs), 'activeMs/waitMs');
  check(count(run.loops), 'loops');
  check(['current', 'baseline', 'other'].includes(run.window), 'window');
  check(['current', 'baseline', 'other'].includes(run.timingWindow), 'timingWindow');
  check(
    run.timingWindow === 'other' ||
      ((run.status === 'complete' || run.reportDelivered) && run.activeMs !== null),
    'timingWindow',
  );
  check(run.issue === null || text(run.issue), 'issue');
  return run;
}

export function validatePerformancePage(body, kind, period = null) {
  check(kind === 'cards' || kind === 'runs', 'kind');
  check(object(body), 'response');
  if (period) {
    check(object(body.period), 'period');
    check(body.period.from === period.from, 'period.from');
    check(body.period.to === period.to, 'period.to');
  } else check(body.period === undefined, 'period');
  check(timestamp(body.asOf), 'asOf');
  check(object(body.page), 'page');
  const { currentPage, size, totalElements, totalPages, hasNextPage } = body.page;
  check(count(currentPage) && currentPage <= 100000, 'page.currentPage');
  check(count(size) && size >= 1 && size <= 100, 'page.size');
  check(count(totalElements), 'page.totalElements');
  check(totalPages === Math.ceil(totalElements / size), 'page.totalPages');
  check(hasNextPage === currentPage + 1 < totalPages, 'page.hasNextPage');
  const expectedRows = Math.max(0, Math.min(size, totalElements - currentPage * size));
  check(Array.isArray(body.data) && body.data.length === expectedRows, 'data');
  body.data.forEach((item) =>
    kind === 'cards' ? validatePerformanceCard(item, { period: period !== null }) : validatePerformanceRun(item),
  );
  return body;
}
