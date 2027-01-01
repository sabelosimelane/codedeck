import { acceptedExceptionsOnly, failedDeferral } from './performance-exceptions.js';
import { addKaizen, unrecoveredStop, recoveredStop } from './workflow-kaizen.js';

// Policy for one pinned workflow revision and purpose. Loops can catch defects,
// so their frequency is diagnostic only and never lowers a rating.
const WINDOW = 10;
const MIN_SAMPLE = 5;
const DEFERRED_CHECKS = 'Deferred checks';
const urgentLabels = {
  proofGap: 'Possible proof gap',
  highRisk: 'Unresolved high risk',
  contradictedCompletion: 'Evidence contradicts completion',
  acceptedLimit: 'Accepted limit',
  missedReview: 'Missing review',
  escapedDefect: 'Confirmed escaped defect',
};

export function completionEvidence(run, history, urgent) {
  const risk = (issue) => ({ quality: 'risk', issue });
  if (urgent.includes('escapedDefect')) return risk(urgentLabels.escapedDefect);
  if (run.steps.some((step) => step.status === 'limit_accepted')) {
    if (!acceptedExceptionsOnly(run, history)) return risk('Accepted limit');
    const independent = urgent.find((key) => !['proofGap', 'acceptedLimit'].includes(key));
    return risk(independent ? urgentLabels[independent] : DEFERRED_CHECKS);
  }
  if (history.corruptRecords.length) return risk('Damaged quality history');
  if (urgent.length) return risk(urgentLabels[urgent[0]]);
  if (failedDeferral(run, history)) return risk('Deferred check failed on retest');
  const closure = history.events.findLast((event) => event.kind === 'closure');
  if (!closure && run.definition.closureCapability !== 'delivery-v1')
    return { quality: 'unknown', issue: 'No recorded verification decision' };
  if (closure && closure.snapshotId === history.snapshots.at(-1)?.id && closure.body.stage === 'completion') {
    if (closure.body.status === 'deferred') return risk(DEFERRED_CHECKS);
    if (closure.body.status === 'verified') return { quality: 'verified', issue: null };
  }
  return risk('Missing or blocked final verification');
}

export function measuredTime(events, asOf) {
  if (events[0]?.first !== 1) return { activeMs: null, waitMs: null };
  let activeMs = 0,
    waitMs = 0;
  for (const [i, event] of events.entries()) {
    const end = i + 1 < events.length ? events[i + 1].at : asOf;
    const ms = Date.parse(end) - Date.parse(event.at);
    if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('Invalid performance clock interval ' + i);
    if (event.status === 'running') activeMs += ms;
    if (['needs_input', 'awaiting_approval'].includes(event.status)) waitMs += ms;
  }
  return { activeMs, waitMs };
}

