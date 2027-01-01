/**
 * The independent closing Review (Spec §5.1, §5.2) as the run engine applies it: the scope a
 * review step works at, recorded when it starts; for a whole-change review in a fresh context,
 * a first brief that withholds earlier notes; and a two-part handoff in the same pass — the first
 * judgement is recorded in SQLite before the earlier notes are supplied for reconciliation. Every
 * state is read back from SQLite, so a backend restart resumes where the pass stood.
 */
import { createHash } from 'node:crypto';
import { buildCandidateManifest } from './candidate-manifest.js';
import { buildRemoteManifest } from './remote-manifest.js';
import {
  selectReviewScope,
  validateReviewEventBody,
  parseInitialReview,
  parseReconciliation,
  composeIndependentBrief,
  composeRepairBrief,
  repairBaseline,
  MAX_REVIEW_INPUTS,
  composePhaseReviewBrief,
  composeReportBrief,
  composeReconciliationBrief,
} from './review-scope.js';
import { notePath, initialReviewPath } from './run-notes.js';

const needsReviewEvidence = run => ['report-v1', 'delivery-v1'].includes(run.definition.closureCapability);
const SIGNALS = new Set(['COMPLETE', 'CONTINUE']);

/** The step's agent as a quality actor: `agent:<step name>` within the store's actor alphabet. */
function agentActor(stepName) {
  const name = String(stepName).replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
  if (!/^[A-Za-z]/.test(name)) throw new Error(`review protocol: step name ${JSON.stringify(stepName)} gives no valid agent actor`);
  return `agent:${name}`;
}

const text = value => typeof value === 'string' && value.trim() !== '';

/** Owner decisions for the brief, each field checked: the launch snapshot's, then owner dispositions. */
function ownerDecisions(snapshotBody, events) {
  const decisions = snapshotBody.decisions ?? [];
  if (!Array.isArray(decisions)) throw new Error('review protocol: snapshot.decisions must be a list');
  const fromSnapshot = decisions.map((d, i) => {
    if (!text(d?.id)) throw new Error(`review protocol: snapshot decisions[${i}].id must be text`);
    if (!text(d.action)) throw new Error(`review protocol: snapshot decisions[${i}].action must be text`);
    return { id: d.id, action: d.action, reason: typeof d.reason === 'string' ? d.reason : null };
  });
  const fromOwner = events.filter(event => event.kind === 'disposition' && event.actor === 'owner').map(event => {
    const id = event.body.dependencyId ?? event.body.id;
    if (!text(id)) throw new Error(`review protocol: disposition ${event.id} has no dependencyId`);
    if (!text(event.body.action)) throw new Error(`review protocol: disposition ${event.id} has no action`);
    return { id, action: event.body.action, reason: typeof event.body.reason === 'string' ? event.body.reason : null };
  });
  return [...fromSnapshot, ...fromOwner];
}

/** A read of an agent file: its content when present; otherwise why it is not usable. */
function readStatus(read, what) {
  if (read?.status === 'present') return { content: read.content, problem: null };
  if (read?.status === 'missing') return { content: null, problem: null };
  return { content: null, problem: `${what} could not be read (${read?.status ?? 'no answer'})` };
}

/**
 * The candidate a review judges: the deterministic manifest of every worktree of the run (its
 * Phase 2 identity), with each repository's base and head. A manifest with missing inputs has no
 * digest, and a review of it is not called independent.
 */
export function createLocalManifest({ listRunPlaces, execFile, fs, qualityStore, remoteManifest } = {}) {
  if (typeof listRunPlaces !== 'function') throw new TypeError('createLocalReviewCandidate: listRunPlaces must be a function');
  if (remoteManifest !== undefined && typeof remoteManifest !== 'function') {
    throw new TypeError('createLocalManifest: remoteManifest must be a function');
  }
  return async function reviewCandidate(run) {
    const places = await listRunPlaces(run, { includeGit: true });
    if (!Array.isArray(places?.worktrees) || places.worktrees.length === 0) throw new Error(`review candidate: run ${run.id} lists no worktrees`);
    const trees = places.worktrees.map((tree, i) => {
      if (!text(tree?.repository) || !text(tree.path)) throw new Error(`review candidate: run ${run.id} worktrees[${i}] needs a repository and a path`);
      return { repository: tree.repository, worktreePath: tree.path, baseCommit: tree.baseCommit ?? null, originalBaseCommit: tree.originalBaseCommit ?? tree.baseCommit ?? null };
    });
    const delivery = run.definition.closureCapability === 'delivery-v1';
    const snapshots = delivery ? qualityStore.listSnapshots(run.id) : [];
    // Discovery prefixes multi-root paths with their ordinal. Preserve ignored
    // contracts and generated requirements even when Git reports no changes.
    const required = trees.map(() => new Set());
    for (const {body} of snapshots) {
      for (const source of body.sources ?? []) {
        const indexed = body.identity?.roots?.length > 1 && /^(\d+)\/(.+)$/.exec(source.path);
        const index = indexed ? Number(indexed[1]) : trees.findIndex(t => t.worktreePath === run.worktreePath);
        if (!required[index]) throw new Error('Missing reviewed repository for evidence');
        required[index].add(indexed ? indexed[2] : source.path);
      }
    }
    const options = {
      repositories: trees.map((tree,i) => ({ ...tree, requiredInputs:[...required[i]],
        progressFile: tree.worktreePath === run.worktreePath ? run.definition.progressFile : null })),
      ...(delivery ? {releaseNotes:run.definition.steps.some(step => step.commitCapability === 'commit-v1'),environment:{host:run.host,node:process.version,platform:process.platform,arch:process.arch}} : {}),
    };
    if (remoteManifest) return buildRemoteManifest(remoteManifest, options);
    return buildCandidateManifest({
      ...options,
      ...(execFile ? { execFile } : {}),
      ...(fs ? { fs } : {}),
    });
  };
}

