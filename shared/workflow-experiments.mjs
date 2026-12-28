import { isUuid } from './pipeline-definitions.mjs';

const text = (v) => typeof v === 'string' && v.trim().length > 0;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const positive = (v) => count(v) && v > 0;
const oneOf =
  (...values) =>
  (v) =>
    values.includes(v);
const array = (test) => (v) => Array.isArray(v) && Array.from(v).every(test);
const record = (schema) => (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [key, test] of Object.entries(schema)) {
    if (!Object.hasOwn(value, key) || !test(value[key]))
      throw new TypeError('Invalid workflow experiment field ' + key);
  }
  return Object.keys(value).length === Object.keys(schema).length;
};
const validator = (schema) => (value) => {
  if (!record(schema)(value)) throw new TypeError('Expected exact workflow experiment fields');
  return value;
};
export const validateCase = validator({
  id: isUuid,
  name: text,
  role: text,
  project: text,
  revision: positive,
});
const categories = ['control', 'holdout', 'regression', 'adversarial'];
const selection = { caseId: isUuid, category: oneOf(...categories) };
const identity = { workflowId: isUuid, agentId: isUuid, revision: positive };
const planFields = {
  ...identity,
  version: count,
  dailyLimit: (v) => count(v) && v <= 40,
  cases: (v) =>
    array(record(selection))(v) &&
    v.length >= 5 &&
    v.length <= 20 &&
    new Set(v.map((c) => c.caseId)).size === v.length &&
    categories.every((category) => v.some((c) => c.category === category)),
};
const challengerFields = (value) =>
  value && Object.hasOwn(value, 'challengerId')
    ? { challengerId: (id) => isUuid(id) && id !== value.agentId }
    : {};
// An Adaptive plan also names the Developer; agentId is then the independent verifier.
const developerFields = (value) =>
  value && Object.hasOwn(value, 'developerId')
    ? { developerId: (id) => isUuid(id) && id !== value.agentId && !Object.hasOwn(value, 'challengerId') }
    : {};
const fieldsOfPlan = (value) => ({ ...planFields, ...challengerFields(value), ...developerFields(value) });
export const validatePlan = (value) => validator(fieldsOfPlan(value))(value);
export function planErrors(body) {
  if (!body || Array.isArray(body) || typeof body !== 'object')
    return [{ field: 'body', message: 'Use a plan object' }];
  const errors = [];
  const fields = fieldsOfPlan(body);
  for (const [field, test] of Object.entries(fields)) {
    try {
      if (test(body[field])) continue;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    errors.push({
      field,
      message:
        field === 'cases'
          ? 'Choose 5–20 distinct cases covering all four categories'
          : field === 'developerId'
            ? 'Choose a saved Developer other than the verifier, without a comparison preset'
            : 'Invalid plan field ' + field,
    });
  }
  if (Object.keys(body).some((k) => !Object.hasOwn(fields, k)))
    errors.push({ field: 'body', message: 'Unknown plan field' });
  return errors;
}
const arm = record({
  runId: isUuid,
  status: oneOf('passed', 'failed', 'error'),
  reason: text,
  activeMs: count,
  loops: count,
  launches: count,
  proofGaps: count,
  missingFinalNotes: count,
  checks: array(record({ id: text, passed: (v) => typeof v === 'boolean' })),
});
const measurement = (v) => v === null || arm(v);
export const statuses = ['queued', 'running', 'blocked', 'complete', 'stale', 'error'];
const experimentFields = {
  ...identity,
  id: isUuid,
  proposalId: isUuid,
  agentName: text,
  step: text,
  scope: record({ tested: (v) => array(text)(v) && v.length > 0, excluded: array(text) }),
  before: text,
  after: text,
  at: (v) => text(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v,
  status: oneOf(...statuses),
  verdict: oneOf('pending', 'recommend', 'reject', 'inconclusive'),
  reason: text,
  pairs: array(
    record({
      ...selection,
      name: text,
      baseCommit: (v) => text(v) && /^[a-f0-9]{40}$/.test(v),
      current: measurement,
      candidate: measurement,
    }),
  ),
};
const pinned = record({ id: isUuid, name: text, revision: positive });
export function validateExperiment(value) {
  const extra = challengerFields(value);
  if (extra.challengerId)
    return validator({
      ...experimentFields,
      ...extra,
      proposalId: (v) => v === null,
      step: (v) => v === 'Developer',
    })(value);
  if (!value || !Object.hasOwn(value, 'team')) return validator(experimentFields)(value);
  const team = record({ developer: pinned, verifier: pinned });
  return validator({
    ...experimentFields,
    team: (v) => team(v) && v.verifier.id === value.agentId && v.developer.id !== value.agentId,
  })(value);
}

// Never run the gate itself or jump over it to downstream steps.
export function experimentScope(nodes) {
  const tested = [],
    excluded = [];
  for (const node of nodes) {
    if (!text(node.name) || !text(node.role) || typeof node.approval !== 'boolean')
      throw new TypeError('Invalid experiment step name, role or approval');
    if (node.enabled === false) continue;
    const boundary =
      node.approval ||
      /\b(commit|committer|push|publish|release|deploy|deployment|merge)\b/i.test(
        node.name + ' ' + node.role,
      );
    (boundary || excluded.length ? excluded : tested).push(node.name);
  }
  return { tested, excluded };
}
