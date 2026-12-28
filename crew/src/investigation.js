/** Pure policy for recording and settling focused investigations. */
import { changedFile, pathProblem } from './board/paths.js';
import { demand, integer, isObject } from './guard.js';

const CAUSE_KEY = /^[a-z][a-z0-9-]{0,63}$/;
const SYMPTOM = /^T[1-9]\d*(?:\.[a-z][a-z0-9-]{0,63})?$/;
const HYPOTHESIS_ID = /^H[1-9]\d*$/;
const CHECK_ID = /^C[1-9]\d*$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

function fields(value, keys, at) {
  demand(isObject(value), `${at} must be an object`);
  for (const key of keys) demand(Object.hasOwn(value, key), `${at}.${key} is required`);
  for (const key of Object.keys(value)) demand(keys.includes(key), `${at}.${key} is not allowed`);
}

function isLine(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit
    && value.isWellFormed() && !CONTROL_CHARACTERS.test(value);
}

function line(value, limit, at) {
  demand(isLine(value, limit), `${at} must be one well-formed line of 1 to ${limit} characters`);
}

function matches(value, pattern, at) {
  demand(typeof value === 'string' && pattern.test(value), `${at} has an invalid format`);
}

function list(value, least, most, at, checkEntry) {
  demand(Array.isArray(value), `${at} must be a list`);
  integer(value.length, `${at}.length`, least, most);
  for (const [index, entry] of value.entries()) checkEntry(entry, `${at}[${index}]`);
}

function distinct(value, at) {
  demand(new Set(value).size === value.length, `${at} entries must be distinct`);
}

function symptoms(value, least, at) {
  list(value, least, 10, at, (entry, here) => matches(entry, SYMPTOM, here));
  distinct(value, at);
}

function paths(value, least, most, at) {
  list(value, least, most, at, (entry, here) => {
    demand(isLine(entry, 512) && pathProblem(entry) === null, `${here} must be a repository path`);
  });
}

function testCase(value, at) {
  fields(value, ['file', 'name'], at);
  demand(isLine(value.file, 512) && changedFile(value.file) && pathProblem(value.file) === null,
    `${at}.file must be a repository file`);
  line(value.name, 300, `${at}.name`);
}

const sameCase = (left, right) => left.file === right.file && left.name === right.name;

export function validateHypothesis(value, at = 'hypothesis') {
  fields(value, ['cause', 'symptoms', 'prediction', 'probe', 'control', 'falsifier', 'stop', 'purpose', 'paths', 'separate'], at);
  const { cause, probe, control, separate } = value;
  fields(cause, ['key', 'claim'], `${at}.cause`);
  matches(cause.key, CAUSE_KEY, `${at}.cause.key`);
  line(cause.claim, 300, `${at}.cause.claim`);
  symptoms(value.symptoms, 1, `${at}.symptoms`);
  line(value.prediction, 300, `${at}.prediction`);
  testCase(probe, `${at}.probe`);
  testCase(control, `${at}.control`);
  demand(!sameCase(probe, control), `${at}.control must differ from the probe`);
  line(value.falsifier, 300, `${at}.falsifier`);
  line(value.stop, 300, `${at}.stop`);
  demand(['cause', 'control'].includes(value.purpose), `${at}.purpose is invalid`);
  paths(value.paths, 1, 40, `${at}.paths`);
  if (separate !== null) {
    fields(separate, ['from', 'prerequisite'], `${at}.separate`);
    matches(separate.from, HYPOTHESIS_ID, `${at}.separate.from`);
    line(separate.prerequisite, 300, `${at}.separate.prerequisite`);
  }
  return value;
}

export function unitsOf(symptoms) {
  return [...new Set(symptoms.map(symptom => symptom.split('.')[0]))];
}

const normalise = value => value.toLowerCase().replace(/[\p{P}\s]+/gu, ' ').trim();
const intersects = (left, right) => left.some(entry => right.includes(entry));

export function duplicateOf({ given, live }) {
  const claim = normalise(given.cause.claim);
  const matching = live.filter(other => intersects(given.symptoms, other.symptoms)
    && (given.cause.key === other.cause.key || sameCase(given.probe, other.probe)
      || (claim !== '' && claim === normalise(other.cause.claim))));
  if (!given.separate) return matching[0]?.id ?? null;
  const { from, prerequisite } = given.separate;
  const existing = matching.find(other => other.separate
    && normalise(other.separate.prerequisite) === normalise(prerequisite));
  return existing?.id ?? matching.find(other => other.id !== from)?.id ?? null;
}

export function forScheduling(pieces) {
  return pieces.map(piece => piece.investigation ? { ...piece, paths: [], covers: [] } : piece);
}

