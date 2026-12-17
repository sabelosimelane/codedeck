import { isDeepStrictEqual } from 'node:util';
import { initialReviewPath, notePath, readInitialReview } from './run-notes.js';
import { createHash } from 'node:crypto';
import { createSafeDocReader } from './safe-doc-reader.js';
import { parseTestProofs, PROOF_GUIDANCE } from './test-proof.js';
import { isContractEvidence } from './dependency-discovery.js';
import { requiredCheckIds } from './closure-decision.js';
import { repairFindings } from './repair-evidence.js';
import { selectReviewScope, traceProblem, boundaryProblem, traceInstructions, boundaryInstructions } from './review-scope.js';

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

export function baselineProblem(proof, repositories, receipt) {
  const prefix = 'Baseline evidence for ' + proof.checkId + ': ';
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt))
    return prefix + 'expected a JSON object';
  const problems = [];
  if (!repositories.some(repo => repo.baseCommit === proof.baseline.base)) {
    const bases = repositories.map(repo => repo.baseCommit)
      .filter(base => typeof base === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base));
    problems.push('PROOF.baseline.base must match a recorded repository baseCommit' +
      (bases.length ? ' (' + bases.join(', ') + ')' : ' (none recorded)'));
  }
  for (const [field, source, expected] of [
    ['base', 'PROOF.baseline.base', proof.baseline.base],
    ['checkId', 'PROOF.checkId', proof.checkId],
    ['procedure', 'PROOF.procedure', proof.procedure],
    ['failure', 'PROOF.observed', proof.observed],
    ['environment', 'PROOF.baseline.environment', proof.baseline.environment],
    ['candidateEnvironment', 'receipt.environment', receipt.environment],
  ]) {
    if (!Object.hasOwn(receipt, field)) problems.push('receipt.' + field + ' is missing (must match ' + source + ')');
    else if (receipt[field] !== expected) problems.push('receipt.' + field + ' must match ' + source + ' exactly');
  }
  if (!problems.length) return null;
  return prefix + problems.join('. ') +
    '. Cite the matching JSON receipt in PROOF.evidence or rerun the same procedure on the recorded base and candidate and cite a new receipt. Preserve prior evidence';
}

export function baselineMatches(proof, repositories, receipt, environment) {
  return baselineProblem(proof, repositories, {...receipt, candidateEnvironment:environment}) === null;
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
    'For a baseline failure cite a JSON evidence file with base, checkId, procedure, failure, environment and candidateEnvironment. Use the recorded repository baseCommit. The receipt must match the PROOF exactly, including procedure, failure (observed) and both environments.',
    'Use existing test or evidence files. Record evidence outside product files. Include this exact line in your step note:',
    header,
    'Required risk categories (give an excluded case with a reason when irrelevant): ' + risks.join(', '),
    'Acceptance IDs: ' + (snapshot.requirements ?? []).map(item => item.id).join(', '),
    PROOF_GUIDANCE,
  ].join('\n');
}

export function evidenceReader(run, repositories, fs) {
  const read = createSafeDocReader({ roots: repositories.map(repo => repo.worktreePath), host:run.host, fs,
    runEvidence:{notesDir:run.definition.notesDir, root:run.worktreePath},
    label:'evidence', allowedExtRe:/\.(?:[cm]?[jt]sx?|md|json|ya?ml|proto|dbml|graphql|toml|xml|java|kt|go|py|rs|txt|log|rb|cs|sh)$/i });
  const reads = new Map();
  return path => {
    if (!reads.has(path)) reads.set(path,read(path));
    return reads.get(path);
  };
}