export function median(rows, key) {
  if (!rows.length) return null;
  const sorted = rows.map((r) => r[key]).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function guidance(m, slow, repeatedStops, onlyDeferredRisks) {
  const signal = (level, reason, action) => ({ level, reason, action });
  const lowCompletion = m.settled >= MIN_SAMPLE && m.completed / m.settled < 0.8;
  if (onlyDeferredRisks && m.completed === m.settled && !m.waiting && !m.interrupted && !slow)
    return signal(
      'deferred',
      'Some checks were left for the owner.',
      'The affected runs count as completed. Those checks remain unverified until someone does them.',
    );
  if (m.risks && !(onlyDeferredRisks && lowCompletion))
    return signal(
      'action',
      'At least one completion has a quality risk.',
      'Review flagged runs and close or retest the gaps. Target zero flagged completions in the next 10 outcomes.',
    );
  if (lowCompletion)
    return signal(
      'action',
      'Completion is below 80% across at least 5 outcomes.',
      'Inspect failed steps. Test one change and aim for 8 of the next 10 outcomes complete with no quality risks.',
    );
  if (slow)
    return signal(
      'watch',
      'Live execution reached twice the recent median.',
      'Check the flagged run for progress and compare its scope before intervening.',
    );
  if (repeatedStops)
    return signal(
      'watch',
      'At least two user stops without recovery in the latest five runs.',
      'Check why the runs were stopped. Deliberate cancellations stay outside the failure rate.',
    );
  if (m.interrupted)
    return signal(
      'watch',
      'Interrupted work needs a decision.',
      'Check the last step and remaining work before resuming.',
    );
  if (m.settled > m.completed)
    return signal(
      'watch',
      'An error or non-user stop occurred.',
      'Check the run evidence for repeated failures or stalled steps.',
    );
  if (m.timed >= MIN_SAMPLE && m.baselineMs > 0 && m.medianActiveMs >= 1.5 * m.baselineMs)
    return signal(
      'watch',
      'Median execution rose by at least 50% against the prior window.',
      'Compare task scope and slow steps. Recheck the next 5 timed completions without dropping verification.',
    );
  if (m.timed >= MIN_SAMPLE && m.medianWaitMs > m.medianActiveMs)
    return signal(
      'watch',
      'Median owner wait exceeds execution time.',
      'Review approval and input requests. Clarify repeated questions before launch and keep required approvals.',
    );
  if (m.waiting)
    return signal(
      'watch',
      'Work is waiting on input, approval or a limit.',
      'Check the pending decision in the run.',
    );
  if (m.settled < MIN_SAMPLE)
    return signal(
      'learning',
      'Fewer than 5 settled outcomes.',
      'Collect 5 outcomes on this revision before comparing rates.',
    );
  if (m.unknown)
    return signal(
      'learning',
      'Some completions have no recorded verification decision.',
      'Check those outcomes manually before drawing quality conclusions.',
    );
  if (m.timed < MIN_SAMPLE)
    return signal(
      'learning',
      'Fewer than 5 timed completions.',
      'Collect full run clocks before comparing execution time.',
    );
  return signal(
    'stable',
    'All recent outcomes completed with verified closure.',
    'Keep monitoring completion and quality together after each change.',
  );
}

// Only expose bounded classifications. Raw execution errors may include private details.
function executionFailure(error, repeated) {
  if (/individual quota reached|reached its usage limit|rate limit|quota exceeded/i.test(error))
    return [
      'provider',
      'Provider quota or rate limit reached',
      'Check available quota before retrying or changing providers.',
    ];
  if (/PROOF evidence|proof format|verification report rejected/i.test(error))
    return [
      'verification',
      'Verification evidence rejected',
      'Check the proof format and use a project-relative evidence path.',
    ];
  if (/terminal connection|ssh connection|disk full|ENOSPC|ECONNREFUSED/i.test(error))
    return [
      'infrastructure',
      'Execution environment unavailable',
      'Check the host, terminal and storage before retrying.',
    ];
  if (/agent .*exited|agent .*did not start|handoff timed out/i.test(error))
    return [
      'agent',
      'Agent execution or handoff failed',
      'Inspect the agent session and final signal before retrying.',
    ];
  return [
    'workflow',
    repeated ? 'Repeated failures at this step' : 'Step failed',
    'Check the step error and correct the cause before retrying.',
  ];
}

function incidentsFor(rows, runs, metrics) {
  const incidents = [];
  // Each failure uses its own preceding four outcomes. A later failure cannot
  // relabel an earlier incident and cause a duplicate alert.
  const settled = rows.filter((_, i) => runs[i].window !== 'other');
  for (const [index, run] of runs.entries()) {
    const row = rows[index];
    const step = row.stepName;
    const live = ['running', 'needs_input', 'awaiting_approval', 'limit_paused'].includes(run.status);
    const report = (reason, action, cause = 'workflow') => {
      incidents.push({ runId: run.id, step, reason, action, live, cause });
      if (live && !run.issue) run.issue = reason;
    };
    if (run.status === 'running') {
      if (row.stalled)
        report(
          'No screen change past the stall timeout',
          'Inspect terminal activity and blocked commands before restarting.',
        );
      if (row.noProgress)
        report(
          'No progress recorded on the last round',
          'Compare the last two rounds and inspect unresolved checks.',
        );
      if (row.consecutiveAttempts >= 3)
        report(
          'Three or more consecutive attempts at this step',
          'Compare retry logs and address the recurring failure before continuing.',
        );
      if (run.issue === 'Execution reached twice the recent median')
        report(run.issue, 'Check recent output and compare the scope with earlier runs.');
      if ((metrics.timed < MIN_SAMPLE || !metrics.medianActiveMs) && run.activeMs >= 7200000)
        report(
          'At least 2 hours active without a timing baseline',
          'Check the latest step output for progress.',
        );
    } else if (live) {
      report(
        {
          needs_input: 'Waiting for input',
          awaiting_approval: 'Waiting for approval',
          limit_paused: 'Round limit reached',
        }[run.status],
        'Open the run and review the pending decision.',
        'owner',
      );
    } else if (run.status === 'interrupted') {
      report('Run interrupted', 'Check the last step before resuming.');
    } else if (run.window === 'current' || (row.mode === 'replay' && run.status === 'error')) {
      if (run.status === 'error') {
        const prior = settled.indexOf(row) + 1;
        const repeated = settled
          .slice(prior, prior + 4)
          .some((r) => r.status === 'error' && r.stepName === step);
        const [cause, reason, action] = executionFailure(row.error, repeated);
        report(reason, action, cause);
      } else if (run.status === 'stopped' && !run.reportDelivered) {
        report(
          run.stopReason === 'active_time_budget' ? 'Active time budget reached'
            : run.stopReason === 'no_progress' ? 'Stopped without progress' : 'Terminal stopped',
          'Inspect the last attempt before resuming.',
        );
      } else if (run.quality === 'risk' && run.issue !== DEFERRED_CHECKS) {
        report(
          run.issue,
          row.mode === 'report'
            ? 'Reconcile the written report with the structured findings for this attempt.'
            : 'Inspect the verification evidence and retest unresolved checks.',
          'verification',
        );
      }
    }
  }
  return incidents.sort((a, b) => Number(b.live) - Number(a.live));
}

function summarize({ workflowId, revision, purpose, name, rows, currentRevision }, period = false) {
  rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id));
  let settledCount = 0,
    active = 0,
    waiting = 0,
    interrupted = 0,
    userStops = 0;
  const runs = rows.map((row) => {
    let window = 'other';
    if (row.stopReason === 'user' && !row.reportDelivered) userStops++;
    else if (row.status === 'interrupted') interrupted++;
    else if (['running', 'pending'].includes(row.status)) active++;
    else if (['needs_input', 'awaiting_approval', 'limit_paused'].includes(row.status)) waiting++;
    else {
      settledCount++;
      if (period || settledCount <= WINDOW) window = 'current';
      else if (settledCount <= 2 * WINDOW) window = 'baseline';
    }
    const { id, status, stopReason, updatedAt, quality, activeMs, waitMs, loops, issue } = row;
    return {
      id,
      status,
      stopReason,
      updatedAt,
      quality,
      activeMs,
      waitMs,
      loops,
      issue,
      window,
      findings: row.findings,
      exceptions: row.exceptions,
      reportDelivered: row.reportDelivered,
      timingWindow: 'other',
    };
  });
  const current = runs.filter((r) => r.window === 'current');
  const done = current.filter((r) => r.status === 'complete' || r.reportDelivered);
  const measured = (r) => (r.status === 'complete' || r.reportDelivered) && r.activeMs !== null;
  const timed = done.filter(measured);
  // Keep outcome coverage visible even when only a few runs have full clocks.
  // Use disjoint samples. Older completions cannot fill gaps in the current ten.
  const recent = period ? timed : timed.slice(0, MIN_SAMPLE);
  const baseline =
    !period && recent.length === MIN_SAMPLE ? runs.filter(measured).slice(MIN_SAMPLE, 2 * MIN_SAMPLE) : [];
  for (const r of recent) r.timingWindow = 'current';
  if (baseline.length === MIN_SAMPLE) {
    for (const r of baseline) r.timingWindow = 'baseline';
  }
  const count = (quality) => done.filter((r) => r.quality === quality).length;
  const mode = rows.length ? rows[0].mode : purpose === 'eval' ? 'evaluation' : 'delivery';
  const exceptions = runs.flatMap((r) => r.exceptions);
  const metrics = {
    mode,
    findings: done.reduce((n, r) => n + r.findings, 0),
    openExceptions: exceptions.filter((x) => x.state === 'open').length,
    resolvedExceptions: exceptions.filter((x) => x.state === 'resolved').length,
    workflowId,
    revision,
    purpose,
    name,
    total: runs.length,
    active,
    waiting,
    interrupted,
    userStops,
    settled: current.length,
    completed: done.length,
    verified: count('verified'),
    risks: count('risk'),
    unknown: count('unknown'),
    timed: timed.length,
    medianActiveMs: median(recent, 'activeMs'),
    medianWaitMs: median(recent, 'waitMs'),
    baselineMs: baseline.length >= MIN_SAMPLE ? median(baseline, 'activeMs') : null,
    looped: current.filter((r) => r.loops > 0).length,
  };
  const slow = runs.filter(
    (r) =>
      r.status === 'running' &&
      timed.length >= MIN_SAMPLE &&
      metrics.medianActiveMs > 0 &&
      r.activeMs !== null &&
      r.activeMs >= 2 * metrics.medianActiveMs,
  );
  for (const run of slow) run.issue = 'Execution reached twice the recent median';
  const repeatedStops = runs.slice(0, 5).filter((r) => unrecoveredStop(r)).length >= 2;
  const onlyDeferredRisks =
    metrics.risks > 0 && done.every((r) => r.quality === 'verified' || r.issue === DEFERRED_CHECKS);
  const incidents = incidentsFor(rows, runs, metrics);
  const rating = guidance(metrics, slow.length > 0, repeatedStops, onlyDeferredRisks);
  // For an aggregate warning, point to the newest contributing observation.
  if (rating.level === 'watch' && !incidents.length) {
    const index = runs.findIndex((r) => (repeatedStops ? unrecoveredStop(r) : r.timingWindow === 'current'));
    const { reason, action } = rating;
    incidents.push({
      runId: runs[index].id,
      step: rows[index].stepName,
      reason,
      action,
      cause: repeatedStops ? 'owner' : 'workflow',
      live: false,
    });
  }
  if (incidents[0]?.live && rating.level !== 'action') {
    const { reason, action } = incidents[0];
    Object.assign(rating, { level: 'watch', reason, action });
  }
  if (mode === 'replay' && rating.level === 'stable')
    rating.reason = 'All recent replays delivered verification reports.';
  if (mode === 'report' && metrics.risks) {
    rating.reason = 'At least one review report has missing or conflicting evidence.';
    rating.action =
      'Check the report against the structured review. Product findings are tracked separately.';
  }
  return { card: { ...metrics, currentRevision, incidents, ...rating }, runs };
}

