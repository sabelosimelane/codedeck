import { validateRepairProof } from './repair-proof.mjs';
import { AGENT_ASSIGNMENT_SOURCES, isUuid } from './pipeline-definitions.mjs';
import { checkedPage, isCrewRunId } from './crew-performance.mjs';
export const qualityDimensions = Object.freeze(['crew', 'team', 'agent', 'member', 'model']);

export const designPauseAssessments = Object.freeze(['useful', 'unnecessary']);

export const repairClasses = Object.freeze([
  'implementation',
  'missing',
  'integration',
  'specification',
  'verification',
  'infrastructure',
  'baseline',
  'unresolved',
]);

function requireField(ok, field) {
  if (!ok) throw new TypeError('Invalid quality ' + field);
}
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const positive = (v) => count(v) && v > 0;
const money = (v) => Number.isFinite(v) && v >= 0;
const iso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const pieceId = (v) => typeof v === 'string' && /^P(0|[1-9]\d*)$/.test(v);
const memberId = (v) => typeof v === 'string' && /^(m[1-9]\d*|reporter)$/.test(v);
const text = (v, max) => typeof v === 'string' && v.trim() && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
const path = (v) =>
  text(v, 512) &&
  (v === './' ||
    (!/[*?\\]/.test(v) &&
      v
        .replace(/\/$/, '')
        .split('/')
        .every((part) => part && part !== '.' && part !== '..')));

const activityTypes = ['implementation', 'test', 'documentation', 'evidence'];
const checkKey = (id) =>
  typeof id === 'string' && (id === '@remaining-tasks' || /^[\w.:#-]{1,256}$/.test(id));

function usage(row) {
  const { closed, unresolved, costTurns, costUsd } = row;
  requireField(count(closed), 'closed');
  requireField(count(unresolved), 'unresolved');
  requireField(count(costTurns) && costTurns <= closed, 'costTurns');
  requireField(costTurns ? money(costUsd) : costUsd === null, 'costUsd');
  return { closed, unresolved, costTurns, costUsd };
}

function worker(row, check, isPiece, acrossAttempts = false) {
  const { memberId: id, stepIndex, attempt, provider, model } = row;
  check(memberId(id) || (!isPiece && id === null), 'memberId');
  check(stepIndex === null || (count(stepIndex) && stepIndex <= 32), 'stepIndex');
  check(
    stepIndex === null ? attempt === null : positive(attempt) || (acrossAttempts && attempt === null),
    'attempt',
  );
  check(provider === null || ['claude', 'codex', 'opencode'].includes(provider), 'provider');
  check(
    provider === null
      ? model === null
      : typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model),
    'model',
  );
  return { memberId: id, stepIndex, attempt, provider, model };
}

function coverage({ units, commit }, check) {
  check(
    Array.isArray(units) &&
      units.length <= 1000 &&
      new Set(units).size === units.length &&
      Array.from(units).every((id) => typeof id === 'string' && /^(T[1-9]\d*|B1)$/.test(id)),
    'units',
  );
  check(
    commit === null || (typeof commit === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)),
    'commit',
  );
  return { units, commit };
}

function evidence(row, check) {
  const { initialOwner, attribution, changes } = row;
  const base = coverage(row, check);
  check(initialOwner === null || object(initialOwner), 'initialOwner');
  const first =
    initialOwner === null ? null : worker(initialOwner, (ok, key) => check(ok, 'initialOwner.' + key), true);
  if (first) check((row.workflowRunId === null) === (first.stepIndex === null), 'initialOwner.stepIndex');
  check(Array.isArray(changes), 'changes');
  const ranges = Array.from(changes, (r, i) => {
    check(object(r), 'changes.' + i);
    check(
      text(r.path, 2000) && r.path.split('/').every((part) => part && part !== '.' && part !== '..'),
      'changes.' + i + '.path',
    );
    check(positive(r.from), 'changes.' + i + '.from');
    check(positive(r.to) && r.to >= r.from, 'changes.' + i + '.to');
    return { path: r.path, from: r.from, to: r.to };
  });
  const result = { ...base, initialOwner: first, changes: ranges, attribution: null };
  if (Object.hasOwn(row, 'parentCommit')) {
    const { parentCommit, commit } = row;
    check(
      row.mergedAt &&
        commit &&
        typeof parentCommit === 'string' &&
        parentCommit.length === commit.length &&
        /^[a-f0-9]+$/.test(parentCommit) &&
        parentCommit !== commit,
      'parentCommit',
    );
    result.parentCommit = parentCommit;
  }
  if (attribution === null) return result;
  check(row.internal && object(attribution), 'attribution');
  const { classification, reason, checkId } = attribution;
  check(repairClasses.includes(classification), 'attribution.classification');
  check(
    typeof reason === 'string' && reason.trim() && reason.length <= 1000 && !reason.includes('\0'),
    'attribution.reason',
  );
  check(
    checkId === null || (typeof checkId === 'string' && /^(T[1-9]\d*|B1|[0-9a-f]{64})$/.test(checkId)),
    'attribution.checkId',
  );
  return { ...result, attribution: { classification, reason, checkId } };
}

