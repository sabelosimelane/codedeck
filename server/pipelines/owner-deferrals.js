import { createHash } from 'node:crypto';
import { baselineClaim, deferralCandidates } from './closure-decision.js';

const text = value => typeof value === 'string' && value.trim() !== '';
const FIELD = { requirement: 'requirementId', dependency: 'dependencyId', check: 'checkId' };

/**
 * Records the owner's decision to defer one check of a run, as the `disposition` record closure
 * reads. Only the owner's own request may reach this: the caller establishes that.
 * Returns { data, replayed } or { error, status } for a refusal the owner can act on.
 */
export function recordOwnerDeferral({ qualityStore, runId, checkId, reason }) {
  if (typeof qualityStore?.readRunHistory !== 'function' || typeof qualityStore.appendEvent !== 'function')
    throw new TypeError('recordOwnerDeferral: qualityStore must read history and append events');
  if (!text(runId)) throw new TypeError('recordOwnerDeferral: runId must be text');
  if (!text(checkId)) throw new TypeError('recordOwnerDeferral: checkId must be text');
  if (!text(reason)) throw new TypeError('recordOwnerDeferral: reason must be text');

  const { snapshots, events } = qualityStore.readRunHistory(runId);
  const snapshot = snapshots.at(-1);
  if (!snapshot) return { error: 'This run has no quality record, so there is no check to defer.', status: 409 };
  const candidate = deferralCandidates(snapshot, events).find(item => item.id === checkId);
  if (!candidate) {
    return { error: 'No requirement, dependency or reported check of this run has this ID', status: 400 };
  }
  if (candidate.failed) {
    return { error: 'This check failed in this run. A failed check is repaired and passed, not deferred.', status: 409 };
  }
  const body = { version: 1, action: 'defer', id: checkId, [FIELD[candidate.kind]]: checkId, reason };
  // The same reason for another failure of the check is a new decision, not a repeat of the last one.
  const claim = baselineClaim(events.findLast(event => event.kind === 'check' && event.body.checkId === checkId)?.body);
  const dedupeKey = 'disposition:' + createHash('sha256').update(JSON.stringify([snapshot.id, body, ...(claim ? [claim] : [])])).digest('hex');
  const { replayed, event } = qualityStore.appendEvent({
    runId, snapshotId: snapshot.id, kind: 'disposition', actor: 'owner', trustedOwner: true, dedupeKey, body,
  });
  return {
    replayed,
    data: { id: event.id, runId: event.runId, seq: event.seq, kind: event.kind, checkId, action: event.body.action,
      reason: event.body.reason, createdAt: event.createdAt },
  };
}
