import { isVerifierStep } from './verification-requests.js';
import { isDevelopmentStep } from '../../shared/pipeline-definitions.mjs';
import { traceCounters, traceVerifier } from './verifier-trace.js';
import { qualityMetrics } from './quality-metrics.js';
import { assessmentComplete, qualityDimensions } from '../../shared/crew-quality.mjs';
import { isCrewLaunch } from '../crew-settings.js';
import { verifierIssueId } from './verifier-issue-id.js';
import * as preimage from './delivery-preimage.js';

// The journal attests to a specific attempt. Later assignments (including a
// replacement that repairs the work) must never relabel an earlier developer.
export function assignmentAt({ run, history }, stepIndex, attempt) {
  const recorded = history.attempts.find((a) => a.stepIndex === stepIndex && a.attempt === attempt);
  if (!recorded) return null;
  const { agentId, agentRevision, teamId, teamRevision } = recorded;
  const agent = run?.definition.steps[stepIndex]?.agent;
  const agentName =
    agent?.id === agentId && agent.assignment?.agentRevision === agentRevision ? agent.name : null;
  const teamName =
    history.teamId === teamId && history.teamRevision === teamRevision ? history.teamName : null;
  return { agentId, agentRevision, agentName, teamId, teamRevision, teamName };
}

function identity(context, owner, piece) {
  const stepIndex = owner?.stepIndex ?? null;
  const attempt = owner?.attempt ?? null;
  const assignment = context && stepIndex !== null ? assignmentAt(context, stepIndex, attempt) : null;
  const history = context?.history;
  const attemptRecord =
    assignment && history.attempts.find((a) => a.stepIndex === stepIndex && a.attempt === attempt);
  return {
    ...(attemptRecord &&
      Object.hasOwn(attemptRecord, 'source') && {
        assignmentSource: attemptRecord.source,
        originTeamName: history.teamName ?? null,
        originTeamRevision: history.teamRevision ?? null,
      }),
    crewRunId: piece?.crewRunId ?? null,
    round: piece?.round ?? null,
    pieceId: piece?.pieceId ?? null,
    memberId: owner?.memberId ?? null,
    provider: owner?.provider ?? null,
    model: owner?.model ?? null,
    stepIndex,
    attempt,
    agentId: null,
    agentRevision: null,
    agentName: null,
    teamId: null,
    teamRevision: null,
    teamName: null,
    ...assignment,
  };
}

function developmentNotes(run, stepIndex, notes) {
  const written = [];
  for (let offset = 0; ; offset += 100) {
    const page = notes.list(run.id, { stepIndex, offset, limit: 100, direction: 'asc' });
    for (const { status, createdAt, attempt } of page) {
      if (status === 'written') written.push({ createdAt, attempt });
    }
    if (page.length < 100) return written;
  }
}