function attribution(value, check, originals) {
  check(object(value) && ['reported', 'reviewed'].includes(value.method), 'attribution.method');
  check(Array.isArray(value.findings) && value.findings.length > 0, 'attribution.findings');
  const seen = new Set();
  const findings = Array.from(value.findings, (f, i) => {
    const field = 'attribution.findings[' + i + '].';
    check(
      object(f) &&
        [
          'product',
          'test',
          'policy',
          'documentation',
          'scope',
          'integration',
          'evidence',
          'unclassified',
        ].includes(f.category),
      field + 'category',
    );
    check(
      Array.isArray(f.originalIds) &&
        f.originalIds.length <= 30 &&
        new Set(f.originalIds).size === f.originalIds.length,
      field + 'originalIds',
    );
    for (const id of f.originalIds) {
      check(
        typeof id === 'string' &&
          isCrewRunId(id.split('/')[0]) &&
          /^([^/]+)\/P[1-9]\d*$/.test(id) &&
          (!originals || originals.has(id)),
        field + 'originalIds',
      );
      seen.add(id);
    }
    const projected = { category: f.category, originalIds: f.originalIds };
    if (originals) return projected;
    check(text(f.checkId, 120), field + 'checkId');
    check(
      typeof f.revision === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(f.revision),
      field + 'revision',
    );
    check(path(f.path) && !f.path.endsWith('/') && !/^[a-z]:/i.test(f.path), field + 'path');
    check(f.line === null || positive(f.line), field + 'line');
    return { ...projected, checkId: f.checkId, revision: f.revision, path: f.path, line: f.line };
  });
  const detail = { method: value.method, findings };
  if (!originals) return detail;
  const coverage = !seen.size
    ? 'unresolved'
    : findings.every((f) => f.originalIds.length)
      ? 'complete'
      : 'partial';
  check(seen.size === originals.size && value.coverage === coverage, 'attribution.coverage');
  return { ...detail, coverage };
}

