/**
 * The openings and closings of the members' turns for one workflow run, in the order they were
 * stored. Read only. A row never changes once it was given, so a reader goes on from `throughSeq`.
 */
import { PATTERNS, readRows, WORK } from './board/rows.js';
import { absolute, demand, integer, isObject } from './guard.js';
import { readStore } from './performance.js';
import { checkedOrigin } from './turn-origin.js';

function checkQuery(home, query) {
  absolute(home, 'activity home');
  demand(isObject(query), 'activity query must be an object');
  const { workflowRunId, afterSeq, size } = query;
  demand(typeof workflowRunId === 'string' && PATTERNS.uuid.test(workflowRunId), 'workflowRunId must be a UUID');
  integer(afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER);
  integer(size, 'size', 1, 100);
  demand(Object.keys(query).length === 3, 'activity query must have no other fields');
}

function parsed({ id, kind, detail }) {
  try {
    return JSON.parse(detail);
  } catch {
    throw new Error(`events row ${id}: ${kind} detail must be JSON`);
  }
}

function checkedClosing(event) {
  const detail = parsed(event);
  const label = `events row ${event.id}: turn_closed`;
  demand(isObject(detail) && Object.keys(detail).length === 2, `${label} requires sessionKey and work`);
  const { sessionKey, work } = detail;
  demand(sessionKey === null || (typeof sessionKey === 'string' && PATTERNS.sha256.test(sessionKey)), `${label} sessionKey must be a SHA-256 or null`);
  demand(work === null || WORK.includes(work), `${label} work must be a kind of work or null`);
  return detail;
}

function checkedWork({ id, detail }) {
  demand(WORK.includes(detail), `events row ${id}: turn_work must be a kind of work`);
  return detail;
}

function checkedShare({ id, detail }) {
  demand(['tokens', 'cost', 'both'].includes(detail), `events row ${id}: shared_usage must identify the shared figures`);
  return detail;
}

/** The events of one kind by the turn they are about, at most one for each. */
function byTurn(db, runId, kind, check) {
  const found = new Map();
  for (const event of readRows(db, 'events', { run_id: runId, kind })) {
    demand(!found.has(event.subject), `events row ${event.id}: duplicate ${kind}`);
    found.set(event.subject, { seq: event.id, value: check(event) });
  }
  return found;
}

function rowsOf(db, runId, workflowRunId) {
  const origins = byTurn(db, runId, 'turn_origin', event => checkedOrigin(parsed(event)));
  const closings = byTurn(db, runId, 'turn_closed', checkedClosing);
  const works = byTurn(db, runId, 'turn_work', checkedWork);
  const shares = byTurn(db, runId, 'shared_usage', checkedShare);
  for (const [kind, events] of Object.entries({ turn_closed: closings, turn_work: works, shared_usage: shares })) {
    for (const [subject, { seq }] of events) demand(origins.has(subject), `events row ${seq}: ${kind} must match a turn_origin`);
  }
  const turns = new Map(readRows(db, 'turns', { run_id: runId }).map(turn => [[turn.round, turn.member_id, turn.number].join(':'), turn]));
  const rows = [];
  for (const [subject, { seq, value: origin }] of origins) {
    if (origin.workflowRunId !== workflowRunId) continue;
    const turn = turns.get(subject);
    demand(turn, `events row ${seq}: turn_origin must match a recorded turn`);
    const opened = {
      seq, phase: 'opened', crewRunId: runId, workflowRunId, stepIndex: origin.stepIndex, attempt: origin.attempt,
      round: turn.round, memberId: turn.member_id, turn: turn.number, provider: origin.provider, model: origin.model, effort: origin.effort,
      work: works.get(subject)?.value ?? null, sessionKey: null, startedAt: turn.started_at, endedAt: null, outcome: null,
      inputTokens: null, outputTokens: null, costUsd: null, shared: 'none',
    };
    rows.push(opened);
    // A turn an older build ended has no closing. Its opening alone tells the reader that the end is unknown.
    const closing = closings.get(subject);
    if (!closing) continue;
    demand(closing.seq > seq, `events row ${closing.seq}: turn_closed must follow its turn_origin`);
    demand(turn.ended_at !== null, `events row ${closing.seq}: turn_closed must match a turn that ended`);
    demand(turn.ended_at >= turn.started_at, `events row ${closing.seq}: turn_closed: ended_at precedes started_at`);
    rows.push({
      ...opened, ...closing.value, seq: closing.seq, phase: 'closed', endedAt: turn.ended_at, outcome: turn.outcome,
      inputTokens: turn.input_tokens, outputTokens: turn.output_tokens, costUsd: turn.cost_usd, shared: shares.get(subject)?.value ?? 'none',
    });
  }
  return rows;
}

function boardsOf(db, workflowRunId) {
  // Detail that is not JSON is taken along, so that reading it refuses instead of passing over it.
  const ids = db.prepare(`SELECT DISTINCT run_id FROM events WHERE kind = 'turn_origin' AND CASE WHEN json_valid(detail)
    THEN json_extract(detail, '$.workflowRunId') = ? ELSE 1 END`).pluck().all(workflowRunId);
  demand(ids.every(id => typeof id === 'string' && PATTERNS.uuid.test(id)), 'turn_origin run_id must be a UUID');
  return ids;
}

export function activityPage(home, query) {
  checkQuery(home, query);
  const { workflowRunId, afterSeq, size } = query;
  return readStore(home, db => {
    const later = db === null ? [] : boardsOf(db, workflowRunId).flatMap(id => rowsOf(db, id, workflowRunId))
      .filter(row => row.seq > afterSeq).sort((a, b) => a.seq - b.seq);
    const data = later.slice(0, size);
    return { asOf: new Date().toISOString(), afterSeq, throughSeq: data.at(-1)?.seq ?? afterSeq, hasMore: later.length > size, data };
  });
}
