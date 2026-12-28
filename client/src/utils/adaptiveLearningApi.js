import { isUuid } from '../../../shared/pipeline-definitions.mjs';
import { validateExperiment } from '../../../shared/workflow-experiments.mjs';
import { PipelineApiError, pipelinesRequest } from './pipelinesApi';

const BASE = '/improvements';
export const TRUSTED_AGENT_LIMIT = 32;
const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
const reviewerText = value => nonBlank(value) && value.length <= 1000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const revision = value => count(value) && value > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const evidenceId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const ASSESSMENT_LABELS = {
  baseline: 'Baseline',
  alternatives: 'Alternative explanations',
  effectiveness: 'Effectiveness',
  qualityRisk: 'Quality risk',
  controls: 'Control cases',
  cost: 'Cost',
  reversibility: 'Reversibility',
};
const completedJudgements = { corroborated: 'supported', disputed: 'disputed', insufficient: 'insufficient' };

function check(condition, field) {
  if (!condition) throw new PipelineApiError('Invalid Adaptive learning field ' + field);
}

function validatePin(pin, field) {
  check(object(pin), field);
  check(isUuid(pin.agentId), field + '.agentId');
  check(revision(pin.agentRevision), field + '.agentRevision');
}

function validatePool(pool) {
  check(object(pool), 'trustedAgents');
  check(count(pool.revision), 'revision');
  check(Array.isArray(pool.agents) && pool.agents.length <= TRUSTED_AGENT_LIMIT, 'agents');
  for (const [index, pin] of pool.agents.entries()) validatePin(pin, 'agents[' + index + ']');
  check(new Set(pool.agents.map(({ agentId }) => agentId.toLowerCase())).size === pool.agents.length, 'agents must be distinct');
  return pool;
}

function validateEvidence(refs, field) {
  check(Array.isArray(refs) && refs.length <= 100, field);
  for (const [index, ref] of refs.entries()) {
    check(typeof ref === 'string' && evidenceId.test(ref), field + '[' + index + ']');
  }
  check(new Set(refs).size === refs.length, field + ' must be distinct');
}

function validateAdoption(value) {
  check(object(value), 'adoption');
  check(isUuid(value.experimentId), 'adoption.experimentId');
  check(revision(value.previousRevision), 'adoption.previousRevision');
  check(revision(value.effectiveRevision) && value.effectiveRevision > value.previousRevision, 'adoption.effectiveRevision');
  check(nonBlank(value.before), 'adoption.before');
  check(nonBlank(value.after), 'adoption.after');
  check(value.rolledBackRevision === null || (revision(value.rolledBackRevision) && value.rolledBackRevision > value.effectiveRevision), 'adoption.rolledBackRevision');
}

function validateCorroboration(value, proposalId) {
  check(object(value), 'corroboration');
  check(isUuid(value.proposalId) && value.proposalId === proposalId, 'proposalId');
  check(revision(value.proposalRevision), 'proposalRevision');
  check(count(value.poolRevision), 'poolRevision');
  check(['pending', 'corroborated', 'disputed', 'insufficient', 'stale', 'withdrawn'].includes(value.status), 'status');
  if (value.reviewer !== null) validatePin(value.reviewer, 'reviewer');
  check(value.reviewer === null ? value.selection === null : ['different_model', 'same_model'].includes(value.selection), 'selection');
  check(value.reviewer === null ? value.selectionReason === null : reviewerText(value.selectionReason), 'selectionReason');
  const judgement = completedJudgements[value.status] ?? null;
  check(value.judgement === judgement, 'judgement');
  check(judgement === null || value.reviewer !== null, 'reviewer is required for a judgement');
  check(reviewerText(value.reason), 'reason');
  validateEvidence(value.evidence, 'evidence');
  validateEvidence(value.supportingEvidence, 'supportingEvidence');
  validateEvidence(value.contraryEvidence, 'contraryEvidence');
  if (judgement === null) {
    check(value.assessment === null, 'assessment');
  } else {
    check(object(value.assessment), 'assessment');
    for (const area of Object.keys(ASSESSMENT_LABELS)) {
      check(reviewerText(value.assessment[area]), 'assessment.' + area);
    }
  }
  if (Object.hasOwn(value, 'adoption') && value.adoption !== null) validateAdoption(value.adoption);
  return value;
}

export async function getTrustedAgents(signal) {
  return validatePool(await pipelinesRequest(BASE + '/trusted-agents', { signal }));
}

export async function putTrustedAgents(pool) {
  const result = validatePool(await pipelinesRequest(BASE + '/trusted-agents', { method: 'PUT', body: validatePool(pool) }));
  check(result.revision > pool.revision, 'revision must advance');
  return result;
}

function proposalPath(proposalId) {
  check(isUuid(proposalId), 'proposalId');
  return BASE + '/proposals/' + encodeURIComponent(proposalId);
}

export async function getCorroboration(proposalId, signal) {
  const path = proposalPath(proposalId) + '/corroboration';
  try {
    return validateCorroboration(await pipelinesRequest(path, { signal }), proposalId);
  } catch (error) {
    if (error instanceof PipelineApiError && error.status === 404) return null;
    throw error;
  }
}

export async function startControlledTrial(proposalId, operationId) {
  check(isUuid(proposalId), 'proposalId');
  check(isUuid(operationId), 'operationId');
  const result = await pipelinesRequest(BASE + '/experiments/start', {
    method: 'POST',
    body: { proposalId, operationId },
  });
  const experiment = validateExperiment(result?.experiment);
  check(experiment.proposalId === proposalId, 'experiment.proposalId');
  check(experiment.id === operationId, 'experiment.id must match the operation ID');
  return experiment;
}

export async function rollbackAdoption(proposalId, effectiveRevision, operationId) {
  const path = proposalPath(proposalId) + '/rollback';
  check(revision(effectiveRevision), 'revision');
  check(isUuid(operationId), 'operationId');
  const result = await pipelinesRequest(path, {
    method: 'POST',
    body: { revision: effectiveRevision, operationId },
  });
  check(revision(result?.revision) && result.revision > effectiveRevision, 'revision must advance');
  check(result.operationId === operationId, 'operationId');
  return result;
}
