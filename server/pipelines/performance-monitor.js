import { componentScores } from './component-performance.js';
import { createHash } from 'node:crypto';
import { reportQuality } from './report-quality.js';
import { performanceExceptions } from './performance-exceptions.js';
import { createNoteStore } from './note-store.js';
import { reconcileUrgency } from './learning-signals.js';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { validateStoredOutcome } from '../../shared/workflow-improvements.mjs';
import { validatePerformanceCard, validatePerformanceRun } from '../../shared/workflow-performance.mjs';
import { createRunClock } from './run-clock.js';
import { completionEvidence, measuredTime, scorePerformance, scorePeriod } from './workflow-performance.js';

function requireField(ok, field) {
  if (!ok) throw new TypeError('Invalid performance monitor ' + field);
}

export function versionKey(row) {
  requireField(isUuid(row?.id), 'id');
  requireField(
    typeof row.updated === 'string' && Number.isFinite(Date.parse(row.updated)),
    'updated for ' + row.id,
  );
  for (const field of ['event', 'snapshot', 'outcome', 'note']) {
    const value = row[field];
    requireField(value === null || (Number.isSafeInteger(value) && value > 0), field + ' for ' + row.id);
  }
  return [row.updated, row.event, row.snapshot, row.outcome, row.note].join('/');
}

// Recognize the legacy benchmark contract only on the pinned read-only steps.
// A name containing "replay" or a user stop alone is never enough.
export function isReplay(steps) {
  const last = steps.at(-1);
  return (
    last?.testCapability === 'test-v1' &&
    last.repeat.max === 1 &&
    steps.every((s) => s.readOnly && s.prompt.startsWith('Frozen historical benchmark.'))
  );
}

export function deliveredReplay(run, runs) {
  const stepIndex = run.definition.steps.length - 1;
  if (run.currentStepIndex !== stepIndex) return false;
  const stopped = run.status === 'stopped' && run.stopReason === 'user';
  if (!stopped && run.status !== 'complete') return false;
  const step = run.steps[stepIndex];
  const { data } = runs.auditPage(run.id, { page: 0, size: 10, direction: 'desc', stepIndex });
  const attempt = data.filter((e) => e.attempt === step.attempt && e.pass === step.iteration);
  const report = attempt.findIndex((e) => e.kind === 'verification_report');
  if (report < 0) return false;
  if (!stopped) return true;
  const limit = attempt.findIndex((e) => e.kind === 'limit_reached');
  return (
    attempt[0].kind === 'stop' &&
    limit > 0 &&
    limit < report &&
    attempt.slice(report + 1).some((e) => e.kind === 'signal_accepted' && e.detail === 'CONTINUE')
  );
}

// Input boundaries have already passed createRunClock validation.
export function consecutiveAttempts(events, step) {
  const attempts = new Set();
  for (let i = events.length - 1; i >= 0 && events[i].step === step; i--) {
    if (events[i].attempt > 0) attempts.add(events[i].attempt);
  }
  return attempts.size;
}

