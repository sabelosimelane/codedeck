import path from 'node:path';
import { readFindings } from './repair-findings.js';
import { applyReviews, reviewedOwner, reviewedPredecessors, reviewFor } from './quality-review.js';
import { changedFile } from './board/paths.js';
import { internalRepair, PATTERNS, readRows } from './board/rows.js';
import { turnsByRun } from './effort.js';
import { absolute, demand, isObject } from './guard.js';
import { readStore, turnMetrics } from './performance.js';

function checkQuery(query) {
  demand(isObject(query), 'quality query must be an object');
  const { crewRunId, workflowRunId } = query;
  for (const [field, id] of Object.entries({ crewRunId, workflowRunId })) {
    demand(id === null || (typeof id === 'string' && PATTERNS.uuid.test(id)), field + ' must be a UUID or null');
  }
  demand((crewRunId === null) !== (workflowRunId === null), 'quality requires exactly one of crewRunId and workflowRunId');
  demand(Object.keys(query).length === 2, 'quality query has unexpected fields');
}

// Plan and scope events belong to a round. Piece IDs are unique across the board.
function history(db, runId, pieces) {
  const evidence = new Map();
  const starts = new Map();
  const events = new Map();
  const plans = new Map();
  const followUp = new Set();
  let round = 1;
  const journal = readRows(db, 'events', { run_id: runId });
  const findings = readFindings(db, runId, pieces, journal);
  for (const event of journal) {
    const { kind, subject, id, actor, detail } = event;
    const label = 'events row ' + id + ': ' + kind;
    if (kind === 'turn_origin') {
      starts.set(subject, id);
    } else if (kind === 'round') {
      demand(/^[1-9]\d*$/.test(subject) && Number.isSafeInteger(Number(subject)), `events row ${id}: invalid round`);
      round = Number(subject);
    } else if (kind === 'scope') {
      demand(['phase', 'follow_up'].includes(subject), `events row ${id}: invalid scope`);
      if (subject === 'follow_up') followUp.add(round);
    } else if (kind === 'plan') {
      demand(PATTERNS.piece.test(subject), `events row ${id}: plan requires a split piece`);
      plans.set(round, event);
    } else if (['piece_add', 'repair', 'claim', 'merged', 'release', 'repair_of', 'merged_by', 'merged_path'].includes(kind)) {
      demand(PATTERNS.piece.test(subject), `events row ${id}: ${kind} requires a piece`);
      if (kind === 'claim') demand(PATTERNS.member.test(event.actor) && event.actor !== 'reporter',
        `events row ${id}: claim requires a builder member`);
      if (!events.has(subject)) events.set(subject, []);
      events.get(subject).push(event);
    }
    if (!['piece_add', 'repair', 'repair_of', 'merged', 'merged_by', 'merged_path'].includes(kind)) continue;
    const piece = pieces.get(subject);
    demand(piece && piece.kind !== 'split', label + ' must reference a work or repair piece');
    if (!evidence.has(subject)) evidence.set(subject, { files: [], originalIds: [] });
    const item = evidence.get(subject);
    if (kind === 'piece_add' || kind === 'repair') {
      demand(!item.added && actor === piece.created_by, label + ' must identify the creator');
      item.added = event;
    } else if (kind === 'repair_of') {
      const original = pieces.get(detail);
      demand(actor === 'reporter' && item.added?.kind === 'piece_add' && item.added.actor === actor && original?.round <= piece.round
        && evidence.get(detail)?.merged?.id < item.added.id && !item.originalIds.includes(detail),
      label + ' must link a distinct earlier merged piece');
      item.originalIds.push(detail);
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
  for (const [id, item] of evidence) {
    if (item.by) {
      const last = events.get(id).findLast(event => event.kind === 'claim' || event.kind === 'release');
      demand(item.merged && last?.kind === 'claim' && last.actor === item.by.actor && last.id < item.by.id,
        'events row ' + item.by.id + ': merged_by must match the final claim and merge');
    }
  }
  return { events, plans, followUp, evidence, starts, findings };
}

// Earlier reporters sometimes identified the source explicitly at the start of their goal.
// Require the exact file in both sets and a completed merge at the time of the request.
function links(piece, item, evidence, pieces) {
  if (item?.originalIds.length) return item.originalIds;
  if (piece.created_by !== 'reporter' || !item?.added) return [];
  const match = /^Repair of (P[1-9]\d*) in ([^\s,]+)(?=,| |$)/.exec(piece.goal);
  if (!match || /\bP[1-9]\d*\b/.test(piece.goal.slice(match[0].length))) return [];
  const [, ref, file] = match;
  const original = pieces.get(ref);
  const earlier = evidence.get(ref);
  if (original?.round !== piece.round || !earlier?.merged || earlier.merged.id >= item.added.id || !changedFile(file)) return [];
  const before = earlier.by ? earlier.files : original.paths;
  const after = item.by ? item.files : piece.paths;
  return before.includes(file) && after.includes(file) ? [ref] : [];
}

// A claim may be made during a turn or by the scheduler just before one starts.
// Never charge the same turn twice, even if its member works on two pieces.
function heldTurns(events, turns, starts, uses) {
  const touched = new Set();
  let submitted = [];
  let claim;
  function close(end) {
    if (!claim) return;
    submitted = [];
    for (const entry of turns) {
      const { turn } = entry;
      if (turn.member_id !== claim.actor) continue;
      // Timestamp ties need event order. A subsequent dispatch in the merge
      // millisecond belongs to the next task, even if it used the same member.
      const start = starts.get(entry.subject);
      if (end && (turn.started_at > end.at || start > end.id)) continue;
      if (turn.ended_at !== null && turn.ended_at < claim.at) continue;
      if (turn.ended_at === claim.at && !(start > claim.id)) continue;
      touched.add(entry);
      if (end?.kind !== 'release') submitted.push(entry);
    }
    claim = null;
  }
  for (const event of events) {
    if (event.kind === 'claim') claim = event;
    if (['plan', 'release', 'merged'].includes(event.kind)) close(event);
  }
  close(null);
  // A released claim still makes a turn shared with another piece. Only the
  // final assignment supplies the submitter and effort attributed to this piece.
  for (const entry of touched) uses.set(entry, (uses.get(entry) ?? 0) + 1);
  return submitted;
}

function ownerOf(entries, submitter) {
  if (!entries.length && submitter) {
    return { memberId: submitter, provider: null, model: null, stepIndex: null, attempt: null };
  }
  const owners = entries.map(({ turn, origin }) => {
    const { provider, model, stepIndex, attempt } = origin;
    return { memberId: turn.member_id, provider, model, stepIndex, attempt };
  });
  return owners.length && owners.every(owner => JSON.stringify(owner) === JSON.stringify(owners[0])) ? owners[0] : null;
}

function requesterOf(piece, added, turns, workflowRunId) {
  if (piece.created_by !== 'reporter') return null;
  const unknown = { memberId: 'reporter', provider: null, model: null, stepIndex: null, attempt: null };
  if (added?.kind !== 'piece_add' || added.actor !== 'reporter') return unknown;
  const matches = turns.filter(({ turn }) => turn.member_id === 'reporter' && turn.started_at <= added.at
    && (turn.ended_at === null || added.at < turn.ended_at));
  return matches.length === 1 && matches[0].origin.workflowRunId === workflowRunId ? ownerOf(matches) : unknown;
}

function piecesOf(db, { runId, turns }, filter, commits, link = null) {
  const pieces = new Map(readRows(db, 'pieces', { run_id: runId }).map(piece => [piece.id, piece]));
  const { events, plans, followUp, evidence, starts, findings } = history(db, runId, pieces);
  const uses = new Map();
  const rows = [];
  for (const piece of pieces.values()) {
    const { id, round } = piece;
    const item = evidence.get(id);
    const log = events.get(id) ?? [];
    const plan = plans.get(round);
    const roundTurns = turns.filter(entry => entry.turn.round === round);
    const entries = heldTurns(piece.kind === 'split' && plan ? [...log, plan] : log, roundTurns, starts, uses);
    if (piece.kind === 'split' || piece.status === 'dropped') continue;
    const added = item?.added;
    const created = added ?? plan ?? log.find(e => e.kind === 'claim');
    // Unclaimed work has no owner. Only a single workflow in this round can
    // identify it. Never export another workflow's paths to a filtered query.
    commits.set(runId + '/' + id, piece.merged_commit);
    if (link) {
      if (!item?.merged || internalRepair(piece) || followUp.has(round)) continue;
      rows.push({entries:[],result:{
        crewRunId:runId, workflowRunId:link.workflowRunId, round, pieceId:id, inherited:true,
        paths:item.by ? item.files : piece.paths, internal:false, followUp:false, originalIds:[],
        createdAt:created?.at ?? null, mergedAt:item.merged.at,
        owner:reviewedOwner(db,runId,log,link,item.merged), requester:null,
      }});
      continue;
    }
    const workflows = new Set((entries.length ? entries : roundTurns).map(entry => entry.origin.workflowRunId));
    const workflowRunId = workflows.size === 1 ? [...workflows][0] : null;
    if (filter !== null && workflowRunId !== filter) continue;
    rows.push({ entries, result: {
      crewRunId: runId, workflowRunId, round, pieceId: id, paths: item?.by ? item.files : piece.paths, internal: internalRepair(piece),
      followUp: followUp.has(round), originalIds: findings.has(id) ? [] : links(piece, item, evidence, pieces),
      ...(findings.has(id) && {attribution:{method:'reported',findings:findings.get(id)}}),
      createdAt: created?.at ?? null, mergedAt: item?.merged?.at ?? null,
      owner: workflows.size <= 1 ? ownerOf(entries, item?.by?.actor) : null,
      requester: requesterOf(piece, added, workflows.size === 1 ? roundTurns : [], workflowRunId),
    } });
  }
  return rows.map(({ entries, result }) => {
    const metrics = turnMetrics(entries.map(entry => entry.turn));
    const known = !link && metrics.closed && !metrics.unresolved && entries.every(entry => uses.get(entry) === 1);
    return { ...result, effortMs: known ? metrics.effortMs : null };
  });
}

function evidence(db, query, directory) {
  const pieces = [];
  const turns = [];
  if (db) {
    const runs = [...turnsByRun(db, query)];
    const commits = new Map();
    for (const run of runs) {
      pieces.push(...piecesOf(db, run, query.workflowRunId, commits));
      for (const { turn, origin } of run.turns) {
        if (query.workflowRunId === null || origin.workflowRunId === query.workflowRunId) turns.push(turn);
      }
    }
    const review = reviewFor(directory, query.workflowRunId);
    if (review) {
      const accepted = reviewedPredecessors(db,review,runs);
      for (const {runId,link} of accepted) {
        pieces.push(...piecesOf(db,{runId,turns:[]},query.workflowRunId,commits,link));
      }
      applyReviews(review,accepted,pieces,commits);
    }
  }
  const { costUsd, costTurns, closed, unresolved } = turnMetrics(turns);
  return { pieces, costUsd, costTurns, closed, unresolved };
}

export function quality(home, query, directory) {
  absolute(home, 'quality home');
  if (directory === undefined) directory = path.join(home, 'quality-reviews');
  absolute(directory, 'quality review directory');
  if (!Array.isArray(query)) {
    checkQuery(query);
    return readStore(home, db => evidence(db, query, directory));
  }
  demand(query.length >= 1 && query.length <= 10, 'quality batch requires 1 to 10 queries');
  const ids = new Set();
  for (const scope of query) {
    checkQuery(scope);
    demand(scope.workflowRunId !== null, 'quality batch requires workflowRunId');
    demand(!ids.has(scope.workflowRunId), 'quality batch requires distinct workflowRunIds');
    ids.add(scope.workflowRunId);
  }
  return readStore(home, db => query.map(scope => evidence(db, scope, directory)));
}
