import { parseSuiteLines } from './run-progress.js';
import { isDeepStrictEqual } from 'node:util';
import { initialReviewPath, notePath, readInitialReview } from './run-notes.js';
import { createHash } from 'node:crypto';
import { createSafeDocReader } from './safe-doc-reader.js';
import { inspectTestProofs, PROOF_GUIDANCE } from './test-proof.js';
import { isContractEvidence } from './dependency-discovery.js';
import { assessChecks, requiredCheckRisks } from './closure-decision.js';
import { compareProofs, previousCandidate, staleProofs } from './proof-reuse.js';
import { repairFindings } from './repair-evidence.js';
import { repairRecords } from './verifier-repairs.js';
import { classifyVerificationFailure, validateTestOnlyPatch } from './adaptive-verification.js';
import { runGit } from './run-worktree.js';
import { isRunnerOutput, isUncomparedPath } from './candidate-manifest.js';
import { isDependencyPath } from './verify-workspace.js';
import * as localWorkspace from './verify-workspace.js';
import { execFile as localExecFile } from 'node:child_process';
import localFs from 'node:fs/promises';
import { join } from 'node:path';
import { selectReviewScope, coveredNames, plannedCheckTarget, traceProblem, boundaryProblem, traceInstructions, boundaryInstructions, boundaryRow } from './review-scope.js';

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

const MOVED_PREFIX = 'Moved from Main: ';

// validateTestChanges refuses such a change and stops the run, so a step prompt cannot allow it.
const productEditRule = 'Make no product source change in this step, however small: CodeDeck stops the run when it finds one. '
  + 'This overrides any instruction to fix a defect yourself. Record the defect as a failing PROOF and write the exact change in its REPAIR line, so that Develop can apply it directly.';

/**
 * How to report a defect that was already in the changes moved from Main into the task. The run did
 * not build that code, so the owner decides about it after the run: a baseline PROOF is listed for them, where a
 * failing PROOF, a FINDING or a REPAIR would start another round of Develop.
 */
function movedChangesRule(repositories) {
  const moved = repositories.filter(repo => repo.movedCommit);
  if (!moved.length) return null;
  return [
    'Changes moved from Main: ' + moved.map(repo => `${repo.repository} commit ${repo.movedCommit} (see them with git diff ${repo.movedCommit}^ ${repo.movedCommit})`).join(', ')
      + '. The owner had this work in Main before the task began, so this run did not build it.',
    'Before you record a defect in code that commit changed, run the same probe on an export of that commit (git archive) under the run evidence folder.',
    'If it fails there in the same way and is critical or high, record it with outcome baseline, that commit as baseline.base, its receipt as evidence, and a disposition that starts with "' + MOVED_PREFIX + '" and says in plain words what goes wrong and the smallest fix. Write no FINDING, REPAIR or IMPACT line for it. This overrides the FINDING and failing PROOF instructions: CodeDeck lists it for the owner to decide after the run. List a lesser one under Follow-ups in your note.',
    'If it does not fail there, this run caused it: record it as a failing PROOF as usual.',
  ].join('\n');
}

// A test that was red before the change cannot be repaired by another round of Develop. Recorded as a
// baseline PROOF it is listed and the run closes (closure-decision.js); recorded as failed it blocks for good.
const knownSuiteRule = [
  'A full suite whose failing tests all fail in the same way without this change also fails on the recorded base. Do not send that back to Develop, and do not record the suite as fail: a failed check always blocks. This overrides any instruction to report CONTINUE for a failing suite. The same holds for a single test file.',
  'A test that fails only sometimes needs a comparison: at least 5 runs each on the base and on this change, same command, same load, with the same failure on both and both counts in the disposition. If it fails clearly more often with the change, the change made it worse: record it as a failing PROOF; when the counts are too close to tell, run 10 each. Record it as flaky only when no comparison is possible, with the reason: CodeDeck lists it for the owner after the run, never as passed.',
  'To show it, run the same suite command on an export of the base (git archive) under the run evidence folder. A receipt of an earlier round for the same base, command and failing tests may be cited again. Then write one PROOF for the suite, under its required check ID if it has one, with risk suite, outcome baseline, procedure exactly the command of its SUITE line, observed naming every failing test, and that run as its receipt.',
  'Keep the real exit code in the SUITE line and write no FINDING, REPAIR or IMPACT line for the suite. With nothing else open, signal COMPLETE with the passing VERDICT line: CodeDeck lists the failure as one that predates the change and closes the run. Where the request names that suite, it is listed for the owner to look at after the run.',
  'While something else still needs repair, record the suite as skip with the reason. A failing test that passes on the base is caused by this change: record it as a failing PROOF as usual.',
].join('\n');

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

class TestChangeError extends Error {
  constructor(action, message) {
    super(message);
    this.action = action;
  }
}

const TEST_LIMIT = 'Test must limit changes to documented test repairs';

function validateRevisions(before, after) {
  if (before.length !== after.length) throw new TestChangeError('blocked', 'Test repository set changed');
  for (const repo of after) {
    const original = before.find(item => item.repository === repo.repository);
    if (!original || original.headCommit !== repo.headCommit || original.baseCommit !== repo.baseCommit)
      throw new TestChangeError('blocked', 'Test revision changed during verification');
  }
}

export function validateTestChanges(before, after, proofs, readOnly, locked = []) {
  const repairs = new Set(proofs.flatMap(p => p.repair ? [p.repair.path] : []));
  validateRevisions(before, after);
  for (const repo of after) {
    const original = before.find(item => item.repository === repo.repository);
    const previous = files(original);
    const current = files(repo);
    for (const path of new Set([...previous.keys(), ...current.keys()])) {
      if (previous.get(path) === current.get(path)) continue;
      if (readOnly) throw new TestChangeError('blocked', 'Test changed a read-only checkout');
      if (locked.includes(path)) throw new TestChangeError('blocked', 'Test changed a locked test');
      if (!current.has(path) || current.get(path) === 'DELETED' || !repairs.delete(path))
        throw new TestChangeError('blocked', TEST_LIMIT);
    }
  }
  if (repairs.size) throw new TestChangeError('correct', 'Test repair does not match the actual changed tests');
}

// The files a PROOF may name as repaired (test-proof.js).
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.(?:go|py)|Test\.(?:java|kt))$/;

/**
 * The test files that already differ from HEAD, as they are before Verify touches them. The text of any
 * other file is in Git. A prompt that is taken up after a restart has the same candidate, so the same text.
 */
async function pinTestTexts(repositories, fs) {
  const texts = new Map();
  for (const repo of repositories) {
    for (const file of [...repo.stagedFiles, ...repo.unstagedFiles, ...repo.untrackedFiles]) {
      if (file.digest !== 'DELETED' && TEST_FILE.test(file.path))
        texts.set(join(repo.worktreePath, file.path), await textOf(repo, file, fs));
    }
  }
  return texts;
}