function soloDeveloper(context, request) {
  const { run, history, development, notes } = context;
  const repeat = run.definition.steps[request.stepIndex].repeat;
  if (repeat?.mode !== 'loop_back') return unknown;
  const stepIndex = repeat.toStepIndex;
  const step = run.definition.steps[stepIndex];
  if (!step?.agent || !isDevelopmentStep(step)) return unknown;
  const handoffs = notes.developerHandoffs?.(run.id) ?? [];
  const delivered = handoffs.filter(
    (h) =>
      h.stepIndex === stepIndex &&
      Date.parse(h.createdAt) < Date.parse(request.createdAt) &&
      (request.checkIds ?? [request.checkId]).some((id) => h.checkIds.includes(id)),
  );
  if (delivered.length) {
    if (new Set(delivered.map((h) => h.attempt)).size > 1) return { link: 'ambiguous', pieces: [] };
    const receipt = delivered[0];
    const solo = identity(context, receipt);
    if (
      !solo.agentId ||
      delivered.some((h) =>
        ['agentId', 'agentRevision', 'teamId', 'teamRevision'].some((k) => h[k] !== solo[k]),
      )
    )
      return unknown;
    return { link: 'step', pieces: [], solo, confirmed: true };
  }
  if (!development.has(stepIndex)) development.set(stepIndex, developmentNotes(run, stepIndex, notes));
  const attempts = new Set(
    development
      .get(stepIndex)
      .filter((item) => Date.parse(item.createdAt) < Date.parse(request.createdAt))
      .map((item) => item.attempt),
  );
  if (!attempts.size) return unknown;

  // A later retry cannot attest to who delivered the original work.
  let common;
  for (const attempt of attempts) {
    const recorded = history.attempts.find((a) => a.stepIndex === stepIndex && a.attempt === attempt);
    if (!recorded) return unknown;
    if (
      common &&
      ['agentId', 'agentRevision', 'teamId', 'teamRevision'].some((k) => common[k] !== recorded[k])
    )
      return { link: 'ambiguous', pieces: [] };
    const pinned =
      recorded.agentId === step.agent.id && recorded.agentRevision === step.agent.assignment?.agentRevision;
    if (!recorded.provider && (!pinned || isCrewLaunch(step.agent.launchCommand))) return unknown;
    common = identity(context, { stepIndex, attempt });
  }
  return { link: 'step', pieces: [], solo: attempts.size === 1 ? common : { ...common, attempt: null } };
}

const key = (p) => p.crewRunId + '/' + p.pieceId;
const files = (p) => p.paths.filter((path) => !path.endsWith('/'));
const original = (p) => !p.internal && !p.followUp && p.mergedAt !== null;
// A previous repair can itself introduce a defect. Keep those deliveries
// outside the first-pass denominator and require positive evidence of origin.
const priorFix = (p, at) => p.followUp && !p.internal && p.commit && p.mergedAt && p.mergedAt < at;
const unknown = { link: 'unknown', pieces: [] };

// For a journaled failure without a source claim, use the first linked implementation
// change only. A new board may have a different root commit with the same tree.
export async function deliveryOrigins(run, pieces, requests, obligations, git = preimage) {
  const origins = new Map();
  if (run.host !== 'local' || !requests.length) return origins;
  // The run pins the home of Git's common object store. Its task checkout
  // may already be released or reused by a completely different project.
  const repository = run.homePath;
  const timeline = pieces
    .filter((p) => p.workflowRunId === run.id && p.mergedAt && !p.inherited)
    .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  const checked = new Map(),
    trees = new Map();
  for (const r of requests) {
    if (r.originals.length || r.attribution?.classification !== 'implementation' || !r.location) continue;
    const obligation = obligations.find(
      (o) =>
        o.stepIndex === r.stepIndex &&
        o.attempt === r.attempt &&
        o.checkId === r.checkId &&
        o.canonicalCheckId === r.checkId &&
        o.createdAt === r.createdAt,
    );
    if (!obligation?.candidateDigest || !obligation.dispatchedAt) continue;
    const id = verifierIssueId(run.id, r.stepIndex, r.attempt, r.checkId);
    const before = timeline.filter((p) => p.mergedAt < r.createdAt);
    const candidate = before.at(-1);
    if (!candidate?.commit || candidate.mergedAt === before.at(-2)?.mergedAt) continue;
    const after = timeline.filter((p) => p.mergedAt >= r.createdAt);
    const fix = after.find(
      (p) =>
        p.followUp &&
        p.activity === 'implementation' &&
        p.issueIds?.includes(id) &&
        files(p).includes(r.location),
    );
    if (!fix?.parentCommit || !fix.createdAt || fix.createdAt < obligation.dispatchedAt) continue;
    const chain = after.filter((p) => p.mergedAt <= fix.mergedAt);
    const base = chain[0].parentCommit;
    if (
      !base ||
      chain.some(
        (p, i) =>
          p.crewRunId !== fix.crewRunId ||
          (i && (p.parentCommit !== chain[i - 1].commit || p.mergedAt === chain[i - 1].mergedAt)),
      )
    )
      continue;
    const sources = before.filter(
      (p) =>
        p.crewRunId === candidate.crewRunId &&
        !p.internal &&
        p.owner?.memberId &&
        p.commit &&
        files(p).includes(r.location),
    );
    const commits = sources.map((p) => p.commit);
    if (!sources.length || new Set(commits).size !== sources.length) continue;
    const pair = candidate.commit + '/' + base;
    if (!trees.has(pair))
      trees.set(pair, await git.sameDeliveryTree(repository, candidate.commit, base));
    if (!trees.get(pair)) continue;
    const proof = JSON.stringify([pair, fix.commit, fix.parentCommit, r.location, r.line, commits]);
    if (!checked.has(proof)) {
      checked.set(
        proof,
        await git.replacedDelivery({
          cwd: repository,
          path: r.location,
          line: r.line,
          candidate: candidate.commit,
          sources: commits,
          fix: { commit: fix.commit, parentCommit: fix.parentCommit },
        }),
      );
    }
    const source = sources.find((p) => p.commit === checked.get(proof));
    if (source) origins.set(id, key(source));
  }
  return origins;
}