// Keep only derived measurements. Updated runs, new immutable journal entries and
// replaced learning snapshots invalidate cached measurements independently.
export function createPerformanceMonitor({
  db,
  runs,
  workflows,
  links,
  health,
  now = () => new Date().toISOString(),
}) {
  requireField(typeof db?.prepare === 'function' && typeof db.transaction === 'function', 'db');
  requireField(typeof runs?.get === 'function' && typeof runs.quality?.readRunHistory === 'function', 'runs');
  requireField(typeof workflows?.list === 'function', 'workflows');
  requireField(typeof links?.active === 'function', 'links');
  requireField(typeof health === 'function', 'health');
  requireField(typeof now === 'function', 'now');
  const clock = createRunClock(db);
  const notes = createNoteStore(db);
  const versions = db.prepare(`SELECT r.id, r.updated_at AS updated, o.rowid AS outcome,
    (SELECT max(seq) FROM quality_events WHERE run_id=r.id) AS event,
    (SELECT max(ordinal) FROM quality_snapshots WHERE run_id=r.id) AS snapshot,
    (SELECT max(id) FROM pipeline_run_notes WHERE run_id=r.id) AS note
    FROM pipeline_runs r LEFT JOIN improvement_outcomes o ON o.id=r.id AND o.at=r.updated_at`);
  const outcome = db.prepare('SELECT value FROM improvement_outcomes WHERE rowid=?').pluck();
  let cache = new Map();
  let snapshot = null;
  let collected = null;

  function observe(entry, asOf) {
    const run = runs.get(entry.id);
    const { id, workflowId, purpose, definition, status, stopReason, updatedAt, steps } = run;
    let quality = { quality: 'open', issue: null };
    const replay = isReplay(definition.steps);
    const mode = replay
      ? 'replay'
      : definition.closureCapability === 'report-v1'
        ? 'report'
        : purpose === 'eval'
          ? 'evaluation'
          : 'delivery';
    const reportDelivered = replay
      ? deliveredReplay(run, runs)
      : mode === 'report' &&
        status === 'complete' &&
        notes.lastWritten(id, steps.length - 1)?.attempt === steps.at(-1).attempt;
    let exceptions = [];
    if (replay && (status === 'complete' || reportDelivered)) {
      quality = reportDelivered
        ? { quality: 'verified', issue: null }
        : { quality: 'risk', issue: 'Missing benchmark report' };
    } else if (status === 'complete') {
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
      const history = runs.quality.readRunHistory(id);
      if (mode === 'report') {
        quality = reportQuality(run, history, notes);
        if (urgent.includes('escapedDefect'))
          quality = { ...quality, quality: 'risk', issue: 'Confirmed escaped defect' };
      } else {
        exceptions = performanceExceptions(run, history);
        quality = completionEvidence(run, history, reconcileUrgency(run, history, urgent, notes));
      }
    }
    const events = clock(id);
    const signals = {};
    if (status === 'running') {
      const observed = health(id);
      for (const key of ['stalled', 'noProgress']) {
        requireField(typeof observed?.[key] === 'boolean', key + ' for ' + id);
        signals[key] = observed[key];
      }
    }
    return {
      stepName: definition.steps[run.currentStepIndex].name,
      consecutiveAttempts: consecutiveAttempts(events, run.currentStepIndex),
      ...signals,
      workflowId,
      name: definition.workflowName,
      revision: definition.workflowRevision,
      purpose: replay ? 'eval' : purpose,
      mode,
      reportDelivered,
      exceptions,
      findings: 0,
      error: run.error,
      taskId: run.taskId,
      project: run.project,
      createdAt: run.createdAt,
      inputIdentity: createHash('sha256').update(run.input).digest('hex'),
      id,
      status,
      stopReason,
      updatedAt,
      loops: steps.reduce((n, s) => n + s.roundsCompleted, 0),
      ...quality,
      ...measuredTime(events, asOf),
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
    const definitions = workflows.list();
    const groups = scorePerformance(rows, definitions);
    for (const group of groups) {
      validatePerformanceCard(group.card);
      group.runs.forEach((run) => validatePerformanceRun(run));
    }
    cache = next;
    collected = { rows, definitions };
    return { asOf, groups };
  });
  return {
    refresh() {
      snapshot = null;
      collected = null;
      snapshot = collect();
    },
    read: () => snapshot,
    // Only read assignments for an expanded card's settled window. A resume between refreshes
    // invalidates the comparison until the next sample rather than mixing two versions of a run.
    components: db.transaction(({ workflowId, revision, purpose, runId }) => {
      if (!snapshot) return null;
      const { asOf, groups } = snapshot;
      const group = groups.find(({ card }) => card.workflowId === workflowId &&
        card.revision === revision && card.purpose === purpose);
      if (!group) return { asOf, data: [] };
      const records = [];
      for (const outcome of group.runs.filter(row => row.window === 'current')) {
        const run = runs.get(outcome.id);
        if (!run || run.updatedAt !== outcome.updatedAt) return null;
        records.push({ outcome, steps: run.definition.steps, history: runs.participation(run.id), events: clock(run.id) });
      }
      return { asOf, data: componentScores(group.card.name, records, runId) };
    }),
    readPeriod(period) {
      if (!snapshot) return null;
      const groups = scorePeriod(collected.rows, collected.definitions, period);
      for (const group of groups) {
        validatePerformanceCard(group.card, { period: true });
        group.runs.forEach((run) => validatePerformanceRun(run));
      }
      return { asOf: snapshot.asOf, groups };
    },
  };
}

export function startPerformanceMonitor(refresh, warn) {
  requireField(typeof refresh === 'function', 'refresh');
  requireField(typeof warn === 'function', 'warn');
  function tick() {
    try {
      refresh();
    } catch {
      warn('Workflow performance unavailable. Collection failed and will retry in 10 seconds.');
    }
  }
  tick();
  const timer = setInterval(tick, 10000);
  timer.unref();
  return () => clearInterval(timer);
}