// Private CLI evidence. Never include repository paths or task descriptions in the HTTP projection.
export function validateQualitySource(value, selection) {
  requireField(object(value) && Array.isArray(value.pieces), 'pieces');
  const seen = new Set();
  const pieces = Array.from(value.pieces, (row, i) => {
    const check = (ok, field) => requireField(ok, 'pieces[' + i + '].' + field);
    check(object(row), 'piece');
    const {
      crewRunId,
      workflowRunId,
      round,
      pieceId: id,
      paths,
      createdAt,
      mergedAt,
      effortMs,
      internal,
      followUp,
      originalIds,
    } = row;
    check(
      isCrewRunId(crewRunId) && (selection.crewRunId === null || selection.crewRunId === crewRunId),
      'crewRunId',
    );
    check(
      (workflowRunId === null || isUuid(workflowRunId)) &&
        (selection.workflowRunId === null || selection.workflowRunId === workflowRunId),
      'workflowRunId',
    );
    check(positive(round), 'round');
    const key = crewRunId + '/' + id;
    check(pieceId(id) && !seen.has(key), 'pieceId');
    seen.add(key);
    check(
      Array.isArray(paths) &&
        ((paths.length > 0 && paths.length <= 40 && Array.from(paths).every(path)) ||
          (mergedAt !== null &&
            Array.from(paths).every(
              (file) =>
                text(file, 2000) && file.split('/').every((part) => part && part !== '.' && part !== '..'),
            ))),
      'paths',
    );
    check(createdAt === null || iso(createdAt), 'createdAt');
    check(mergedAt === null || (iso(mergedAt) && (createdAt === null || createdAt <= mergedAt)), 'mergedAt');
    check(typeof internal === 'boolean', 'internal');
    check(typeof followUp === 'boolean', 'followUp');
    check(
      Array.isArray(originalIds) &&
        (!originalIds.length || internal) &&
        new Set(originalIds).size === originalIds.length &&
        Array.from(originalIds).every((ref) => pieceId(ref) && ref !== id),
      'originalIds',
    );
    check(effortMs === null || count(effortMs), 'effortMs');
    check(row.owner === null || object(row.owner), 'owner');
    const owner = row.owner === null ? null : worker(row.owner, check, true);
    if (owner) check((workflowRunId === null) === (owner.stepIndex === null), 'owner.stepIndex');
    check(
      row.requester === null || (internal && object(row.requester) && row.requester.memberId === 'reporter'),
      'requester',
    );
    const requester =
      row.requester === null ? null : worker(row.requester, (ok, key) => check(ok, 'requester.' + key), true);
    if (requester && workflowRunId === null) check(requester.stepIndex === null, 'requester.stepIndex');
    const extra = {};
    if (Object.hasOwn(row, 'proof')) {
      check(internal && createdAt && mergedAt && object(row.proof), 'proof');
      check(Object.keys(row.proof).length === 3, 'proof fields');
      extra.proof = validateRepairProof(row.proof, (ok, field) => check(ok, 'proof.' + field));
    }
    if (Object.hasOwn(row, 'planOrigin')) {
      const plan = row.planOrigin;
      check(
        internal && workflowRunId && row.attribution?.classification === 'missing' &&
          row.attribution.checkId === null && !originalIds.length && !row.findingEvidence &&
          object(plan) && pieceId(plan.pieceId) && plan.pieceId !== id && object(plan.owner),
        'planOrigin',
      );
      const planner = worker(plan.owner, (ok, key) => check(ok, 'planOrigin.owner.' + key), true);
      check(planner.memberId !== 'reporter' && planner.stepIndex !== null && planner.provider !== null, 'planOrigin.owner');
      extra.planOrigin = { pieceId: plan.pieceId, owner: planner };
    }
    if (Object.hasOwn(row, 'issueIds') || Object.hasOwn(row, 'activity')) {
      const { issueIds, activity } = row;
      check(
        workflowRunId &&
          followUp &&
          Array.isArray(issueIds) &&
          issueIds.length &&
          issueIds.length === new Set(issueIds).size &&
          Array.from(issueIds).every((id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)),
        'issueIds',
      );
      check(activityTypes.includes(activity), 'activity');
      Object.assign(extra, { issueIds: [...issueIds], activity });
    }
    if (Object.hasOwn(row, 'inherited')) {
      check(row.inherited === true && !internal && !followUp && mergedAt && workflowRunId, 'inherited');
      extra.inherited = true;
    }
    if (Object.hasOwn(row, 'findingEvidence')) {
      check(internal && !originalIds.length, 'findingEvidence');
      extra.findingEvidence = attribution(row.findingEvidence, check);
    }
    return {
      ...extra,
      crewRunId,
      workflowRunId,
      round,
      pieceId: id,
      paths,
      createdAt,
      mergedAt,
      effortMs,
      internal,
      followUp,
      originalIds,
      ...evidence(row, check),
      owner,
      requester,
    };
  });
  const source = { pieces, ...usage(value) };
  // Older snapshots have no duration denominator. Keep that distinct from a known empty set.
  if (!Object.hasOwn(value, 'timing')) return source;
  requireField(Array.isArray(value.timing), 'timing');
  const groups = new Set();
  let totalClosed = 0;
  let totalUnresolved = 0;
  let totalEffort = 0;
  const timing = Array.from(value.timing, (row, i) => {
    const check = (ok, field) => requireField(ok, 'timing[' + i + '].' + field);
    check(object(row), 'row');
    const { crewRunId, workflowRunId, effortMs, closed, unresolved } = row;
    check(
      isCrewRunId(crewRunId) && (selection.crewRunId === null || selection.crewRunId === crewRunId),
      'crewRunId',
    );
    check(
      (workflowRunId === null || isUuid(workflowRunId)) &&
        (selection.workflowRunId === null || selection.workflowRunId === workflowRunId),
      'workflowRunId',
    );
    const owner = worker(row, check, true);
    check((workflowRunId === null) === (owner.stepIndex === null), 'stepIndex');
    check(workflowRunId === null || owner.provider !== null, 'provider');
    const identity = { crewRunId, workflowRunId, ...owner };
    const key = JSON.stringify(identity);
    check(!groups.has(key), 'duplicate');
    groups.add(key);
    check(count(closed), 'closed');
    check(count(unresolved), 'unresolved');
    check(closed > 0 || unresolved > 0, 'turns');
    check(count(effortMs) && (closed > 0 || effortMs === 0) && count(totalEffort + effortMs), 'effortMs');
    totalClosed += closed;
    totalUnresolved += unresolved;
    totalEffort += effortMs;
    return { ...identity, effortMs, closed, unresolved };
  });
  requireField(totalClosed === source.closed, 'timing.closed');
  requireField(totalUnresolved === source.unresolved, 'timing.unresolved');
  return { ...source, timing };
}