// Explicit targets are authoritative. If any target is missing, outside the
// workflow or still in progress, leave the request unresolved as a whole.
function lineage(pieces, originals, reviewFor) {
  const byId = new Map(pieces.map((p) => [key(p), p]));
  const resolved = new Map();
  function resolve(ids, paths, at, workflowRunId, board, line) {
    if (!at) return unknown;
    if (!ids.length) {
      const matches = originals.filter(
        (p) =>
          p.workflowRunId === workflowRunId &&
          (!board || p.crewRunId === board) &&
          p.mergedAt <= at &&
          files(p).some((path) => paths.includes(path)),
      );
      if (matches.length > 1) {
        // Merged ranges are hints only. Subsequent edits can shift line numbers.
        const exact = matches.filter((p) =>
          p.changes.some((r) => paths.includes(r.path) && line >= r.from && line <= r.to),
        );
        return exact.length === 1 ? { link: 'path', pieces: exact } : { link: 'ambiguous', pieces: [] };
      }
      return matches.length ? { link: 'path', pieces: matches } : unknown;
    }
    const found = new Set();
    let link = 'explicit';
    for (const id of ids) {
      const target = byId.get(id);
      if (!target?.mergedAt || target.mergedAt > at || target.workflowRunId !== workflowRunId) return unknown;
      if (original(target) || priorFix(target, at)) found.add(target);
      else if (target.internal) {
        const review = reviewFor(id);
        const prior = originOf(
          { id, source: 'internal', workflowRunId, createdAt: target.createdAt },
          internalOrigin(target),
          pieces,
          null,
          target.attribution,
          review,
        );
        if (!prior.pieces.length) return prior;
        if (prior.link !== 'explicit') link = 'path';
        for (const piece of prior.pieces) found.add(piece);
      } else return unknown;
    }
    return { link, pieces: [...found] };
  }
  // Resolve each finding separately. Unassigned documentation must never inherit
  // a file's last editor. A missing target invalidates only its own finding.
  function fromFindings(p) {
    const sources = new Set();
    const findings = p.findingEvidence.findings.map(({ category, originalIds }) => {
      const targets = originalIds.map((id) => byId.get(id));
      const valid =
        p.createdAt &&
        targets.every(
          (t) =>
            t &&
            (original(t) || priorFix(t, p.createdAt)) &&
            t.workflowRunId === p.workflowRunId &&
            t.mergedAt <= p.createdAt,
        );
      if (valid) for (const target of targets) sources.add(target);
      return { category, originalIds: valid ? originalIds : [] };
    });
    const coverage = !sources.size
      ? 'unresolved'
      : findings.every((f) => f.originalIds.length)
        ? 'complete'
        : 'partial';
    return {
      link: sources.size ? 'explicit' : 'unknown',
      pieces: [...sources],
      attribution: { method: p.findingEvidence.method, coverage, findings },
    };
  }
  function internalOrigin(p) {
    if (p.findingEvidence) return fromFindings(p);
    if (!resolved.has(p)) {
      resolved.set(p, unknown);
      resolved.set(
        p,
        resolve(
          p.originalIds.map((id) => p.crewRunId + '/' + id),
          files(p),
          p.createdAt,
          p.workflowRunId,
          p.crewRunId,
        ),
      );
    }
    return resolved.get(p);
  }
  return {
    internalOrigin,
    verifierOrigin: (request, id) =>
      resolve(request.originals, [request.location], request.createdAt, id, null, request.line),
  };
}

