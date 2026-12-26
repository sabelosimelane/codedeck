// Turns the events a conversation reader found into turns: which prompt was answered by which reply.
// Everything is decided by turn id and sequence number, never by the order the events arrived in.
import path from 'node:path';

const FIELDS = {
  prompt: ['kind', 'seq', 'turnId', 'text', 'source'],
  reply: ['kind', 'seq', 'turnId', 'text'],
  progress: ['kind', 'seq', 'turnId'],
  completed: ['kind', 'seq', 'turnId'],
  aborted: ['kind', 'seq', 'turnId'],
  reset: ['kind', 'seq', 'turnId'],
  gap: ['kind', 'seq', 'turnId'],
};
const USER_SOURCES = new Set(['typed', 'accepted_hint']);
const SOURCES = new Set([...USER_SOURCES, 'hint', 'injected']);
const nonblank = value => typeof value === 'string' && value.trim() !== '';

function requireShape(entity, value, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${entity}: must be an object`);
  const surplus = Object.keys(value).find(field => !fields.includes(field));
  if (surplus !== undefined) throw new Error(`${entity}: unexpected field ${surplus}`);
}

function requireField(entity, field, valid, expectation) {
  if (!valid) throw new Error(`${entity}: ${field} ${expectation}`);
}

function requireEvent(event, index) {
  const entity = `conversation event ${index}`;
  if (event === null || typeof event !== 'object') throw new Error(`${entity}: must be an object`);
  requireField(entity, 'kind', Object.hasOwn(FIELDS, event.kind), 'is not a known kind');
  const fields = FIELDS[event.kind];
  requireShape(entity, event, fields);
  requireField(entity, 'seq', Number.isSafeInteger(event.seq) && event.seq >= 0, 'must be a nonnegative safe integer');
  requireField(entity, 'turnId', nonblank(event.turnId), 'must be nonblank text');
  if (fields.includes('text')) requireField(entity, 'text', typeof event.text === 'string' && event.text.isWellFormed(), 'must be valid Unicode text');
  if (fields.includes('source')) requireField(entity, 'source', SOURCES.has(event.source), 'is not a known source');
}

/** The events in source order. The same event delivered twice counts once; two different ones cannot share a place. */
function inOrder(events) {
  const bySeq = new Map();
  events.forEach((event, index) => {
    requireEvent(event, index);
    const known = bySeq.get(event.seq);
    if (known === undefined) bySeq.set(event.seq, event);
    else if (FIELDS[event.kind].some(field => known[field] !== event[field]) || known.kind !== event.kind) {
      throw new Error(`conversation event ${index}: seq ${event.seq} belongs to another event`);
    }
  });
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

const textOrNull = value => (nonblank(value) ? value : null);

function toTurn(turnId, events) {
  const prompts = events.filter(event => event.kind === 'prompt' && USER_SOURCES.has(event.source));
  const completed = events.find(event => event.kind === 'completed');
  const aborted = events.some(event => event.kind === 'aborted');
  if (completed && prompts.some(event => event.seq > completed.seq)) {
    throw new Error(`conversation turn ${JSON.stringify(turnId)}: has a prompt after its completion`);
  }
  const status = aborted ? 'aborted' : completed ? 'completed' : 'running';
  return {
    turnId,
    ordinal: status === 'completed' ? completed.seq : prompts[0].seq,
    user: textOrNull(prompts.map(event => event.text).filter(nonblank).join('\n\n')),
    // What an interrupted agent had written is not its answer.
    assistant: aborted ? null : textOrNull(events.findLast(event => event.kind === 'reply')?.text),
    status,
  };
}

/**
 * `{ conversationId, cwd, fromStart, events }` from a reader, as
 * `{ conversationId, cwd, fromStart, continuous, turns }` with the turns in the order they were asked.
 *
 * Only what follows the last reset is this conversation. A turn is one the user asked: with typed text
 * or a native hint they accepted. `user` and `assistant` are null when there was no readable text.
 * `continuous` is false when records are missing, or an answer has no prompt of any kind.
 */
export function correlateTurns(conversation) {
  const entity = 'conversation';
  requireShape(entity, conversation, ['conversationId', 'cwd', 'fromStart', 'events']);
  const { conversationId, cwd, fromStart, events } = conversation;
  requireField(entity, 'conversationId', nonblank(conversationId), 'must be nonblank text');
  requireField(entity, 'cwd', typeof cwd === 'string' && path.isAbsolute(cwd) && !cwd.includes('\0'), 'must be an absolute path');
  requireField(entity, 'fromStart', typeof fromStart === 'boolean', 'must be true or false');
  requireField(entity, 'events', Array.isArray(events), 'must be a list');

  const ordered = inOrder(events);
  const resetAt = ordered.findLastIndex(event => event.kind === 'reset');
  const before = new Set(ordered.slice(0, resetAt + 1).map(event => event.turnId));
  const groups = new Map();
  let continuous = true;
  for (const event of ordered.slice(resetAt + 1)) {
    if (event.kind === 'gap') { continuous = false; continue; }
    if (!groups.has(event.turnId)) groups.set(event.turnId, []);
    groups.get(event.turnId).push(event);
  }

  const turns = [];
  for (const [turnId, own] of groups) {
    const sources = own.filter(event => event.kind === 'prompt').map(event => event.source);
    if (sources.some(source => USER_SOURCES.has(source))) turns.push({ at: own.find(event => event.kind === 'prompt' && USER_SOURCES.has(event.source)).seq, turn: toTurn(turnId, own) });
    // The rest of a turn that began before the reset is not a missing prompt; injected text explains its answer.
    else if (!before.has(turnId) && !sources.includes('injected') && own.some(event => event.kind === 'reply' || event.kind === 'completed')) continuous = false;
  }
  turns.sort((a, b) => a.at - b.at);
  return { conversationId, cwd, fromStart: fromStart || resetAt >= 0, continuous, turns: turns.map(({ turn }) => turn) };
}