function identity(value, check, field, acrossAttempts = false) {
  if (value === null) return null;
  check(object(value), field);
  const { crewRunId, round, pieceId: id } = value;
  check(crewRunId === null || isCrewRunId(crewRunId), field + '.crewRunId');
  check(crewRunId === null ? round === null : positive(round), field + '.round');
  check(id === null || (crewRunId !== null && pieceId(id)), field + '.pieceId');
  const result = {
    crewRunId,
    round,
    pieceId: id,
    ...worker(value, (ok, key) => check(ok, field + '.' + key), false, acrossAttempts),
  };
  for (const key of ['agent', 'team']) {
    const id = value[key + 'Id'],
      revision = value[key + 'Revision'],
      name = value[key + 'Name'];
    check(id === null || isUuid(id), field + '.' + key + 'Id');
    check(id === null ? revision === null : positive(revision), field + '.' + key + 'Revision');
    check(name === null || (id !== null && text(name, 64)), field + '.' + key + 'Name');
    Object.assign(result, { [key + 'Id']: id, [key + 'Name']: name, [key + 'Revision']: revision });
  }
  if (['assignmentSource', 'originTeamName', 'originTeamRevision'].some((k) => Object.hasOwn(value, k))) {
    const { assignmentSource, originTeamName, originTeamRevision } = value;
    check(
      AGENT_ASSIGNMENT_SOURCES.includes(assignmentSource) &&
        ['team', 'trial', 'fallback'].includes(assignmentSource) === (value.teamId !== null),
      field + '.assignmentSource',
    );
    check(originTeamName === null || text(originTeamName, 64), field + '.originTeamName');
    check(
      originTeamName === null ? originTeamRevision === null : positive(originTeamRevision),
      field + '.originTeamRevision',
    );
    Object.assign(result, { assignmentSource, originTeamName, originTeamRevision });
  }
  return result;
}

