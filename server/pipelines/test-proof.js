import { redactReviewText } from '../cli-naming-client.js';

const RISKS = [
  'contract', 'current-support', 'retry-before', 'retry-after', 'disabled', 'boundary',
  'recovery', 'cancellation', 'permissions', 'concurrency', 'duplicates', 'stale', 'combination', 'suite',
];
const OUTCOMES = ['pass', 'fail', 'skip', 'flaky', 'baseline', 'excluded'];
const FIELDS = [
  'checkId', 'risk', 'scenario', 'assertion', 'expectedFailure', 'observed', 'outcome',
  'procedure', 'evidence', 'disposition', 'contract', 'baseline', 'repair',
];

class ProofError extends TypeError {}

function requireField(valid, field, rule) {
  if (!valid) throw new ProofError(`PROOF ${field} must ${rule}`);
}

function record(value, field, keys) {
  requireField(value && typeof value === 'object' && !Array.isArray(value), field, 'be an object');
  for (const key of keys) requireField(Object.hasOwn(value, key), field + '.' + key, 'be present');
  requireField(Object.keys(value).length === keys.length, field, 'contain only the documented fields');
}

function text(value, field) {
  requireField(typeof value === 'string' && value.trim() && value.length <= 4096 &&
    !/[\x00-\x1f\x7f\u2028\u2029]/.test(value) && redactReviewText(value) === value,
  field, 'be nonempty, single-line, redacted text up to 4096 characters');
}

function reference(value, field, checkId) {
  const identity = checkId + ' ' + field;
  text(value, identity);
  // The evidence reader binds a run-relative reference to the current run and worktree.
  const relative = field === 'evidence' ? value.replace(/^\.codedeck\/runs\/[a-f0-9]{8}\//, '') : value;
  requireField(relative === value || !/^(?:validate-handoff\.mjs|handoff-(?:request|response|(?:(?:brief|deliveries)-)?[0-9]+-[0-9]+)\.txt)$/i.test(relative),
    identity, 'cite independent evidence outside the handoff control files');
  const parts = relative.split('/');
  requireField(parts.every(part => !/(?:credential|private[-_ ]?key|secret|service[-_ ]?account|password|token|\.env\b|\bkeys?\.|\.(?:pem|p12|pfx|key)$)/i.test(part)),
    identity, 'not reference a sensitive file');
  requireField(value.length <= 512, identity, 'be at most 512 characters');
  requireField(parts.every(part =>
    /^[A-Za-z0-9_@-][A-Za-z0-9_@. -]*$/.test(part) && part === part.trim()),
    identity, 'be a project-relative file path without dot-prefixed, empty or traversal segments');
}

function validateContract(item, checkId) {
  record(item, 'contract', ['version', 'source', 'level', 'validAccepted', 'invalidRefused', 'mockDifference']);
  text(item.version, 'contract.version');
  reference(item.source, 'contract.source', checkId);
  requireField(!/(?:^|[^a-z])(?:mocks?|fakes?|stubs?|test[-_ ]?doubles?)(?:[^a-z]|$)/i.test(item.source),
    checkId + ' contract.source (' + item.source + ')', 'identify an independent contract outside mocks, fakes and stubs');
  requireField(['local', 'round-trip'].includes(item.level), 'contract.level', 'be local or round-trip');
  for (const key of ['validAccepted', 'invalidRefused']) {
    requireField(typeof item[key] === 'boolean', 'contract.' + key, 'be boolean');
  }
  text(item.mockDifference, 'contract.mockDifference');
}

// A note states an agent's claim. Matching it to the recorded base and environment, and
// checking the actual changed paths, require the candidate manifest at the engine boundary.
export function validateTestProof(proof) {
  record(proof, 'record', FIELDS);
  const { checkId, risk, outcome, contract, baseline, repair, disposition } = proof;
  requireField(typeof checkId === 'string' && /^(?=.{1,64}$)[\w.-]+(?:#[1-9]\d*)?$/.test(checkId), 'checkId', 'be a stable check identifier');
  requireField(RISKS.includes(risk), 'risk', 'be one of ' + RISKS.join(', '));
  requireField(OUTCOMES.includes(outcome), 'outcome', 'be one of ' + OUTCOMES.join(', '));
  for (const key of ['scenario', 'assertion', 'expectedFailure', 'observed', 'procedure']) text(proof[key], key);
  reference(proof.evidence, 'evidence', checkId);
  if (disposition !== null || outcome !== 'pass') text(disposition, 'disposition');

  if (risk !== 'contract') requireField(contract === null, 'contract', 'be null for other risks');
  else if (contract !== null || !['skip', 'excluded'].includes(outcome)) {
    validateContract(contract, checkId);
    if (outcome === 'pass') {
      requireField(contract.validAccepted && contract.invalidRefused, 'contract', 'accept valid and refuse invalid payloads to pass');
    }
  }
  if (outcome === 'baseline') {
    record(baseline, 'baseline', ['base', 'checkId', 'environment', 'failure']);
    requireField(typeof baseline.base === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseline.base),
      'baseline.base', 'be the full base commit');
    requireField(baseline.checkId === checkId, 'baseline.checkId', 'match checkId');
    text(baseline.environment, 'baseline.environment');
    requireField(baseline.failure === proof.observed, 'baseline.failure', 'match observed');
  } else requireField(baseline === null, 'baseline', 'be null unless claiming a baseline failure');

  if (repair !== null) {
    record(repair, 'repair', ['path', 'before', 'after']);
    reference(repair.path, 'repair.path', checkId);
    requireField(/(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.(?:go|py)|Test\.(?:java|kt))$/.test(repair.path),
      'repair.path', 'identify a test file');
    text(repair.before, 'repair.before');
    text(repair.after, 'repair.after');
    requireField(repair.before !== repair.after, 'repair.after', 'describe the changed result');
  }
  return proof;
}

// JSON.parse silently keeps the last repeated key. Inspect the already valid JSON tokens
// so even escaped duplicate names cannot replace a negative result in the same record.
function parseLine(json) {
  let value;
  try { value = JSON.parse(json); }
  catch { throw new ProofError('PROOF must have one JSON object on the same line'); }
  const objects = [];
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = objects.at(-1);
      requireField(!keys.has(key), 'record', 'use each field once');
      keys.add(key);
    }
  }
  return validateTestProof(value);
}

