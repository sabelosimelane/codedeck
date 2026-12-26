import { isUuid } from './pipeline-definitions.mjs';
import { checkedPage, effortLevels, isCrewRunId } from './crew-performance.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const piece = value => typeof value === 'string' && /^P[1-9]\d*$/.test(value);
function check(ok, field) {
  if (!ok) throw new Error('Invalid quality evidence ' + field);
}

export function qualityScope(query) {
  check(object(query), 'scope');
  const { crewRunId, workflowRunId } = query;
  check(crewRunId === null || isCrewRunId(crewRunId), 'crewRunId');
  check(workflowRunId === null || isUuid(workflowRunId), 'workflowRunId');
  check((crewRunId === null) !== (workflowRunId === null), 'exactly one run ID');
  return { crewRunId, workflowRunId };
}

function identity(row, guard, individual = false) {
  const { workflowRunId, stepIndex, attempt, crewRunId, round, pieceId, memberId, provider, model, effort } = row;
  guard(workflowRunId === null ? !individual : isUuid(workflowRunId), 'workflowRunId');
  guard(workflowRunId === null ? stepIndex === null : count(stepIndex) && stepIndex <= 32, 'stepIndex');
  guard(workflowRunId === null ? attempt === null : positive(attempt) || (individual && attempt === null), 'attempt');
  guard(individual ? crewRunId === null : isCrewRunId(crewRunId), 'crewRunId');
  guard(individual ? round === null : positive(round), 'round');
  guard(individual ? pieceId === null : piece(pieceId), 'pieceId');
  guard(memberId === null || (!individual && typeof memberId === 'string' && /^m[1-9]\d*$/.test(memberId)), 'memberId');
  guard(provider === null || (!individual && typeof provider === 'string' && Object.hasOwn(effortLevels, provider)), 'provider');
  guard(provider === null ? model === null : typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model), 'model');
  guard(effort === null || (provider !== null && effortLevels[provider].includes(effort)), 'effort');
  return { workflowRunId, stepIndex, attempt, crewRunId, round, pieceId, memberId, provider, model, effort };
}

// Only the local CLI bridge sees file names. Never project them or note bodies onto the wire.
export function validateQualitySnapshot(value) {
  check(object(value) && time(value.asOf), 'asOf');
  check(Array.isArray(value.data), 'data');
  const seen = new Set();
  const data = value.data.map((row, index) => {
    const guard = (ok, field) => check(ok, 'piece[' + index + '].' + field);
    guard(object(row), 'record');
    const info = identity(row, guard);
    const id = info.crewRunId + '/' + info.pieceId;
    guard(!seen.has(id), 'duplicate pieceId');
    seen.add(id);
    const { createdAt, mergedAt, status, paths, effortMs, originalPieceIds, source, followUp } = row;
    guard(['work','internal'].includes(source), 'source');
    guard(typeof followUp === 'boolean', 'followUp');
    guard(['open','claimed','merging','merged','stuck'].includes(status), 'status');
    guard(createdAt === null || time(createdAt), 'createdAt');
    guard(status === 'merged' ? time(mergedAt) && (createdAt === null || mergedAt >= createdAt) : mergedAt === null, 'mergedAt');
    guard(effortMs === null || count(effortMs), 'effortMs');
    guard(Array.isArray(paths) && paths.every(p => text(p, 2000) && !p.startsWith('/') && !p.split('/').includes('..')), 'paths');
    guard(Array.isArray(originalPieceIds) && originalPieceIds.every(piece) && new Set(originalPieceIds).size === originalPieceIds.length
      && (source === 'internal' || originalPieceIds.length === 0), 'originalPieceIds');
    return { ...info, createdAt, mergedAt, status, paths, effortMs, originalPieceIds, source, followUp };
  });
  return { asOf:value.asOf, data };
}

function assignment(origin, guard, individual) {
  guard(object(origin), 'origin');
  const result = identity(origin, guard, individual);
  for (const key of ['agent','team']) {
    const id = origin[key + 'Id'], name = origin[key + 'Name'], revision = origin[key + 'Revision'];
    guard(id === null ? !(individual && key === 'agent') : isUuid(id) && origin.workflowRunId !== null
      && (key === 'agent' || origin.agentId !== null), key + 'Id');
    guard(id === null ? revision === null : positive(revision), key + 'Revision');
    guard(name === null || (id !== null && text(name,64)), key + 'Name');
    result[key + 'Id'] = id;
    result[key + 'Name'] = name;
    result[key + 'Revision'] = revision;
  }
  return result;
}

export function validateCrewQualityPage(value) {
  const scope = qualityScope(value);
  check(object(value.summary), 'summary');
  const summary = {};
  for (const key of ['originals','affected','internal','verifier','unlinked','measured','repairMs']) {
    check(count(value.summary[key]), 'summary.' + key);
    summary[key] = value.summary[key];
  }
  check(summary.affected <= summary.originals && summary.unlinked <= summary.internal + summary.verifier
    && summary.measured <= summary.internal && (summary.measured > 0 || summary.repairMs === 0), 'summary totals');
  const page = checkedPage(value, (row, guard) => {
    const { id, source, reference, stepIndex, attempt, effortMs, match, internal, verifier } = row;
    guard(text(id,512), 'id');
    guard(['work','internal','verifier'].includes(source), 'source');
    guard(source === 'verifier' ? text(reference,64) && /^[\w.-]+(?:#[1-9]\d*)?$/.test(reference) : piece(reference), 'reference');
    guard(stepIndex === null ? source !== 'verifier' : count(stepIndex) && stepIndex <= 32, 'stepIndex');
    guard(stepIndex === null ? attempt === null : positive(attempt), 'attempt');
    guard(effortMs === null || count(effortMs), 'effortMs');
    guard(count(internal), 'internal');
    guard(count(verifier), 'verifier');
    guard(source === 'work' ? match === 'original' : ['explicit','path','assignment','ambiguous','unknown'].includes(match), 'match');
    const linked = !['unknown','ambiguous'].includes(match);
    guard(linked ? object(row.origin) : row.origin === null, 'origin');
    const origin = linked ? assignment(row.origin,guard,match === 'assignment') : null;
    if (origin) guard(scope.crewRunId ? origin.crewRunId === scope.crewRunId : origin.workflowRunId === scope.workflowRunId, 'origin scope');
    return { id, source, reference, stepIndex, attempt, effortMs, match, origin, internal, verifier };
  }, row => row.id);
  return { ...page, ...scope, summary };
}
