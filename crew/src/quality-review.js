// A reviewed correction is local, immutable evidence. It never changes the
// journal, creates turns or gives a single board a different workflow.
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { PATTERNS, readRows } from './board/rows.js';
import { demand, isObject } from './guard.js';
import { linkedClaims } from './ancestry.js';
import { validateFindings } from './repair-findings.js';
import { checkedLink } from './turn-origin.js';

const gitId = value => typeof value === 'string' && PATTERNS.git.test(value);
const boardId = value => typeof value === 'string' && PATTERNS.uuid.test(value);
const key = piece => piece.crewRunId + '/' + piece.pieceId;

export function reviewFor(directory, workflowRunId) {
  if (!workflowRunId) return null;
  const file = path.join(directory, workflowRunId + '.json');
  const info = statSync(file, {throwIfNoEntry: false});
  if (!info) return null;
  demand(info.isFile() && info.size <= 4194304, 'quality review requires a file up to 4 MiB');
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('quality review requires readable JSON for ' + workflowRunId);
  }
  demand(isObject(value) && Object.keys(value).length === 4 && value.version === 1
    && value.workflowRunId === workflowRunId && Array.isArray(value.predecessors)
    && Array.isArray(value.repairs), 'quality review requires version 1, matching workflowRunId, predecessors and repairs');
  return value;
}

export function reviewedPredecessors(db, review, runs) {
  const ids = new Set(runs.map(run => run.runId));
  const accepted = [];
  for (const [i, item] of review.predecessors.entries()) {
    const label = 'quality review predecessor ' + i;
    demand(isObject(item) && Object.keys(item).length === 6, label + ' requires six fields');
    const {runId, successorId, commit, baseTree, stepIndex, attempt} = item;
    const link = checkedLink({workflowRunId:review.workflowRunId,stepIndex,attempt});
    demand(boardId(runId) && !ids.has(runId) && boardId(successorId), label + ' requires distinct board IDs');
    ids.add(runId);
    const next = runs.find(run => run.runId === successorId);
    const later = origin => origin.workflowRunId === review.workflowRunId
      && origin.stepIndex === stepIndex && origin.attempt > attempt;
    demand(next?.turns.length && next.turns.every(({origin}) => later(origin)) && linkedClaims(db, successorId).every(later),
      label + ' requires the same workflow step and a later attempt');
    const [before] = readRows(db,'crew_runs',{id:runId});
    const [after] = readRows(db,'crew_runs',{id:successorId});
    // phase_source describes the current round. A verifier follow-up can
    // replace it without changing the checkout or the reviewed integration.
    demand(before?.status === 'finished' && after && before.run_worktree === after.run_worktree
      && before.git_dir === after.git_dir && before.created_at <= after.created_at
      && !linkedClaims(db,runId).length && !readRows(db,'events',{run_id:runId,kind:'turn_origin'}).length, label + ' requires an unlinked predecessor in this checkout');
    demand(gitId(commit) && before.integration_commit === commit && gitId(baseTree) && before.last_applied_tree === baseTree,
      label + ' requires the recorded integration commit and applied tree');
    accepted.push({runId, successorId, link});
  }
  return accepted;
}

export function reviewedOwner(db, runId, log, link, merge) {
  const last = log.findLast(event => event.kind === 'claim' || event.kind === 'release');
  demand(last?.kind === 'claim' && last.id < merge.id, 'quality review requires the original final claim for ' + merge.subject);
  const [member] = readRows(db, 'members', {run_id:runId,id:last.actor});
  demand(member, 'quality review requires a recorded member for ' + merge.subject);
  const {provider,model} = last.assignment ?? member.config;
  return {memberId:last.actor,provider,model,stepIndex:link.stepIndex,attempt:link.attempt};
}

export function applyReviews(review, accepted, pieces, commits) {
  const byId = new Map(pieces.map(p=>[key(p),p]));
  function pinned(value,label) {
    demand(isObject(value) && typeof value.id === 'string' && byId.has(value.id), label + ' requires a scoped piece ID');
    const piece = byId.get(value.id);
    demand(gitId(value.commit) && value.commit === commits.get(value.id) && piece.mergedAt, label + ' requires the recorded merge commit');
    return piece;
  }
  for (const {runId} of accepted) {
    demand(pieces.some(p=>p.crewRunId === runId && p.inherited), 'quality review requires accepted predecessor work');
  }
  for (const [i, correction] of review.repairs.entries()) {
    const label = 'quality review repair ' + i;
    const repair = pinned(correction,label);
    demand(Object.keys(correction).length === 4 && repair.internal && !repair.findingEvidence
      && (!repair.attribution || repair.attribution.classification === 'unresolved') && !repair.originalIds.length
      && Array.isArray(correction.origins), label + ' must identify one previously unlinked repair and its origins');
    validateFindings(correction.findings,label);
    const refs = new Set(correction.findings.flatMap(f=>f.originalIds));
    for (const origin of correction.origins) {
      const original = pinned(origin,label + ' origin');
      demand(Object.keys(origin).length === 2 && refs.delete(origin.id) && !original.internal && !original.followUp
        && repair.createdAt && original.mergedAt <= repair.createdAt && (original.crewRunId === repair.crewRunId ||
          accepted.some(edge=>edge.runId === original.crewRunId && edge.successorId === repair.crewRunId)),
      label + ' requires a distinct earlier original on this board or an accepted predecessor');
    }
    demand(!refs.size, label + ' must pin every referenced source');
    repair.findingEvidence = {method:'reviewed',findings:correction.findings};
  }
}
