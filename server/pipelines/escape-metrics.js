import { validateLink } from '../../shared/quality-links.mjs';
import { isUuid } from '../../shared/pipeline-definitions.mjs';

const iso = (value) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const check = (ok, key) => {
  if (!ok) throw new TypeError('Invalid escape metrics field ' + key);
};
export function escapeMetrics({ outcomes, history, asOf, windowDays, calls }) {
  check(iso(asOf), 'asOf');
  check(
    Number.isSafeInteger(windowDays) && windowDays > 0 && Number.isSafeInteger(windowDays * 86400000),
    'windowDays',
  );
  for (const [key, a] of Object.entries({ outcomes, history, calls })) check(Array.isArray(a), key);
  const windowMs = windowDays * 86400000;
  const mature = new Map(),
    seen = new Set();
  let immature = 0,
    covered = 0,
    elapsedMs = 0;
  for (const row of outcomes) {
    check(row && isUuid(row.id) && !seen.has(row.id), 'outcome.id');
    seen.add(row.id);
    check(iso(row.at), 'outcome.at');
    check(['complete', 'error', 'stopped', 'interrupted'].includes(row.status), 'outcome.status');
    check(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0, 'outcome.elapsedMs');
    check(typeof row.coverageComplete === 'boolean', 'outcome.coverageComplete');
    if (row.status !== 'complete' || row.at > asOf) continue;
    if (Date.parse(asOf) - Date.parse(row.at) < windowMs) {
      immature++;
      continue;
    }
    mature.set(row.id, Date.parse(row.at));
    if (row.coverageComplete) covered++;
    elapsedMs += row.elapsedMs;
  }
  // Latest disposition at the reporting cutoff wins. A retraction outside the
  // observation window still invalidates the earlier confirmation.
  const latest = new Map(),
    discovery = new Map();
  for (const link of history) {
    validateLink(link);
    if (link.createdAt > asOf || !mature.has(link.originRun)) continue;
    const key = JSON.stringify([link.originRun, link.findingKey, link.sourceRun]);
    if (!latest.has(key) || latest.get(key).revision < link.revision) latest.set(key, link);
    const delay = Date.parse(link.createdAt) - mature.get(link.originRun);
    if (delay >= 0) discovery.set(key, Math.min(discovery.get(key) ?? Infinity, delay));
  }
  const defects = new Map(),
    rejected = new Set();
  for (const [source, link] of latest) {
    const delay = discovery.get(source);
    if (delay === undefined || delay > windowMs) continue;
    const key = JSON.stringify([link.originRun, link.findingKey]);
    if (link.status === 'rejected') rejected.add(key);
    if (link.status !== 'confirmed') continue;
    if (!defects.has(key) || defects.get(key).delay > delay) defects.set(key, { link, delay });
  }
  const severity = { critical: 0, high: 0, medium: 0, low: 0 },
    causes = new Set(),
    affected = new Set();
  let totalDelay = 0,
    repeatCauses = 0;
  for (const [key, { link, delay }] of defects) {
    rejected.delete(key);
    affected.add(link.originRun);
    severity[link.severity]++;
    totalDelay += delay;
    if (link.cause) {
      const cause = link.cause.trim().toLowerCase();
      if (causes.has(cause)) repeatCauses++;
      causes.add(cause);
    }
  }
  let cost = 0,
    known = false,
    unknown = false;
  for (const call of calls) {
    check(call && iso(call.at), 'call.at');
    check(call.cost === null || (Number.isFinite(call.cost) && call.cost >= 0), 'call.cost');
    if (call.at > asOf) continue;
    if (call.cost === null) unknown = true;
    else {
      known = true;
      cost += call.cost;
    }
  }
  return {
    windowDays,
    asOf,
    deliveries: mature.size,
    immature,
    affected: affected.size,
    escapes: defects.size,
    rate: mature.size ? affected.size / mature.size : null,
    severity,
    meanDelayMs: defects.size ? totalDelay / defects.size : null,
    repeatCauses,
    falseAlarms: rejected.size,
    covered,
    elapsedMs,
    cost: known && !unknown ? cost : null,
  };
}