async function textOf(repo, {path, digest}, fs) {
  const bytes = await fs.readFile(join(repo.worktreePath, path));
  if (createHash('sha256').update(bytes).digest('hex') !== digest)
    throw new TestChangeError('blocked', 'Test file changed while it was read: ' + path);
  return bytes.toString('utf8');
}

/**
 * What stands at each path the candidate holds no digest of: a link's target or a hash of the file, never
 * its text. The prompt keeps only one digest of this comparison baseline.
 */
async function pinUncompared(repositories, fs) {
  const identities = new Map();
  for (const repo of repositories) {
    for (const {path, digest} of repo.inputFiles) if (digest === 'UNCOMPARED')
      identities.set(join(repo.worktreePath, path), {path, identity:await identityOf(join(repo.worktreePath, path), fs)});
  }
  return identities;
}

async function identityOf(file, fs) {
  try {
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) return 'link ' + await fs.readlink(file);
    if (!stat.isFile()) return null;
    return 'file ' + createHash('sha256').update(await fs.readFile(file)).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw error;
  }
}

const contents = repo => new Map([...files(repo), ...(repo.inputFiles ?? []).map(file => [file.path, file.digest])]);

/** The paths by which two manifests differ. Progress is not among them: it has a digest of its own. */
function changedPaths(before, after) {
  return after.flatMap(repo => {
    const previous = contents(before.find(item => item.repository === repo.repository));
    const current = contents(repo);
    return [...new Set([...previous.keys(), ...current.keys()])].filter(path => previous.get(path) !== current.get(path));
  });
}

/** The repositories as they would be with the changes of the workspace in them. */
function withChanges(repositories, changes) {
  return repositories.map(repo => {
    const digests = new Map(changes.filter(change => change.repository === repo.repository)
      .map(change => [change.path, change.afterDigest ?? 'DELETED']));
    if (!digests.size) return repo;
    const known = files(repo);
    const replaced = list => list.map(file => digests.has(file.path) ? {...file, digest:digests.get(file.path)} : file);
    const added = [...digests].filter(([path]) => !known.has(path)).map(([path, digest]) => ({path, digest}));
    const inputs = [...digests].filter(([path]) => !repo.inputFiles.some(file => file.path === path)).map(([path, digest]) => ({path, digest}));
    return {...repo, committedFiles:replaced(repo.committedFiles), stagedFiles:replaced(repo.stagedFiles),
      unstagedFiles:[...replaced(repo.unstagedFiles), ...added], untrackedFiles:replaced(repo.untrackedFiles),
      inputFiles:[...replaced(repo.inputFiles), ...inputs]};
  });
}

/**
 * The changes of an adaptive Verify that `validateTestChanges` let through, judged by content. `edits`
 * are those of its workspace, which are not in the checkout yet.
 */
async function validateTestPatch(before, after, pinned, {fs, execFile, edits = []}) {
  const changes = [];
  const current = await pinUncompared(after, fs);
  const uncompared = [...new Set([...pinned.uncompared.keys(), ...current.keys()])]
    .filter(key => pinned.uncompared.get(key)?.identity === null || current.get(key)?.identity === null
      || pinned.uncompared.get(key)?.identity !== current.get(key)?.identity)
    .map(key => (current.get(key) ?? pinned.uncompared.get(key)).path);
  for (const repo of after) {
    const original = before.find(item => item.repository === repo.repository);
    const previous = files(original);
    for (const [path, digest] of files(repo)) {
      if (previous.get(path) === digest) continue;
      const committed = async () => {
        const git = args => runGit(execFile, ['--no-optional-locks', '-C', repo.worktreePath, ...args]);
        if (!(await git(['ls-tree', '-z', repo.headCommit, '--', path])).stdout) return null;
        return (await git(['cat-file', 'blob', repo.headCommit + ':' + path])).stdout;
      };
      const edited = edits.find(edit => edit.repository === repo.repository && edit.path === path);
      changes.push({ path, before: pinned.texts.get(join(repo.worktreePath, path)) ?? await committed(),
        after: edited ? edited.after.toString('utf8') : await textOf(repo, {path, digest}, fs) });
    }
  }
  refuseViolations(validateTestOnlyPatch({changes, uncompared}));
}

function refuseViolations({ok, violations}) {
  if (!ok) throw new TestChangeError('blocked', violations.map(item => item.reason).join('. ') + '. No part of this change was accepted');
}

// The Git change lists omit required inputs outside Git and paths whose
// contents could not be compared. Only the edits already authorized by
// validateTestChanges may explain the difference between the two manifests.
function correctionInputProblem(before, after) {
  for (const repo of after) {
    const original = before.find(item => item.repository === repo.repository);
    for (const entry of [original, repo]) {
      if (!Array.isArray(entry.inputFiles)) return 'Missing verification inputs for ' + repo.repository;
      for (const file of entry.inputFiles) {
        if (typeof file?.path !== 'string' || !file.path.trim()
            || typeof file.digest !== 'string' || !/^(?:[a-f0-9]{64}|DELETED)$/.test(file.digest))
          return 'Cannot compare all verification inputs for ' + repo.repository;
      }
    }
    const index = entry => new Map(entry.inputFiles.map(file => [file.path, file.digest]));
    const expected = index(original);
    const previous = files(original);
    for (const [path, digest] of files(repo)) {
      if (previous.get(path) !== digest) expected.set(path, digest);
    }
    if (!isDeepStrictEqual(expected, index(repo))) return 'Other verification inputs changed for ' + repo.repository;
  }
  return null;
}

