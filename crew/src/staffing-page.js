/**
 * The staffing decisions of one workflow run and what came of them, in the order they were stored.
 * Read only. A row never changes once it was given, so a reader goes on from `throughSeq`.
 */
import { PATTERNS, readRows } from './board/rows.js';
import { checkedDecision, checkedOutcome, DECISION, OUTCOME, staffs } from './board/staffing-records.js';
import { absolute, demand, integer, isObject } from './guard.js';
import { readStore } from './performance.js';

function checkQuery(home, query) {
  absolute(home, 'staffing home');
  demand(isObject(query), 'staffing query must be an object');
  const { workflowRunId, afterSeq, size } = query;
  demand(typeof workflowRunId === 'string' && PATTERNS.uuid.test(workflowRunId), 'workflowRunId must be a UUID');
  integer(afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER);
  integer(size, 'size', 1, 100);
  demand(Object.keys(query).length === 3, 'staffing query must have no other fields');
}

/** The events of one kind by the decision they are about, at most one for each. */
function byDecision(db, runId, kind, check) {
  const found = new Map();
  for (const event of readRows(db, 'events', { run_id: runId, kind })) {
    const value = check(event);
    demand(!found.has(event.subject), `events row ${event.id}: duplicate ${kind}`);
    found.set(event.subject, { event, value });
  }
  return found;
}

function rowsOf(db, runId, workflowRunId) {
  const decisions = byDecision(db, runId, DECISION, checkedDecision);
  const outcomes = byDecision(db, runId, OUTCOME, checkedOutcome);
  for (const [subject, { event }] of outcomes) {
    const decision = decisions.get(subject);
    const label = `events row ${event.id}: ${OUTCOME}`;
    demand(decision, `${label} must match a ${DECISION}`);
    demand(staffs(decision.value.action), `${label} must match a decision to recruit or wake`);
    demand(event.id > decision.event.id, `${label} must follow its ${DECISION}`);
  }
  const rows = [];
  for (const [decisionId, { event, value }] of decisions) {
    if (value.link?.workflowRunId !== workflowRunId) continue;
    const { stepIndex, attempt } = value.link;
    const { round, action, code, config, pieceId, memberId, estimate, withoutMs, withMs, gainMs, addedAgentMs } = value;
    const decided = {
      seq: event.id, at: event.at, phase: 'decided', crewRunId: runId, workflowRunId, stepIndex, attempt, round, decisionId, requester: event.actor,
      action, code, config, pieceId, memberId, estimate, withoutMs, withMs, gainMs, addedAgentMs, result: null, elapsedMs: null,
    };
    rows.push(decided);
    const outcome = outcomes.get(decisionId);
    if (!outcome) continue;
    const { result, elapsedMs } = outcome.value;
    rows.push({ ...decided, seq: outcome.event.id, at: outcome.event.at, phase: 'observed', result, elapsedMs });
  }
  return rows;
}

function boardsOf(db, workflowRunId) {
  // Detail that is not JSON is taken along, so that reading it refuses instead of passing over it.
  const ids = db.prepare(`SELECT DISTINCT run_id FROM events WHERE kind = ? AND CASE WHEN json_valid(detail)
    THEN json_extract(detail, '$.link.workflowRunId') = ? ELSE 1 END`).pluck().all(DECISION, workflowRunId);
  demand(ids.every(id => typeof id === 'string' && PATTERNS.uuid.test(id)), `${DECISION} run_id must be a UUID`);
  return ids;
}

export function staffingPage(home, query) {
  checkQuery(home, query);
  const { workflowRunId, afterSeq, size } = query;
  return readStore(home, db => {
    const later = db === null ? [] : boardsOf(db, workflowRunId).flatMap(id => rowsOf(db, id, workflowRunId))
      .filter(row => row.seq > afterSeq).sort((a, b) => a.seq - b.seq);
    const data = later.slice(0, size);
    return { asOf: new Date().toISOString(), afterSeq, throughSeq: data.at(-1)?.seq ?? afterSeq, hasMore: later.length > size, data };
  });
}
