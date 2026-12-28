/**
 * What becomes of the proofs Verify recorded earlier when a candidate is judged: which checks count
 * again, and why the others do not. `assessChecks` alone decides what may be reused. This only names
 * its decision, for the quality journal, and never widens it. Pure: nothing is read or stored here.
 */
import { createHash } from 'node:crypto';
import { inputDimension } from './candidate-manifest.js';
import { assessChecks } from './closure-decision.js';
import { CHECK_ID } from './repair-accountability.js';

const DIMENSIONS = ['requirement', 'base', 'source', 'test', 'contract'];
const inOrder = found => DIMENSIONS.filter(name => found.has(name));

// A key from before check IDs were bounded can be free text, which the journal must not repeat.
export const journalCheckId = id => CHECK_ID.test(id) ? id : 'opaque:' + createHash('sha256').update(id).digest('hex');

/** Paths the manifest counts as contracts because the scope lists them, whatever they are named. */
function listedSources({ sources = [], identity }) {
  const numbered = identity?.roots?.length > 1;
  return new Set(sources.map(({ path }) => numbered ? path.replace(/^\d+\//, '') : path));
}

const manifestInputs = repositories => repositories.map(({ repository, baseCommit, inputFiles }) =>
  ({ repository, baseCommit, files: Array.isArray(inputFiles) ? inputFiles.map(({ path, digest }) => [path, digest]) : null }));

/** The dimensions two sets of inputs differ in. Empty when these inputs do not show a difference. */
function changedDimensions(before, after, listed) {
  const found = new Set();
  const earlier = new Map(before.map(repo => [repo.repository, repo]));
  if (before.length !== after.length || after.some(repo => !earlier.has(repo.repository))) return found;
  for (const repo of after) {
    const old = earlier.get(repo.repository);
    if (!old.files || !repo.files) continue;
    const moved = old.baseCommit !== repo.baseCommit;
    if (moved) found.add('base');
    const was = new Map(old.files);
    const is = new Map(repo.files);
    for (const path of new Set([...was.keys(), ...is.keys()])) {
      if (was.get(path) === is.get(path)) continue;
      // Only changed files are listed. Over another base, a file listed on one side alone may be the same file.
      if (moved && !(was.has(path) && is.has(path))) continue;
      found.add(listed.has(path) ? 'contract' : inputDimension(path));
    }
  }
  return found;
}

/**
 * One entry for each check the run needs. `changedEvidence` names the checks whose recorded artifact
 * no longer has the bytes it was recorded with, which only a reader of the files can tell.
 * `missing` stands for what was never recorded: the check itself, or what its candidate consisted of.
 */
export function compareProofs({ snapshot, events, candidate, testIndex, changedEvidence = new Set() }) {
  const candidateDigest = candidate.manifestDigest;
  const { scope, reusable, latest, wrongRisk } = assessChecks({ snapshot, events, candidateDigest, testIndex });
  const listed = listedSources(snapshot.body);

  function candidateReasons(judged) {
    if (judged === candidateDigest) return [];
    const recorded = events.findLast(({ kind, body }) => kind === 'scope' && body.candidateDigest === judged && body.inputs);
    const reasons = recorded ? inOrder(changedDimensions(recorded.body.inputs, manifestInputs(candidate.repositories), listed)) : [];
    return reasons.length ? reasons : ['missing'];
  }

  function judge(id) {
    const event = latest.get(id);
    if (!event) return { eventId: null, decision: 'no_credit', reasons: ['missing'] };
    const { body } = event;
    const eventId = event.id;
    if (body.protocol !== 'test-v1' || body.stepIndex !== testIndex) return { eventId, decision: 'no_credit', reasons: ['purpose'] };
    if (body.outcome !== 'pass') return { eventId, decision: 'no_credit', reasons: ['outcome'] };
    if (reusable.has(id) && !changedEvidence.has(id)) return { eventId, decision: 'reused', reasons: [] };

    const reasons = new Set();
    const owner = scope.owner.get(id);
    if (event.snapshotId !== snapshot.id || body.snapshotDigest !== snapshot.digest) reasons.add('requirement');
    if (owner?.action === 'replace' && owner.value !== body.proof.procedure) reasons.add('requirement');
    for (const reason of candidateReasons(body.candidateDigest)) reasons.add(reason);
    if (scope.contracts.has(id) && (!scope.contracts.get(id) || body.proof.contract?.source !== scope.contracts.get(id))) reasons.add('contract');
    if (wrongRisk.has(id) || scope.conflicts.has(id) || (scope.risks.has(id) && scope.risks.get(id) !== body.proof.risk)) reasons.add('risk');
    if (changedEvidence.has(id)) reasons.add('evidence');
    if (scope.findings.has(id) && event.position < scope.findings.get(id)) reasons.add('finding');
    if (!reasons.size) throw new Error('compareProofs: no reason found for refusing the pass of ' + journalCheckId(id));
    return { eventId, decision: 'invalidated', reasons: [...reasons] };
  }
  return [...scope.required].map(id => ({ checkId: journalCheckId(id), ...judge(id) }));
}

/** The last other candidate this step recorded a check on, or null. */
export function previousCandidate(events, { candidateDigest, testIndex }) {
  return events.findLast(({ kind, body }) => kind === 'check' && body.protocol === 'test-v1' && body.stepIndex === testIndex
    && body.candidateDigest !== candidateDigest)?.body.candidateDigest ?? null;
}

/** A verdict that arrived when what it judged was no longer there: none of its passes counts. */
export function staleProofs({ proofs, before, after, snapshot, requirementsChanged }) {
  const changed = changedDimensions(manifestInputs(before.repositories), manifestInputs(after.repositories), listedSources(snapshot.body));
  const plan = new Map(before.repositories.map(repo => [repo.repository, repo.acceptanceDigest ?? null]));
  if (requirementsChanged || after.repositories.some(repo => plan.has(repo.repository) && plan.get(repo.repository) !== (repo.acceptanceDigest ?? null)))
    changed.add('requirement');
  const reasons = changed.size ? inOrder(changed) : ['missing'];
  return proofs.map(({ checkId, outcome }) => outcome === 'pass'
    ? { checkId, eventId: null, decision: 'invalidated', reasons }
    : { checkId, eventId: null, decision: 'no_credit', reasons: ['outcome', ...reasons] });
}
