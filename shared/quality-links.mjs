import { isUuid } from './pipeline-definitions.mjs';

const text = (v, limit = 1500) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= limit &&
  v.trim() === v &&
  !/[\x00-\x08\x0b-\x1f\x7f]/.test(v);
const dispositions = new Map([
  ['propose', 'proposed'],
  ['confirm', 'confirmed'],
  ['reject', 'rejected'],
  ['retract', 'retracted'],
]);
const optional = (v) => v === null || text(v);
const checks = {
  operationId: isUuid,
  originRun: isUuid,
  sourceRun: isUuid,
  findingKey: (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(v),
  candidateDigest: (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
  checkId: (v) => text(v, 128) && !/[\t\n]/.test(v),
  action: (v) => dispositions.has(v),
  expectedRevision: (v) => Number.isSafeInteger(v) && v >= 0 && v < Number.MAX_SAFE_INTEGER,
  reason: text,
  proof: text,
  failure: text,
  severity: (v) => ['critical', 'high', 'medium', 'low'].includes(v),
  phase: optional,
  risk: optional,
  cause: optional,
  prevention: optional,
};
export function linkErrors(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return [{ field: 'body', message: 'Send a finding link object' }];
  const errors = [];
  for (const [field, valid] of Object.entries(checks))
    if (!Object.hasOwn(body, field) || !valid(body[field]))
      errors.push({ field, message: 'Invalid link field ' + field });
  for (const key of Object.keys(body))
    if (!Object.hasOwn(checks, key)) errors.push({ field: 'body', message: 'Unexpected link field' });
  if (isUuid(body.originRun) && body.sourceRun === body.originRun)
    errors.push({ field: 'sourceRun', message: 'Choose a distinct later run' });
  return errors;
}
export function validateLink(record) {
  const invalid = (field) => {
    throw new TypeError('Invalid quality link ' + field);
  };
  if (!record || typeof record !== 'object' || Array.isArray(record)) invalid('record');
  const { id, revision, status, createdAt, ...body } = record;
  const errors = linkErrors(body);
  if (errors.length) invalid(errors[0].field);
  if (id !== body.operationId) invalid('id');
  if (revision !== body.expectedRevision + 1) invalid('revision');
  if (status !== dispositions.get(body.action)) invalid('status');
  if (
    typeof createdAt !== 'string' ||
    !Number.isFinite(Date.parse(createdAt)) ||
    new Date(createdAt).toISOString() !== createdAt
  )
    invalid('createdAt');
  return record;
}
