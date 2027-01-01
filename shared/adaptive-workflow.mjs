import { isSafeAttachmentName } from './workflow-attachments.mjs';

/** New runs pin v2. A saved run keeps its original staffing policy on Resume. */
export const ADAPTIVE_POLICY = 'adaptive-v2';
export const isAdaptivePolicy = value => value === 'adaptive-v1' || value === ADAPTIVE_POLICY;
/** Pinned on a run whose owner decisions are protected (owner-questions.mjs). A run from before has none. */
export const DECISIONS_POLICY = 'owner-v1';

const guidance = 'Read {input} and the pinned obligations.json file. Apply the request to its original scope: a small edit, diagnosis, defect list or phased feature. For diagnosis, forbid product changes and report evidence. Preserve each original obligation and its order, and do not commit.';
const node = (name, role, prompt, repeat, readOnly = false) =>
  Object.freeze({ name, role, prompt, repeat: Object.freeze(repeat), readOnly, approval: false, askOwner: false });

export const ADAPTIVE_TEMPLATE = Object.freeze({
  version: 1,
  id: 'adaptive-workflow',
  name: 'Adaptive Workflow',
  kind: 'other',
  description: 'Work through the original request with independent verification.',
  agentsDecide: true,
  progressFile: null,
  nodes: Object.freeze([
    node('Develop', 'Developer', guidance + ' Start with the first open phase, if any. Test the relevant behavior before editing and report the evidence for each obligation.', { mode: 'once' }),
    node('Verify', 'Tester', guidance + ' Independently check the integrated result against the original obligations. Report gaps and keep later phases open until their predecessors are verified.', { mode: 'loop_back', to: 'Develop', max: 40 }),
  ]),
});

export const isAdaptiveWorkflow = (record) =>
  record?.source?.kind === 'builtin' && record.source.id === ADAPTIVE_TEMPLATE.id;

const plain = (value) => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const printable = (value) => typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f\x7f]/.test(value);
export const isAdaptiveDigest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function isAdaptiveProgressPath(value) {
  return printable(value) && /\.md$/i.test(value) && !/[\\:]/.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
    && value.split('/')[0] !== '.codedeck';
}

const sourcePath = (value) => value === 'request' || isAdaptiveProgressPath(value)
  || (typeof value === 'string' && value.startsWith('attachment:') && isSafeAttachmentName(value.slice(11)));
const bounded = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const intentOf = (value) => value === 'deliver' || value === 'diagnose';

/** `phases` is there only when the request named the phases of the todo it is limited to, `decisions` only when the owner's are protected. */
export function obligationsFile({ intent, progressFile, phases, obligations, decisions }) {
  return JSON.stringify({ version: 1, intent, progressFile, ...(phases !== undefined && { phases }), obligations, ...(decisions !== undefined && { decisions }) }) + '\n';
}

const phaseNumbers = value => Array.isArray(value) && value.length > 0
  && value.every((number, index) => bounded(number, 0) && (index === 0 || number > value[index - 1]));

export function validateAdaptiveBlock(value) {
  const errors = [];
  const check = (valid, field, message) => { if (!valid) errors.push({ field, message }); };
  function object(value, field, keys) {
    check(plain(value), field || 'adaptive', 'Expected an object');
    if (!plain(value)) return false;
    for (const key of Object.keys(value)) {
      check(keys.includes(key), field ? `${field}.${key}` : key, 'Unexpected field');
    }
    return true;
  }

  if (!object(value, '', ['policy', 'intent', 'phases', 'obligations', 'obligationsDigest', 'profile', 'decisions'])) return errors;
  check(isAdaptivePolicy(value.policy), 'policy', 'Expected adaptive-v1 or adaptive-v2');
  check(!Object.hasOwn(value, 'decisions') || value.decisions === DECISIONS_POLICY, 'decisions', 'Expected owner-v1');
  check(intentOf(value.intent), 'intent', 'Expected deliver or diagnose');
  check(value.phases === undefined || phaseNumbers(value.phases), 'phases', 'Expected rising phase numbers');
  check(isAdaptiveDigest(value.obligationsDigest), 'obligationsDigest', 'Expected a SHA-256 digest');
  check(Array.isArray(value.obligations) && value.obligations.length > 0, 'obligations', 'Expected at least one obligation');
  const ids = new Set();
  if (Array.isArray(value.obligations)) {
    for (const [index, entry] of value.obligations.entries()) {
      const field = `obligations[${index}]`;
      if (!object(entry, field, ['id', 'source', 'occurrence', 'text', 'phase'])) continue;
      const { id, source, occurrence, text, phase } = entry;
      check(typeof id === 'string' && /^[a-zA-Z0-9_.:#-]{1,256}$/.test(id) && !ids.has(id), `${field}.id`, 'Expected a unique check ID');
      ids.add(id);
      check(bounded(occurrence, 1), `${field}.occurrence`, 'Expected a positive integer');
      check(printable(text) && text.length <= 1000, `${field}.text`, 'Expected 1 to 1000 printable characters');
      check(phase === null || bounded(phase, 0), `${field}.phase`, 'Expected a nonnegative integer or null');
      if (!object(source, `${field}.source`, ['path', 'digest', 'line', 'section'])) continue;
      check(sourcePath(source.path), `${field}.source.path`, 'Expected request, an attachment name or a repository-relative Markdown path');
      check(isAdaptiveDigest(source.digest), `${field}.source.digest`, 'Expected a SHA-256 digest');
      check(bounded(source.line, 1), `${field}.source.line`, 'Expected a positive integer');
      check(source.section === null || printable(source.section), `${field}.source.section`, 'Expected a heading or null');
    }
  }

  const { profile } = value;
  if (!object(profile, 'profile', ['name', 'revision', 'limits'])) return errors;
  check(typeof profile.name === 'string' && /^[a-z0-9-]{1,32}$/.test(profile.name), 'profile.name', 'Expected a profile name');
  check(isAdaptiveDigest(profile.revision), 'profile.revision', 'Expected a SHA-256 digest');
  const { limits } = profile;
  if (!object(limits, 'profile.limits', ['active', 'total', 'minutes', 'turnMinutes', 'turnsPerPiece', 'tokens'])) return errors;
  check(bounded(limits.active, 1, 8), 'profile.limits.active', 'Expected 1 to 8 active members');
  check(bounded(limits.total, 1, 32) && !(limits.total < limits.active), 'profile.limits.total', 'Expected up to 32 members and at least the active limit');
  check(bounded(limits.minutes, 10, 1440), 'profile.limits.minutes', 'Expected 10 to 1440 minutes');
  check(bounded(limits.turnMinutes, 5, 180), 'profile.limits.turnMinutes', 'Expected 5 to 180 turn minutes');
  check(bounded(limits.turnsPerPiece, 1, 30), 'profile.limits.turnsPerPiece', 'Expected 1 to 30 turns per piece');
  check(limits.tokens === null || bounded(limits.tokens, 100_000), 'profile.limits.tokens', 'Expected at least 100000 tokens or null');
  return errors;
}
