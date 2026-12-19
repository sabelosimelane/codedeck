import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { validateStoredOutcome } from '../../shared/workflow-improvements.mjs';
import { validatePerformanceCard, validatePerformanceRun } from '../../shared/workflow-performance.mjs';
import { createRunClock } from './run-clock.js';
import { completionEvidence, measuredTime, scorePerformance } from './workflow-performance.js';

function requireField(ok, field) {
  if (!ok) throw new TypeError('Invalid performance monitor ' + field);
}

export function versionKey(row) {
  requireField(isUuid(row?.id), 'id');
  requireField(
    typeof row.updated === 'string' && Number.isFinite(Date.parse(row.updated)),
    'updated for ' + row.id,
  );
  for (const field of ['event', 'snapshot', 'outcome']) {
    const value = row[field];
    requireField(value === null || (Number.isSafeInteger(value) && value > 0), field + ' for ' + row.id);
  }
  return [row.updated, row.event, row.snapshot, row.outcome].join('/');
}

// Keep only derived measurements. Updated runs, new immutable journal entries and
// replaced learning snapshots invalidate cached measurements independently.
export function createPerformanceMonitor({
  db,
  runs,
  workflows,
  links,
  now = () => new Date().toISOString(),
}) {
  requireField(typeof db?.prepare === 'function' && typeof db.transaction === 'function', 'db');
  requireField(typeof runs?.get === 'function' && typeof runs.quality?.readRunHistory === 'function', 'runs');
  requireField(typeof workflows?.list === 'function', 'workflows');
  requireField(typeof links?.active === 'function', 'links');
  requireField(typeof now === 'function', 'now');
  const clock = createRunClock(db);
  const versions = db.prepare(`SELECT r.id, r.updated_at AS updated, o.rowid AS outcome,
    (SELECT max(seq) FROM quality_events WHERE run_id=r.id) AS event,
    (SELECT max(ordinal) FROM quality_snapshots WHERE run_id=r.id) AS snapshot
    FROM pipeline_runs r LEFT JOIN improvement_outcomes o ON o.id=r.id AND o.at=r.updated_at`);
  const outcome = db.prepare('SELECT value FROM improvement_outcomes WHERE rowid=?').pluck();
  let cache = new Map();
  let snapshot = null;

  function observe(entry, asOf) {
    const run = runs.get(entry.id);
    const { id, workflowId, purpose, definition, status, stopReason, updatedAt, steps } = run;
    let quality = { quality: 'open', issue: null };
    if (status === 'complete') {
      const urgent = [];
      if (entry.outcome !== null) {
        const stored = validateStoredOutcome(JSON.parse(outcome.get(entry.outcome)));
        requireField(
          stored.id === id &&
            stored.workflowId === workflowId &&
            stored.status === status &&
            stored.revision === definition.workflowRevision,
          'outcome identity for ' + id,
        );
        if (stored.learning) urgent.push(...stored.learning.urgent);
        if (stored.flags.includes('proofGap')) urgent.push('proofGap');
      }
      quality = completionEvidence(run, runs.quality.readRunHistory(id), urgent);
    }
    return {
      workflowId,
      name: definition.workflowName,
      revision: definition.workflowRevision,
      purpose,
      id,
      status,
      stopReason,
      updatedAt,
      loops: steps.reduce((n, s) => n + s.roundsCompleted, 0),
      ...quality,
      ...measuredTime(clock(id), asOf),
    };
  }

  const collect = db.transaction(() => {
    const asOf = now();
    requireField(typeof asOf === 'string' && Number.isFinite(Date.parse(asOf)), 'now timestamp');
    const next = new Map();
    const rows = versions.all().map((entry) => {
      const version = versionKey(entry);
      const prior = cache.get(entry.id);
      // Active intervals have a moving end even if the run hasn't changed.
      const row = prior?.version === version ? prior.row : observe(entry, asOf);
      if (!['running', 'needs_input', 'awaiting_approval'].includes(row.status))
        next.set(entry.id, { version, row });
      // Link confirmations and retractions are independent of the run journal.
      if (row.status === 'complete' && row.purpose === 'work' && links.active(entry.id).length)
        return { ...row, quality: 'risk', issue: 'Confirmed escaped defect' };
      return row;
    });
    const groups = scorePerformance(rows, workflows.list());
    for (const group of groups) {
      validatePerformanceCard(group.card);
      group.runs.forEach(validatePerformanceRun);
    }
    cache = next;
    return { asOf, groups };
  });
  return {
    refresh() {
      snapshot = null;
      snapshot = collect();
    },
    read: () => snapshot,
  };
}

export function startPerformanceMonitor(refresh, warn) {
  requireField(typeof refresh === 'function', 'refresh');
  requireField(typeof warn === 'function', 'warn');
  function tick() {
    try {
      refresh();
    } catch {
      warn('Workflow performance unavailable. Collection failed and will retry in 30 seconds.');
    }
  }
  tick();
  const timer = setInterval(tick, 30000);
  timer.unref();
  return () => clearInterval(timer);
}