// A follow-up can address multiple checks. Never associate a later round's
// work with a request that has already been superseded for this file.
function followUp(pieces, requests, request, issueId) {
  // A board filter can hide the linked delivery. Never replace it with a path match.
  if (pieces.some(p => p.issueIds?.includes(issueId))) return null;
  const path = request.location;
  const next = requests.find((r) => r.createdAt > request.createdAt && r.location === path);
  const matches = pieces.filter(
    (p) =>
      p.followUp &&
      !p.issueIds &&
      !p.internal &&
      p.createdAt >= request.createdAt &&
      (!next || p.createdAt < next.createdAt) &&
      files(p).includes(path),
  );
  return matches.length === 1 ? matches[0] : null;
}

const exceptions = ['infrastructure', 'baseline'];
const stepClasses = ['specification', 'verification'];

function priorAssignment(context, row, ref, classification) {
  if (!context || !row.createdAt) return unknown;
  const [, step, ordinal] = ref.split('/');
  const stepIndex = Number(step),
    attempt = Number(ordinal);
  const node = context.run?.definition.steps[stepIndex];
  if (!node) return unknown;
  const eligible =
    classification === 'specification'
      ? ['Planner', 'Investigator', 'Analyst', 'Architect'].includes(node.role)
      : classification === 'verification'
        ? isVerifierStep(context.run.definition, node, stepIndex)
        : isDevelopmentStep(node);
  if (
    !eligible ||
    !developmentNotes(context.run, stepIndex, context.notes).some(
      (n) => n.attempt === attempt && Date.parse(n.createdAt) < Date.parse(row.createdAt),
    )
  )
    return unknown;
  const solo = identity(context, { stepIndex, attempt });
  return solo.agentId ? { link: 'step', pieces: [], solo, confirmed: true } : unknown;
}

function originOf(row, inferred, pieces, context, evidence, review) {
  const classification = review?.classification ?? evidence?.classification ?? 'unresolved';
  if (exceptions.includes(classification) || (review && classification === 'unresolved')) return unknown;
  if (review?.originals[0]?.startsWith('step/'))
    return priorAssignment(context, row, review.originals[0], classification);
  if (stepClasses.includes(classification)) return unknown;
  const board = row.source === 'internal' ? row.id.split('/')[0] : null;
  const job = board && pieces.find((p) => key(p) === row.id);
  if (job?.planOrigin && classification === 'missing') {
    const { pieceId, owner } = job.planOrigin;
    if (!review || (review.originals.length === 1 && review.originals[0] === board + '/' + pieceId)) {
      return {
        link: 'explicit',
        basis: 'plan',
        pieces: [],
        solo: identity(context, owner, { ...job, pieceId }),
      };
    }
  }
  const eligible = pieces.filter(
    (p) =>
      p.workflowRunId === row.workflowRunId &&
      (!board || board === p.crewRunId || (review && row.workflowRunId !== null)) &&
      !p.internal &&
      (!p.followUp || priorFix(p, row.createdAt)) &&
      p.createdAt &&
      p.createdAt < row.createdAt,
  );
  if (review) {
    const targets = review.originals.map((id) => eligible.find((p) => key(p) === id));
    if (
      targets.some((p) => !p || (classification !== 'missing' && (!p.mergedAt || p.mergedAt > row.createdAt)))
    )
      return unknown;
    // Confirming the same sources supplies a cause, not evidence for an unassigned finding.
    if (
      inferred.attribution &&
      targets.length === inferred.pieces.length &&
      targets.every((p) => inferred.pieces.includes(p))
    )
      return { ...inferred, pieces: targets };
    return { link: 'explicit', pieces: targets };
  }
  if (classification === 'missing' && board && evidence.checkId) {
    if (job.originalIds.length) return inferred;
    const targets = eligible.filter((p) => p.round === job.round && p.units.includes(evidence.checkId));
    if (targets.length === 1) return { link: 'unit', pieces: targets };
    return targets.length ? { link: 'ambiguous', pieces: [] } : unknown;
  }
  return inferred;
}