export function baselineProblem(proof, repositories, receipt) {
  const prefix = 'Baseline evidence for ' + proof.checkId + ': ';
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt))
    return prefix + 'expected a JSON object';
  const problems = [];
  const movedCommits = repositories.map(repo => repo.movedCommit).filter(Boolean);
  if (movedCommits.includes(proof.baseline.base)) {
    // The owner decides from this text, so it must say that the run did not build the code.
    if (!proof.disposition?.startsWith(MOVED_PREFIX)) problems.push('PROOF.disposition must start with "' + MOVED_PREFIX + '"');
  } else if (!repositories.some(repo => repo.baseCommit === proof.baseline.base)) {
    const bases = [...repositories.map(repo => repo.baseCommit), ...movedCommits]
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

function testBrief(header, risks, snapshot, {scope, phases}, repairs = false) {
  return [
    repairs ? 'Derive adverse cases from the repairs and what they affect. Cover the kinds below only where a repair touches them.'
      : 'Before consulting prior passes, derive adverse cases from changed boundaries and their interactions across phases.',
    'Check recovery, cancellation, changed permissions, races, duplicate delivery, stale support at action time, retry before and after persistence, disabled paths and sizes below, at and above limits.',
    'Trace producer → validator → consumer → visible outcome. Compare real versioned or independently pinned contracts with mocks. Use failing assertions or controlled local mutations only. Never change live data.',
    phases ? 'Target ' + plannedCheckTarget(phases) + ' and affected interactions. Run the tests of '
      + (phases.length > 0 ? 'those phases' : 'that work') + ' and the build or type check of each changed package. Do not run the full suite: the final check does.' :
    scope === 'phase' ? 'Target this phase and affected interactions.' :
      (repairs ? 'Target the repairs and what they affect.' : 'Reconcile the whole change.') + ' On feature closure run suites sequentially across changed repositories. Keep targeted workflows scoped. Respect project worker limits.',
    'Preserve stable check IDs. For each failed behaviour use CONTINUE and a matching REPAIR line. Change only unlocked tests. Record skipped and flaky outcomes with reasons.',
    productEditRule,
    'For a baseline failure cite a JSON evidence file with base, checkId, procedure, failure, environment and candidateEnvironment. Use the recorded repository baseCommit. The receipt must match the PROOF exactly, including procedure, failure (observed) and both environments.',
    'Use existing test or evidence files. Record evidence outside product files. Include this exact line in your step note:',
    header,
    'Required risk categories (give an excluded case with a reason when irrelevant): ' + risks.join(', '),
    'Acceptance IDs: ' + (snapshot.requirements ?? []).map(item => item.id).join(', '),
    PROOF_GUIDANCE,
  ].join('\n');
}

const EVIDENCE_FILE = /\.(?:[cm]?[jt]sx?|md|json|ya?ml|proto|dbml|graphql|toml|xml|java|kt|go|py|rs|txt|log|rb|cs|sh)$/i;

export function evidenceReader(run, repositories, fs) {
  const read = createSafeDocReader({ roots: repositories.map(repo => repo.worktreePath), host:run.host, fs,
    runEvidence:{notesDir:run.definition.notesDir, root:run.worktreePath},
    label:'evidence', allowedExtRe:EVIDENCE_FILE });
  const reads = new Map();
  return path => {
    if (!reads.has(path)) reads.set(path,read(path));
    return reads.get(path);
  };
}

async function checkEvidence(proofs, repositories, fs, run, problems, corrected = null) {
  const inCheckout = evidenceReader(run,repositories,fs);
  // A corrected test is cited as Verify wrote it, before it is taken over into the checkout.
  const inWorkspace = corrected?.paths.size ? createSafeDocReader({ roots:corrected.roots, host:run.host, fs, label:'evidence', allowedExtRe:EVIDENCE_FILE }) : null;
  const read = path => corrected?.paths.has(path) ? inWorkspace(path) : inCheckout(path);
  const digests = new Map();
  for (const proof of proofs) {
    // Both paths have passed the proof parser. Inspect them independently so
    // a bad evidence extension does not hide a bad contract in the same line.
    async function file(field, path) {
      const identity = proof.checkId + ' PROOF.' + field + ' (' + path + ')';
      let doc;
      try { doc = await read(path); }
      catch (error) {
        if (error.status === 409 || error.status === 503)
          throw new TestChangeError('blocked', identity + ': ' + error.message);
        if (error.status !== 400) throw error;
        problems.push(identity + ': ' + error.message);
        return null;
      }
      if (doc.text.trim()) return doc;
      problems.push(identity + ': empty file, cite nonempty evidence');
      return null;
    }
    const evidence = await file('evidence', proof.evidence);
    if (evidence && proof.evidence.startsWith('.codedeck/')) digests.set(proof.checkId,evidence.source.digest);
    if (proof.contract) {
      const { source } = proof.contract;
      const contract = await file('contract.source', source);
      if (contract && proof.outcome === 'pass' && !isContractEvidence(source, contract.text))
        problems.push(proof.checkId + ' PROOF.contract.source (' + source + '): expected an independent contract, JSON must contain a nonempty object or array');
    }
    if (evidence && proof.baseline) {
      let receipt;
      try { receipt = JSON.parse(evidence.text); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        problems.push('Baseline evidence for ' + proof.checkId + ': expected valid JSON in PROOF.evidence');
        continue;
      }
      const problem = baselineProblem(proof, repositories, receipt);
      if (problem) problems.push(problem);
    }
  }
  return digests;
}

// Verification never waits for the owner (decideForOwner in run-engine.js), so a check that cannot run is
// recorded as such: CodeDeck sends it back once and then lists it for the owner after the run.
const BLOCKED_CHECK = 'Nobody answers during this step. When an essential check cannot run here, try a local stand-in first; only if that fails too record it with outcome skip, saying what you tried and what the owner should do and expect.';
const retryRisks = new Map([['local','retry-before'],['service','retry-before'],['resume','retry-after']]);
const retryInstructions = [
  'Exercise each retry entry independently with a non-default choice and a control. Check reconstructed inputs, current support, defaults and side effects at the actual consumer.',
  'RETRY local | <retry-before checkId> for client resend without a server acknowledgement.',
  'RETRY service | <retry-before checkId> for a received request interrupted before durable state is complete.',
  'RETRY resume | <retry-after checkId> for recovery with saved state.',
  'Use those two-field lines with distinct pass/fail PROOF IDs. For an absent path use NO RETRY <kind> | <scope-based reason>. ' + BLOCKED_CHECK,
].join('\n');

const supportRisks = new Map(['withdrawn','superseded','invalidated'].map(kind=>[kind,'current-support']));
const supportInstructions = [
  'For each changed decision, follow supporting inputs through revisions to the final action. Exercise the actual consumer with unchanged support as a control, then change only the decisive input after initial acceptance. Check both old and new outcomes and side effects. Provider availability alone cannot prove decision correctness.',
  'SUPPORT withdrawn | <checkId> remove backing without replacement.',
  'SUPPORT superseded | <checkId> replace backing with a different choice or version.',
  'SUPPORT invalidated | <checkId> retain backing but invalidate a prerequisite or its eligibility.',
  'Write only the two fields per line. Link distinct current-support pass/fail PROOFs with observed control and changed results. For an absent transition use NO SUPPORT <kind> | <scope-based reason>. ' + BLOCKED_CHECK,
].join('\n');

function validateCoverage(note, proofs, problems) {
  const lines = note.split(/\r?\n/).map(line=>line.trim());
  const trace = traceProblem(lines);
  if (trace) problems.push(trace);
  const boundary = boundaryProblem(lines);
  // The limit is arbitrary note text. Do not reflect it into another prompt.
  if (boundary) problems.push(boundary.split(' for ')[0] + '. Use one line per limit and consumer. ' + boundaryRow
    + '. Keep all five mode names. Where appropriate replace EXECUTED and its triple with NA <reason> or BLOCKED <obstacle>.');
  validateCaseLinks(lines, proofs, 'RETRY', retryRisks, problems);
  validateCaseLinks(lines, proofs, 'SUPPORT', supportRisks, problems);
}

function validateCaseLinks(lines, proofs, label, risks, problems) {
  const remaining = new Set(risks.keys());
  const used = new Set();
  for (const [index,line] of lines.entries()) {
    const fields = /^(NO )?(RETRY|SUPPORT)\b(.*)$/.exec(line);
    if (!fields || fields[2] !== label) continue;
    const match = /^ (\w+)\s*\|\s*([^|]+)$/.exec(fields[3]);
    if (!match || !match[2].trim() || !remaining.delete(match[1])) {
      problems.push('Missing, duplicate or invalid '+label+' record on line '+(index+1));
      continue;
    }
    if (fields[1]) continue;
    const id = match[2].trim();
    if (used.has(id)) problems.push('Use distinct '+label+' proofs on line '+(index+1));
    used.add(id);
    const proof = proofs.find(p=>p.checkId===id);
    const risk = risks.get(match[1]);
    if (proof?.risk !== risk || !['pass','fail','skip'].includes(proof.outcome)) {
      const observed = proof ? proof.checkId+' has '+proof.risk+' / '+proof.outcome : 'no matching valid PROOF';
      problems.push(label+' '+match[1]+' needs a focused '+risk+' proof (pass or fail), '+observed);
    }
  }
  for (const kind of remaining) problems.push('Missing '+label+' '+kind+' | <distinct '+risks.get(kind)+' pass/fail checkId>');
}

// What a claim without a result may become. Never excluded: the closing decision does not track an
// excluded check, so the run would close without listing it. A flaky check was seen failing, which
// neither a pass nor a skip may hide.
const LATER_OUTCOMES = Object.freeze({
  skip: ['skip', 'pass', 'fail', 'flaky', 'baseline'],
  flaky: ['flaky', 'fail', 'baseline'],
});

/**
 * Whether the final note keeps a claim of the first, independent judgement. What was observed then is
 * never revised. A check that had no result may get one afterwards, under the same risk.
 */
function keepsIndependentClaim(initial, final) {
  if (isDeepStrictEqual(initial, final)) return true;
  if (!final || final.risk !== initial.risk) return false;
  return LATER_OUTCOMES[initial.outcome]?.includes(final.outcome) ?? false;
}

function isDryRun(pass, options) {
  if (!Number.isSafeInteger(pass) || pass < 1) throw new TypeError('Expected Test pass to be a positive integer');
  if (options === undefined) return false;
  if (!options || typeof options !== 'object' || Array.isArray(options) || !Object.hasOwn(options,'dryRun')
      || Object.keys(options).length !== 1 || typeof options.dryRun !== 'boolean')
    throw new TypeError('Expected Test options with only a boolean dryRun');
  return options.dryRun;
}

/**
 * Whether a failing suite is shown to fail the same way without the change: the note proves this very
 * command, as a suite, on a base of the repository the SUITE line names. The receipt behind the proof
 * is checked when the note is accepted (`baselineProblem`). It never makes the suite pass: closure
 * lists the failure, for the owner to look at after the run when the scope names the check.
 */
export function isKnownSuiteFailure(suite, proofs, repositories) {
  for (const field of ['repository', 'command'])
    if (typeof suite?.[field] !== 'string' || !suite[field].trim()) throw new TypeError('suite.' + field + ' must be text');
  if (!Number.isSafeInteger(suite.exitCode)) throw new TypeError('suite.exitCode must be an integer');
  if (!Array.isArray(proofs)) throw new TypeError('proofs must be an array');
  if (!Array.isArray(repositories)) throw new TypeError('repositories must be an array');
  const bases = repositories.filter(repo => repo.repository === suite.repository)
    .flatMap(repo => [repo.baseCommit, repo.movedCommit]).filter(Boolean);
  return suite.exitCode !== 0 && proofs.some(proof => proof.risk === 'suite' && proof.outcome === 'baseline'
    && proof.procedure === suite.command && bases.includes(proof.baseline.base));
}

// The draft and the final journalled note must satisfy the same close rules.
export function closingNoteProblem(content, attempt, step, manifest) {
  const verdicts = content.split(/\r?\n/).map(line => line.trim()).filter(line => /^VERDICT\b/.test(line));
  if (verdicts.length && (verdicts.length !== 1 || verdicts[0] !== 'VERDICT ' + attempt + ' PASS'))
    return 'Resolve the latest negative or ambiguous verification verdict.';
  try {
    const repairs = repairFindings(content,attempt);
    if (repairs.length) return 'Resolve outstanding repairs: ' + repairs.map(line=>line.split(' | ')[0]).join(', ');
    const suites = parseSuiteLines(content);
    const {proofs} = inspectTestProofs(content);
    if (suites.some(suite => suite.exitCode !== 0 && !isKnownSuiteFailure(suite, proofs, manifest.repositories)))
      return 'Resolve the failing suite in the verification note. If it fails the same way on the recorded base, prove it with a PROOF of risk suite and outcome baseline whose procedure is exactly the command of the SUITE line';
    if (step.suiteCapability) {
      for (const repo of manifest.repositories) {
        const changed = repo.inheritedUncommitted || repo.headCommit !== repo.baseCommit;
        if (changed && !suites.some(suite => suite.repository === repo.repository))
          return 'Missing final suite for ' + repo.repository;
      }
    }
  } catch {
    return 'Record valid structured verification evidence for this attempt.';
  }
  return null;
}

function decline(stage, file, problems, action = 'correct') {
  const reason = problems[0];
  const guide = stage === 'test-initial'
    ? 'Keep earlier verdicts private until reconciliation. For an absent path give a scope-based NO RETRY or NO SUPPORT reason.'
    : 'Retain independent proof lines unchanged, except a skip you have run or a flaky check you have compared since, and route failed checks to Develop with CONTINUE and matching REPAIR lines.';
  const help = BLOCKED_CHECK + ' Never mark skipped checks as passing.';
  const report = [file, ...problems, guide, help].join('\n');
  const correction = action === 'correct'
    ? [reason, 'Correct '+file+' and signal again.', guide, help].join(' ')
    : reason;
  return {ok:false, action, stage, reason, report, correction, ...(stage==='test-initial' ? {followUp:true} : {})};
}

export async function prepareTest({run, stepIndex, attempt, store, timing, buildManifest, readPlan, readStepNote, fs, plannedCheck,
  execFile = localExecFile, verifyWorkspace = localWorkspace}) {
  const step = run.definition.steps[stepIndex];
  if (!step.testCapability || run.purpose === 'eval' || !store || !run.definition.notesDir) return null;
  const snapshot = store.latestSnapshot(run.id);
  if (!snapshot) return null;
  const before = await buildManifest(run);
  if (!before.complete) throw new Error('Test candidate has missing inputs');
  const delivery = run.definition.closureCapability === 'delivery-v1';
  const adaptive = delivery && run.purpose === 'work' && run.definition.adaptive?.intent === 'deliver';
  const pinned = adaptive ? { texts:await pinTestTexts(before.repositories, fs ?? localFs),
    uncompared:await pinUncompared(before.repositories, fs ?? localFs) } : null;
  const uncomparedMarker = pinned ? 'Verify path identities: ' + createHash('sha256')
    .update(JSON.stringify([...pinned.uncompared].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex') : null;
  const risks = applicableRisks(snapshot.body, before.repositories);
  const header = 'TEST-PROOF ' + attempt + ' ' + before.manifestDigest;
  const plan = await readPlan(run);
  const scope = selectReviewScope({plan, plannedCheck});
  // What a planned check is about; null for any other pass.
  const planned = scope.phases ? {
    header: scope.phases.length > 0 ? 'Planned check of ' + coveredNames(scope.phases) + '. Run the tests of these phases'
      : 'Planned check of ' + plannedCheckTarget([]) + '. Run the tests of that work',
    target: scope.phases.length > 0 ? 'the covered phases' : 'that work',
  } : null;
  const intermediate = scope.scope === 'phase';
  const canReverify = delivery && step.testCapability === 'test-v1' && step.readOnly === false
    && step.repeat?.mode === 'loop_back' && stepIndex === run.definition.steps.length - 1
    && (run.definition.progressFile || adaptive) && !intermediate && !scope.completionBlocked;
  // Verify corrects tests in a copy of the candidate, so that a refused change was never in the checkout.
  const isolated = adaptive && step.readOnly === false;
  const openWorkspace = () => verifyWorkspace.openVerifyWorkspace({worktreePath:run.worktreePath, notesDir:run.definition.notesDir, stepIndex, attempt,
    repositories:before.repositories, execFile});
  // What the checkout must still be: the candidate, or that with the correction this attempt took over.
  let expected = before.repositories;
  let closingLines = '';
  if (delivery) {
    closingLines += '\nVerification snapshot: ' + snapshot.digest;

    if (step.suiteCapability && !intermediate) {
      closingLines += '\nOn final closure run each changed repository suite sequentially and record actual commands and exit codes using these forms:';
      for (const repo of before.repositories)
        closingLines += '\nSUITE ' + repo.repository + ' | <full-suite command> | exit <code>';
    }
  }
  // A repair round (review-protocol) asks for the same records about less of the change.
  const briefFor = repairs => testBrief(header, risks, snapshot.body, scope, repairs) + closingLines;
  // Kept apart from the brief: the engine sends these lines inline when the command has room and
  // otherwise pins them, whole, in the brief file the agent is told to read first.
  const dependencyLines = [];
  if (delivery) {
    for (const dep of snapshot.body.dependencies ?? []) {
      const choice = snapshot.body.decisions?.find(d => d.id === dep.id);
      if (dep.critical) dependencyLines.push('Dependency data: ' + JSON.stringify({id:dep.id,check:dep.check,label:dep.label,choice}));
    }
  }
  const dependencyBrief = dependencyLines.join('\n');

  const actor = 'agent:' + step.name.replace(/[^A-Za-z0-9 _-]/g,'').trim().slice(0,32);
  const initialFile = initialReviewPath(run.definition, stepIndex);
  const marker = 'Independent Test '+attempt+' '+before.manifestDigest;
  const movedRule = movedChangesRule(before.repositories);
  const firstBriefFor = repairs => [
    marker,
    'Leave the tracked todo file unchanged throughout Test when task status is unchanged. Put session notes only in the run notes. Even a summary added to the todo invalidates the candidate. Defer any required task changes until reconciliation.',
    'Recorded baseline commits (use the applicable base, never assume HEAD): ' + JSON.stringify(before.repositories.map(({repository,baseCommit}) => ({repository,baseCommit}))),
    repairs ? 'Repair round: test the repairs and what they affect, as listed above. The earlier notes follow after your first judgement. Defer any conflicting sequencing instructions below. Respect all safety, scope and resource constraints.'
      : 'First derive adverse cases from the owner request and acceptance criteria. Do not read earlier step notes, README.md, brief.md, repair lists or previous verdicts until CodeDeck asks you to reconcile. Defer any conflicting sequencing instructions below. Respect all safety, scope and resource constraints.',
    'Request: '+JSON.stringify(run.input),
    'Acceptance criteria: '+JSON.stringify((snapshot.body.requirements ?? []).map(({id,excerpt})=>({id,excerpt}))),
    (planned ? 'For what this check covers' : 'For this phase or change') + ', exercise a realistic failure path and a control through the actual consumer. Check interacting risks, including state changes and mode-specific limits where applicable. Use focused local checks only, without edits outside run notes. Record actual outputs and a reproducible command. ' + BLOCKED_CHECK,
    'Use stable scenario IDs without run or round numbers. Give genuinely different checks distinct IDs. Keep the original risk category when retesting.',
    'In the initial note include the coverage records below. In combined Review and Test use one shared set. Record every defect as a failing PROOF, and also as a FINDING in combined review.',
    ...(movedRule ? [movedRule] : []),
    // Only local combined steps receive these instructions from the Review protocol.
    ...(step.reviewCapability === 'combined' && run.host === 'local' ? [] : [
      traceInstructions.replace('review note','initial note').replace('a FINDING','a failing PROOF'),
      boundaryInstructions.replace('FINDING lines','failing PROOF lines'),
    ]),
    retryInstructions,
    supportInstructions,
    'Use '+run.definition.notesDir+'/evidence/ for your own immutable results or probes. Cite the full project-relative file in evidence. Keep the file unchanged through closure. Cite an existing test only if it reproduces the claimed behaviour.',
    'Before your first signal put the TEST-PROOF header below and your independent PROOF lines in '+initialFile+'. Include at least one focused pass or failure. For combined review append them to the same INITIAL judgement. Keep all original PROOF records unchanged in the final note, adding any new checks separately; only a skip may later get its result and a flaky one its comparison, under the same ID and risk. Leave the final note untouched until CodeDeck requests reconciliation. Defer repairs and final suites until then.',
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

  // What was decided about earlier proofs, for the accounts of an adaptive run. It decides nothing itself.
  const objectiveId = run.definition.adaptive ? store.objectives.idOf(run.id) : null;
  function recordReuse(fields, entries) {
    if (entries.length) store.objectives.appendReuse(run.id, {version:1, objectiveId, stepIndex, attempt, ...fields, entries});
  }
  /** A verdict on inputs that are no longer there. It is refused below; this says what became of it. */
  function recordStale(proofs, candidate, latest = snapshot) {
    if (!objectiveId) return;
    const requirementsChanged = latest.digest !== snapshot.digest;
    const moved = candidate.manifestDigest !== before.manifestDigest;
    if (!moved && !requirementsChanged) return;
    recordReuse({candidateDigest:candidate.manifestDigest, snapshotDigest:latest.digest, previousCandidateDigest:moved ? before.manifestDigest : null},
      staleProofs({proofs, before, after:candidate, snapshot, requirementsChanged}));
  }
  // `proven` are the checks the note at hand proves itself: those were run again, not reused.
  async function outstanding(candidate, {proven = new Map(), recording}) {
    const {events} = store.readRunHistory(run.id);
    const {scope,reusable,latest} = assessChecks({snapshot,events,candidateDigest:candidate.manifestDigest,testIndex:stepIndex});
    const {required,risks:pinned,findings,cases} = scope;
    // A recorded artifact is outside Git. Recheck bytes before suggesting reuse.
    const read = evidenceReader(run,candidate.repositories,fs);
    const changedEvidence = new Set();
    for (const id of reusable) {
      const {body} = latest.get(id);
      if (!body.evidenceDigest) continue;
      try {
        if ((await read(body.proof.evidence)).source.digest === body.evidenceDigest) continue;
      } catch {
        // Unreadable evidence stays on the list. The exit gate also reads it again.
      }
      reusable.delete(id);
      changedEvidence.add(id);
    }
    if (objectiveId && recording) {
      const candidateDigest = candidate.manifestDigest;
      recordReuse({candidateDigest, snapshotDigest:snapshot.digest, previousCandidateDigest:previousCandidate(events,{candidateDigest,testIndex:stepIndex})},
        compareProofs({snapshot,events,candidate,testIndex:stepIndex,changedEvidence}).filter(entry=>!proven.has(entry.checkId)));
    }
    const remaining = [...required].filter(id=>!reusable.has(id));
    const format = id => pinned.has(id) ? id+' ['+pinned.get(id)+']' : id;
    return {remaining, format, cases, findings};
  }

  async function workspaceInstructions() {
    const {places} = await openWorkspace();
    return ['Correct tests only in the copy of the candidate made for this attempt, one folder per repository, and run the corrected tests there:',
      ...places.map(({repository, path}) => 'TEST-WORKSPACE ' + repository + ' | ' + path),
      'Never edit the checkout itself: a file that changes there stops this step. This overrides any other place given for a test edit. Name a corrected file in its PROOF by its path in the repository. '
        + 'CodeDeck takes the corrections over into the checkout, all or none, when it accepts your signal; product files, installed dependencies, new modes and links are refused. Run the suites in the checkout and keep .codedeck out of them.'];
  }

  async function reconcile(recording) {
    const {remaining, format, cases, findings} = await outstanding(before,{recording});
    const repairs = remaining.filter(id=>cases.get(id)?.failed);
    return [
      'Now read '+run.definition.notesDir+'/README.md, brief.md and earlier Developer, Review and Test notes. Compare their conclusions with your independent results. Verify disputed behaviour and affected checks against this candidate.',
      'Copy the independent PROOF lines unchanged from '+initialFile+' into '+notePath(run.definition,stepIndex)+' with the header, a separate line '+reconciled+', additional checks and any REPAIR lines.',
      productEditRule,
      ...(isolated ? await workspaceInstructions() : []),
      ...(canReverify ? ['This overrides earlier instructions about test edits. If you correct an unlocked test, document the repair in its PROOF and submit CONTINUE. CodeDeck starts a fresh Verify attempt for the final suite. Leave the corrected test unchanged on that attempt.'] : []),
      ...(movedRule ? [movedRule] : []),
      ...(timing ? [timing.workflowGuidance(run)] : []),
      intermediate
        ? (planned ? planned.header + ', the build or type check of each changed package and mandatory phase gates.' : 'Intermediate phase. Run only affected checks and mandatory phase gates.')
          + ' Defer the full regression suite.'
        : 'Final acceptance. Reproduce outstanding failures first, then check affected behaviour. If these pass, run each required full suite once on the final candidate.',
      ...(intermediate ? [] : [knownSuiteRule]),
      'For CONTINUE verify '+(planned ? planned.target : 'this phase')+', affected interactions and outstanding repairs. Do not replay unrelated historical passes during intermediate work. Report every new failure. For COMPLETE cover every outstanding ID and run all required final suites. Reuse passing evidence only for identical inputs. Brackets indicate mandatory risk. Exercise that risk, never relabel a different check.',
      ...(repairs.length ? ['Recheck prior failures: '+repairs.map(format).join(', ')] : []),
      'Write a separate PROOF for each required ID exactly as listed, without the risk annotation. Grouped prose, ranges and renamed IDs do not count. Reuse matching current evidence and run only missing probes.',
      'Required check IDs: '+remaining.filter(id=>!cases.get(id)?.failed && (!intermediate || findings.has(id))).map(format).join(', '),
      ...(intermediate ? ['Tasks of the plan are still unticked. Full coverage is checked at closure.'] : []),
    ].join('\n');
  }

  function checkPinnedRisks(proofs, problems, independent) {
    const pinned = requiredCheckRisks(snapshot,store.readRunHistory(run.id).events);
    for (const {checkId,risk} of proofs) {
      const expected = pinned.get(checkId);
      if (!expected || expected === risk) continue;
      // Blind Test cannot see any earlier result or the required category.
      problems.push(independent
        ? checkId+' conflicts with a reserved check identity. Use a distinct scenario ID and update its links.'
        : checkId+' requires '+expected+' but received '+risk+'. Exercise the original risk with fresh proof. Give any different case a distinct ID.');
    }
  }

  const finalFile = notePath(run.definition,stepIndex);
  function declineInitial(problems, action) {
    return decline('test-initial',initialFile,problems,action);
  }
  function declineFinal(problems, action) {
    return decline('test-final',finalFile,problems,action);
  }

  // Someone else may work in the checkout. What they changed is named and left as it is.
  function validateUntouched(candidate) {
    validateRevisions(before.repositories, candidate.repositories);
    const changed = changedPaths(expected, candidate.repositories);
    if (changed.length) throw new TestChangeError('blocked', TEST_LIMIT + '. Changed in the checkout, outside the test workspace: '
      + changed.slice(0,20).join(', ') + (changed.length > 20 ? ' and ' + (changed.length - 20) + ' more' : ''));
  }

  /** The corrections of the workspace that are not in the checkout yet, without what a test run left behind. */
  async function workspaceEdits() {
    if (!isolated) return {places:[], edits:[]};
    const {places} = await openWorkspace();
    const edits = (await verifyWorkspace.readWorkspaceChanges({places, execFile})).filter(edit => edit.kind !== 'added'
      || isDependencyPath(edit.path) || !isRunnerOutput(edit.path));
    return {places, edits};
  }

  /** Takes the validated corrections over, and returns the candidate they make. */
  async function promote({places, edits}, judged) {
    try { await verifyWorkspace.promoteWorkspaceChanges({places, changes:edits}); }
    catch (error) { throw new TestChangeError('blocked', 'The corrected tests were not taken over: ' + error.message); }
    const candidate = await buildManifest(run);
    const unexpected = candidate.complete ? changedPaths(judged, candidate.repositories) : ['missing inputs'];
    if (unexpected.length) throw new TestChangeError('blocked', 'The checkout changed while the corrected tests were taken over: ' + unexpected.slice(0,20).join(', '));
    expected = candidate.repositories;
    return candidate;
  }

  async function validateCheckout(candidate, proofs, edits = []) {
    if (isolated) validateUntouched(candidate);
    // Checked by where the file is, so that a dependency's own test is no test Verify may correct.
    const dependencies = edits.filter(edit => isDependencyPath(edit.path)).map(edit => edit.path);
    if (dependencies.length) throw new TestChangeError('blocked', 'Test changed installed dependencies: ' + dependencies.join(', ') + '. No part of this change was accepted');
    // No proof can document a link, a mode or a name that may hold a secret: the candidate holds no digest of them.
    const uncompared = edits.filter(edit => edit.beforeType === 'link' || edit.afterType === 'link' || edit.kind === 'retyped' || isUncomparedPath(edit.path)
      || before.repositories.find(repo => repo.repository === edit.repository).inputFiles.some(file => file.path === edit.path && file.digest === 'UNCOMPARED'));
    refuseViolations(validateTestOnlyPatch({changes:[], uncompared:uncompared.map(edit => edit.path)}));
    const judged = withChanges(candidate.repositories, edits);
    validateTestChanges(before.repositories, judged, proofs, step.readOnly, snapshot.body.lockedTests);
    if (adaptive) await validateTestPatch(before.repositories, judged, pinned, {fs:fs ?? localFs, execFile, edits});
    // The candidate stores progress outside the source and test file lists.
    const progress = run.definition.progressFile;
    if (!progress) return false;
    const oldPlan = before.repositories.find(r=>r.worktreePath === run.worktreePath)?.acceptanceDigest;
    const newPlan = candidate.repositories.find(r=>r.worktreePath === run.worktreePath)?.acceptanceDigest;
    if (oldPlan === newPlan) return false;
    if (step.readOnly) throw new TestChangeError('blocked','Test changed read-only progress');
    if (snapshot.body.lockedTests?.includes(progress)) throw new TestChangeError('blocked','Test changed a locked progress file');
    if (!oldPlan || !newPlan) throw new TestChangeError('blocked','Test progress file disappeared or was replaced');
    return true;
  }

  async function capture(pass, options) {
    const dryRun = isDryRun(pass, options);
    if (initialClaims().length) return null;
    const note = await readInitialReview({worktreePath:run.worktreePath,definition:run.definition,stepIndex,fs});
    if (note.status !== 'present')
      return declineInitial(['Expected '+initialFile+' ('+note.status+') with '+header],note.status==='unreadable'?'blocked':'correct');
    const {proofs, problems} = inspectTestProofs(note.content);
    if (!note.content.split(/\r?\n/).includes(header)) problems.unshift('Missing '+header+' in '+initialFile);
    validateCoverage(note.content, proofs, problems);
    checkPinnedRisks(proofs,problems,true);
    if (!proofs.some(p=>p.risk !== 'suite' && ['pass','fail'].includes(p.outcome)))
      problems.push('Independent Test needs a focused pass or failure');
    if (proofs.some(p=>p.repair)) problems.push('Defer test repairs until reconciliation');

    const candidate = await buildManifest(run);
    if (!candidate.complete) return declineInitial(['Test candidate has missing inputs'],'blocked');
    const latest = store.latestSnapshot(run.id);
    if (!dryRun) recordStale(proofs,candidate,latest);
    if (latest?.id !== snapshot.id || latest.digest !== snapshot.digest)
      return declineInitial(['Requirements changed during Test'],'blocked');
    let digests;
    try {
      // A content digest alone misses revision changes. Check the complete
      // checkout before allowing an automatic retry or recording evidence.
      const progressChanged = await validateCheckout(candidate, []);
      if (candidate.manifestDigest !== before.manifestDigest) {
        if (step.readOnly === false && progressChanged && /^[a-f0-9]{64}$/.test(before.progressRetryDigest)
            && before.progressRetryDigest === candidate.progressRetryDigest) {
          return {...declineInitial(['Test progress changed before independent evidence was recorded. Reverify on a fresh attempt.'],'restart'),
            restartDigest:candidate.manifestDigest, restartSnapshotDigest:snapshot.digest};
        }
        return declineInitial(['Test inputs changed before independent evidence was recorded. Inspect changes before resuming.'],'blocked');
      }
      digests = await checkEvidence(proofs, candidate.repositories, fs, run, problems);
    } catch (error) {
      if (!(error instanceof TestChangeError)) throw error;
      return declineInitial([error.message,...problems],error.action);
    }
    if (problems.length) return declineInitial(problems);
    // The pre-submission check must never reveal prior notes, required IDs or
    // findings. Only the engine's real signal can open reconciliation.
    const advance = {ok:false,action:'advance',stage:'test-initial',followUp:true};
    if (dryRun) return {...advance,reason:'Independent Test evidence ready to submit'};
    record(proofs,pass,candidate.manifestDigest,'initial_test',digests);
    return {...advance,recorded:true,reason:'Independent Test evidence recorded',correction:await reconcile(true)};
  }

  async function confirm(pass, signal, options) {
    const dryRun = isDryRun(pass, options);
    if (signal !== 'COMPLETE' && signal !== 'CONTINUE') throw new TypeError('Expected Test signal COMPLETE or CONTINUE');
    const note = await readStepNote(run, stepIndex);
    if (note.status !== 'present')
      return declineFinal(['Expected '+header+' in '+finalFile+' ('+note.status+')'],note.status==='unreadable'?'blocked':'correct');
    const {proofs, problems} = inspectTestProofs(note.content);
    if (!note.content.split(/\r?\n/).includes(header)) problems.unshift('Expected '+header);
    if (delivery) checkPinnedRisks(proofs,problems,false);
    const initial = delivery ? initialClaims() : [];
    if (delivery && !initial.length) return declineFinal(['Missing independent Test evidence'],'blocked');
    if (delivery && !note.content.split(/\r?\n/).includes(reconciled)) {
      return {ok:false,action:'correct',stage:'test-final',followUp:true,reason:'Waiting for '+reconciled,correction:await reconcile(!dryRun)};
    }

    let candidate = await buildManifest(run);
    if (!candidate.complete) return declineFinal(['Test candidate has missing inputs'],'blocked');
    const final = new Map(proofs.map(p=>[p.checkId,p]));
    for (const {body} of initial) {
      if (body.candidateDigest !== before.manifestDigest || body.snapshotDigest !== snapshot.digest)
        return declineFinal(['Original Test inputs changed for '+body.checkId],'blocked');
      if (!keepsIndependentClaim(body.proof,final.get(body.checkId)))
        problems.push('Preserve independent PROOF '+body.checkId+' from '+initialFile);
    }
    let digests, progressChanged;
    let workspace = {places:[], edits:[]};
    // Only what the checks of this signal accepted goes into the checkout, and never on a preview.
    const takeOver = async () => {
      if (dryRun || !workspace.edits.length) return null;
      try { candidate = await promote(workspace, withChanges(candidate.repositories, workspace.edits)); }
      catch (error) {
        if (!(error instanceof TestChangeError)) throw error;
        return declineFinal([error.message],error.action);
      }
      workspace = {...workspace, edits:[]};
      return null;
    };
    try {
      // A malformed proof may contain a documented repair. Only classify
      // checkout changes when the full set of proof records is usable.
      if (!problems.length) {
        workspace = await workspaceEdits();
        progressChanged = await validateCheckout(candidate, proofs, workspace.edits);
      }
      digests = await checkEvidence(proofs, candidate.repositories, fs, run, problems,
        {roots:workspace.places.map(place => place.path), paths:new Set(workspace.edits.map(edit => edit.path))});
    } catch (error) {
      if (!(error instanceof TestChangeError)) throw error;
      if (!dryRun) recordStale(proofs,candidate);
      return declineFinal([error.message,...problems],error.action);
    }
    for (const {body} of initial) {
      if (isDeepStrictEqual(body.proof,final.get(body.checkId)) && body.evidenceDigest !== digests.get(body.checkId))
        return declineFinal(['Evidence changed for '+body.checkId,...problems],'blocked');
    }
    const latest = store.latestSnapshot(run.id);
    if (latest?.id !== snapshot.id || latest.digest !== snapshot.digest) {
      if (!dryRun) recordStale(proofs,candidate,latest);
      return declineFinal(['Requirements changed during Test'],'blocked');
    }
    const failures = proofs.filter(p => p.outcome === 'fail');
    const validProofs = !problems.length;
    let repairs;
    try { repairs = repairFindings(note.content, attempt); }
    catch (error) { problems.push(error.message); }
    // validateCheckout matched each repair to an actual, permitted test edit.
    // Independent results predate that edit. Never journal them against the
    // repaired candidate or let a COMPLETE signal close the old attempt.
    if (canReverify && !problems.length && !failures.length && !repairs.length && proofs.some(p => p.repair)) {
      if (!dryRun) recordStale(proofs,candidate);
      if (progressChanged)
        return declineFinal(['Test changed progress as well as tests. Inspect the changes before resuming.'],'blocked');
      const problem = correctionInputProblem(before.repositories, withChanges(candidate.repositories, workspace.edits));
      if (problem) return declineFinal([problem],'blocked');
      const refused = await takeOver();
      if (refused) return refused;
      return {...declineFinal(['Test corrected an unlocked test. Verify the corrected files in a fresh attempt.'],'restart'),
        restartDigest:candidate.manifestDigest, restartSnapshotDigest:snapshot.digest};
    }
    // A valid negative result survives an incorrect closing signal. A dry run
    // never commits the draft, and no malformed note is partially recorded.
    if (!dryRun && validProofs && (failures.length || !problems.length)) {
      const refused = await takeOver();
      if (refused) return refused;
      record(proofs,pass,candidate.manifestDigest,'check',digests);
    }
    if (failures.length && signal !== 'CONTINUE') problems.push('Use CONTINUE with matching REPAIR lines for behavioural failures');
    if (repairs) {
      const unmatched = failures.filter(p=>!repairs.some(line=>line.startsWith(p.checkId+' |')));
      if (unmatched.length) problems.push('Include a matching REPAIR line per failed check: '+unmatched.map(p=>p.checkId).join(', '));
    }
    // Verify looks further before Develop gets work on a fault that no check of this candidate shows.
    if (adaptive && repairs?.length && !problems.length) {
      try {
        const failing = new Set(failures.map(p => p.checkId));
        const {canonical,impacts,causes} = repairRecords(note.content, attempt);
        const unproven = [...canonical.keys()].filter(id => classifyVerificationFailure({impact:impacts.get(id) ?? null,
          cause:causes.get(id)?.classification ?? null, reproduced:failing.has(id)}).owner === 'diagnose');
        if (unproven.length) problems.push('Reproduce each product REPAIR on this candidate with a failing PROOF of the same ID, or drop it: ' + unproven.join(', '));
      } catch (error) { problems.push(error.message); }
    }
    const missing = risks.filter(risk => !proofs.some(p => p.risk === risk));
    if (missing.length && signal === 'COMPLETE') problems.push('Missing PROOF or reason for exclusion for '+missing.join(', '));
    if (delivery && signal === 'COMPLETE' && !problems.length) {
      const issue = closingNoteProblem(note.content, attempt, step, candidate);
      if (issue) problems.push(issue + '. Record the actual outcome. For failed checks use CONTINUE with findings.');
      else if (!intermediate) {
        // Journaled evidence may already discharge an ID. A current explicit skip
        // is settled at closure, never synthesize a pass.
        const {remaining, format} = await outstanding(candidate,{proven:final,recording:!dryRun});
        const missing = remaining.filter(id => !final.has(id)).map(format);
        if (missing.length) {
          const instruction = 'Add one PROOF per exact ID using matching current evidence. Do not repeat passing suites on unchanged inputs. Run only missing probes. Never infer a pass from prose or rename a different check.';
          const ids = 'Missing proof IDs: ' + missing.join(', ');
          const reason = missing.length + ' missing proof ID' + (missing.length === 1 ? '' : 's') +
            '. Correct the verification note in this attempt.';
          const answer = declineFinal([reason, instruction, ids]);
          const batch = missing.slice(0, 12).join(', ');
          answer.correction += ' ' + instruction + ' Missing proof IDs: ' + batch;
          if (missing.length > 12) answer.correction += '. See the full list in the reconciliation instructions.';
          return answer;
        }
      }
    }
    return problems.length ? declineFinal(problems) : null;
  }
  return {brief:briefFor(false), intermediate, dependencyBrief, confirm, header, uncomparedMarker, snapshotDigest:snapshot.digest,
    ...(delivery ? {capture, firstBrief:firstBriefFor(false), repairRound:{brief:briefFor(true), firstBrief:firstBriefFor(true)}, marker,
      // The review protocol asks for the same text, on a dry run too: capture has recorded what it says.
      reconcile:() => reconcile(false)} : {})};
}
