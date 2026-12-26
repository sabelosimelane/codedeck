import { createHash } from 'node:crypto';
import { isCrewLaunch } from '../crew-settings.js';

// The journal attests to a specific attempt. Later assignments (including a
// replacement that repairs the work) must never relabel an earlier developer.
export function assignmentAt({ run, history }, stepIndex, attempt) {
  const recorded = history.attempts.find((a) => a.stepIndex === stepIndex && a.attempt === attempt);
  if (!recorded) return null;
  const { agentId, agentRevision, teamId, teamRevision } = recorded;
  const agent = run?.definition.steps[stepIndex]?.agent;
  const agentName = agent?.id === agentId && agent.assignment?.agentRevision === agentRevision ? agent.name : null;
  const teamName = history.teamId === teamId && history.teamRevision === teamRevision ? history.teamName : null;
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

function soloDeveloper(context, request) {
  const { steps } = context.run.definition;
  const repeat = steps[request.stepIndex].repeat;
  if (repeat?.mode !== 'loop_back') return null;
  const step = steps[repeat.toStepIndex];
  const attempts = context.history.attempts.filter((a) => a.stepIndex === repeat.toStepIndex);
  if (
    step?.role !== 'Developer' ||
    !attempts.length ||
    attempts.some(
      (a) =>
        a.agentId !== attempts[0].agentId ||
        a.agentRevision !== attempts[0].agentRevision ||
        a.teamId !== attempts[0].teamId ||
        a.teamRevision !== attempts[0].teamRevision,
    ) ||
    !step.agent ||
    step.agent.id !== attempts[0].agentId ||
    step.agent.assignment?.agentRevision !== attempts[0].agentRevision ||
    isCrewLaunch(step.agent.launchCommand)
  )
    return null;
  // An invariant assignment is identifiable even if the particular attempt is not.
  // A workflow preset is not evidence of a Crew member or a turn-level model.
  const { stepIndex, attempt } = attempts[0];
  const developer = identity(context, { stepIndex, attempt });
  return attempts.length === 1 ? developer : { ...developer, attempt: null };
}

const key = (p) => p.crewRunId + '/' + p.pieceId;
const files = (p) => p.paths.filter((path) => !path.endsWith('/'));
const original = (p) => !p.internal && !p.followUp && p.mergedAt !== null;
const unknown = { link: 'unknown', pieces: [] };
const location = (request) =>
  request.location
    .replace(/^\.\//, '')
    .replace(/(?::[1-9]\d*(?::[1-9]\d*|-[1-9]\d*)?|#L[1-9]\d*(?:-L[1-9]\d*)?)$/, '');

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
  function internalOrigin(p) {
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
    verifierOrigin: (request, id) => resolve(request.originals, [location(request)], request.createdAt, id, null),
  };
}

// A follow-up can address multiple checks. Never associate a later round's
// work with a request that has already been superseded for this file.
function followUp(pieces, requests, request) {
  const path = location(request);
  const next = requests.find((r) => r.createdAt > request.createdAt && location(r) === path);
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

export function qualityReport(records, contexts) {
  const rows = [];
  const affected = new Set(),
    internal = new Set(),
    escaped = new Set();
  const repairs = new Map();
  const summary = {
    originals: 0,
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
  function record(row, origin, repair, solo = null) {
    if (!origin.pieces.length && !solo) summary.unknownOrigins++;
    for (const piece of origin.pieces) {
      const id = key(piece);
      affected.add(id);
      if (row.source === 'internal') internal.add(id);
      if (row.impact === 'product') escaped.add(id);
    }
    if (repair) repairs.set(key(repair), repair.effortMs);
    rows.push({
      ...row,
      link: solo ? 'step' : origin.link,
      original: solo ?? describe(origin.pieces[0] ?? null),
      additionalOriginals: origin.pieces.slice(1).map(describe),
      repair: describe(repair),
      effortMs: repair?.effortMs ?? null,
    });
  }

  for (const { source, workflowRunId, verified, requests } of records) {
    const { pieces, costUsd } = source;
    const originals = pieces.filter(original);
    const { internalOrigin, verifierOrigin } = lineage(pieces, originals);
    summary.originals += originals.length;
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
    const context = contexts.get(workflowRunId);
    for (const request of requests) {
      summary.verifierRequests++;
      const { stepIndex, attempt, checkId, impact, createdAt } = request;
      const id = createHash('sha256')
        .update(JSON.stringify([workflowRunId, stepIndex, attempt, checkId, request.location]))
        .digest('hex');
      const origin = verifierOrigin(request, workflowRunId);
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
        pieces.length || request.originals.length ? null : soloDeveloper(context, request),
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
    records.every(({ source }) => source.closed > 0 && !source.unresolved && source.closed === source.costTurns)
  ) {
    summary.costPerVerifiedUsd = summary.costUsd / summary.verified;
  }
  return {
    rows,
    summary: {
      ...summary,
      repairPieces: repairs.size,
      firstPass: summary.originals - affected.size,
      internalAffected: internal.size,
      escaped: escaped.size,
    },
  };
}