export function pinnedAssignment(workflowRunId, p) {
  return workflowRunId === null
    ? !!p.memberId
    : !!p.agentId && !!p.agentRevision && (!p.teamId || !!p.teamRevision) && (!p.pieceId || !!p.memberId);
}

// Each request is classified once, even if several original submissions contributed.
function assessment(row, people, classification, reviewed, confirmed) {
  const exception = exceptions.includes(classification);
  const confidence = exception
    ? 'exception'
    : !people.length
      ? 'unresolved'
      : reviewed || confirmed || row.link === 'explicit'
        ? 'confirmed'
        : 'inferred';
  const pinned = people.filter((p) => pinnedAssignment(row.workflowRunId, p)).length;
  const needsReview =
    classification === 'unresolved' ||
    confidence === 'unresolved' ||
    confidence === 'inferred' ||
    pinned !== people.length;
  return { confidence, needsReview, pinned, exception };
}

// Reconcile the projection before paging or applying a source filter. Count
// repair effort by the fixing piece, independently of the aggregation below.
export function reconcileRepairs(rows, summary) {
  const ids = new Set(),
    seen = new Set();
  let measured = 0;
  for (const { id, repair, effortMs, followUps } of rows) {
    ids.add(id);
    for (const item of followUps?.length ? followUps : [{ piece: repair, effortMs }]) {
      if (!item.piece || seen.has(key(item.piece))) continue;
      seen.add(key(item.piece));
      if (item.effortMs !== null) measured += item.effortMs;
    }
  }
  const result = {
    ...summary.accountability,
    captured: ids.size,
    duplicateMs: Math.max(0, summary.repairMs - measured),
  };
  result.complete = assessmentComplete(
    result,
    summary.internalRepairs + summary.verifierRequests,
    summary.traceability,
  );
  return result;
}