function trace(row, check) {
  const { id, source, workflowRunId, createdAt, checkId, impact, link, effortMs } = row;
  check(text(id, 256), 'id');
  check(['internal', 'verifier'].includes(source), 'source');
  check(isUuid(workflowRunId) || (source === 'internal' && workflowRunId === null), 'workflowRunId');
  check(iso(createdAt) || (source === 'internal' && createdAt === null), 'createdAt');
  check(source === 'internal' ? checkId === null : checkKey(checkId), 'checkId');
  check(impact === null || ['product', 'test', 'evidence'].includes(impact), 'impact');
  check(['explicit', 'path', 'unit', 'step', 'ambiguous', 'unknown'].includes(link), 'link');
  check(effortMs === null || count(effortMs), 'effortMs');
  const { classification, confidence, version, reviewed, needsReview } = row;
  check(repairClasses.includes(classification), 'classification');
  check(['confirmed', 'inferred', 'exception', 'unresolved'].includes(confidence), 'confidence');
  check(count(version), 'version');
  check(reviewed === version > 0, 'reviewed');
  check(
    typeof needsReview === 'boolean' &&
      (needsReview || (classification !== 'unresolved' && ['confirmed', 'exception'].includes(confidence))),
    'needsReview',
  );
  const original = identity(row.original, check, 'original', link === 'step');
  check((original !== null) === ['explicit', 'path', 'unit', 'step'].includes(link), 'original');
  check(
    Array.isArray(row.additionalOriginals) &&
      (!row.additionalOriginals.length || (original?.pieceId && (link === 'explicit' || link === 'path'))),
    'additionalOriginals',
  );
  const seen = new Set(original ? [original.crewRunId + '/' + original.pieceId] : []);
  const additionalOriginals = Array.from(row.additionalOriginals, (value, index) => {
    const other = identity(value, check, 'additionalOriginals[' + index + ']');
    check(other?.pieceId && !seen.has(other.crewRunId + '/' + other.pieceId), 'additionalOriginals');
    seen.add(other.crewRunId + '/' + other.pieceId);
    return other;
  });
  const extra = {};
  if (Object.hasOwn(row, 'designPause')) {
    check(reviewed && source === 'verifier' && designPauseAssessments.includes(row.designPause), 'designPause');
    extra.designPause = row.designPause;
  }
  if (Object.hasOwn(row, 'originBasis')) {
    check(
      link === 'explicit' && original?.pieceId && original.memberId && !additionalOriginals.length &&
        ((row.originBasis === 'plan' && source === 'internal' && classification === 'missing') ||
          (row.originBasis === 'delivery' && source === 'verifier' && classification === 'implementation')),
      'originBasis',
    );
    extra.originBasis = row.originBasis;
  }
  if (Object.hasOwn(row, 'checkIds') || Object.hasOwn(row, 'followUps')) {
    const { checkIds, followUps } = row;
    check(
      source === 'verifier' &&
        Array.isArray(checkIds) &&
        checkIds[0] === checkId &&
        new Set(checkIds).size === checkIds.length &&
        Array.from(checkIds).every(checkKey),
      'checkIds',
    );
    extra.checkIds = [...checkIds];
    check(Array.isArray(followUps), 'followUps');
    const pieces = new Set();
    extra.followUps = Array.from(followUps, (f, i) => {
      const path = 'followUps[' + i + ']';
      check(object(f), path);
      const piece = identity(f.piece, check, path + '.piece');
      check(piece?.pieceId, path + '.piece');
      const key = piece.crewRunId + '/' + piece.pieceId;
      check(!pieces.has(key), path + '.pieceId');
      pieces.add(key);
      check(activityTypes.includes(f.activity), path + '.activity');
      check(f.effortMs === null || count(f.effortMs), path + '.effortMs');
      return { piece, activity: f.activity, effortMs: f.effortMs };
    });
  }
  if (Object.hasOwn(row, 'attribution')) {
    check(source === 'internal', 'attribution');
    extra.attribution = attribution(row.attribution, check, seen);
  }
  return {
    ...extra,
    id,
    source,
    workflowRunId,
    createdAt,
    checkId,
    impact,
    link,
    effortMs,
    original,
    additionalOriginals,
    repair: identity(row.repair, check, 'repair'),
    classification,
    confidence,
    version,
    reviewed,
    needsReview,
    requestedBy: identity(row.requestedBy, check, 'requestedBy'),
  };
}

function work(row, check) {
  const { id, source, workflowRunId, createdAt, internal, verifier } = row;
  check(text(id, 256), 'id');
  check(source === 'work', 'source');
  check(workflowRunId === null || isUuid(workflowRunId), 'workflowRunId');
  check(createdAt === null || iso(createdAt), 'createdAt');
  check(count(internal), 'internal');
  check(count(verifier), 'verifier');
  const original = identity(row.original, check, 'original');
  check(original?.pieceId, 'original.pieceId');
  return { id, source, workflowRunId, createdAt, original, internal, verifier, ...coverage(row, check) };
}