// Invalid lines never enter the set used for further diagnostic checks. A
// nonempty problems list invalidates the entire note, including valid lines.
export function inspectTestProofs(note) {
  requireField(typeof note === 'string', 'note', 'be text');
  const proofs = [];
  const problems = [];
  const ids = new Set();
  for (const [index, line] of note.split(/\r?\n/).entries()) {
    if (!/^\s*PROOF\b/.test(line)) continue;
    try {
      const proof = parseLine(line.trimStart().slice('PROOF'.length));
      requireField(!ids.has(proof.checkId), 'checkId', 'be unique within the note');
      ids.add(proof.checkId);
      proofs.push(proof);
    } catch (error) {
      if (!(error instanceof ProofError)) throw error;
      problems.push('line ' + (index + 1) + ': ' + error.message);
    }
  }
  if (!proofs.length && !problems.length) problems.push('PROOF note must include at least one PROOF line');
  return { proofs, problems };
}

export function parseTestProofs(note) {
  const { proofs, problems } = inspectTestProofs(note);
  if (problems.length) throw new ProofError(problems[0]);
  return proofs;
}

export const PROOF_GUIDANCE = [
  'Write one PROOF line per case. Use a unique checkId of 1–64 letters, digits, dots, underscores or hyphens for each scenario. Replace every example value with actual evidence.',
  'Choose risk from ' + RISKS.join(', ') + '. Choose outcome from ' + OUTCOMES.join(', ') + '.',
  'Use safe repository-relative paths. Only evidence may point into the current run folder. contract.source must be an independent repository file outside run notes. Never include secrets. Give every non-pass a disposition.',
  'Use contract only for contract cases. Compare both controls with the pinned consumer. Use local or round-trip for level.',
  'Use null for inapplicable contract, baseline and repair fields. For baseline include {base,checkId,environment,failure} with the full base commit and identical observed failure.',
  'For changes to unlocked tests include repair {path,before,after}. Route behaviour defects back for repair.',
  'PROOF {"checkId":"sample.units","risk":"contract","scenario":"Submit a measurement with units","assertion":"Consumer accepts supported units","expectedFailure":"Invalid unit refused","observed":"Valid accepted, unexpected field refused","outcome":"pass","procedure":"Run consumer validation with both payloads","evidence":"results/consumer.json","disposition":null,"contract":{"version":"2","source":"spec/schema.json","level":"local","validAccepted":true,"invalidRefused":true,"mockDifference":"Fake allows unknown keys"},"baseline":null,"repair":null}',
].join('\n');
