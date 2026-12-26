import { isUuid } from './pipeline-definitions.mjs';

export const componentKinds = Object.freeze([
  'workflow', 'run', 'step', 'agent', 'crew', 'team', 'unattributed', 'executor',
]);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.trim() !== '' && value.length <= 200;
const count = value => Number.isSafeInteger(value) && value >= 0;

function check(ok, field) {
  if (!ok) throw new Error('Invalid component performance ' + field);
}

function component(row, index) {
  const field = (ok, name) => check(ok, `data[${index}].${name}`);
  check(object(row), `data[${index}]`);
  const { id, kind, name, settled, runIds, medianActiveMs, medianWaitMs } = row;
  field(label(id), 'id');
  field(componentKinds.includes(kind), 'kind');
  field(label(name), 'name');
  field(count(settled) && settled >= 1 && settled <= 10, 'settled');

  const result = { id, kind, name, settled, medianActiveMs, medianWaitMs };
  for (const key of ['completed', 'verified', 'risks', 'unknown', 'errors', 'repeated', 'timed']) {
    field(count(row[key]) && row[key] <= settled, key);
    result[key] = row[key];
  }
  field(row.completed === row.verified + row.risks + row.unknown, 'completed');
  for (const key of ['medianActiveMs', 'medianWaitMs']) {
    field(row.timed === 0 ? row[key] === null : Number.isFinite(row[key]) && row[key] >= 0, key);
  }
  field(Array.isArray(runIds) && runIds.length === settled && Array.from(runIds).every(isUuid)
    && new Set(runIds).size === settled, 'runIds');
  return { ...result, runIds: [...runIds] };
}

/** Project the monitor's public evidence before filtering, so a bad row cannot be hidden. */
export function validateComponentSnapshot(value) {
  check(object(value), 'snapshot');
  const { asOf } = value;
  check(typeof asOf === 'string' && Number.isFinite(Date.parse(asOf))
    && new Date(asOf).toISOString() === asOf, 'asOf');
  check(Array.isArray(value.data), 'data');
  const data = Array.from(value.data, component);
  check(new Set(data.map(row => row.id)).size === data.length, 'data ids');
  return { asOf, data };
}

export function validateComponentPage(value) {
  check(object(value) && object(value.page), 'page');
  const { currentPage, size, totalElements, totalPages, hasNextPage } = value.page;
  check(count(currentPage) && currentPage <= 100000, 'page.currentPage');
  check(count(size) && size > 0 && size <= 100, 'page.size');
  check(count(totalElements), 'page.totalElements');
  check(totalPages === Math.ceil(totalElements / size), 'page.totalPages');
  check(hasNextPage === (currentPage + 1 < totalPages), 'page.hasNextPage');
  const expected = Math.max(0, Math.min(size, totalElements - currentPage * size));
  check(Array.isArray(value.data) && value.data.length === expected, 'data');
  return { ...validateComponentSnapshot(value), page: { currentPage, size, totalElements, totalPages, hasNextPage } };
}
