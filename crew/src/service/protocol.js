/**
 * What a request may hold (Spec §8.1): the command, its fields and every value. Unknown fields are
 * refused and all problems are reported together.
 */
import { isObject } from '../guard.js';
import { pathProblem } from '../board/paths.js';
import { NOTE_KINDS, PATTERNS } from '../board/rows.js';
import { classifications, hasAttribution, repairProblem } from '../board/accountability.js';
import { activities, issueProblem, validIssueIds } from '../board/repair-issues.js';
import { validatePremise } from '../board/repair-proof.js';
import { validateFindings } from '../repair-findings.js';
import { ProblemsError } from '../errors.js';
import { validateEstimate } from '../admission.js';
import { validateCheck } from '../check-identity.js';
import { DECISION_KINDS, isAnswer, MOST_ANSWER, OWNER_ACTIONS, validateDiagnosis, validateReconcile, validateUnable } from '../board/recovery-records.js';
import { OWNER_FLAGS } from '../board/owner-questions.js';
import { validateEvidence, validateHypothesis } from '../investigation.js';

const KEY = /^[a-z0-9-]{1,32}$/;
const DEFAULT_SIZE = 20;
const MOST_SIZE = 100;
const TOKEN = /^[0-9a-f]{64}$/;
const NAME = /^[a-z0-9-]{1,32}$/;
const MEMBER = /^m[1-9]\d*$/;

// A check returns the problems of a value: `[at, what]` pairs.
const test = (what, passes) => (value, at) => (passes(value) ? [] : [[at, what]]);
const matching = (pattern, what) => test(what, value => typeof value === 'string' && pattern.test(value));
const oneOf = values => test(`must be one of ${values.join(', ')}`, value => values.includes(value));
const textOf = (most, line = false) => test(`must be text of 1 to ${most} characters${line ? ' on one line' : ''}`,
  value => typeof value === 'string' && value.trim() !== '' && value.length <= most && !value.includes('\0') && !(line && /[\n\r]/.test(value)));
const list = (least, most, item) => (value, at) => {
  if (!Array.isArray(value) || value.length < least || value.length > most) return [[at, `must be a list of ${least} to ${most} entries`]];
  return value.flatMap((entry, index) => item(entry, `${at}[${index}]`));
};
const path = (value, at) => {
  const problem = pathProblem(value);
  return problem ? [[at, problem]] : [];
};

const structured = validate => (value, at) => {
  try {
    validate(value, at);
    return [];
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return [[at, error.message]];
  }
};

const optional = (check, fallback) => ({ check, optional: true, fallback });
const required = check => ({ check });

const unit = matching(PATTERNS.unit, 'must be a unit, such as T1 or B1');
const pieceId = matching(PATTERNS.piece, 'must be a piece, such as P1');
const noteId = matching(PATTERNS.note, 'must be a note, such as N1');
const key = matching(KEY, 'must be 1 to 32 of a-z, 0-9 and -');
const kind = oneOf(NOTE_KINDS.filter(name => name !== 'owner'));

// The pair is optional only until the authenticated board identifies the round.
const issueFields = {
  issueIds: optional(test('must be a non-empty list of distinct SHA-256 issue IDs', validIssueIds)),
  activity: optional(oneOf(activities)),
};
const pieceFields = dependency => ({
  title: required(textOf(120, true)),
  goal: required(textOf(4000)),
  covers: required(list(1, 100, unit)),
  paths: required(list(1, 40, path)),
  depends_on: optional(list(0, 40, dependency), []),
  merge_after: optional(list(0, 40, dependency), []),
});

/** The fields of an object: each checked, the unknown ones refused. Returns the object with defaults. */
function read(value, fields, prefix, problems) {
  const found = {};
  for (const name of Object.keys(value)) if (!Object.hasOwn(fields, name)) problems.push([`${prefix}${name}`, 'unknown field']);
  for (const [name, field] of Object.entries(fields)) {
    if (value[name] === undefined) {
      if (!field.optional) problems.push([`${prefix}${name}`, 'is required']);
      else if (field.fallback !== undefined) found[name] = field.fallback;
      continue;
    }
    const wrong = field.check(value[name], `${prefix}${name}`);
    problems.push(...wrong);
    if (wrong.length === 0) found[name] = value[name];
  }
  return found;
}

const pieces = (value, at) => {
  if (!Array.isArray(value)) return [[at, 'must be a list of pieces']];
  const problems = [];
  value.forEach((entry, index) => {
    if (!isObject(entry)) problems.push([`${at}[${index}]`, 'must be an object']);
    else {
      value[index] = read(entry, { key: required(key), ...pieceFields(key), ...issueFields }, `${at}[${index}].`, problems);
      const problem = issueProblem(entry);
      if (problem && !problems.length) problems.push([`${at}[${index}]`, problem]);
    }
  });
  return problems;
};

