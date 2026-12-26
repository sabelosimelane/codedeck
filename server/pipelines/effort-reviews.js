import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isUuid } from '../../shared/pipeline-definitions.mjs';
import { validateQualitySource } from '../../shared/crew-quality.mjs';
import { verifierIssueId } from './verifier-issue-id.js';

const pieceKey = p => p.crewRunId + '/' + p.pieceId;
const roundKey = p => p.crewRunId + '/' + p.round;
const attemptKey = r => r.stepIndex + '/' + r.attempt;
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function requireReview(condition, field) {
  if (!condition) throw new Error('Invalid historical effort review: ' + field);
}

// Local evidence can name a merged delivery, never supply its duration, author or original work.
// Resolve against the entire workflow before board selection, pagination or issue filtering.
export function reviewedEffortSource(directory, { workflowRunId, source, requests }, obligations) {
  requireReview(typeof directory === 'string' && path.isAbsolute(directory), 'absolute directory');
  requireReview(isUuid(workflowRunId), 'workflowRunId');
  const file = path.join(directory, workflowRunId + '.json');
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info) return source;
  requireReview(info.isFile() && info.size <= 4194304, workflowRunId + ' file type or size');
  let review;
  try {
    review = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Unreadable historical effort review for ' + workflowRunId);
  }
  requireReview(fields(review, ['version', 'workflowRunId', 'links']) &&
    review.version === 1 && review.workflowRunId === workflowRunId &&
    Array.isArray(review.links) && review.links.length > 0, workflowRunId + ' header');

  const issue = r => verifierIssueId(workflowRunId, r.stepIndex, r.attempt, r.checkId);
  const canonical = new Map(requests.map(r => [issue(r), r]));
  const dispatched = new Map(obligations.filter(o => o.checkId === o.canonicalCheckId && Object.hasOwn(o, 'dispatchedAt'))
    .map(o => [issue(o), o.dispatchedAt]));
  const pieces = new Map(source.pieces.map(p => [pieceKey(p), p]));
  const rounds = new Map(), covered = new Set();
  for (const [index, link] of review.links.entries()) {
    const label = workflowRunId + ' links[' + index + ']';
    requireReview(fields(link, ['crewRunId', 'pieceId', 'round', 'commit', 'activity', 'issueIds', 'reason']), label + ' fields');
    requireReview(typeof link.reason === 'string' && link.reason.trim() && link.reason.length <= 1000 &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(link.reason), label + ' reason');
    const piece = pieces.get(pieceKey(link));
    requireReview(piece && piece.workflowRunId === workflowRunId && piece.crewRunId === link.crewRunId &&
      piece.pieceId === link.pieceId && piece.round === link.round && piece.commit && piece.commit === link.commit,
      label + ' workflow, board, piece, round or commit');
    requireReview(piece.followUp && !piece.internal && !piece.inherited && !piece.issueIds && !piece.activity &&
      piece.createdAt && piece.mergedAt && piece.effortMs !== null, label + ' expected unlinked measured follow-up');
    requireReview(Array.isArray(link.issueIds) && link.issueIds.length, label + ' issueIds');
    const round = roundKey(piece);
    for (const id of link.issueIds) {
      const request = canonical.get(id);
      const created = Date.parse(piece.createdAt);
      requireReview(request && created >= Date.parse(request.createdAt) &&
        (!dispatched.has(id) || created >= Date.parse(dispatched.get(id))) &&
        !requests.some(r => Date.parse(r.createdAt) > Date.parse(request.createdAt) && Date.parse(r.createdAt) <= created),
        label + ' canonical issue or dispatch interval');
      requireReview(!rounds.has(round) || rounds.get(round) === attemptKey(request), label + ' mixed attempts');
      rounds.set(round, attemptKey(request));
      covered.add(id);
    }
    pieces.set(pieceKey(piece), { ...piece, issueIds: link.issueIds, activity: link.activity });
  }

  // Partially linking an attempt would suppress path matching for its remaining issues.
  const attempts = new Set(rounds.values());
  for (const piece of pieces.values()) {
    if (piece.followUp && !piece.internal && rounds.has(roundKey(piece)))
      requireReview(piece.issueIds, pieceKey(piece) + ' missing from reviewed round');
    for (const id of piece.issueIds ?? []) covered.add(id);
  }
  for (const [id, request] of canonical) {
    if (attempts.has(attemptKey(request))) requireReview(covered.has(id), id + ' missing from reviewed attempt');
  }
  // Use the native contract for activity, distinct issue IDs and all source fields.
  return validateQualitySource({ ...source, pieces: [...pieces.values()] }, { workflowRunId, crewRunId: null });
}