// Only executed, accepted fixes can establish an opening or reopening.
// Never infer a rule from a path match or apportion a shared test duration.
function repairProofs(records, contexts, describe) {
  const events = [];
  const internals = new Set();
  for (const { workflowRunId, source, requests, board } of records) {
    for (const piece of source.pieces) {
      if (!piece.proof || internals.has(key(piece))) continue;
      internals.add(key(piece));
      const person = describe(piece);
      events.push({
        ...piece.proof, scope: piece.workflowRunId ?? 'standalone/' + piece.crewRunId,
        opened: piece.createdAt, closed: piece.mergedAt,
        people: [person], jobs: [{ id: key(piece), person, effortMs: piece.effortMs }],
      });
    }
    if (!workflowRunId) continue;
    const context = contexts.get(workflowRunId);
    const receipts = context?.notes?.premiseProofs?.(workflowRunId) ?? [];
    if (!receipts.length) continue;
    let durations;
    for (const receipt of receipts) {
      const { ruleId, testMs, verifierIndex, verifierAttempt, stepIndex, attempt, checkIds, createdAt } = receipt;
      const round = requests.filter(r => r.stepIndex === verifierIndex && r.attempt === verifierAttempt);
      const matches = (r, ids) => (r.checkIds ?? [r.checkId]).some(id => ids.includes(id));
      const covered = receipts.filter(p => p.stepIndex === stepIndex && p.attempt === attempt &&
        p.verifierIndex === verifierIndex && p.verifierAttempt === verifierAttempt).flatMap(p => p.checkIds);
      const findings = round.filter(r => matches(r, checkIds));
      if (!findings.length) throw new Error('Missing verifier finding for repair proof in ' + workflowRunId);
      const issue = r => verifierIssueId(workflowRunId, verifierIndex, verifierAttempt, r.checkId);
      const ids = findings.map(issue);
      const coveredIssues = round.filter(r => matches(r, covered)).map(issue);
      const pieces = source.pieces.filter(p => p.activity === 'implementation' && p.mergedAt &&
        p.issueIds.some(id => ids.includes(id)) && p.owner?.stepIndex === stepIndex && p.owner.attempt === attempt);
      const jobs = pieces.map(p => ({
        id: key(p), person: describe(p), effortMs: p.effortMs,
        mixed: p.issueIds.some(id => !coveredIssues.includes(id)),
      }));
      if (!pieces.length && !board) {
        const saved = context.history.attempts.find(a => a.stepIndex === stepIndex && a.attempt === attempt);
        const agent = context.run.definition.steps[stepIndex].agent;
        const person = identity(context, { stepIndex, attempt, provider: saved?.provider, model: saved?.model });
        const solo = saved && (saved.provider || (agent.id === saved.agentId &&
          agent.assignment?.agentRevision === saved.agentRevision && !isCrewLaunch(agent.launchCommand)));
        const id = stepIndex + ':' + attempt;
        if (solo) durations ??= context.attemptDurations();
        jobs.push({
          id: workflowRunId + '/step/' + id, person,
          effortMs: solo ? durations.get(id) ?? null : null,
          mixed: round.some(r => !matches(r, covered)),
        });
      }
      events.push({
        scope: workflowRunId, ruleId, testMs, opened: findings.map(r => r.createdAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0],
        closed: createdAt, people: jobs.map(j => j.person), jobs,
      });
    }
  }
  return events;
}

