/** Ordered investigation, stop and check events linked to a workflow run. */
import { checkedRecord, KINDS } from './board/reuse-records.js';
import { PATTERNS, readRows } from './board/rows.js';
import { absolute, demand, integer, isObject } from './guard.js';
import { readStore } from './performance.js';

function checkQuery(home, query) {
  absolute(home, 'reuse home');
  demand(isObject(query), 'reuse query must be an object');
  const { workflowRunId, afterSeq, size } = query;
  demand(typeof workflowRunId === 'string' && PATTERNS.uuid.test(workflowRunId), 'workflowRunId must be a UUID');
  integer(afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER);
  integer(size, 'size', 1, 100);
  demand(Object.keys(query).length === 3, 'reuse query must have no other fields');
}

const unique = new Set(['hypothesis', 'stop_requested', 'check_run', 'stop_unconfirmed', 'stop_confirmed', 'check_result']);

function reference(kind, subject, body) {
  if (kind === 'hypothesis_state') return ['hypothesis', subject];
  if (kind === 'evidence') return ['hypothesis', body.evidence.hypothesis];
  if (kind === 'stop_unconfirmed' || kind === 'stop_confirmed') return ['stop_requested', subject];
  if (kind === 'check_result' || kind === 'check_use') return ['check_run', subject];
  return null;
}

function rowsOf(db, runId, workflowRunId) {
  const events = KINDS.flatMap(kind => readRows(db, 'events', { run_id: runId, kind }))
    .sort((left, right) => left.id - right.id);
  const seen = new Set();
  const rows = [];
  for (const event of events) {
    const { kind, subject, actor, id: seq, at } = event;
    const { link, round, version: _version, ...body } = checkedRecord(event);
    const parent = reference(kind, subject, body);
    if (parent) {
      demand(seen.has(parent.join(' ')), `events row ${seq}: ${kind} must follow its ${parent[0]} ${parent[1]}`);
    }
    if (unique.has(kind)) {
      const key = `${kind} ${subject}`;
      demand(!seen.has(key), `events row ${seq}: duplicate ${kind} ${subject}`);
      seen.add(key);
    }
    if (link?.workflowRunId === workflowRunId) {
      rows.push({ seq, at, kind, subject, actor, crewRunId: runId, ...link, round, body });
    }
  }
  return rows;
}

function boardsOf(db, workflowRunId) {
  // Corrupt details must reach checkedRecord rather than disappear during filtering.
  const slots = KINDS.map(() => '?').join(', ');
  const ids = db.prepare(`SELECT DISTINCT run_id FROM events WHERE kind IN (${slots}) AND CASE WHEN json_valid(detail)
    THEN json_extract(detail, '$.link.workflowRunId') = ? OR json_type(detail, '$.link') IS NOT 'null'
      AND json_type(detail, '$.link.workflowRunId') IS NOT 'text' ELSE 1 END`).pluck().all(...KINDS, workflowRunId);
  demand(ids.every(id => typeof id === 'string' && PATTERNS.uuid.test(id)), 'reuse events run_id must be a UUID');
  return ids;
}

export function reusePage(home, query) {
  checkQuery(home, query);
  const { workflowRunId, afterSeq, size } = query;
  return readStore(home, db => {
    const later = db === null ? [] : boardsOf(db, workflowRunId).flatMap(id => rowsOf(db, id, workflowRunId))
      .filter(row => row.seq > afterSeq).sort((left, right) => left.seq - right.seq);
    const data = later.slice(0, size);
    return { asOf: new Date().toISOString(), afterSeq, throughSeq: data.at(-1)?.seq ?? afterSeq, hasMore: later.length > size, data };
  });
}
