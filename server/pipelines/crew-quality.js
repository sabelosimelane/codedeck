import { isDevelopmentStep } from '../../shared/pipeline-definitions.mjs';
import { createHash } from 'node:crypto';
import { isCrewLaunch } from '../crew-settings.js';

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
  return {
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
const unknown = { link: 'unknown', pieces: [] };
// Explicit targets are authoritative. If any target is missing, outside the
// workflow or still in progress, leave the request unresolved as a whole.
function lineage(pieces, originals) {
  const byId = new Map(pieces.map((p) => [key(p), p]));
  const resolved = new Map();
  function resolve(ids, paths, at, workflowRunId, board) {
    if (!at) return unknown;
    if (!ids.length) {
      const matches = originals.filter(
        (p) =>
          p.workflowRunId === workflowRunId &&
          (!board || p.crewRunId === board) &&
          p.mergedAt <= at &&
          files(p).some((path) => paths.includes(path)),
      );
      if (matches.length > 1) return { link: 'ambiguous', pieces: [] };
      return matches.length ? { link: 'path', pieces: matches } : unknown;
    }
    const found = new Set();
    let link = 'explicit';
    for (const id of ids) {
      const target = byId.get(id);
      if (!target?.mergedAt || target.mergedAt > at || target.workflowRunId !== workflowRunId) return unknown;
      if (original(target)) found.add(target);
      else if (target.internal) {
        const prior = internalOrigin(target);
        if (!prior.pieces.length) return prior;
        if (prior.link === 'path') link = 'path';
        for (const piece of prior.pieces) found.add(piece);
      } else return unknown;
    }
    return { link, pieces: [...found] };
  }
  // Resolve each finding separately. Unassigned documentation must never inherit
  // a file's last editor. A missing target invalidates only its own finding.
  function fromFindings(p) {
    const sources = new Set();
    const findings = p.attribution.findings.map(({ category, originalIds }) => {
      const targets = originalIds.map((id) => byId.get(id));
      const valid =
        p.createdAt &&
        targets.every(
          (t) => t && original(t) && t.workflowRunId === p.workflowRunId && t.mergedAt <= p.createdAt,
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
      attribution: { method: p.attribution.method, coverage, findings },
    };
  }
  function internalOrigin(p) {
    if (p.attribution) return fromFindings(p);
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
      resolve(request.originals, [request.location], request.createdAt, id, null),
  };
}

// A follow-up can address multiple checks. Never associate a later round's
// work with a request that has already been superseded for this file.
function followUp(pieces, requests, request) {
  const path = request.location;
  const next = requests.find((r) => r.createdAt > request.createdAt && r.location === path);
  const matches = pieces.filter(
    (p) =>
      p.followUp &&
      !p.internal &&
      p.createdAt >= request.createdAt &&
      (!next || p.createdAt < next.createdAt) &&
      files(p).includes(path),
  );
  return matches.length === 1 ? matches[0] : null;
}

export function qualityReport(records, contexts, filter) {
  const work = new Map();
  const rows = [];
  const affected = new Set(),
    internal = new Set(),
    escaped = new Set();
  const repairs = new Map();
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
  function record(row, origin, repair) {
    const { solo } = origin;
    const unresolved = !origin.pieces.length && !solo;
    if (unresolved) summary.unknownOrigins++;
    const detail = origin.attribution;
    const coverage = summary.coverage;
    coverage[detail ? detail.coverage : unresolved ? 'unresolved' : 'complete']++;
    if (detail) {
      coverage.findings += detail.findings.length;
      coverage.linkedFindings += detail.findings.filter((f) => f.originalIds.length).length;
    }
    for (const piece of origin.pieces) {
      const id = key(piece);
      work.get(id)[row.source]++;
      affected.add(id);
      if (row.source === 'internal') internal.add(id);
      if (row.impact === 'product') escaped.add(id);
    }
    if (repair) repairs.set(key(repair), repair.effortMs);
    rows.push({
      ...row,
      ...(detail && { attribution: detail }),
      link: origin.link,
      original: solo ?? describe(origin.pieces[0] ?? null),
      additionalOriginals: origin.pieces.slice(1).map(describe),
      repair: describe(repair),
      effortMs: repair?.effortMs ?? null,
    });
  }

  for (const { source, workflowRunId, verified, requests, board } of records) {
    const { pieces, costUsd } = source;
    const originals = pieces.filter(original);
    const { internalOrigin, verifierOrigin } = lineage(pieces, originals);
    if (!board) {
      for (const p of originals) {
        const id = key(p);
        work.set(id, {
          id,
          source: 'work',
          workflowRunId: p.workflowRunId,
          createdAt: p.createdAt,
          original: describe(p),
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
      for (const p of pieces.filter((p) => p.internal)) {
        summary.internalRepairs++;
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
        );
      }
    }
    const context = contexts.get(workflowRunId);
    for (const request of requests) {
      const { stepIndex, attempt, checkId, impact, createdAt } = request;
      const id = createHash('sha256')
        .update(JSON.stringify([workflowRunId, stepIndex, attempt, checkId]))
        .digest('hex');
      let origin = verifierOrigin(request, workflowRunId);
      if (board) {
        origin = {
          ...origin,
          pieces: origin.pieces.filter((p) => p.crewRunId === board && work.has(key(p))),
        };
        if (!origin.pieces.length) continue;
      } else if (!request.originals.length && !pieces.some((p) => !p.createdAt || p.createdAt <= createdAt)) {
        origin = soloDeveloper(context, request);
      }
      summary.verifierRequests++;
      record(
        {
          id,
          source: 'verifier',
          workflowRunId,
          checkId,
          impact,
          createdAt,
          requestedBy: identity(context, request),
        },
        origin,
        followUp(pieces, requests, request),
      );
    }
  }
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
  return {
    rows:
      filter === 'work' ? [...work.values()] : filter ? rows.filter((row) => row.source === filter) : rows,
    summary: {
      ...summary,
      repairPieces: repairs.size,
      firstPass: summary.originals - affected.size,
      internalAffected: internal.size,
      escaped: escaped.size,
    },
  };
}