export function assessmentComplete(a, total, traceability) {
  return (
    (!traceability ||
      (traceability.failedChecks === traceability.linkedChecks &&
        traceability.followUpPieces === traceability.linkedPieces &&
        traceability.unmeasuredPieces === 0)) &&
    a.captured === total &&
    a.classified === total &&
    a.applicable === a.linked &&
    a.assignments === a.pinned &&
    !a.unresolved &&
    !a.duplicateMs
  );
}

function checkedAccountability(value, total, traceability) {
  requireField(object(value), 'summary.accountability');
  const a = {};
  for (const key of [
    'captured',
    'classified',
    'applicable',
    'linked',
    'assignments',
    'pinned',
    'unresolved',
    'duplicateMs',
    'confirmed',
    'inferred',
  ]) {
    requireField(count(value[key]), 'summary.accountability.' + key);
    a[key] = value[key];
  }
  requireField(
    a.captured <= total &&
      a.classified <= a.captured &&
      a.applicable <= a.captured &&
      a.linked <= a.applicable &&
      a.unresolved <= total &&
      a.pinned <= a.assignments &&
      a.confirmed + a.inferred === a.linked,
    'summary.accountability counts',
  );
  requireField(
    value.complete === assessmentComplete(a, total, traceability),
    'summary.accountability.complete',
  );
  return { ...a, complete: value.complete };
}

function qualityMetrics(m, check) {
  check(object(m), 'metrics');
  check(m.crewMs === null || count(m.crewMs), 'metrics.crewMs');
  const result = { crewMs: m.crewMs };
  for (const field of ['repairMs', 'implementationMs', 'repeatMs', 'linkedRepairMs', 'linkedRepeatMs']) {
    check(count(m[field]), 'metrics.' + field);
    result[field] = m[field];
  }
  check(m.crewMs === null || m.repairMs <= m.crewMs, 'metrics.crewMs');
  check(m.repeatMs <= m.implementationMs && m.implementationMs <= m.repairMs, 'metrics.implementationMs');
  check(m.linkedRepeatMs <= m.linkedRepairMs, 'metrics.linkedRepeatMs');
  return result;
}

function preventionMetrics(value, check, summary) {
  check(object(value), 'prevention');
  const result = {};
  const fields = ['firstRepairs', 'reopened', 'executions', 'testMs', 'repeatMs', 'untimed'];
  if (summary) fields.push('failed', 'stopped', 'assessedPauses', 'unnecessaryPauses');
  for (const field of fields) {
    check(count(value[field]), 'prevention.' + field);
    result[field] = value[field];
  }
  check(result.reopened <= result.firstRepairs && result.firstRepairs <= result.executions, 'prevention.firstRepairs');
  check(!result.testMs || result.executions > 0, 'prevention.executions');
  if (summary) {
    check(result.failed + result.stopped + summary.verified <= summary.runs, 'prevention.outcomes');
    check(result.unnecessaryPauses <= result.assessedPauses && result.assessedPauses <= summary.verifierRequests,
      'prevention.assessedPauses');
    // A local board can receive the first-fix attribution even if a different board supplied the second proof.
    if (summary.runs) check(result.firstRepairs + result.reopened <= result.executions, 'prevention.reopened');
  }
  return result;
}

function dimensionRow(row, check) {
  const { source, id, label, createdAt, originals, firstPass } = row;
  check(text(id, 1024) && id.startsWith(source + ':') && id.length > source.length + 1, 'id');
  check(text(label, 1024), 'label');
  check(createdAt === null, 'createdAt');
  check(count(originals), 'originals');
  check(count(firstPass) && firstPass <= originals, 'firstPass');
  return { source, id, label, createdAt, originals, firstPass, metrics: qualityMetrics(row.metrics, check),
    prevention: preventionMetrics(row.prevention, check) };
}