const paging = {
  page: optional(test('must be a whole number of at least 1', value => Number.isSafeInteger(value) && value >= 1), 1),
  size: optional(test(`must be a whole number from 1 to ${MOST_SIZE}`, value => Number.isInteger(value) && value >= 1 && value <= MOST_SIZE), DEFAULT_SIZE),
};
const byPiece = { id: required(pieceId) };
const byNote = { id: required(noteId) };
const uuid = matching(PATTERNS.uuid, 'must be a UUID');
// What the owner answers a blocked repair: the socket's command and `codedeck-crew recovery-answer` take the same.
const answerFields = {
  workflowRunId: required(uuid), crewRunId: required(uuid),
  questionId: required(matching(PATTERNS.question, 'must be a question, such as Q1')),
  generation: required(test('must be a whole number of at least 1', value => Number.isSafeInteger(value) && value >= 1)),
  operationId: required(uuid), answer: required(test(`must be text of 1 to ${MOST_ANSWER} characters, with no control character but a line break or tab`, isAnswer)),
  action: optional(oneOf(OWNER_ACTIONS)),
  questionSeq: optional(test('must be a positive journal sequence', value => Number.isSafeInteger(value) && value >= 1)),
};
const changes = fields => Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, optional(field.check)]));
const memberId = matching(MEMBER, 'must be a member, such as m2');
const noteFields = { kind: required(kind), body: required(textOf(2000)), paths: optional(list(0, 10, path), []) };

const estimateFields = pieceCheck => ({
  piece: required(pieceCheck),
  config: required(matching(NAME, 'must be the name of a member of the profile')),
  reason: required(textOf(500)),
  handoff: required(textOf(2000)),
  estimate: optional((value, at) => value === null ? [] : structured(validateEstimate)(value, at)),
  abstain: optional(test('must be a boolean', value => typeof value === 'boolean'), false),
});

function checkEstimateChoice({ abstain, estimate }, prefix, problems) {
  const supplied = estimate !== null && estimate !== undefined;
  if (abstain && supplied) problems.push([`${prefix}estimate`, 'must be omitted or null when abstain is true']);
  if (!abstain && !supplied) problems.push([`${prefix}estimate`, 'is required when abstain is false']);
}

// A plan refers to a piece by key. Later submissions refer to it by its assigned ID.
function estimateEntry(value, at, plan) {
  if (!isObject(value)) return [[at, 'must be an object']];
  const problems = [];
  const found = read(value, estimateFields(plan ? key : pieceId), `${at}.`, problems);
  if (!problems.length) checkEstimateChoice(found, `${at}.`, problems);
  return problems;
}

export function validateEstimateEntry(entry, at = 'estimate', plan = false) {
  const problems = estimateEntry(entry, at, plan);
  if (problems.length) throw new TypeError(problems.map(([field, what]) => `${field}: ${what}`).join('\n'));
  return entry;
}

