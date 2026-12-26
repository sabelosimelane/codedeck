import { PATTERNS, readRows } from './board/rows.js';
import { demand } from './guard.js';
import { checkPage, readSnapshot, turnMetrics } from './performance.js';
import { checkedOrigin } from './turn-origin.js';

// Older turns predate attribution. Neither today's member config nor a shared checkout proves their origin.
const historical = { workflowRunId: null, stepIndex: null, attempt: null, provider: null, model: null, effort: null };

function originsFor(db, runId) {
  const origins = new Map();
  for (const event of readRows(db, 'events', { run_id: runId, kind: 'turn_origin' })) {
    const label = `events row ${event.id}`;
    demand(!origins.has(event.subject), `${label}: duplicate turn_origin`);
    let detail;
    try {
      detail = JSON.parse(event.detail);
    } catch {
      throw new Error(`${label}: turn_origin detail must be JSON`);
    }
    origins.set(event.subject, checkedOrigin(detail));
  }
  return origins;
}

export function *turnsByRun(db, { crewRunId, workflowRunId }) {
  // A scheduler can pin the workflow before a turn exists. This also locates
  // assigned pieces for quality. Usage totals continue to require actual turns.
  const ids = crewRunId !== null ? [crewRunId] : db.prepare(`SELECT DISTINCT run_id FROM events
    WHERE (kind IN ('turn_origin', 'repair_round') OR (kind = 'claim' AND detail != '')) AND CASE WHEN json_valid(detail)
      THEN json_extract(detail, '$.workflowRunId') = ? ELSE 1 END`).pluck().all(workflowRunId);
  for (const runId of ids) {
    demand(typeof runId === 'string' && PATTERNS.uuid.test(runId), 'turn_origin run_id must be a UUID');
    const origins = originsFor(db, runId);
    const turns = [];
    const shared = new Map();
    for (const { id, subject, detail } of readRows(db, 'events', { run_id: runId, kind: 'shared_usage' })) {
      demand(origins.has(subject) && !shared.has(subject), `events row ${id}: shared_usage must identify a unique turn_origin`);
      demand(['tokens', 'cost', 'both'].includes(detail), `events row ${id}: shared_usage must identify the shared figures`);
      shared.set(subject, detail);
    }
    for (const turn of readRows(db, 'turns', { run_id: runId })) {
      const subject = `${turn.round}:${turn.member_id}:${turn.number}`;
      const origin = origins.get(subject) ?? historical;
      origins.delete(subject);
      // Aggregate usage remains measurable even when no individual attempt
      // owns the whole delta. Keep per-turn readings of the other metric.
      const span = shared.get(subject);
      if (span === 'both' || span === 'tokens') turn.input_tokens = turn.output_tokens = null;
      if (span === 'both' || span === 'cost') turn.cost_usd = null;
      turns.push({ turn, origin, subject });
    }
    demand(origins.size === 0, `turn_origin for Crew ${runId} must match a recorded turn`);
    yield { runId, turns };
  }
}

function groupsFor(db, query) {
  const groups = new Map();
  const { workflowRunId } = query;
  for (const { runId, turns } of turnsByRun(db, query)) {
    for (const { turn, origin } of turns) {
      // A single Crew may serve multiple attempts and workflows.
      if (workflowRunId !== null && origin.workflowRunId !== workflowRunId) continue;
      const { stepIndex, attempt, provider, model, effort } = origin;
      const identity = {
        crewRunId: runId, workflowRunId: origin.workflowRunId, stepIndex, attempt,
        round: turn.round, memberId: turn.member_id, provider, model, effort,
      };
      const key = JSON.stringify(identity);
      if (!groups.has(key)) groups.set(key, { key, identity, turns: [] });
      groups.get(key).turns.push(turn);
    }
  }
  return Array.from(groups.values(), ({ key, identity, turns }) => {
    const { activeMs, parallelMs, peak, ...effort } = turnMetrics(turns);
    return { key, row: { ...identity, ...effort } };
  });
}

export function effortPage(home, query) {
  checkPage(home, query, 'effort');
  const { crewRunId, workflowRunId, page, size, direction } = query;
  for (const [field, value] of Object.entries({ crewRunId, workflowRunId })) {
    demand(value === null || (typeof value === 'string' && PATTERNS.uuid.test(value)), `${field} must be a UUID or null`);
  }
  demand((crewRunId === null) !== (workflowRunId === null), 'effort requires exactly one of crewRunId and workflowRunId');
  demand(Object.keys(query).length === 5, 'effort query must have no other fields');
  return readSnapshot(home, query, db => {
    const groups = groupsFor(db, query);
    const sign = direction === 'asc' ? 1 : -1;
    groups.sort((a, b) => sign * (a.row.errorMs - b.row.errorMs) || (a.key < b.key ? -1 : 1));
    return { total: groups.length, data: groups.slice(page * size, (page + 1) * size).map(group => group.row) };
  });
}
