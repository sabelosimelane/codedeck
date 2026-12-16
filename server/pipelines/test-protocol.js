import { createHash } from 'node:crypto';
import { createSafeDocReader } from './safe-doc-reader.js';
import { parseTestProofs, PROOF_GUIDANCE } from './test-proof.js';
import { isContractEvidence } from './dependency-discovery.js';
import { requiredCheckIds } from './closure-decision.js';
import { repairFindings } from './repair-evidence.js';
import { selectReviewScope } from './review-scope.js';

const rules = [
  ['contract', /contract|schema|payload|consumer|validator|serializ|\.proto\b|graphql|api\b/i],
  ['current-support', /recommend|support|withdraw|vote|quorum|ensemble/i],
  ['retry-before', /retr(?:y|ies)|resubmit|replay/i],
  ['retry-after', /retr(?:y|ies)|resubmit|replay/i],
  ['disabled', /disable|off mode|feature flag/i],
  ['boundary', /catalog|librar|limit|threshold|pagination|size|capacity/i],
  ['recovery', /error|recover|failure|timeout/i],
  ['cancellation', /cancel|abort|interrupt/i],
  ['permissions', /permission|access control|auth|role|privilege/i],
  ['concurrency', /concurren|race|simultaneous|parallel/i],
  ['duplicates', /duplicate|idempoten|repeat delivery/i],
  ['stale', /stale|cache|outdated|revision|invalidation/i],
];

function files(repo) {
  return new Map([...repo.committedFiles, ...repo.stagedFiles, ...repo.unstagedFiles, ...repo.untrackedFiles]
    .map(file => [file.path, file.digest]));
}

// Suggestions are derived without looking at previous passes. Test must account for
// each suggestion, including false positives, and can add cases not inferred here.
export function applicableRisks(snapshot, repositories) {
  const boundaries = [
    snapshot.request?.text,
    ...(snapshot.requirements ?? []).map(item => item.excerpt),
    ...(snapshot.dependencies ?? []).map(item => item.label),
    ...repositories.flatMap(repo => [...files(repo).keys()]),
  ].join('\n');
  const risks = rules.filter(([,pattern]) => pattern.test(boundaries)).map(([risk]) => risk);
  if (risks.length > 1) risks.push('combination');
  return risks;
}

export function validateTestChanges(before, after, proofs, readOnly, locked = []) {
  const repairs = new Set(proofs.flatMap(p => p.repair ? [p.repair.path] : []));
  if (before.length !== after.length) throw new Error('Test repository set changed');
  for (const repo of after) {
    const original = before.find(item => item.repository === repo.repository);
    if (!original || original.headCommit !== repo.headCommit || original.baseCommit !== repo.baseCommit)
      throw new Error('Test revision changed during verification');
    const previous = files(original);
    const current = files(repo);
    for (const path of new Set([...previous.keys(), ...current.keys()])) {
      if (previous.get(path) === current.get(path)) continue;
      if (readOnly) throw new Error('Test changed a read-only checkout');
      if (locked.includes(path)) throw new Error('Test changed a locked test');
      if (!current.has(path) || current.get(path) === 'DELETED' || !repairs.delete(path))
        throw new Error('Test must limit changes to documented test repairs');
    }
  }
  if (repairs.size) throw new Error('Test repair does not match the actual changed tests');
}

export function baselineMatches(proof, repositories, receipt, environment) {
  return repositories.some(repo => repo.baseCommit === proof.baseline.base)
    && receipt?.base === proof.baseline.base && receipt.checkId === proof.checkId
    && receipt.procedure === proof.procedure && receipt.failure === proof.observed
    && receipt.environment === proof.baseline.environment && receipt.environment === environment;
}

function testBrief(header, risks, snapshot, plan) {
  const {scope} = selectReviewScope({plan});
  return [
    'Before consulting prior passes, derive adverse cases from changed boundaries and their interactions across phases.',
    'Check recovery, cancellation, changed permissions, races, duplicate delivery, stale support at action time, retry before and after persistence, disabled paths and sizes below, at and above limits.',
    'Trace producer → validator → consumer → visible outcome. Compare real versioned or independently pinned contracts with mocks. Use failing assertions or controlled local mutations only. Never change live data.',
    scope === 'phase' ? 'Target this phase and affected interactions.' :
      'Reconcile the whole change. On feature closure run suites sequentially across changed repositories. Keep targeted workflows scoped. Respect project worker limits.',
    'Preserve stable check IDs. For each failed behaviour use CONTINUE and a matching REPAIR line. Change only unlocked tests. Record skipped and flaky outcomes with reasons.',
    'For a baseline failure cite a JSON evidence file with base, checkId, procedure, failure, environment and candidateEnvironment. Both environments must match.',
    'Use existing test or evidence files. Record evidence outside product files. Include this exact line in your step note:',
    header,
    'Required risk categories (give an excluded case with a reason when irrelevant): ' + risks.join(', '),
    'Acceptance IDs: ' + (snapshot.requirements ?? []).map(item => item.id).join(', '),
    PROOF_GUIDANCE,
  ].join('\n');
}