async function checkEvidence(proofs, repositories, fs, run) {
  const read = evidenceReader(run,repositories,fs);
  const digests = new Map();
  for (const proof of proofs) {
    // The proof parser has already validated and screened both relative paths.
    async function file(field, path) {
      const identity = proof.checkId + ' PROOF.' + field + ' (' + path + ')';
      let doc;
      try { doc = await read(path); }
      catch (error) { throw new Error(identity + ': ' + error.message, {cause:error}); }
      if (!doc.text.trim()) throw new Error(identity + ': empty file, cite nonempty evidence');
      return doc;
    }
    const evidence = await file('evidence', proof.evidence);
    if (proof.evidence.startsWith('.codedeck/')) digests.set(proof.checkId,evidence.source.digest);
    if (proof.contract) {
      const { source } = proof.contract;
      const { text } = await file('contract.source', source);
      if (proof.outcome === 'pass' && !isContractEvidence(source, text))
        throw new Error(proof.checkId + ' PROOF.contract.source (' + source + '): expected an independent contract, JSON must contain a nonempty object or array');
    }
    if (proof.baseline) {
      let receipt;
      try { receipt = JSON.parse(evidence.text); }
      catch { throw new Error('Baseline evidence for ' + proof.checkId + ': expected valid JSON in PROOF.evidence'); }
      const problem = baselineProblem(proof, repositories, receipt);
      if (problem) throw new Error(problem);
    }
  }
  return digests;
}

const retryRisks = new Map([['local','retry-before'],['service','retry-before'],['resume','retry-after']]);
const retryInstructions = [
  'Exercise each retry entry independently with a non-default choice and a control. Check reconstructed inputs, current support, defaults and side effects at the actual consumer.',
  'RETRY local | <retry-before checkId> for client resend without a server acknowledgement.',
  'RETRY service | <retry-before checkId> for a received request interrupted before durable state is complete.',
  'RETRY resume | <retry-after checkId> for recovery with saved state.',
  'Use those two-field lines with distinct pass/fail PROOF IDs. For an absent path use NO RETRY <kind> | <scope-based reason>. Use NEEDS_INPUT for essential blocked checks.',
].join('\n');

const supportRisks = new Map(['withdrawn','superseded','invalidated'].map(kind=>[kind,'current-support']));
const supportInstructions = [
  'For each changed decision, follow supporting inputs through revisions to the final action. Exercise the actual consumer with unchanged support as a control, then change only the decisive input after initial acceptance. Check both old and new outcomes and side effects. Provider availability alone cannot prove decision correctness.',
  'SUPPORT withdrawn | <checkId> remove backing without replacement.',
  'SUPPORT superseded | <checkId> replace backing with a different choice or version.',
  'SUPPORT invalidated | <checkId> retain backing but invalidate a prerequisite or its eligibility.',
  'Write only the two fields per line. Link distinct current-support pass/fail PROOFs with observed control and changed results. For an absent transition use NO SUPPORT <kind> | <scope-based reason>. Use NEEDS_INPUT for blocked essential checks.',
].join('\n');

function validateCoverage(note, proofs) {
  const lines = note.split(/\r?\n/).map(line=>line.trim());
  const problem = traceProblem(lines) || boundaryProblem(lines);
  if (problem) throw new Error(problem);
  validateCaseLinks(lines, proofs, 'RETRY', retryRisks);
  validateCaseLinks(lines, proofs, 'SUPPORT', supportRisks);
}

