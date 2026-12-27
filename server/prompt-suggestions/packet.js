import path from 'node:path';
import { CONTEXT_LIMITS, requireContextPacket } from '../../shared/prompt-suggestions.mjs';
import { secretError } from '../terminal-driver/redaction.js';

const TURN_STATUSES = new Set(['completed', 'running', 'aborted']);
// Wordings that state a limit or take something back. Wide on purpose: a plain request taken for a limit
// costs room, or a withheld suggestion when there are too many; a limit that is dropped is advice against
// what the user said. English only: a limit in another language is kept no longer than any other request.
const LIMIT_WORDS = [
  // Negation. Every contraction ends in n't; the listed ones are also typed without the apostrophe.
  'no', 'nope', 'not', 'never', 'none', 'nothing', 'nobody', 'nowhere', 'neither', 'nor', 'cannot', 'without', "[a-z]+n't",
  '(?:do|does|did|ca|wo|would|should|could|must|is|are|was|were|has|have|had|need|ai)nt',
  // How far to go.
  'only', 'just', 'solely', 'except', 'unless', 'until', 'till', 'before', 'within', 'but', 'however', 'at (?:most|least)', 'up to', 'max', 'maximum', 'minimum',
  'must', 'should', 'shall', 'have to', 'has to', 'always', 'limit[a-z]*', 'restrict[a-z]*', 'exclud[a-z]*', 'read[ -]only', 'local(?:ly)?', 'off[ -]limits', 'out of scope',
  // Leave it as it is, or wait.
  'avoid[a-z]*', 'refrain[a-z]*', 'stop[a-z]*', 'skip[a-z]*', 'omit[a-z]*', 'ignor[a-z]*', 'disregard[a-z]*', 'leav(?:e|ing)', 'stay[a-z]*', 'remain[a-z]*',
  'keep(?! (?:going|it up)(?![a-z]))', 'preserv[a-z]*', 'hands off', 'hold', 'wait', 'pause', 'ask', 'confirm', 'approv[a-z]*', 'permission', 'forbid[a-z]*', 'forbidden', 'prohibit[a-z]*',
  // Something said or done before no longer stands.
  'replac(?:e|es|ed|ing)', 'in place of', 'in favou?r of',
  'instead', 'rather', 'actually', 'prefer[a-z]*', 'meant', 'mean', 'wrong', 'incorrect', 'mistake[a-z]*', 'correction', 'sorry', 'revert[a-z]*', 'undo[a-z]*', 'cancel[a-z]*', 'abort[a-z]*',
  'forget', 'roll(?:ed|ing)? (?:[a-z]+ )?back', 'rollback', '(?:go|change|put|back) (?:[a-z]+ )?(?:back|out)',
];
// Not \b: `_not_` is Markdown for a stressed "not".
const LIMIT = new RegExp(`(?<![\\p{L}\\p{N}])(?:${LIMIT_WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
// Replacements told by two or three words together, because each alone is in plain requests ("Drop the file here").
// Sentence punctuation separates clauses. A dot inside a version or filename stays in the clause.
// Markdown emphasis may start or end at a cue: "**Swap** X for Y", "Switch **to SQLite**", "**_Swap_** X for Y".
// Match whole marker runs. The space before "to" anchors the scan so long runs stay linear.
const EMPHASIS = '[*_]*';
const REPLACEMENT_CUE = new RegExp([
  String.raw`(?<![\p{L}\p{N}])(?:(?<change>chang(?:e|es|ed|ing)|switch(?:es|ed|ing)?)|(?<swap>swap(?:s|ped|ping)?)`
    + String.raw`|(?<move>(?:mov|migrat)(?:e|es|ed|ing)|(?:transition|convert|port)(?:s|ed|ing)?)`
    + String.raw`|(?<drop>(?:drop|scrap)(?:s|ped|ping)?|ditch(?:es|ed|ing)?|discard(?:s|ed|ing)?)`
    + String.raw`|(?<use>use|using)|(?<from>from)|(?<for>for|with))(?=${EMPHASIS} )`,
  String.raw` ${EMPHASIS}(?<to>to)(?![\p{L}\p{N}])`,
  String.raw`(?<end>[.!?])(?= |$)`,
].join('|'), 'giu');
const APOSTROPHES = /[\u2018\u2019\u02bc\u00b4\u0060\uff07]/g;
// Cover standalone credential formats and URL userinfo that have no labeled value to redact.
const UNLABELED_CREDENTIAL = /\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]+|github_pat_[\w]+|xox[baprs]-[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|glpat-[\w-]{16,}|(?:sk|rk)_live_\w{16,}|npm_[a-z0-9]{36}|AIza[\w-]{35})\b|:\/\/[^/\s]+:[^/\s]+@/i;
// Names redaction.js does not know. The value has a digit, so that code which only handles a token stays usable.
const CREDENTIAL_VALUE = String.raw`["']?\s*[=:]\s*["']?(?=[\w+/=.-]*\d)[\w+/=.-]{12,}`;
const NAMED_CREDENTIAL = new RegExp(String.raw`(?:secret_access_key|secret_key|private_key)${CREDENTIAL_VALUE}`, 'i');
// As redaction.js does for `password`: any value, however short. Not the file /etc/passwd.
const PASSWD_VALUE = /(?<!\/etc\/)passwd(?:\\?["'])?\s*[=:]\s*\S/i;
const TOKEN_VARIABLE = new RegExp(String.raw`\b[A-Z][A-Z0-9_]*_TOKEN${CREDENTIAL_VALUE}`);

const validText = value => typeof value === 'string' && value.isWellFormed();
const nonblank = value => validText(value) && value.trim() !== '';
const nullableText = value => value === null || nonblank(value);
const withheld = reason => ({ state: 'withheld', reason });

function requireField(field, valid, expectation) {
  if (!valid) throw new TypeError(`${field}: ${expectation}`);
}

function requireRecord(field, value, keys) {
  requireField(field, value !== null && typeof value === 'object' && !Array.isArray(value), 'expected an object');
  requireField(field, Reflect.ownKeys(value).every(key => keys.includes(key)), 'unexpected field');
  for (const key of keys) requireField(`${field}.${key}`, Object.hasOwn(value, key), 'required field');
}

function requireConversation(conversation) {
  const field = 'conversation';
  requireRecord(field, conversation, ['conversationId', 'cwd', 'fromStart', 'continuous', 'turns']);
  const { conversationId, cwd, fromStart, continuous, turns } = conversation;
  requireField('conversation.conversationId', nonblank(conversationId), 'expected nonblank Unicode text');
  requireField('conversation.cwd', validText(cwd) && path.isAbsolute(cwd) && !cwd.includes('\0'), 'expected an absolute path');
  requireField('conversation.fromStart', typeof fromStart === 'boolean', 'expected a boolean');
  requireField('conversation.continuous', typeof continuous === 'boolean', 'expected a boolean');
  requireField('conversation.turns', Array.isArray(turns), 'expected an array');
  for (const [index, turn] of turns.entries()) {
    const field = `conversation.turns.${index}`;
    requireRecord(field, turn, ['turnId', 'ordinal', 'user', 'assistant', 'status']);
    requireField(`${field}.turnId`, nonblank(turn.turnId), 'expected nonblank Unicode text');
    requireField(`${field}.ordinal`, Number.isSafeInteger(turn.ordinal) && turn.ordinal >= 0, 'expected a nonnegative safe integer');
    requireField(`${field}.user`, nullableText(turn.user), 'expected nonblank Unicode text or null');
    requireField(`${field}.assistant`, nullableText(turn.assistant), 'expected nonblank Unicode text or null');
    requireField(`${field}.status`, TURN_STATUSES.has(turn.status), 'expected a known turn status');
  }
}

function requireInstructions(instructions) {
  requireField('instructions', Array.isArray(instructions), 'expected an array');
  for (const [index, instruction] of instructions.entries()) {
    const field = `instructions.${index}`;
    requireRecord(field, instruction, ['path', 'text']);
    const relative = instruction.path;
    requireField(`${field}.path`, nonblank(relative) && !/^(?:\/|\\|[a-z]:)|\0/i.test(relative)
      && !relative.split(/[/\\]/).includes('..'), 'expected a relative path within the worktree');
    requireField(`${field}.text`, validText(instruction.text), 'expected Unicode text');
  }
}

function containsSensitiveText(text) {
  return [UNLABELED_CREDENTIAL, NAMED_CREDENTIAL, PASSWD_VALUE, TOKEN_VARIABLE].some(pattern => pattern.test(text)) || secretError(text) !== null;
}

function pairContainsSensitiveText({ user, assistant }) {
  return containsSensitiveText(user) || containsSensitiveText(assistant);
}

/** Text that could not be read may state a limit too. */
function mayStateLimit(user) {
  if (user === null) return true;
  const text = user.replace(APOSTROPHES, "'").replace(/\s+/g, ' ');
  if (LIMIT.test(text)) return true;

  return statesReplacement(text);
}

/**
 * Match change or swap with a destination, move verbs with both ends, and drop verbs with use.
 * The last two patterns allow the existing alternate cue orders.
 * One pass over the text: it only remembers in which sentence each cue was last seen, so repeated cues rescan nothing.
 */
function statesReplacement(text) {
  let sentence = 0;
  const lastSeen = {};
  const seen = (cue, sentencesBack = 0) => sentence - lastSeen[cue] <= sentencesBack;
  for (const { groups } of text.matchAll(REPLACEMENT_CUE)) {
    const cue = Object.keys(groups).find(name => groups[name] !== undefined);
    if (cue === 'end') {
      sentence += 1;
      continue;
    }
    if (cue === 'to' && (seen('change') || seen('swap'))) return true;
    if (cue === 'for' && seen('swap')) return true;
    // "Drop PostgreSQL. Use SQLite." is one replacement in two sentences.
    if (cue === 'use' && seen('drop', 1)) return true;
    if (cue === 'drop' && seen('use', 1)) return true;
    // "Move the helper to utils" replaces nothing: a move counts once both its ends are named.
    if (cue === 'from' && seen('move')) {
      if (seen('moveTo')) return true;
      lastSeen.moveFrom = sentence;
    }
    if (cue === 'to' && seen('move')) {
      if (seen('moveFrom')) return true;
      lastSeen.moveTo = sentence;
    }
    lastSeen[cue] = sentence;
  }
  return false;
}

/** `original` is the turn whose request is the objective, which the packet always holds. */
function selectExchanges(previous, original) {
  const history = previous.map(turn => ({
    required: turn !== original && mayStateLimit(turn.user),
    exchange: { user: turn.user, assistant: turn.assistant },
  }));
  const requiredCount = history.filter(entry => entry.required).length;
  const optionalCapacity = CONTEXT_LIMITS.exchanges - requiredCount;
  if (optionalCapacity < 0) return withheld('context_too_large');

  // Fill any room around the corrections with the most recent optional pairs.
  const optional = history.filter(entry => !entry.required);
  const recent = new Set(optional.slice(Math.max(0, optional.length - optionalCapacity)));
  const selected = history.filter(entry => entry.required || recent.has(entry));
  if (selected.some(({ exchange }) => exchange.user === null || exchange.assistant === null)) {
    return withheld('incomplete_history');
  }

  if (selected.some(entry => entry.required && pairContainsSensitiveText(entry.exchange))) {
    return withheld('unsafe_context');
  }
  const lastUnsafe = selected.findLastIndex(entry => !entry.required && pairContainsSensitiveText(entry.exchange));
  return { selected: selected.filter((entry, index) => entry.required || index > lastUnsafe) };
}

/** Build model input from correlated turns and instructions already verified on the bound host. */
export function buildContextPacket(input) {
  requireRecord('input', input, ['conversation', 'instructions']);
  const { conversation, instructions } = input;
  if (conversation !== null) requireConversation(conversation);
  requireInstructions(instructions);

  if (conversation === null || !conversation.fromStart) return withheld('missing_objective');
  const latest = conversation.turns.at(-1);
  if (!latest || latest.status !== 'completed') return { state: 'waiting' };
  if (!conversation.continuous) return withheld('incomplete_history');

  // What the user first asked for stays the objective when the agent was interrupted before it answered.
  const [original, ...later] = conversation.turns;
  const objective = original.user;
  if (objective === null) return withheld('missing_objective');
  const { user: currentRequest, assistant: latestReply, turnId, ordinal } = latest;
  if (currentRequest === null) return withheld('incomplete_history');
  if (latestReply === null) return withheld('missing_reply');

  // Without a reply such a turn is no exchange, so a limit stated in it could not be shown.
  if (later.some(turn => turn.status !== 'completed' && mayStateLimit(turn.user))) return withheld('incomplete_history');
  const completed = conversation.turns.filter(turn => turn.status === 'completed');
  const selection = selectExchanges(completed.slice(0, -1), original);
  if (selection.state === 'withheld') return selection;

  if ([objective, currentRequest, latestReply].some(containsSensitiveText)
    || instructions.some(({ path, text }) => containsSensitiveText(path) || containsSensitiveText(text))) {
    return withheld('unsafe_context');
  }

  const selected = selection.selected;
  const packet = {
    objective,
    exchanges: selected.map(entry => entry.exchange),
    currentRequest,
    latestReply,
    instructions: instructions.map(({ path, text }) => ({ path, text })),
  };
  while (Buffer.byteLength(JSON.stringify(packet), 'utf8') > CONTEXT_LIMITS.contextBytes) {
    const oldestOptional = selected.findIndex(entry => !entry.required);
    if (oldestOptional === -1) return withheld('context_too_large');
    selected.splice(oldestOptional, 1);
    packet.exchanges.splice(oldestOptional, 1);
  }
  return { state: 'ready', turnId, ordinal, packet: requireContextPacket(packet) };
}