export function validateQualityPage(value) {
  const source = value?.source;
  const grouped = qualityDimensions.includes(source);
  requireField(grouped || [null, 'work', 'internal', 'verifier', 'pending'].includes(source), 'source');
  const page = checkedPage(
    value,
    (row, check) => {
      check(
        source === 'pending' ? row.needsReview === true : source === null || row.source === source,
        'source',
      );
      if (grouped) return dimensionRow(row, check);
      return source === 'work' ? work(row, check) : trace(row, check);
    },
    (row) => row.id,
  );
  const s = value.summary;
  requireField(object(s), 'summary');
  const summary = usage(s);
  for (const key of [
    'originals',
    'firstPass',
    'internalAffected',
    'escaped',
    'internalRepairs',
    'verifierRequests',
    'unknownOrigins',
    'repairMs',
    'measuredRepairs',
    'repairPieces',
    'verified',
    'runs',
  ]) {
    requireField(count(s[key]), 'summary.' + key);
    summary[key] = s[key];
  }
  {
    const m = qualityMetrics(s.metrics, (ok, field) => requireField(ok, 'summary.' + field));
    requireField(m.repairMs <= s.repairMs && m.linkedRepairMs === m.repairMs &&
      m.linkedRepeatMs === m.repeatMs, 'summary.metrics totals');
    summary.metrics = m;
    summary.prevention = preventionMetrics(s.prevention, (ok, field) => requireField(ok, 'summary.' + field), summary);
    requireField(summary.prevention.repeatMs >= m.repeatMs, 'summary.prevention.repeatMs');
  }
  requireField(s.firstPass + Math.max(s.internalAffected, s.escaped) <= s.originals, 'firstPass');
  requireField(s.verified <= s.runs, 'verified');
  requireField(s.measuredRepairs <= s.repairPieces, 'measuredRepairs');
  const all = s.internalRepairs + s.verifierRequests;
  if (Object.hasOwn(s, 'traceability')) {
    const t = s.traceability;
    const out = {};
    for (const field of [
      'failedChecks',
      'linkedChecks',
      'followUpPieces',
      'linkedPieces',
      'unmeasuredPieces',
      'implementationMs',
      'supportingMs',
      'unallocatedMs',
    ]) {
      requireField(object(t) && count(t[field]), 'summary.traceability.' + field);
      out[field] = t[field];
    }
    requireField(
      t.failedChecks >= s.verifierRequests &&
        t.linkedChecks <= t.failedChecks &&
        t.linkedPieces <= t.followUpPieces &&
        t.unmeasuredPieces <= t.followUpPieces &&
        t.implementationMs + t.supportingMs <= s.repairMs &&
        (!t.unallocatedMs || t.linkedPieces < t.followUpPieces),
      'summary.traceability',
    );
    summary.traceability = out;
  }
  summary.accountability = checkedAccountability(s.accountability, all, summary.traceability);
  const total = {
    pending: summary.accountability.unresolved,
    work: s.originals,
    internal: s.internalRepairs,
    verifier: s.verifierRequests,
  };
  requireField(
    (grouped || (source === null ? all : total[source]) === page.page.totalElements) && s.unknownOrigins <= all,
    'repair counts',
  );
  {
    const c = s.coverage;
    const coverage = {};
    for (const field of [
      'complete',
      'partial',
      'unresolved',
      'findings',
      'linkedFindings',
      'inheritedOriginals',
    ]) {
      requireField(object(c) && count(c[field]), 'summary.coverage.' + field);
      coverage[field] = c[field];
    }
    requireField(
      c.complete + c.partial + c.unresolved === all &&
        c.unresolved === s.unknownOrigins &&
        c.inheritedOriginals <= s.originals &&
        c.linkedFindings <= c.findings &&
        c.partial <= c.findings - c.linkedFindings,
      'summary.coverage',
    );
    summary.coverage = coverage;
  }
  const price = s.costPerVerifiedUsd;
  requireField(
    price === null ||
      (money(price) &&
        s.verified &&
        !s.unresolved &&
        s.costTurns === s.closed &&
        s.costUsd !== null &&
        price === s.costUsd / s.verified),
    'costPerVerifiedUsd',
  );
  return { ...page, source, summary: { ...summary, costPerVerifiedUsd: price } };
}
