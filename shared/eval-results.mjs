export const isWorkingBatch = (batch) => batch.state === 'queued' || batch.state === 'running';
export const isWorkingEvalRun = (run) => run.state === 'running' || run.state === 'scoring';
export const estimatedAgentSeconds = (cases) => cases.reduce((total, entry) => total + entry.manifest.referenceSec * 3, 0);

function countVerdicts(runs) {
  return {
    passedRuns: runs.filter((run) => run.state === 'passed').length,
    failedRuns: runs.filter((run) => run.state === 'failed').length,
    errorRuns: runs.filter((run) => run.state === 'error').length,
  };
}

function majority({ passedRuns, failedRuns }) {
  if (passedRuns >= 2) return 'passed';
  if (failedRuns >= 2) return 'failed';
  return null;
}

export function shouldStopCase(runs) {
  return majority(countVerdicts(runs)) !== null;
}

export function caseResult(runs, batchState) {
  const counts = countVerdicts(runs);
  const result = majority(counts) ?? (isWorkingBatch({ state: batchState }) ? 'pending' : 'incomplete');
  const times = runs.filter((run) => run.state === 'passed' && run.activeMs !== null)
    .map((run) => run.activeMs).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const medianActiveMs = times.length === 0 ? null
    : (times[Math.floor((times.length - 1) / 2)] + times[mid]) / 2;
  return { result, ...counts, medianActiveMs };
}

export function deriveQualification({ ready, agentRevision, batch, summaries }) {
  const passed = summaries.filter((entry) => entry.result === 'passed');
  const counts = {
    casesPassed: passed.length,
    casesTotal: summaries.length,
    totalMedianActiveMs: passed.reduce((total, entry) => total + entry.medianActiveMs, 0),
  };
  const empty = { casesPassed: 0, casesTotal: ready.length, totalMedianActiveMs: 0 };
  if (ready.length < 3) return { qualification: 'too_few_cases', ...empty };
  if (!batch || batch.state === 'cancelled') return { qualification: 'not_evaluated', ...empty };
  if (isWorkingBatch(batch)) return { qualification: 'evaluating', ...counts };
  const revisions = new Map(ready.map(({ caseId, revision }) => [caseId, revision]));
  if (batch.agentRevision !== agentRevision || batch.cases.length !== ready.length
    || batch.cases.some(({ caseId, revision }) => revisions.get(caseId) !== revision)) {
    return { qualification: 'stale', ...counts };
  }
  if (summaries.some((entry) => entry.result === 'failed')) return { qualification: 'failed', ...counts };
  if (passed.length !== batch.cases.length) return { qualification: 'incomplete', ...counts };
  return { qualification: 'qualified', ...counts };
}
