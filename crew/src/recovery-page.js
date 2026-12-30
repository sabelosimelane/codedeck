/** The ordered repair and owner decision events linked to a workflow run. */
import { checkedRecord, JOURNAL_KINDS } from './board/recovery-records.js';
import { OWNER_QUESTION_KINDS, PATTERNS, READY_KIND, readRows } from './board/rows.js';
import { absolute, demand, integer, isObject } from './guard.js';
import { readStore } from './performance.js';

function checkQuery(home, query) {
  absolute(home, 'recovery home');
  demand(isObject(query), 'recovery query must be an object');
  const { workflowRunId, afterSeq, size } = query;
  demand(typeof workflowRunId === 'string' && PATTERNS.uuid.test(workflowRunId), 'workflowRunId must be a UUID');
  integer(afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER);
  integer(size, 'size', 1, 100);
  demand(Object.keys(query).length === 3, 'recovery query must have no other fields');
}

/** The rule ids whose chains a record needs to have been written before it. */
function chainsOf(kind, subject, body) {
  if (kind === READY_KIND || OWNER_QUESTION_KINDS.includes(kind)) return [];
  if (kind === 'recovery_scope') return body.holds.map(hold => hold.ruleId);
  if (kind === 'repair_chain') return body.reopens === null ? [] : [body.reopens];
  if (kind === 'repair_uncertain') return [subject, ...body.candidates];
  if (kind === 'repair_reconciled' && body.sameAs !== null) return [subject, body.sameAs];
  return [subject];
}

function rowsOf(db, runId, workflowRunId) {
  const events = JOURNAL_KINDS.flatMap(kind => readRows(db, 'events', { run_id: runId, kind }))
    .sort((left, right) => left.id - right.id);
  const chains = new Set();
  const rows = [];
  for (const event of events) {
    const { kind, subject, actor, id: seq, at } = event;
    const { link, round, version: _version, ...body } = checkedRecord(event);
    for (const id of chainsOf(kind, subject, body)) {
      demand(chains.has(id), `events row ${seq}: ${kind} must follow the chain it names`);
    }
    if (kind === 'repair_chain') chains.add(subject);
    if (link?.workflowRunId === workflowRunId) {
      rows.push({ seq, at, kind, subject, actor, crewRunId: runId, ...link, round, body });
    }
  }
  return rows;
}

function boardsOf(db, workflowRunId) {
  // Corrupt details must reach checkedRecord rather than disappear during filtering.
  const slots = JOURNAL_KINDS.map(() => '?').join(', ');
  const ids = db.prepare(`SELECT DISTINCT run_id FROM events WHERE kind IN (${slots}) AND CASE WHEN json_valid(detail)
    THEN json_extract(detail, '$.link.workflowRunId') = ? OR json_type(detail, '$.link') IS NOT 'null'
      AND json_type(detail, '$.link.workflowRunId') IS NOT 'text' ELSE 1 END`).pluck().all(...JOURNAL_KINDS, workflowRunId);
  demand(ids.every(id => typeof id === 'string' && PATTERNS.uuid.test(id)), 'recovery events run_id must be a UUID');
  return ids;
}

export function recoveryPage(home, query) {
  checkQuery(home, query);
  const { workflowRunId, afterSeq, size } = query;
  return readStore(home, db => {
    const later = db === null ? [] : boardsOf(db, workflowRunId).flatMap(id => rowsOf(db, id, workflowRunId))
      .filter(row => row.seq > afterSeq).sort((left, right) => left.seq - right.seq);
    const data = later.slice(0, size);
    return { asOf: new Date().toISOString(), afterSeq, throughSeq: data.at(-1)?.seq ?? afterSeq, hasMore: later.length > size, data };
  });
}
