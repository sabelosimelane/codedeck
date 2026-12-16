import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { check } from '../../shared/workflow-improvements.mjs';

// Jobs belong to the live workflow. Members keep their historical definition and evidence.
export const urgent = (r) => !!r.learning?.urgent.length || r.flags.includes('proofGap');

function recurrent(rows) {
  const behaviours = new Set();
  for (const r of rows) {
    const keys = [];
    if (r.flags.includes('cleanCommit')) keys.push('cleanCommit');
    if (r.learning?.repeated || (!r.learning && !r.flags.includes('productiveLoop')))
      for (const step of r.steps) if (step.loops) keys.push('repeat:' + step.name);
    for (const key of keys) {
      if (behaviours.has(key)) return true;
      behaviours.add(key);
    }
  }
  return false;
}

export function learningBatches(rows) {
  const pending = new Set(rows);
  const batches = [];
  for (const r of rows) {
    if (!pending.has(r) || !urgent(r)) continue;
    const related = [];
    if (r.learning?.taskId) {
      for (const other of pending) {
        if (r === other || r.project !== other.project || other.learning?.taskId !== r.learning.taskId)
          continue;
        if (
          r.learning.candidate &&
          other.learning.candidate &&
          r.learning.candidate !== other.learning.candidate
        )
          continue;
        if (urgent(other) && !other.learning.urgent.some((cause) => r.learning.urgent.includes(cause)))
          continue;
        related.push(other);
      }
    }
    const batch = [r, ...related.slice(-4)].sort((a, b) =>
      (a.at ?? a.createdAt).localeCompare(b.at ?? b.createdAt),
    );
    for (const member of batch) pending.delete(member);
    batches.push(batch);
  }
  const ordinary = [...pending];
  for (let i = 0; i < ordinary.length; i += 5) {
    const batch = ordinary.slice(i, i + 5);
    if (batch.length === 5 || recurrent(batch)) batches.push(batch);
  }
  return batches;
}

export function assessmentFor(job, configured) {
  const state = (status, reason, nextAt = null, proposalId = null) => ({
    status,
    reason,
    nextAt,
    proposalId,
  });
  if (!job) return state('waiting', 'Waiting for five runs or a repeated signal.');
  check(['queued', 'working', 'failed', 'done'].includes(job.status), 'job.status');
  check(
    typeof job.next_at === 'string' &&
      Number.isFinite(Date.parse(job.next_at)) &&
      new Date(job.next_at).toISOString() === job.next_at,
    'job.next_at',
  );
  check(Number.isSafeInteger(job.attempts) && job.attempts >= 0 && job.attempts <= 3, 'job.attempts');
  check([null, 'budget', 'stale', 'addressed'].includes(job.disposition), 'job.disposition');
  check(job.proposal === null || isUuid(job.proposal), 'job.proposal');
  check(
    [null, 'approved', 'pending', 'applied', 'dismissed', 'superseded'].includes(job.proposalStatus),
    'job.proposalStatus',
  );
  if (job.progress !== null) {
    check(typeof job.progress === 'string', 'job.progress');
    const value = JSON.parse(job.progress);
    check(
      value &&
        Number.isSafeInteger(value.index) &&
        value.index > 0 &&
        typeof value.manifest === 'string' &&
        /^[a-f0-9]{64}$/.test(value.manifest),
      'job.progress',
    );
  }
  if (job.status === 'working') return state('running', 'Review in progress.');
  if (job.status === 'failed')
    return state('failed', 'Review failed after three attempts. Evidence remains available.');
  if (job.status === 'queued') {
    if (!configured) return state('deferred', 'Reviewer unavailable. Check reviewer settings.');
    if (job.disposition === 'budget')
      return state('deferred', 'Daily workflow review budget exhausted.', job.next_at);
    if (job.attempts) return state('deferred', 'Review attempt failed. Retry pending.', job.next_at);
    return state(
      'scheduled',
      job.progress ? 'Evidence incomplete. Next chunk scheduled.' : 'Queued for workflow review.',
      job.next_at,
    );
  }
  if (job.disposition === 'stale')
    return state('superseded', 'Definition or evidence changed during review.');
  if (job.disposition === 'addressed')
    return state('superseded', 'Current prompt already contains the proposed change.');
  if (job.proposalStatus === 'superseded')
    return state('superseded', 'A newer revision superseded the proposal.');
  if (job.proposal) return state('proposed', 'Review produced a proposal.', null, job.proposal);
  return state('assessed', 'Review finished without a proposal.');
}