function scoreRows(rows, workflows, period = null) {
  const groups = new Map();
  function group(workflowId, revision, purpose, name) {
    const key = [workflowId, revision, purpose].join(':');
    if (!groups.has(key))
      groups.set(key, {
        workflowId,
        revision,
        purpose,
        name,
        currentRevision: workflows.some((w) => w.id === workflowId && w.revision === revision),
        rows: [],
      });
    return groups.get(key);
  }
  for (const w of workflows) {
    const replay = rows.some(
      (r) => r.workflowId === w.id && r.revision === w.revision && r.mode === 'replay',
    );
    group(w.id, w.revision, replay ? 'eval' : 'work', w.name);
  }
  // Recompute across revisions without altering either the cached run or the stop count.
  const completions = rows.filter(
    (r) => r.taskId && r.status === 'complete' && (r.quality === 'verified' || r.issue === DEFERRED_CHECKS),
  );
  for (const r of rows) {
    const recovered =
      unrecoveredStop(r) &&
      r.taskId &&
      completions.some(
        (next) =>
          next.taskId === r.taskId &&
          next.project === r.project &&
          next.inputIdentity === r.inputIdentity &&
          next.purpose === r.purpose &&
          next.mode === r.mode &&
          Date.parse(next.createdAt) > Date.parse(r.updatedAt),
      );
    group(r.workflowId, r.revision, r.purpose, r.name).rows.push(
      recovered ? { ...r, issue: recoveredStop } : r,
    );
  }
  const grouped = Array.from(groups.values());
  const selected = period
    ? grouped.map((entry) => ({
        ...entry,
        rows: entry.rows.filter(
          (row) =>
            (period.from === null || Date.parse(row.updatedAt) >= Date.parse(period.from)) &&
            (period.to === null || Date.parse(row.updatedAt) < Date.parse(period.to)),
        ),
      }))
    : grouped;
  const scores = selected.map((entry) => summarize(entry, period !== null));
  addKaizen(scores, MIN_SAMPLE, urgentLabels.escapedDefect);
  if (period) {
    const recent = selected.map((entry) => summarize(entry));
    addKaizen(recent, MIN_SAMPLE, urgentLabels.escapedDefect);
    for (const [index, { card }] of scores.entries()) {
      for (const key of ['bottleneck', 'hypothesis', 'target', 'followUp'])
        card.kaizen[key] = recent[index].card.kaizen[key];
      if (card.kaizen.previousRevision === null)
        card.kaizen.assessment = 'No earlier revision with runs in this time frame.';
    }
  }
  return scores;
}

export function scorePerformance(rows, workflows) {
  return scoreRows(rows, workflows);
}

export function scorePeriod(rows, workflows, { from, to }) {
  const valid = (value) =>
    typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  if (from !== null && !valid(from)) throw new TypeError('Invalid period from');
  if (to !== null && !valid(to)) throw new TypeError('Invalid period to');
  if (from === null && to === null) throw new TypeError('Invalid period from and to');
  return scoreRows(rows, workflows, { from, to });
}
