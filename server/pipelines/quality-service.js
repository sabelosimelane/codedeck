import { reportEvents } from './legacy-report.js';
import { deferralCandidates } from './closure-decision.js';
import { effectiveReviewEvents, reviewCheckId } from './review-findings.js';
import { createHash } from 'node:crypto';
import { discoverDependencies } from './dependency-discovery.js';
import { extractRequirements, compareRequirementSets } from './quality-requirements.js';
import { buildCandidateManifest, evaluateEvidenceApplicability } from './candidate-manifest.js';

const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const PLAN_STEP_NAMES = new Set(['Plan', 'Specify', 'Scope', 'Requirements', 'Analyse', 'Clarify']);

export function stepCapturesPlan(defStep) {
  if (!defStep) return false;
  if (defStep.capabilities && typeof defStep.capabilities.capturesPlan === 'boolean') {
    return defStep.capabilities.capturesPlan;
  }
  return PLAN_STEP_NAMES.has(defStep.name);
}

/**
 * Find authorised linked runs for the same task & project (oldest first).
 * Never infers lineage from a filename, project, or timestamp alone.
 */
export function findTaskLineageRuns(run, allRuns) {
  if (!run?.taskId) return [run];
  return allRuns
    .filter((candidate) => candidate.taskId === run.taskId && candidate.project === run.project)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

function collectOriginalBasesFromSnapshots(firstSnapshots = [], currentRepos = []) {
  const originalBases = {};
  for (const first of firstSnapshots) {
    const recorded = first?.body?.lineage?.originalBases;
    if (recorded && typeof recorded === 'object') {
      for (const [repo, commit] of Object.entries(recorded)) {
        if (!originalBases[repo] && typeof commit === 'string') originalBases[repo] = commit;
      }
    }
  }
  for (const repo of currentRepos) {
    const started = repo.originalBaseCommit ?? repo.baseCommit;
    if (!originalBases[repo.repository] && started) originalBases[repo.repository] = started;
  }
  return originalBases;
}

/**
 * Resolve original per-repository base commits from prior snapshots on the same task.
 * Expects `linkedRuns` sorted oldest-first (will sort defensively).
 */
export function resolveOriginalBases(linkedRuns, qualityStore, currentRepos = []) {
  const ordered = [...linkedRuns].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const firstSnapshots = ordered.map((prior) => qualityStore.listSnapshots(prior.id)[0] ?? null);
  return collectOriginalBasesFromSnapshots(firstSnapshots, currentRepos);
}

/**
 * Capture a generated plan / spec mid-run, compare against original requirements,
 * append a new immutable snapshot + plan_capture event, and identify genuinely new
 * critical dependencies that require an owner decision before dependent work.
 */
export async function captureGeneratedPlan({
  run,
  qualityStore,
  roots,
  host = 'local',
  fs,
  execFile,
  progressFile = null,
  planFiles = [],
  repositories = [],
  stepIndex = 0,
  stepName = 'Plan',
  attempt = 1,
  pass = 1,
}) {
  const snapshots = qualityStore.listSnapshots(run.id);
  const priorEvents = qualityStore.listEvents(run.id);
  const firstSnapshot = snapshots[0] ?? null;
  const latestSnapshot = snapshots.at(-1) ?? null;

  const originalRequirements = firstSnapshot?.body?.requirements ?? [];
  const priorDecisions = latestSnapshot?.body?.decisions ?? [];
  const priorDependencies = latestSnapshot?.body?.dependencies ?? [];
  const priorDepById = new Map(priorDependencies.map((d) => [d.id, d]));

  const ownerDispositionEvents = priorEvents
    .filter((e) => e.kind === 'disposition' && e.actor === 'owner' && e.snapshotId === latestSnapshot?.id)
    .map((e) => {
      if (!['provide', 'replace', 'narrow', 'defer', 'remove'].includes(e.body.action) ||
          typeof e.body.reason !== 'string' || !e.body.reason.trim()) {
        throw new Error('Invalid owner disposition action or reason for event ' + e.id);
      }
      return { ...e.body, actor: 'owner' };
    });

  const ownerScopeDecisions = [
    ...priorDecisions.map((d) => ({ ...d, actor: d.actor ?? 'owner' })),
    ...ownerDispositionEvents,
  ];
  const decidedDepIds = new Set(ownerScopeDecisions.map((d) => d.id ?? d.dependencyId).filter(Boolean));

  const generatedPlan = planFiles.length && run.definition?.notesDir
    ? { runId: run.id, notesDir: run.definition.notesDir, root: run.worktreePath }
    : undefined;
  const extracted = await extractRequirements({
    generatedPlan,
    host,
    roots,
    fs,
    input: run.input ?? '',
    progressFile,
    additionalFiles: planFiles,
    previousRequirements: latestSnapshot?.body?.requirements ?? originalRequirements,
  });

  const discovered = await discoverDependencies({
    host,
    roots,
    fs,
    input: run.input ?? '',
    progressFile,
  });

  // Owner additions do not appear in project files. Carry these explicit
  // obligations and the original suite/lock policy through each capture.
  const allDeps = new Map(priorDependencies.filter(d => d.source === 'owner').map(d => [d.id, d]));
  for (const dep of discovered.dependencies) allDeps.set(dep.id, dep);
  for (const extraFile of planFiles) {
    if (!extraFile || extraFile === progressFile) continue;
    if (extracted.coverage.missingSources.includes(extraFile)) continue;
    const extraDisc = await discoverDependencies({
      host, roots, fs, input: '', progressFile: extraFile, generatedPlan,
    });
    const sourcePath = roots.length === 1 ? extraFile : '0/' + extraFile;
    const plan = extracted.sources.find(doc => doc.path === sourcePath);
    if (!plan || extraDisc.sources.find(doc => doc.path === sourcePath)?.digest !== plan.digest)
      throw new Error('Generated plan changed during dependency inspection');
    for (const d of extraDisc.dependencies) allDeps.set(d.id, d);
  }

  const dependencies = [...allDeps.values()];
  const newCriticalDependencies = dependencies.filter((dep) => {
    if (!dep.critical || dep.available) return false;
    const prev = priorDepById.get(dep.id);
    if (prev && decidedDepIds.has(dep.id) && prev.label === dep.label && prev.check === dep.check) {
      return false;
    }
    return true;
  });

  const diff = compareRequirementSets(originalRequirements, extracted.requirements, ownerScopeDecisions);

  let manifest = null;
  if (repositories.length > 0) {
    manifest = await buildCandidateManifest({ repositories, execFile, fs });
  }

  const nextBody = {
    version: 1,
    identity: latestSnapshot?.body?.identity ?? {
      workflowId: run.workflowId,
      revision: run.definition?.workflowRevision ?? 1,
      project: run.project,
      host: run.host ?? host,
    },
    lineage: latestSnapshot?.body?.lineage ?? {
      taskId: run.taskId ?? null,
      predecessorRunIds: [],
      originalBases: {},
    },
    request: latestSnapshot?.body?.request ?? { digest: sha256(run.input ?? ''), text: run.input ?? '' },
    sources: extracted.sources,
    requirements: extracted.requirements,
    coverage: extracted.coverage,
    diff,
    dependencies,
    decisions: priorDecisions,
    ...(latestSnapshot?.body?.requiredSuites !== undefined && { requiredSuites: latestSnapshot.body.requiredSuites }),
    ...(latestSnapshot?.body?.lockedTests !== undefined && { lockedTests: latestSnapshot.body.lockedTests }),
    manifest,
    capturedAtStep: { stepIndex, stepName, attempt, pass },
  };

  const digest = sha256(nextBody);
  const previousStep = latestSnapshot?.body?.capturedAtStep;
  if (run.status === 'awaiting_approval' && previousStep?.stepIndex === stepIndex &&
      previousStep.attempt === attempt && latestSnapshot.digest !== digest) {
    throw new Error('The plan changed while awaiting approval. Send it back for a new review.');
  }
  // An approval rechecks its exact plan before dispatch. Do not duplicate a
  // snapshot or reuse an event for a different snapshot on this second read.
  const snapshot = latestSnapshot?.digest === digest ? latestSnapshot :
    qualityStore.appendSnapshot(run.id, { digest, body: nextBody });

  const dedupeKey = `plan_capture:${stepIndex}:${attempt}:${pass}:${digest.slice(0, 16)}`;
  // A later owner disposition changes what remains unresolved, not what was
  // discovered when this plan was captured. Preserve the original audit event.
  const recorded = priorEvents.find(e => e.kind === 'plan_capture' && e.actor === 'server' &&
    e.snapshotId === snapshot.id && e.dedupeKey === dedupeKey);
  if (recorded) return { snapshot, event: recorded, diff, newCriticalDependencies, manifest };

  const { event } = qualityStore.appendEvent({
    runId: run.id,
    snapshotId: snapshot.id,
    kind: 'plan_capture',
    actor: 'server',
    dedupeKey,
    body: {
      version: 1,
      stepIndex,
      stepName,
      attempt,
      pass,
      snapshotOrdinal: snapshot.ordinal,
      requirementCount: extracted.requirements.length,
      omissionCount: diff.omissions.length,
      weakenedCount: diff.weakened.length,
      newCriticalDependencyCount: newCriticalDependencies.length,
      newCriticalDependencies: newCriticalDependencies.map((d) => ({ id: d.id, label: d.label, check: d.check })),
    },
  });

  return { snapshot, event, diff, newCriticalDependencies, manifest };
}

/**
 * Pure + local-manifest projection for GET /api/pipelines/runs/:id/quality.
 */
export async function summarizeRunQuality({
  run,
  allRuns = [run],
  qualityStore,
  repositories = [],
  execFile,
  fs,
  // The review candidate builder the engine uses, so a review is invalidated against the same identity.
  reviewCandidate,
  deliveryManifest,
}) {
  const linkedRuns = findTaskLineageRuns(run, allRuns);
  const linkedRunIds = linkedRuns.map((r) => r.id);
  const predecessorRunIds = linkedRunIds.filter((id) => id !== run.id);

  const corruptRecords = [];
  const allEvents = [];
  const firstSnapshots = [];
  let firstSnapshot = null;
  let latestSnapshot = null;
  let latestRunSeq = 0;
  let closure = null;
  let lastVerifiedDigest = null;
  let runHistory = null;

  for (const r of linkedRuns) {
    const history = qualityStore.readRunHistory(r.id);
    corruptRecords.push(...history.corruptRecords);
    if (history.snapshots.length > 0) {
      firstSnapshots.push(history.snapshots[0]);
      if (!firstSnapshot) firstSnapshot = history.snapshots[0];
    }
    if (r.id === run.id) {
      runHistory = history;
      if (history.snapshots.length > 0) latestSnapshot = history.snapshots.at(-1);
      latestRunSeq = history.events.at(-1)?.seq ?? 0;
      for (const event of history.events) {
        if (event.kind !== 'closure') continue;
        if (event.snapshotId === latestSnapshot?.id && !history.corruptRecords.length) closure = event.body;
        if (event.body.stage === 'completion' && event.body.status === 'verified') {
          lastVerifiedDigest = event.body.candidateDigest;
        }
      }
    }
    allEvents.push(...(r.id === run.id ? reportEvents(run, history, qualityStore) : history.events));
  }
  if (!latestSnapshot) latestSnapshot = firstSnapshot;

  // What the owner can defer in this run: only a delivery run has a closing decision, and stored
  // records that cannot be read are reported as corrupt instead of being judged.
  const deferrableChecks = run.definition?.closureCapability === 'delivery-v1' && runHistory?.snapshots.length &&
      !runHistory.corruptRecords.length
    ? deferralCandidates(runHistory.snapshots.at(-1), runHistory.events)
      .filter(item => !item.failed && item.outcome !== 'pass')
      .map(({ id, kind, outcome, note, deferred }) => ({ id, kind, outcome, note, deferred }))
    : [];

  const originalBases = collectOriginalBasesFromSnapshots(firstSnapshots, repositories);

  let candidate = null;
  if (deliveryManifest && repositories.length) {
    candidate = await deliveryManifest();
    reviewCandidate = async () => ({digest:candidate.manifestDigest});
  } else if (repositories.length > 0) {
    const reposWithOrigin = repositories.map((repo) => ({
      ...repo,
      originalBaseCommit: originalBases[repo.repository] ?? repo.originalBaseCommit ?? repo.baseCommit,
    }));
    candidate = await buildCandidateManifest({ repositories: reposWithOrigin, execFile, fs });
  }

  const originalReqs = firstSnapshot?.body?.requirements ?? [];
  const currentReqs = latestSnapshot?.body?.requirements ?? originalReqs;
  const decisions = latestSnapshot?.body?.decisions ?? [];
  const dependencies = latestSnapshot?.body?.dependencies ?? [];
  const coverage = latestSnapshot?.body?.coverage ?? (
    currentReqs.length > 0
      ? { status: 'complete', reason: null, missingSources: [] }
      : { status: 'missing', reason: 'No requirements snapshot recorded for this run.', missingSources: [] }
  );

  const ownerDecisions = [
    ...decisions.map((d) => ({ ...d, actor: d.actor ?? 'owner' })),
    ...allEvents
      .filter((e) => e.kind === 'disposition' && e.actor === 'owner')
      .map((e) => ({ ...e.body, actor: 'owner' })),
  ];

  const diff = compareRequirementSets(originalReqs, currentReqs, ownerDecisions);

  // Fold check and finding events chronologically
  const latestCheckById = new Map();
  const latestFindingByKey = new Map();
  const reviews = effectiveReviewEvents(allEvents);
  const openReviews = new Map();
  for (const ev of allEvents) {
    if (reviews.has(ev)) {
      ev.body.findings.forEach((finding, index) => {
        if (['critical', 'high'].includes(finding.severity))
          openReviews.set(reviewCheckId(ev.body, index), ev.body.candidateDigest);
      });
    }
    if (ev.kind === 'check' && ev.body?.checkId) {
      latestCheckById.set(ev.body.checkId, ev);
      if (ev.body.protocol === 'test-v1' && ev.body.outcome === 'pass' &&
          ev.body.candidateDigest === candidate?.manifestDigest && ev.snapshotId === latestSnapshot?.id &&
          ev.body.snapshotDigest === latestSnapshot.digest) openReviews.delete(ev.body.checkId);
    } else if (ev.kind === 'finding') {
      const key = ev.body?.findingKey ?? ev.body?.key ?? ev.id;
      latestFindingByKey.set(key, ev);
    }
  }

  let staleCount = 0;
  let failedCount = 0;
  let metCount = 0;
  const requirementViews = currentReqs.map((req) => {
    const checkEv = latestCheckById.get(req.id) ?? null;
    if (!checkEv) {
      return {
        id: req.id,
        excerpt: req.excerpt,
        applicability: req.applicability,
        critical: Boolean(req.critical),
        phase: req.phase ?? null,
        status: 'unverified',
        staleReasons: [],
        lastCheckRunId: null,
        lastCheckSeq: null,
      };
    }

    const outcome = checkEv.body.outcome ?? 'unknown';
    const applicability = evaluateEvidenceApplicability(checkEv.body, candidate, latestSnapshot);

    let status;
    if (!applicability.applicable) {
      status = 'stale';
      staleCount += 1;
    } else if (outcome === 'fail' || outcome === 'failed') {
      status = 'failed';
      failedCount += 1;
    } else if (outcome === 'pass' || outcome === 'passed') {
      status = 'met';
      metCount += 1;
    } else {
      status = 'unverified';
    }

    return {
      id: req.id,
      excerpt: req.excerpt,
      applicability: req.applicability,
      critical: Boolean(req.critical),
      phase: req.phase ?? null,
      status,
      staleReasons: applicability.staleReasons,
      lastCheckRunId: checkEv.runId,
      lastCheckSeq: checkEv.seq,
    };
  });

  const decidedDepIds = new Set(ownerDecisions.map((d) => d.id ?? d.dependencyId).filter(Boolean));
  const pendingCriticalDeps = dependencies.filter((d) => d.critical && !d.available && !decidedDepIds.has(d.id));
  const openHighFindings = [...latestFindingByKey.values()].filter(
    (e) => ['critical', 'high'].includes(e.body?.severity) && e.body?.status === 'open',
  );

  const baseChanged = Boolean(candidate?.repositories?.some((r) => r.baseChanged));
  const inheritedUncommitted = Boolean(candidate?.repositories?.some((r) => r.inheritedUncommitted));

  const review = await summarizeReview(allEvents.filter((e) => e.runId === run.id), reviewCandidate);

  return {
    runId: run.id,
    taskId: run.taskId ?? null,
    scope: latestSnapshot?.body?.scope ?? (currentReqs.length > 0 ? 'tracked' : 'untracked'),
    policy: { version: 1 },
    evidenceRevision: {
      snapshotOrdinal: latestSnapshot?.ordinal ?? 0,
      snapshotDigest: latestSnapshot?.digest ?? null,
      eventSeq: latestRunSeq,
      totalEvents: allEvents.length,
    },
    lineage: {
      predecessorRunIds,
      linkedRunIds,
      originalBases,
      baseChanged,
      inheritedUncommitted,
      provenanceAmbiguous: false,
    },
    coverage: {
      status: coverage.status,
      reason: coverage.reason ?? null,
      missingSources: coverage.missingSources ?? [],
      originalCount: originalReqs.length,
      currentCount: currentReqs.length,
      metCount,
      staleCount,
      failedCount,
      omittedCount: diff.omissions.length,
      weakenedCount: diff.weakened.length,
      deferredCount: diff.deferred.length,
    },
    requirements: requirementViews,
    omissions: diff.omissions,
    weakened: diff.weakened,
    dependencies,
    decisions: ownerDecisions,
    candidate: candidate
      ? {
          complete: candidate.complete,
          manifestDigest: candidate.manifestDigest,
          missingInputs: candidate.missingInputs,
          repositories: candidate.repositories.map((r) => ({
            repository: r.repository,
            baseCommit: r.baseCommit,
            originalBaseCommit: r.originalBaseCommit,
            headCommit: r.headCommit,
            baseChanged: r.baseChanged,
            upstreamOnlyCount: r.upstreamOnlyCommits.length,
            inheritedUncommitted: r.inheritedUncommitted,
            acceptanceDigest: r.acceptanceDigest,
          })),
        }
      : null,
    blockers: {
      pendingDependencies: pendingCriticalDeps.length,
      openHighFindings: openHighFindings.length + openReviews.size,
      failedChecks: failedCount,
      staleChecks: staleCount,
      omissions: diff.omissions.length,
      corruptRecords: corruptRecords.length,
    },
    review,
    closure,
    deferrableChecks,
    lastVerifiedDigest,
    corruptRecords,
  };
}

/**
 * The review steps of a run as the owner sees them (Spec §7): the scope of each one's latest
 * attempt, whether it was independent and why not, its latest findings, whether it was
 * reconciled, and whether the candidate has changed since it was judged (null when unknown).
 */
async function summarizeReview(events, reviewCandidate) {
  const latestScope = new Map();
  for (const ev of events) if (ev.kind === 'scope') latestScope.set(ev.body.stepIndex, ev);
  if (latestScope.size === 0) return { steps: [] };
  const needsCandidate = [...latestScope.values()].some((ev) => ev.body.independent);
  const current = needsCandidate && typeof reviewCandidate === 'function' ? await reviewCandidate() : null;
  const currentDigest = typeof current?.digest === 'string' ? current.digest : null;
  const steps = [...latestScope.values()].sort((a, b) => a.body.stepIndex - b.body.stepIndex).map((ev) => {
    const b = ev.body;
    const of = (kind) => events.findLast((e) => e.kind === kind && e.body.stepIndex === b.stepIndex && e.body.attempt === b.attempt) ?? null;
    const initial = of('initial_review');
    const revised = events.findLast(e => e.kind === 'reconciliation' && e.body.stepIndex === b.stepIndex &&
      e.body.attempt === b.attempt && e.body.candidateDigest === b.candidateDigest && Array.isArray(e.body.findings));
    return {
      stepIndex: b.stepIndex,
      stepName: b.stepName,
      attempt: b.attempt,
      capability: b.capability,
      scope: b.scope,
      reason: b.reason,
      completionBlocked: b.completionBlocked,
      phase: b.phase,
      independent: b.independent,
      context: b.context,
      limitation: b.limitation ?? null,
      candidateDigest: b.candidateDigest,
      initialRecorded: initial !== null,
      reconciled: of('reconciliation') !== null,
      findings: revised?.body.findings ?? initial?.body.findings ?? [],
      invalidated: b.independent && currentDigest !== null ? currentDigest !== b.candidateDigest : null,
    };
  });
  return { steps };
}