/** Each command: the board operation, its fields, and whether one of the changeable fields is needed. */
const COMMANDS = {
  // The owner's alone: the service takes it only with the owner's token.
  board: { run: 'board', fields: {} },
  'recovery.answer': { run: 'recoveryAnswer', fields: answerFields },
  status: { run: 'status', fields: {} },
  brief: { run: 'brief', fields: {} },
  'plan.add': { run: 'planAdd', fields: {
    scope: required(oneOf(['phase', 'follow_up'])),
    reason: required(textOf(500)),
    pieces: required(pieces),
    serialReason: optional(textOf(500)),
    staffing: optional(list(0, 30, (entry, at) => estimateEntry(entry, at, true))),
  } },
  estimate: { run: 'submitEstimate', fields: estimateFields(pieceId) },
  'piece.add': { run: 'pieceAdd', fields: { ...pieceFields(pieceId), ...issueFields, repairs: optional(list(1, 30, pieceId)),
    assumes: optional(matching(/^H[1-9]\d*$/, 'must be a hypothesis, such as H1')),
    premise: optional(structured(validatePremise)), findings: optional(structured(validateFindings)), classification: optional(oneOf(classifications)), reason: optional(textOf(1000)), checkId: optional(unit) } },
  'piece.amend': { run: 'pieceAmend', fields: { ...byPiece, ...changes(pieceFields(pieceId)) }, change: true },
  'piece.drop': { run: 'pieceDrop', fields: byPiece },
  'piece.list': { run: 'pieceList', fields: paging },
  'piece.show': { run: 'pieceShow', fields: byPiece },
  premise: { run: 'premise', fields: { premise: required(structured(validatePremise)) } },
  claim: { run: 'claim', fields: byPiece },
  release: { run: 'release', fields: { reason: required(textOf(500)) } },
  'note.add': { run: 'noteAdd', fields: noteFields },
  'note.edit': { run: 'noteEdit', fields: { ...byNote, ...changes(noteFields) }, change: true },
  'note.delete': { run: 'noteDelete', fields: byNote },
  'note.confirm': { run: 'noteConfirm', fields: byNote },
  'note.search': { run: 'noteSearch', fields: { text: optional(textOf(200)), ...paging } },
  say: { run: 'say', fields: { to: required(matching(/^(all|reporter|m[1-9]\d*)$/, 'must be a member, such as m2, or all')), text: required(textOf(2000)) } },
  inbox: { run: 'inbox', fields: paging },
  wait: { run: 'wait', fields: {} },
  // `whole`: the arguments are one record, checked by the module that owns it.
  investigate: { run: 'investigate', whole: validateHypothesis },
  evidence: { run: 'evidence', whole: validateEvidence },
  conclude: { run: 'conclude', fields: { result: required(oneOf(['refuted', 'inconclusive'])), reason: required(textOf(500)) } },
  test: { run: 'test', whole: validateCheck, long: true },
  diagnose: { run: 'diagnose', whole: validateDiagnosis },
  unable: { run: 'unable', whole: validateUnable },
  reconcile: { run: 'reconcile', whole: validateReconcile },
  recruit: {
    run: 'recruit',
    fields: {
      config: required(matching(NAME, 'must be the name of a configuration of the profile')), reason: required(textOf(500)),
      piece: optional(pieceId), handoff: required(textOf(4000)), estimate: optional(structured(validateEstimate)),
    },
  },
  wake: { run: 'wake', fields: { id: required(memberId), text: required(textOf(2000)) } },
  retire: { run: 'retire', fields: { id: optional(memberId), reason: required(textOf(500)) } },
  // `long`: the reply comes when the merge queue is done, and others are served meanwhile.
  finish: { run: 'finish', fields: { summary: required(textOf(4000)), tested: optional(textOf(1000, true)) }, long: true },
  update: { run: 'update', fields: {}, long: true },
  check: { run: 'check', fields: {}, long: true },
  'ask-owner': {
    run: 'askOwner',
    fields: {
      question: required(textOf(1000)), recommended: optional(textOf(1000)), options: optional(list(0, 6, textOf(200)), []),
      kind: optional(oneOf(DECISION_KINDS)), targets: optional(list(1, 50, textOf(200, true))),
      dependants: optional(list(0, 50, textOf(200, true))), evidence: optional(list(0, 10, textOf(300, true))),
      rulePath: optional(path), ruleLine: optional(test('must be a whole number of at least 1', value => Number.isSafeInteger(value) && value >= 1)),
      ruleQuote: optional(textOf(1000)), undo: optional(textOf(1000)),
      revises: optional(matching(PATTERNS.question, 'must be a question, such as Q1')),
    },
  },
  report: { run: 'report', fields: { status: required(oneOf(['complete', 'continue', 'needs_input'])), summary: required(textOf(4000)) } },
};

const refuse = problems => {
  if (problems.length > 0) throw new ProblemsError('the request is not valid', problems.map(([at, what]) => `${at}: ${what}`));
};

/** The envelope: `{ token, command, args }`. */
export function readEnvelope(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    // The parser's message quotes the request, which holds the token.
    refuse([['request', 'is not JSON']]);
  }
  if (!isObject(value)) refuse([['request', 'must be an object']]);
  const problems = [];
  const envelope = read(value, {
    token: required(matching(TOKEN, 'must be the 64 hex digits of CREW_TOKEN')),
    command: required(oneOf(Object.keys(COMMANDS))),
    args: required(test('must be an object', isObject)),
  }, '', problems);
  refuse(problems);
  return envelope;
}

/** The board operation of a command and its checked arguments. */
export function readCommand(command, args) {
  if (typeof command !== 'string' || !Object.hasOwn(COMMANDS, command)) refuse([['command', 'must name a supported command']]);
  if (!isObject(args)) refuse([['args', 'must be an object']]);
  const { run, fields, whole, change, long = false } = COMMANDS[command];
  if (whole) {
    refuse(structured(whole)(args, command));
    return { run, args, long };
  }
  const problems = [];
  // The pieces validator fills in defaults. Never replace the caller's entries,
  // even on failure, or a retry could silently shed the rejected fields.
  const input = command === 'plan.add' && Array.isArray(args.pieces) ? { ...args, pieces: [...args.pieces] } : args;
  const found = read(input, fields, '', problems);
  if (!problems.length && command === 'estimate') checkEstimateChoice(found, '', problems);
  if (command === 'ask-owner' && args.recommended === undefined && !OWNER_FLAGS.some(name => Object.hasOwn(args, name))) {
    problems.push(['recommended', 'is required']);
  }
  if (command === 'piece.add') {
    const issue = issueProblem(input);
    if (issue && !problems.length) problems.push(['piece.add', issue]);
  }
  if (!problems.length && command === 'piece.add' && hasAttribution(found)) {
    const problem = repairProblem(found);
    if (problem) problems.push(['piece.add', problem]);
  }
  const changeable = Object.keys(fields).filter(name => name !== 'id');
  if (change && changeable.every(name => args[name] === undefined)) problems.push(['request', `changes nothing: give one of ${changeable.join(', ')}`]);
  refuse(problems);
  return { run, args: found, long };
}
