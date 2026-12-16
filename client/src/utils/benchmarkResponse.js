import { isUuid } from '../../../shared/pipeline-definitions.mjs';
import { classifications } from '../../../shared/workflow-improvements.mjs';

export const benchmarkClasses = ['A04', 'A05', 'A06', 'A07', 'unknown', 'control'];
const labels = { workflow: classifications, delivery: ['met', 'missed', 'unverified'] };
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
function check(ok, field) {
  if (!ok) throw new TypeError('Invalid benchmark ' + field);
}

export function validateBenchmark(value) {
  check(value && typeof value.passed === 'boolean', 'passed');
  check(count(value.count) && value.count >= 2, 'count');
  check(typeof value.key === 'string' && /^[a-f0-9]{64}$/.test(value.key), 'key');
  if (Object.keys(value).length === 3) return;
  check(isUuid(value.id), 'id');
  check(typeof value.stale === 'boolean', 'stale');
  for (const lane of Object.keys(labels)) {
    const result = value[lane];
    check(typeof result?.passed === 'boolean' && text(result.reason), lane);
    for (const role of ['current', 'candidate']) {
      const m = result[role];
      check(count(m?.total) && m.total > 0 && m.total === result.current.total, lane + '.' + role + '.total');
      for (const field of [
        'correct',
        'falseAlarms',
        'missed',
        'falsePasses',
        'abstentions',
        'tp',
        'fp',
        'fn',
      ])
        check(count(m[field]) && m[field] <= m.total, lane + '.' + role + '.' + field);
      check(
        m.tp + m.fp + m.fn <= m.total && m.fp === m.falseAlarms && m.fn === m.missed,
        lane + '.' + role + '.counts',
      );
      for (const [field, denominator] of [
        ['precision', m.tp + m.fp],
        ['recall', m.tp + m.fn],
      ])
        check(m[field] === (denominator === 0 ? null : m.tp / denominator), lane + '.' + role + '.' + field);
    }
  }
  check(value.passed === (!value.stale && value.workflow.passed && value.delivery.passed), 'qualification');
}
export function validateBenchmarkPage(body, index, filter) {
  const p = body?.page;
  check(
    p?.currentPage === index &&
      p.size === 20 &&
      count(p.totalElements) &&
      p.totalPages === Math.ceil(p.totalElements / 20) &&
      p.hasNextPage === index + 1 < p.totalPages,
    'page',
  );
  check(Array.isArray(body.data) && body.data.length === Math.min(20, p.totalElements - 20 * index), 'data');
  const seen = new Set();
  for (const row of body.data) {
    check(text(row?.id) && !seen.has(row.id), 'case ID');
    seen.add(row.id);
    check(benchmarkClasses.includes(row.class) && (!filter || filter === row.class), 'class');
    check(text(row.checkId) && text(row.evidence), 'evidence');
    check(
      count(row.rubricVersion) &&
        row.rubricVersion > 0 &&
        count(row.candidateVersion) &&
        row.candidateVersion > row.rubricVersion,
      'rubric versions',
    );
    for (const [lane, allowed] of Object.entries(labels))
      for (const field of ['expected', 'current', 'candidate'])
        check(allowed.includes(row[lane]?.[field]), lane + '.' + field);
  }
  return body;
}