function validateBasis(basis, at) {
  demand(isObject(basis), `${at} must be an object`);
  switch (basis.kind) {
    case 'contrast':
      fields(basis, ['kind', 'failing', 'control'], at);
      matches(basis.failing, CHECK_ID, `${at}.failing`);
      matches(basis.control, CHECK_ID, `${at}.control`);
      demand(basis.failing !== basis.control, `${at}.control must differ from the probe receipt`);
      break;
    case 'trace':
      fields(basis, ['kind', 'receipt', 'rulesOut'], at);
      matches(basis.receipt, CHECK_ID, `${at}.receipt`);
      list(basis.rulesOut, 0, 10, `${at}.rulesOut`, (entry, here) => matches(entry, HYPOTHESIS_ID, here));
      distinct(basis.rulesOut, `${at}.rulesOut`);
      break;
    case 'correlation':
    case 'assertion':
      fields(basis, ['kind'], at);
      break;
    default:
      throw new TypeError(`${at}.kind is invalid`);
  }
}

export function validateEvidence(value, at = 'evidence') {
  fields(value, ['hypothesis', 'relation', 'explains', 'basis', 'observation', 'paths'], at);
  matches(value.hypothesis, HYPOTHESIS_ID, `${at}.hypothesis`);
  demand(['supports', 'contradicts', 'inconclusive'].includes(value.relation), `${at}.relation is invalid`);
  symptoms(value.explains, value.relation === 'supports' ? 1 : 0, `${at}.explains`);
  validateBasis(value.basis, `${at}.basis`);
  line(value.observation, 500, `${at}.observation`);
  paths(value.paths, 0, 10, `${at}.paths`);
  return value;
}

const refused = reason => ({ ok: false, reason });
const accepted = reason => ({ ok: true, reason });
const binaryResult = receipt => ['pass', 'fail'].includes(receipt.result);

function contrast({ basis, relation }, hypothesis, receipts) {
  const probe = receipts.get(basis.failing);
  const control = receipts.get(basis.control);
  if (!probe || !control) return refused('missing_receipt');
  if (!probe.stable || !control.stable) return refused('unstable');
  if (!sameCase(probe, hypothesis.probe) || !sameCase(control, hypothesis.control)) return refused('wrong_case');
  if (!binaryResult(probe) || !binaryResult(control)) return refused('wrong_result');
  const supports = probe.result === 'fail' && control.result === 'pass';
  if (supports !== (relation === 'supports')) return refused('wrong_result');
  if (probe.material !== control.material) return refused('different_inputs');
  return accepted('contrast');
}

function trace({ basis, relation, explains }, hypothesis, live, receipts) {
  const receipt = receipts.get(basis.receipt);
  if (!receipt) return refused('missing_receipt');
  if (!receipt.stable) return refused('unstable');
  if (receipt.result !== 'pass') return refused('wrong_result');
  if (!sameCase(receipt, hypothesis.probe) && !sameCase(receipt, hypothesis.control)) return refused('wrong_case');
  if (relation === 'supports' && live.some(other => other.id !== hypothesis.id && other.purpose === 'cause'
    && intersects(explains, other.symptoms) && !basis.rulesOut.includes(other.id))) return refused('competing');
  return accepted('trace');
}

export function qualifies({ evidence, hypothesis, live, receipts }) {
  demand(evidence.hypothesis === hypothesis.id, 'evidence.hypothesis must name the given hypothesis');
  demand(evidence.explains.every(symptom => hypothesis.symptoms.includes(symptom)),
    'evidence.explains must name only symptoms of the hypothesis');
  if (evidence.relation === 'inconclusive') return refused('unproven');
  if (evidence.basis.kind === 'contrast') return contrast(evidence, hypothesis, receipts);
  if (evidence.basis.kind === 'trace') return trace(evidence, hypothesis, live, receipts);
  return refused('unproven');
}

export function settle({ hypotheses, contradicted }) {
  const resolved = new Set(hypotheses
    .filter(item => item.state === 'confirmed' && !contradicted.includes(item.id))
    .flatMap(item => item.explains));
  const open = hypotheses.filter(item => item.state === 'open');
  const redundant = open.filter(item => item.purpose === 'cause' && item.symptoms.every(symptom => resolved.has(symptom)));
  const unexplained = hypotheses.filter(item => item.state === 'open' || item.state === 'confirmed')
    .flatMap(item => item.symptoms)
    .filter(symptom => !resolved.has(symptom));
  return { resolved: [...resolved], redundant: redundant.map(item => item.id), unexplained: [...new Set(unexplained)] };
}