function validateCaseLinks(lines, proofs, label, risks) {
  const remaining = new Set(risks.keys());
  const used = new Set();
  for (const line of lines) {
    const fields = /^(NO )?(RETRY|SUPPORT)\b(.*)$/.exec(line);
    if (!fields || fields[2] !== label) continue;
    const match = /^ (\w+)\s*\|\s*([^|]+)$/.exec(fields[3]);
    if (!match || !match[2].trim() || !remaining.delete(match[1]))
      throw new Error('Missing, duplicate or invalid '+label+' record');
    if (fields[1]) continue;
    const id = match[2].trim();
    if (used.has(id)) throw new Error('Use distinct '+label+' proofs');
    used.add(id);
    const proof = proofs.find(p=>p.checkId===id);
    const risk = risks.get(match[1]);
    if (proof?.risk !== risk || !['pass','fail'].includes(proof.outcome))
      throw new Error(label+' '+match[1]+' needs a focused '+risk+' proof');
  }
  if (remaining.size) throw new Error('Missing '+label+' '+[...remaining].join(', '+label+' '));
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
  const delivery = run.definition.closureCapability === 'delivery-v1';
  const risks = applicableRisks(snapshot.body, before.repositories);
  const header = 'TEST-PROOF ' + attempt + ' ' + before.manifestDigest;
  let brief = testBrief(header, risks, snapshot.body, await readPlan(run));
  if (delivery) {
    brief += '\nVerification snapshot: ' + snapshot.digest;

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

  const actor = 'agent:' + step.name.replace(/[^A-Za-z0-9 _-]/g,'').trim().slice(0,32);
  const initialFile = initialReviewPath(run.definition, stepIndex);
  const marker = 'Independent Test '+attempt+' '+before.manifestDigest;
  const firstBrief = [
    marker,
    'Leave the tracked todo file unchanged throughout Test when task status is unchanged. Put session notes only in the run notes. Even a summary added to the todo invalidates the candidate. Defer any required task changes until reconciliation.',
    'Recorded baseline commits (use the applicable base, never assume HEAD): ' + JSON.stringify(before.repositories.map(({repository,baseCommit}) => ({repository,baseCommit}))),
    'First derive adverse cases from the owner request and acceptance criteria. Do not read earlier step notes, README.md, brief.md, repair lists or previous verdicts until CodeDeck asks you to reconcile. Defer any conflicting sequencing instructions below. Respect all safety, scope and resource constraints.',
    'Request: '+JSON.stringify(run.input),
    'Acceptance criteria: '+JSON.stringify((snapshot.body.requirements ?? []).map(({id,excerpt})=>({id,excerpt}))),
    'For this phase or change, exercise a realistic failure path and a control through the actual consumer. Check interacting risks, including state changes and mode-specific limits where applicable. Use focused local checks only, without edits outside run notes. Record actual outputs and a reproducible command. Use NEEDS_INPUT for unavailable essential evidence.',
    'In the initial note include the coverage records below. In combined Review and Test use one shared set. Record every defect as a failing PROOF, and also as a FINDING in combined review.',
    ...(step.reviewCapability === 'combined' ? [] : [traceInstructions.replace('review note','initial note').replace('a FINDING','a failing PROOF'), boundaryInstructions.replace('FINDING lines','failing PROOF lines')]),
    retryInstructions,
    supportInstructions,
    'Use '+run.definition.notesDir+'/evidence/ for your own immutable results or probes. Cite the full project-relative file in evidence. Keep the file unchanged through closure. Cite an existing test only if it reproduces the claimed behaviour.',
    'Before your first signal put the TEST-PROOF header below and your independent PROOF lines in '+initialFile+'. Include at least one focused pass or failure. For combined review append them to the same INITIAL judgement. Keep all original PROOF records unchanged in the final note, adding any new checks separately. Leave the final note untouched until CodeDeck requests reconciliation. Defer repairs and final suites until then.',
  ].join('\n');

  function record(proofs, pass, digest, kind, digests) {
    store.appendChecks(proofs.map(proof => {
      const body = {protocol:'test-v1', stepIndex, attempt, pass, candidateDigest:digest,
        snapshotDigest:snapshot.digest, checkId:proof.checkId, outcome:proof.outcome, proof};
      if (digests.has(proof.checkId)) body.evidenceDigest = digests.get(proof.checkId);
      const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
      return {runId:run.id, snapshotId:snapshot.id, kind, actor, body, dedupeKey:(kind === 'check' ? 'test-v1' : kind)+':'+hash};
    }));
  }

  // Initial claims are immutable evidence, never closing checks. On reattachment
  // use the original journal entries rather than trusting an edited note.
  function initialClaims() {
    return store.readRunHistory(run.id).events.filter(event => event.kind === 'initial_test'
      && event.body.stepIndex === stepIndex && event.body.attempt === attempt);
  }
  const reconciled = 'RECONCILED '+attempt;
  function reconcile() {
    const ids = requiredCheckIds(snapshot, store.readRunHistory(run.id).events);
    return 'Now read '+run.definition.notesDir+'/README.md, brief.md and earlier Developer, Review and Test notes. Compare their conclusions with your independent results. Verify disputed behaviour and every open check against this candidate. Reuse passing evidence only for identical inputs. Copy the independent PROOF lines unchanged from '+initialFile+' into '+notePath(run.definition,stepIndex)+' with the header, a separate line '+reconciled+', additional checks and any REPAIR lines. Follow the original Test instructions and signal again.\nRequired check IDs: '+ids.join(', ');
  }

  async function capture(pass) {
    if (initialClaims().length) return null;
    const note = await readInitialReview({worktreePath:run.worktreePath,definition:run.definition,stepIndex,fs});
    try {
      if (note.status !== 'present' || !note.content.split(/\r?\n/).includes(header))
        throw new Error('Missing '+header+' in '+initialFile);
      const proofs = parseTestProofs(note.content);
      if (delivery) validateCoverage(note.content, proofs);
      if (!proofs.some(p=>p.risk !== 'suite' && ['pass','fail'].includes(p.outcome)))
        throw new Error('Independent Test needs a focused pass or failure');
      if (proofs.some(p=>p.repair)) throw new Error('Defer test repairs until reconciliation');
      const candidate = await buildManifest(run);
      if (!candidate.complete || candidate.manifestDigest !== before.manifestDigest ||
          store.latestSnapshot(run.id)?.id !== snapshot.id) throw new Error('Test inputs changed before independent evidence was recorded. Resume on the current candidate');
      const digests = await checkEvidence(proofs, candidate.repositories, fs, run);
      record(proofs,pass,candidate.manifestDigest,'initial_test',digests);
    } catch (error) {
      return {ok:false,followUp:true,reason:error.message,correction:error.message+'. '+firstBrief};
    }
    return {ok:false,followUp:true,recorded:true,reason:'Independent Test evidence recorded',correction:reconcile()};
  }

  async function confirm(pass, signal) {
    const note = await readStepNote(run, stepIndex);
    if (note.status !== 'present' || !note.content.split(/\r?\n/).includes(header)) return decline('Expected ' + header);
    // The first signal can stay visible while Test works on the handoff.
    if (delivery && !note.content.split(/\r?\n/).includes(reconciled)) {
      return {ok:false,followUp:true,reason:'Waiting for '+reconciled,correction:reconcile()};
    }
    const candidate = await buildManifest(run);
    if (!candidate.complete) return decline('Test candidate has missing inputs');
    let proofs, digests;
    try {
      proofs = parseTestProofs(note.content);
      if (delivery) {
        const final = new Map(proofs.map(p=>[p.checkId,p]));
        const initial = initialClaims();
        if (!initial.length) return decline('Missing independent Test evidence');
        for (const {body} of initial) {
          if (body.candidateDigest !== before.manifestDigest || body.snapshotDigest !== snapshot.digest ||
              !isDeepStrictEqual(body.proof,final.get(body.checkId)))
            return decline('Preserve independent PROOF '+body.checkId+' from '+initialFile);
        }
      }
      validateTestChanges(before.repositories, candidate.repositories, proofs, step.readOnly, snapshot.body.lockedTests);
      digests = await checkEvidence(proofs, candidate.repositories, fs, run);
      if (delivery) for (const {body} of initialClaims()) {
        if (body.evidenceDigest !== digests.get(body.checkId)) return decline('Evidence changed for '+body.checkId);
      }
    } catch (error) {
      return decline(error.message);
    }
    if (store.latestSnapshot(run.id)?.id !== snapshot.id) return decline('Requirements changed during Test');
    record(proofs,pass,candidate.manifestDigest,'check',digests);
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
  return {brief, confirm, header, snapshotDigest:snapshot.digest, ...(delivery ? {capture, firstBrief, marker} : {})};
}