export function createLocalReviewCandidate(options) {
  const build = createLocalManifest(options);
  return async run => {
    const manifest = await build(run);
    return {
      digest: manifest.manifestDigest ?? null,
      progressDigest: manifest.repositories.find(repo => repo.worktreePath === run.worktreePath)?.acceptanceDigest,
      repositories: manifest.repositories.map(repo => ({ repository: repo.repository, baseCommit: repo.baseCommit ?? null, headCommit: repo.headCommit ?? null,
        files: repo.inputFiles.map(file => [file.path, file.digest]) })),
    };
  };
}

// The inputs a later repair round compares with. Null when a base is unknown or there are too many
// to record: the next round then reviews the whole change again.
function reviewInputs(repositories) {
  const inputs = repositories.map(({ repository, baseCommit, files }) => ({ repository, baseCommit, files }));
  return inputs.length > 0 && inputs.every(repo => repo.baseCommit)
    && inputs.reduce((sum, repo) => sum + repo.files.length, 0) <= MAX_REVIEW_INPUTS ? inputs : null;
}

export function createReviewProtocol({ qualityStore, readPlan, buildCandidate, readInitial, readStepNote }) {
  for (const [name, value] of Object.entries({ readPlan, buildCandidate, readInitial, readStepNote })) {
    if (typeof value !== 'function') throw new TypeError(`createReviewProtocol: ${name} must be a function`);
  }

  const history = runId => qualityStore.readRunHistory(runId);
  const latestOf = (events, kind, stepIndex, attempt) => events.findLast(event => event.kind === kind
    && event.body.stepIndex === stepIndex && (attempt === undefined || event.body.attempt === attempt)) ?? null;

  function isReport(run, index) {
    const {steps, closureCapability} = run.definition;
    return closureCapability === 'report-v1' && index === steps.length - 1
      && !steps[index].reviewCapability && steps[index].role?.toLowerCase() === 'reviewer';
  }

  /** Only a pinned capability, on a local work run with notes and a launch snapshot. */
  function appliesTo(run, stepIndex) {
    const step = run?.definition?.steps?.[stepIndex];
    if (!qualityStore || step?.kind !== 'node' || (!step.reviewCapability && !isReport(run,stepIndex))) return false;
    if (run.purpose === 'eval' || (run.host && run.host !== 'local') || run.definition.notesDir === null) return false;
    return qualityStore.latestSnapshot(run.id) !== null;
  }

  async function prepare({ run, stepIndex, attempt, context, plannedCheck }) {
    if (!appliesTo(run, stepIndex)) throw new Error(`review protocol: step ${stepIndex} of run ${run?.id} has no review capability to prepare`);
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError('review protocol: attempt must be a positive integer');
    if (context !== 'fresh' && context !== 'reused') throw new TypeError('review protocol: context must be fresh or reused');
    const step = run.definition.steps[stepIndex];
    const { snapshots, events } = history(run.id);
    if (isReport(run, stepIndex)) return {independent:false, reportBrief:composeReportBrief(attempt)};
    const previous = latestOf(events, 'scope', stepIndex);
    const scope = selectReviewScope({ plan: await readPlan(run), previousScope: previous?.body.scope ?? null, plannedCheck });
    let candidate = null;
    let limitation = null;
    if (scope.scope === 'whole_change') {
      if (context !== 'fresh') {
        limitation = 'The agent context could not be reset before this review, so it is not independent.';
      } else {
        candidate = await buildCandidate(run);
        if (!candidate?.digest) limitation = 'The candidate could not be identified (an input is missing or unreadable), so this review is not independent.';
      }
    }
    const independent = scope.scope === 'whole_change' && limitation === null;
    // Combined Review/Test has its own drift checks. Keep a separate progress
    // pin for dedicated reviewers who may legitimately repair product code.
    const pinProgress = independent && !scope.completionBlocked && run.definition.closureCapability === 'delivery-v1'
      && run.definition.progressFile && step.reviewCapability === 'independent' && step.role.trim().toLowerCase() === 'reviewer';
    const snapshot = snapshots.at(-1);
    // Only the step that reviews and tests in one loop: a dedicated Review reads the whole change each round.
    const inputs = independent && !scope.completionBlocked && step.reviewCapability === 'combined' && step.testCapability
      && run.definition.closureCapability === 'delivery-v1' ? reviewInputs(candidate.repositories) : null;
    const baseline = inputs && repairBaseline({ events, snapshotId: snapshot.id, stepIndex, attempt, inputs });
    if (baseline) scope.reason = 'repairs';
    const body = {
      ...(pinProgress ? { version: 2, progressDigest: candidate.progressDigest } : { version: 1 }),
      stepIndex, stepName: step.name, attempt, capability: step.reviewCapability,
      scope: scope.scope, reason: scope.reason, completionBlocked: scope.completionBlocked, phase: scope.phase, ...(scope.phases ? { phases: scope.phases } : {}), openPhases: scope.openPhases,
      candidateDigest: independent ? candidate.digest : null, context, independent,
      ...(scope.planDetail ? { planDetail: scope.planDetail } : {}),
      ...(limitation ? { limitation } : {}),
      ...(baseline ? { repairs: { sinceAttempt: baseline.sinceAttempt, fullAttempt: baseline.fullAttempt } } : {}),
      ...(inputs ? { inputs } : {}),
    };
    validateReviewEventBody('scope', body);
    // Keyed on the whole body: a Resume of the same attempt that sees another plan records a new scope.
    const bodyHash = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 32);
    qualityStore.appendEvent({ runId: run.id, snapshotId: snapshot.id, kind: 'scope', actor: 'server', dedupeKey: `scope:${stepIndex}:${attempt}:${bodyHash}`, body });
    if (!independent) {
      const brief = scope.scope === 'phase' && run.definition.closureCapability === 'delivery-v1'
        ? composePhaseReviewBrief(scope.phases) : null;
      return { scope, independent, repairs: false, candidateDigest: null, brief, limitation };
    }
    const requirements = snapshots[0].body.requirements;
    if (!Array.isArray(requirements)) throw new Error(`review protocol: launch snapshot.requirements of run ${run.id} must be a list`);
    const decisions = ownerDecisions(snapshot.body, events);
    const brief = baseline ? composeRepairBrief({
      stepName: step.name, request: run.input, baseline, requirements, decisions, candidate, attempt,
      initialPath: initialReviewPath(run.definition, stepIndex),
    }) : composeIndependentBrief({
      stepName: step.name, scope, attempt,
      ...(needsReviewEvidence(run) ? { request: run.input, delivery: run.definition.closureCapability === 'delivery-v1' } : {}),
      requirements,
      decisions,
      candidate,
      initialPath: initialReviewPath(run.definition, stepIndex),
      notesDir: run.definition.notesDir,
      progressFile: run.definition.progressFile ?? null,
    });
    return { scope, independent, repairs: baseline !== null, candidateDigest: candidate.digest, brief, limitation: null };
  }

  /**
   * Null when the protocol has nothing against the signal; otherwise the answer for the loop
   * engine's confirmSignal. The first judgement is recorded before the earlier notes are sent.
   */
  async function confirm({ run, stepIndex, attempt, pass, signal, dryRun = false, reconcileTest }) {
    if (typeof dryRun !== 'boolean') throw new TypeError('Review dryRun must be boolean');
    if (!SIGNALS.has(signal)) throw new Error(`review protocol: cannot confirm signal ${signal}`);
    if (!appliesTo(run, stepIndex)) return null;
    const { snapshots, events } = history(run.id);
    if (isReport(run, stepIndex)) {
      const index = run.definition.steps.findIndex(step => step.reviewCapability);
      const reviewed = latestOf(events, 'scope', index, run.steps[index].attempt);
      if (!reviewed?.body.independent) return null;
      const note = readStatus(await readStepNote(run, stepIndex), 'the final report');
      const parsed = note.problem ? {ok:false, missing:note.problem} : parseReconciliation(note.content, {attempt, report:true});
      if (!parsed.ok) return {ok:false, action:'correct', stage:'report', reason:parsed.missing, correction:parsed.missing+'\n'+composeReportBrief(attempt), followUp:true};
      if (dryRun) return null;
      // Keep both judgements. The report may drop or reclassify a finding after checking the evidence.
      qualityStore.appendEvent({
        runId:run.id, snapshotId:reviewed.snapshotId, kind:'reconciliation', actor:agentActor(run.definition.steps[stepIndex].name),
        dedupeKey:`report:${stepIndex}:${attempt}:${pass}`,
        body:{version:1, stepIndex:index, attempt:reviewed.body.attempt, pass, candidateDigest:reviewed.body.candidateDigest, findings:parsed.findings},
      });
      return null;
    }
    const scope = latestOf(events, 'scope', stepIndex, attempt);
    if (!scope?.body.independent) return null;
    const step = run.definition.steps[stepIndex];
    const candidateDigest = scope.body.candidateDigest;
    const initialFile = initialReviewPath(run.definition, stepIndex);
    const snapshotId = snapshots.at(-1).id;
    const requireEvidence = needsReviewEvidence(run);
    const combined = step.testCapability && run.definition.closureCapability === 'delivery-v1';
    if (combined && typeof reconcileTest !== 'function')
      throw new TypeError('Combined delivery review requires Test reconciliation');
    async function reconciliationBrief() {
      const checks = combined ? '\n' + await reconcileTest() : '';
      return composeReconciliationBrief({ notesDir: run.definition.notesDir, notePath: notePath(run.definition, stepIndex), attempt, requireState: requireEvidence, delivery: run.definition.closureCapability === 'delivery-v1' }) + checks;
    }
    const initial = latestOf(events, 'initial_review', stepIndex, attempt);
    if (scope.body.version === 2) {
      const current = await buildCandidate(run);
      if (current.progressDigest !== scope.body.progressDigest) {
        return {
          ok: false, action: 'correct', stage: initial ? 'review-final' : 'review-initial',
          reason: 'The progress file changed during independent review.',
          correction: 'The progress file must match the candidate reviewed. Move only your own session notes from the todo to your run note. Never undo task changes or another writer’s edits. If you cannot safely restore the exact progress file this way, use NEEDS_INPUT for a fresh review.',
          followUp: true,
        };
      }
    }
    if (!initial) {
      const read = readStatus(await readInitial(run, stepIndex), `the first judgement file ${initialFile}`);
      const parsed = read.problem ? { ok: false, missing: read.problem } : parseInitialReview(read.content, {
        attempt, candidateDigest, requireBoundaries: requireEvidence, requireTraces: requireEvidence,
      });
      if (!parsed.ok) {
        // Protocol messages are staged follow-ups: they never take the pass's one correction.
        return {
          ok: false, action: 'correct', stage: 'review-initial',
          reason: `${step.name} gave ${signal} before its first judgement could be recorded: ${parsed.missing}`,
          correction: `CodeDeck: before your signal, write your own first judgement to ${initialFile}: ${parsed.missing}. Do not read earlier notes yet. Then give your signal again.`,
          followUp: true,
        };
      }
      if (dryRun) return { ok: false, action: 'advance', stage: 'review-initial', reason: 'Independent judgement ready to submit' };
      qualityStore.appendEvent({
        runId: run.id, snapshotId, kind: 'initial_review', actor: agentActor(step.name),
        dedupeKey: `initial_review:${stepIndex}:${attempt}`,
        body: { version: 1, stepIndex, attempt, pass, candidateDigest, findings: parsed.findings },
      });
      return {
        ok: false, action: 'advance', stage: 'review-initial',
        reason: `${step.name}'s first judgement is recorded; the earlier notes were sent for reconciliation`,
        correction: await reconciliationBrief(),
        followUp: true,
      };
    }
    if (!latestOf(events, 'reconciliation', stepIndex, attempt)) {
      const note = readStatus(await readStepNote(run, stepIndex), 'the step note');
      const parsed = note.problem ? { ok: false, missing: note.problem } : parseReconciliation(note.content, { attempt, requireState: requireEvidence });
      if (!parsed.ok) {
        // After a restart the second part may never have reached the agent: the pass types it once.
        return {
          ok: false, action: 'correct', stage: 'review-final',
          reason: `${step.name} has not reconciled its first judgement with the earlier notes: ${parsed.missing}`,
          correction: parsed.missing + '. ' + await reconciliationBrief(),
          followUp: true,
        };
      }
      if (dryRun) return null;
      qualityStore.appendEvent({
        runId: run.id, snapshotId, kind: 'reconciliation', actor: agentActor(step.name),
        dedupeKey: `reconciliation:${stepIndex}:${attempt}`,
        body: { version: 1, stepIndex, attempt, pass, candidateDigest, findings: parsed.findings },
      });
    }
    return null;
  }

  return { appliesTo, prepare, confirm };
}