export function qualityReport(records, contexts, filter, reviewFor = () => null) {
  const accountability = {
    captured: 0,
    classified: 0,
    applicable: 0,
    linked: 0,
    assignments: 0,
    pinned: 0,
    unresolved: 0,
    duplicateMs: 0,
    confirmed: 0,
    inferred: 0,
  };
  const work = new Map();
  const rows = [];
  const affected = new Set(),
    internal = new Set(),
    escaped = new Set();
  const repairs = new Map();
  const traceability = traceCounters();
  const summary = {
    originals: 0,
    coverage: {
      complete: 0,
      partial: 0,
      unresolved: 0,
      findings: 0,
      linkedFindings: 0,
      inheritedOriginals: 0,
    },
    internalRepairs: 0,
    verifierRequests: 0,
    unknownOrigins: 0,
    repairMs: 0,
    measuredRepairs: 0,
    verified: 0,
    runs: 0,
    costUsd: null,
    costTurns: 0,
    closed: 0,
    unresolved: 0,
    costPerVerifiedUsd: null,
  };
  const describe = (p) => p && identity(contexts.get(p.workflowRunId), p.owner, p);
  function record(row, inferred, repair, pieces, evidence, board, missingWork = false) {
    const review = reviewFor(row.id);
    if (
      review &&
      (review.workflowRunId !== row.workflowRunId ||
        (!row.workflowRunId && review.crewRunId !== row.id.split('/')[0]))
    )
      throw new Error('Review scope mismatch for ' + row.id);
    const classification = review?.classification ?? evidence?.classification ?? 'unresolved';
    const origin = originOf(row, inferred, pieces, contexts.get(row.workflowRunId), evidence, review);
    // A previous fix can be the source even though the first-pass work map excludes it.
    const targets =
      board && !row.followUps?.length
        ? origin.pieces.filter((p) => p.crewRunId === board && (work.has(key(p)) || priorFix(p, row.createdAt)))
        : origin.pieces;
    if (board && !targets.length && !row.followUps?.length) return;
    if (board) summary.verifierRequests++;
    const people = origin.solo
      ? [origin.solo]
      : targets.map((p) =>
          classification === 'missing'
            ? identity(contexts.get(p.workflowRunId), p.initialOwner, p)
            : describe(p),
        );
    const {
      confidence,
      needsReview: incomplete,
      pinned,
      exception,
    } = assessment({ ...row, link: origin.link }, people, classification, !!review, origin.confirmed);
    if (classification !== 'unresolved') accountability.classified++;
    if (!exception) accountability.applicable++;
    if (people.length) {
      accountability.linked++;
      accountability[confidence]++;
    } else summary.unknownOrigins++;
    accountability.assignments += people.length;
    accountability.pinned += pinned;
    const needsReview = missingWork || incomplete || origin.attribution?.coverage === 'partial';
    if (needsReview) accountability.unresolved++;
    const unresolved = !people.length;
    const detail = origin.attribution;
    const coverage = summary.coverage;
    coverage[detail ? detail.coverage : unresolved ? 'unresolved' : 'complete']++;
    if (detail) {
      coverage.findings += detail.findings.length;
      coverage.linkedFindings += detail.findings.filter((f) => f.originalIds.length).length;
    }
    for (const piece of targets) {
      const id = key(piece);
      if (!work.has(id)) continue;
      work.get(id)[row.source]++;
      affected.add(id);
      if (row.source === 'internal') internal.add(id);
      if (row.impact === 'product') escaped.add(id);
    }
    for (const item of row.followUps ?? []) repairs.set(key(item.piece), item.effortMs);
    if (repair) {
      repairs.set(key(repair), repair.effortMs);
    }
    rows.push({
      ...row,
      classification,
      confidence,
      needsReview,
      version: review?.version ?? 0,
      reviewed: !!review,
      ...(review && Object.hasOwn(review, 'designPause') && { designPause: review.designPause }),
      ...(origin.basis && { originBasis: origin.basis }),
      ...(detail && { attribution: detail }),
      link: origin.link,
      original: people[0] ?? null,
      additionalOriginals: people.slice(1),
      repair: describe(repair),
      effortMs: repair?.effortMs ?? null,
    });
  }

  for (const { source, workflowRunId, verified, requests, board, related, deliveryOrigins } of records) {
    const { pieces, costUsd } = source;
    const originals = pieces.filter(original);
    const candidates = related ? pieces.concat(related) : pieces;
    const { internalOrigin, verifierOrigin } = lineage(candidates, originals, reviewFor);
    if (!board) {
      for (const p of originals) {
        const id = key(p);
        work.set(id, {
          id,
          source: 'work',
          workflowRunId: p.workflowRunId,
          createdAt: p.createdAt,
          original: describe(p),
          units: p.units,
          commit: p.commit,
          internal: 0,
          verifier: 0,
        });
      }
      summary.originals += originals.length;
      summary.coverage.inheritedOriginals += originals.filter((p) => p.inherited).length;
      if (workflowRunId !== null) summary.runs++;
      if (verified) summary.verified++;
      if (costUsd !== null) summary.costUsd = (summary.costUsd ?? 0) + costUsd;
      for (const field of ['costTurns', 'closed', 'unresolved']) summary[field] += source[field];
      const jobs = pieces.filter((p) => p.internal);
      summary.internalRepairs += jobs.length;
      summary.verifierRequests += requests.length;
      for (const p of jobs) {
        const requestedBy =
          p.requester && identity(contexts.get(p.workflowRunId), p.requester, { ...p, pieceId: null });
        record(
          {
            id: key(p),
            source: 'internal',
            workflowRunId: p.workflowRunId,
            createdAt: p.createdAt,
            checkId: null,
            impact: null,
            requestedBy,
          },
          internalOrigin(p),
          p,
          candidates,
          p.attribution,
        );
      }
    }
    const context = contexts.get(workflowRunId);
    if (!workflowRunId) continue;
    const trace = traceVerifier(
      workflowRunId,
      requests,
      context?.notes?.verificationObligations?.(workflowRunId) ?? [],
      pieces,
      board,
      traceability,
    );
    const included = new Set();
    for (const { id, checkIds, request, links } of trace.issues) {
      const { checkId, impact, createdAt } = request;
      let origin = verifierOrigin(request, workflowRunId);
      const ref = deliveryOrigins?.get(id);
      if (ref && !request.originals.length) {
        const proven = verifierOrigin({ ...request, originals: [ref] }, workflowRunId);
        if (proven.link === 'explicit') origin = { ...proven, basis: 'delivery' };
      }
      if (
        !board &&
        !request.originals.length &&
        !pieces.some((p) => !p.createdAt || p.createdAt <= createdAt)
      ) {
        origin = soloDeveloper(context, request);
      }
      // A decision about one former check is not a decision about the
      // group. Keep it pending until the canonical issue is reviewed.
      const priorAlias = trace.aliasReview(request, reviewFor) && !reviewFor(id);
      const missingWork = trace.missingWork(request);
      const before = rows.length;
      record(
        {
          id,
          checkIds,
          followUps: links.map((p) => ({ piece: describe(p), activity: p.activity, effortMs: p.effortMs })),
          source: 'verifier',
          workflowRunId,
          checkId,
          impact,
          createdAt,
          requestedBy: identity(context, request),
        },
        priorAlias ? unknown : origin,
        links.find((p) => p.activity === 'implementation') ??
          links[0] ??
          (missingWork ? null : followUp(pieces, requests, request, id)),
        pieces,
        priorAlias ? null : request.attribution,
        board,
        missingWork,
      );
      if (rows.length > before) included.add(id);
    }
    trace.reconcile(included);
  }
  if (traceability.failedChecks || traceability.followUpPieces) summary.traceability = traceability;
  for (const ms of repairs.values()) {
    if (ms === null) continue;
    summary.repairMs += ms;
    summary.measuredRepairs++;
  }
  if (
    summary.verified &&
    !summary.coverage.inheritedOriginals &&
    records.every(
      ({ source }) => source.closed > 0 && !source.unresolved && source.closed === source.costTurns,
    )
  ) {
    summary.costPerVerifiedUsd = summary.costUsd / summary.verified;
  }
  const { metrics, groups, prevention } = qualityMetrics({
    proofs: repairProofs(records, contexts, describe),
    records, rows, work: work.values(), dimension: filter,
    describeTiming: t => identity(contexts.get(t.workflowRunId), t, t),
  });
  return {
    rows: qualityDimensions.includes(filter) ? groups :
      filter === 'pending'
        ? rows.filter((row) => row.needsReview)
        : filter === 'work'
          ? [...work.values()]
          : filter
            ? rows.filter((row) => row.source === filter)
            : rows,
    summary: {
      ...summary,
      metrics,
      prevention: {
        ...prevention,
        assessedPauses: rows.filter(row => Object.hasOwn(row, 'designPause')).length,
        unnecessaryPauses: rows.filter(row => row.designPause === 'unnecessary').length,
        failed: records.filter(r => !r.board && !r.verified && contexts.get(r.workflowRunId)?.run?.status === 'error').length,
        stopped: records.filter(r => !r.board && !r.verified && contexts.get(r.workflowRunId)?.run?.status === 'stopped').length,
      },
      accountability: reconcileRepairs(rows, { ...summary, accountability }),
      repairPieces: repairs.size,
      firstPass: summary.originals - affected.size,
      internalAffected: internal.size,
      escaped: escaped.size,
    },
  };
}