async function checkEvidence(proofs, repositories, fs, host) {
  const read = createSafeDocReader({ roots: repositories.map(repo => repo.worktreePath), host, fs,
    label:'evidence', allowedExtRe:/\.(?:[cm]?[jt]sx?|md|json|ya?ml|proto|graphql|toml|xml|java|kt|go|py|rs|txt|log|rb|cs|sh)$/i });
  for (const proof of proofs) {
    const evidence = await read(proof.evidence);
    if (!evidence.text.trim()) throw new Error('Empty evidence for ' + proof.checkId);
    if (proof.contract) {
      const { source } = proof.contract;
      const { text } = await read(source);
      if (!text.trim() || (proof.outcome === 'pass' && !isContractEvidence(source, text)))
        throw new Error('Expected a valid independent contract');
    }
    if (proof.baseline) {
      let receipt;
      try { receipt = JSON.parse(evidence.text); }
      catch { throw new Error('Expected JSON baseline evidence'); }
      if (!baselineMatches(proof, repositories, receipt, receipt?.candidateEnvironment))
        throw new Error('Baseline evidence does not match the recorded base, check, failure, procedure and environment');
    }
  }
}

function decline(reason) {
  return {ok:false, reason, correction:'CodeDeck: ' + reason + '. Correct the current Test note and signal again.'};
}

export async function prepareTest({run, stepIndex, attempt, store, buildManifest, readPlan, readStepNote, fs}) {
  const step = run.definition.steps[stepIndex];
  if (!step.testCapability || run.purpose === 'eval' || !store || !run.definition.notesDir) return null;
  const snapshot = store.latestSnapshot(run.id);
  if (!snapshot) return null;
  const before = await buildManifest(run);
  if (!before.complete) throw new Error('Test candidate has missing inputs');
  const risks = applicableRisks(snapshot.body, before.repositories);
  const header = 'TEST-PROOF ' + attempt + ' ' + before.manifestDigest;
  let brief = testBrief(header, risks, snapshot.body, await readPlan(run));
  if (run.definition.closureCapability === 'delivery-v1') {
    const { events } = store.readRunHistory(run.id);
    brief += '\nVerification snapshot: ' + snapshot.digest;
    brief += '\nRequired check IDs: ' + requiredCheckIds(snapshot,events).join(', ');
    if (step.suiteCapability) {
      brief += '\nOn final closure run each changed repository suite sequentially and record actual commands and exit codes using these forms:';
      for (const repo of before.repositories)
        brief += '\nSUITE ' + repo.repository + ' | <full-suite command> | exit <code>';
    }
    for (const dep of snapshot.body.dependencies ?? []) {
      const choice = snapshot.body.decisions?.find(d => d.id === dep.id);
      if (dep.critical) brief += '\nDependency data: ' + JSON.stringify({id:dep.id,check:dep.check,label:dep.label,choice});
    }
  }

  async function confirm(pass, signal) {
    const note = await readStepNote(run, stepIndex);
    if (note.status !== 'present' || !note.content.split(/\r?\n/).includes(header)) return decline('Expected ' + header);
    const candidate = await buildManifest(run);
    if (!candidate.complete) return decline('Test candidate has missing inputs');
    let proofs;
    try {
      proofs = parseTestProofs(note.content);
      validateTestChanges(before.repositories, candidate.repositories, proofs, step.readOnly, snapshot.body.lockedTests);
      await checkEvidence(proofs, candidate.repositories, fs, run.host);
    } catch (error) {
      return decline(error.message);
    }
    if (store.latestSnapshot(run.id)?.id !== snapshot.id) return decline('Requirements changed during Test');
    const actor = 'agent:' + step.name.replace(/[^A-Za-z0-9 _-]/g,'').trim().slice(0,32);
    store.appendChecks(proofs.map(proof => {
      const body = {protocol:'test-v1', stepIndex, attempt, pass, candidateDigest:candidate.manifestDigest,
        snapshotDigest:snapshot.digest, checkId:proof.checkId, outcome:proof.outcome, proof};
      const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
      return {runId:run.id, snapshotId:snapshot.id, kind:'check', actor, body, dedupeKey:'test-v1:' + digest};
    }));
    const failures = proofs.filter(p => p.outcome === 'fail');
    if (failures.length) {
      if (signal !== 'CONTINUE') return decline('Use CONTINUE with matching REPAIR lines for behavioural failures');
      let repairs;
      try { repairs = repairFindings(note.content, attempt); }
      catch (error) { return decline(error.message); }
      if (failures.some(p => !repairs.some(line => line.startsWith(p.checkId + ' |'))))
        return decline('Include a matching REPAIR line per failed check');
    }
    const missing = risks.filter(risk => !proofs.some(p => p.risk === risk));
    if (missing.length && signal === 'COMPLETE') return decline('Missing PROOF or reason for exclusion for ' + missing.join(', '));
    return null;
  }
  return {brief, confirm, header, snapshotDigest:snapshot.digest};
}
