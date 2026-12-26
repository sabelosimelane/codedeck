/** Internal snapshot for the workflow server. Join all pieces before filtering and paging repair results. */
import { absolute, demand, isObject } from './guard.js';
import { internalRepair, PATTERNS, readRows } from './board/rows.js';
import { changedFile } from './board/paths.js';
import { crewIdsFor, originsFor } from './effort.js';
import { readStore } from './performance.js';

function turnsOf(db, runId, events) {
  // Event order distinguishes a plan from the next turn started within the same millisecond.
  const starts = new Map(events.filter(e => e.kind === 'turn_origin').map(e => [e.subject, e.id]));
  const origins = originsFor(db, runId);
  const turns = readRows(db, 'turns', { run_id: runId }).map(turn => {
    const key = [turn.round, turn.member_id, turn.number].join(':');
    const origin = origins.get(key);
    origins.delete(key);
    demand(turn.ended_at === null || turn.ended_at >= turn.started_at, 'turn ' + key + ' ended before it started');
    return { ...turn, startEvent: starts.get(key), origin, pieces: new Set() };
  });
  demand(origins.size === 0, 'turn_origin must match a recorded turn');
  return turns;
}

// A scheduler may claim just before dispatch, a manual member during a turn.
// A submitted merge may finish long after its developer has stopped.
function assignments(events, pieces, turns) {
  const active = new Map();
  const last = new Map();
  const spans = [];
  for (const event of events) {
    if (!['claim', 'release', 'merged', 'plan', 'piece_drop'].includes(event.kind)) continue;
    const id = event.subject;
    if (event.kind === 'claim') {
      demand(pieces.has(id) && /^m[1-9]\d*$/.test(event.actor), 'invalid claim event ' + event.id);
      const span = { claim: event, memberId: event.actor, turns: [] };
      spans.push([id, span]);
      active.set(id, span);
      last.set(id, span);
    } else if (active.has(id)) {
      active.get(id).end = event;
      active.delete(id);
      if (event.kind === 'release') last.delete(id);
    }
  }
  // Released work still makes a shared turn ambiguous for the next assignment.
  for (const [id, span] of spans) {
    const { claim, end, memberId } = span;
    for (const turn of turns) {
      if (turn.member_id !== memberId || turn.round !== pieces.get(id).round) continue;
      if (turn.ended_at !== null && turn.ended_at < claim.at) continue;
      if (turn.ended_at === claim.at && !(turn.startEvent > claim.id)) continue;
      if (end && (turn.started_at > end.at || turn.startEvent > end.id)) continue;
      span.turns.push(turn);
      turn.pieces.add(id);
    }
    span.turns.sort((a, b) => a.number - b.number);
  }
  return last;
}

function metadata(events, pieces) {
  const plans = new Map();
  const evidence = new Map();
  let scope;
  for (const event of events) {
    const { id, subject, actor, detail, kind } = event;
    const label = 'events row ' + id + ': ' + kind;
    if (kind === 'scope') {
      demand(['phase', 'follow_up'].includes(subject), label + ' requires a valid scope');
      scope = subject;
      continue;
    }
    if (kind === 'plan') {
      const split = pieces.get(subject);
      demand(split?.kind === 'split' && !plans.has(split.round), label + ' requires a unique split');
      plans.set(split.round, { event, followUp: scope === 'follow_up' });
      scope = undefined;
      continue;
    }
    if (!['piece_add', 'repair', 'repair_of', 'merged', 'merged_by', 'merged_path'].includes(kind)) continue;
    const piece = pieces.get(subject);
    demand(piece && piece.kind !== 'split', label + ' must reference a work or repair piece');
    if (!evidence.has(subject)) evidence.set(subject, { files: [], originalPieceIds: [] });
    const item = evidence.get(subject);
    if (kind === 'piece_add' || kind === 'repair') {
      demand(!item.added && actor === piece.created_by, label + ' must identify the creator');
      item.added = event;
    } else if (kind === 'repair_of') {
      const original = pieces.get(detail);
      demand(actor === 'reporter' && item.added?.actor === actor && original?.round === piece.round
        && evidence.get(detail)?.merged?.id < item.added.id && !item.originalPieceIds.includes(detail),
      label + ' must link a distinct earlier merged piece');
      item.originalPieceIds.push(detail);
    } else {
      demand(piece.status === 'merged' && !item.merged, label + ' must reference a unique merge');
      if (kind === 'merged_by') {
        demand(!item.by && /^m[1-9]\d*$/.test(actor) && /^(0|[1-9]\d*)$/.test(detail), label + ' requires a member and file count');
        item.by = event;
      } else if (kind === 'merged_path') {
        demand(item.by?.actor === actor && changedFile(detail), label + ' requires a changed file from the submitting member');
        item.files.push(detail);
      } else {
        demand(!item.by || (String(item.files.length) === item.by.detail && new Set(item.files).size === item.files.length),
          label + ' requires all distinct changed files');
        item.merged = event;
      }
    }
  }
  return { plans, evidence };
}

// Earlier reporters sometimes identified the source explicitly at the start of their goal.
// Require the exact file in both sets and a completed merge at the time of the request.
function links(piece, item, evidence, pieces) {
  if (item?.originalPieceIds.length) return item.originalPieceIds;
  if (piece.created_by !== 'reporter' || !item?.added) return [];
  const match = /^Repair of (P[1-9]\d*) in ([^\s,]+)(?=,| |$)/.exec(piece.goal);
  if (!match) return [];
  const [, ref, file] = match;
  const original = pieces.get(ref);
  const earlier = evidence.get(ref);
  if (original?.round !== piece.round || !earlier?.merged || earlier.merged.id >= item.added.id || !changedFile(file)) return [];
  const before = earlier.by ? earlier.files : original.paths;
  const after = item.by ? item.files : piece.paths;
  return before.includes(file) && after.includes(file) ? [ref] : [];
}

function rowsFor(db, runId) {
  demand(typeof runId === 'string' && PATTERNS.uuid.test(runId), 'turn_origin run_id must be a UUID');
  const pieces = new Map(readRows(db, 'pieces', { run_id: runId }).map(p => [p.id, p]));
  const events = readRows(db, 'events', { run_id: runId });
  const turns = turnsOf(db, runId, events);
  const last = assignments(events, pieces, turns);
  const { plans, evidence } = metadata(events, pieces);
  const rows = [];
  for (const piece of pieces.values()) {
    if (piece.kind === 'split' || piece.status === 'dropped') continue;
    const plan = plans.get(piece.round);
    const item = evidence.get(piece.id);
    const added = item?.added ?? plan?.event;
    const span = last.get(piece.id);
    const memberId = item?.by?.actor ?? piece.claimed_by ?? span?.memberId ?? null;
    demand(!item?.by || (item.merged && span?.memberId === memberId), 'merged_by event must match the final claim and merge');
    const work = span?.turns ?? [];
    const owner = work.at(-1)?.origin;
    // A request has a workflow before assignment. Never credit the reporter with developing it.
    const request = added && turns.find(t => t.member_id === added.actor && t.round === piece.round
      && t.startEvent < added.id && t.started_at <= added.at && (t.ended_at === null || t.ended_at >= added.at))?.origin;
    const origin = work.length ? owner : request;
    // A single turn serving two pieces has no defensible per-piece duration.
    const measured = work.length && work.every(t => t.ended_at !== null && t.pieces.size === 1
      && t.origin?.workflowRunId === owner?.workflowRunId && t.origin?.stepIndex === owner?.stepIndex && t.origin?.attempt === owner?.attempt);
    rows.push({
      crewRunId: runId, workflowRunId: origin?.workflowRunId ?? null, stepIndex: origin?.stepIndex ?? null, attempt: origin?.attempt ?? null,
      round: piece.round, pieceId: piece.id, memberId, provider: owner?.provider ?? null, model: owner?.model ?? null, effort: owner?.effort ?? null,
      status: piece.status, source: internalRepair(piece) ? 'internal' : 'work', followUp: plan?.followUp === true,
      paths: item?.by ? item.files : piece.paths, createdAt: added?.at ?? null, mergedAt: item?.merged?.at ?? null,
      effortMs: measured ? work.reduce((sum, t) => sum + Date.parse(t.ended_at) - Date.parse(t.started_at), 0) : null,
      originalPieceIds: links(piece, item, evidence, pieces),
    });
  }
  return rows;
}

export function qualitySnapshot(home, query) {
  absolute(home, 'quality home');
  demand(isObject(query) && Object.keys(query).length === 2, 'quality requires two query fields');
  const { crewRunId, workflowRunId } = query;
  for (const [field, value] of Object.entries({ crewRunId, workflowRunId })) {
    demand(value === null || (typeof value === 'string' && PATTERNS.uuid.test(value)), 'quality ' + field + ' must be a UUID or null');
  }
  demand((crewRunId === null) !== (workflowRunId === null), 'quality requires exactly one of crewRunId and workflowRunId');
  return readStore(home, db => {
    const rows = db ? crewIdsFor(db, query).flatMap(id => rowsFor(db, id)) : [];
    return { asOf: new Date().toISOString(), data: rows.filter(row => workflowRunId === null || row.workflowRunId === workflowRunId) };
  });
}
