import path from 'node:path';
import { readProofs } from './board/repair-proof.js';
import { issueHistory } from './board/repair-issues.js';
import { readFindings } from './repair-findings.js';
import { applyReviews, reviewedOwner, reviewedPredecessors, reviewFor } from './quality-review.js';
import { changedFile, touches } from './board/paths.js';
import { MOST_PIECES } from './board/plan.js';
import { changedRange, eventData, readAttribution } from './board/accountability.js';
import { internalRepair, PATTERNS, readRows } from './board/rows.js';
import { turnsByRun } from './effort.js';
import { absolute, demand, isObject } from './guard.js';
import { readStore, turnMetrics } from './performance.js';
import { checkedOrigin } from './turn-origin.js';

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
  const changedBriefs = new Map();
  const amended = new Set();
  const followUp = new Set();
  let round = 1;
  const journal = readRows(db, 'events', { run_id: runId });
  const issues = issueHistory(journal, pieces);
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
      const legacy = /^([1-9]\d*) pieces$/.exec(detail);
      const pin = legacy ? { count: Number(legacy[1]) } : eventData(event);
      demand(isObject(pin) && Number.isSafeInteger(pin.count) && pin.count >= 1 && pin.count <= MOST_PIECES
        && (legacy || (Object.keys(pin).length === 2 && (pin.turn === null || (Number.isSafeInteger(pin.turn) && pin.turn > 0)))),
      label + ' requires the piece count and planner turn');
      // Two decisions for the same split cannot establish one planner.
      plans.set(round, plans.has(round) ? null : { ...event, ...pin });
    } else if (kind === 'brief_changed') {
      if (!changedBriefs.has(round)) changedBriefs.set(round, []);
      changedBriefs.get(round).push(id);
    } else if (kind === 'piece_amend' && /(?:^|, )(?:covers|paths)(?:,|$)/.test(detail)) {
      amended.add(subject);
    } else if (['claim', 'merged', 'release'].includes(kind)) {
      demand(PATTERNS.piece.test(subject), `events row ${id}: ${kind} requires a piece`);
      if (kind === 'claim') demand(PATTERNS.member.test(event.actor) && event.actor !== 'reporter',
        `events row ${id}: claim requires a builder member`);
      if (kind === 'claim' && detail !== '') event.assignment = checkedOrigin(eventData(event));
      if (!events.has(subject)) events.set(subject, []);
      events.get(subject).push(event);
    }
    if (!['piece_units', 'piece_add', 'repair', 'repair_of', 'merged', 'merged_by', 'merged_path', 'submitted', 'changed_lines'].includes(kind)) continue;
    const piece = pieces.get(subject);
    demand(piece && piece.kind !== 'split', label + ' must reference a work or repair piece');
    if (!evidence.has(subject)) evidence.set(subject, { files: [], originalIds: [], changes: [] });
    const item = evidence.get(subject);
    if (kind === 'piece_units') {
      const units = eventData(event);
      demand(!item.units && !item.added && actor === piece.created_by && Array.isArray(units)
        && (piece.kind === 'repair' ? !units.length : units.length > 0) && units.length <= 1000
        && units.every(unit => typeof unit === 'string' && PATTERNS.unit.test(unit)) && new Set(units).size === units.length,
      label + ' requires distinct original units');
      item.units = units;
    } else if (kind === 'piece_add' || kind === 'repair') {
      demand(!item.added && actor === piece.created_by, label + ' must identify the creator');
      demand((kind === 'repair') === (actor === 'service' && piece.kind === 'repair'), label + ' must identify the repair source');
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
        demand(!item.submitted && item.by?.actor === actor && changedFile(detail), label + ' requires a changed file from the submitting member');
        item.files.push(detail);
      } else if (kind === 'submitted') {
        demand(!item.submitted && item.by?.actor === actor && PATTERNS.git.test(detail), label + ' requires the submitting member and commit');
        item.submitted = event;
      } else if (kind === 'changed_lines') {
        demand(item.submitted?.actor === actor, label + ' must match a submission');
        item.changes.push(changedRange(eventData(event), item.files, label));
      } else {
        demand(actor === 'service', label + ' must be recorded by the service');
        if (detail.startsWith('{')) {
          const delivery = eventData(event);
          demand(item.submitted && isObject(delivery) && Object.keys(delivery).length === 2
            && typeof delivery.parentCommit === 'string' && PATTERNS.git.test(delivery.parentCommit)
            && delivery.count === item.changes.length, label + ' requires the integration parent and changed line count');
          item.parentCommit = delivery.parentCommit;
        } else {
          // Older deliveries recorded just the range count or no submission.
          demand(item.submitted ? detail === String(item.changes.length) : detail === '',
            label + ' must match its recorded submission and changed line count');
        }
        demand(!item.by || (String(item.files.length) === item.by.detail && new Set(item.files).size === item.files.length),
          label + ' requires all distinct changed files');
        item.merged = event;
      }
    }
  }
  for (const [id, item] of evidence) {
    const piece = pieces.get(id);
    if (item.units && (piece.created_by === 'reporter' || piece.kind === 'repair')) {
      demand(item.added, 'events for ' + id + ' require repair attribution');
      item.attribution = readAttribution(item.added, item.units, item.originalIds, findings.get(id));
    } else if (item.added) {
      demand(item.added.detail === '' || findings.has(id), 'events row ' + item.added.id + ': unexpected repair attribution');
    }
    if (item.by) {
      const last = events.get(id).findLast(event => event.kind === 'claim' || event.kind === 'release');
      demand(item.merged && last?.kind === 'claim' && last.actor === item.by.actor && last.id < item.by.id,
        'events row ' + item.by.id + ': merged_by must match the final claim and merge');
    }
  }
  const proofs = readProofs(journal,pieces,evidence);
  return { events, plans, followUp, proofs, evidence, starts, findings, issues, changedBriefs, amended };
}

// Earlier reporters sometimes identified the source explicitly at the start of their goal.
// Require the exact file in both sets and a completed merge at the time of the request.
function links(piece, item, evidence, pieces) {
  if (item?.attribution || item?.originalIds.length) return item.originalIds;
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
  const firstClaim = events.find(event => event.kind === 'claim');
  let submitted = [];
  const first = firstClaim?.assignment ? { actor: firstClaim.actor, origin: firstClaim.assignment } : null;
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
      // A claim can precede dispatch. The first matching turn proves the
      // workflow for boards that did not yet know the link at claim time.
      if (first && claim === firstClaim && !first.origin.workflowRunId && entry.origin.workflowRunId) {
        const { workflowRunId, stepIndex, attempt } = entry.origin;
        first.origin = { ...first.origin, workflowRunId, stepIndex, attempt };
      }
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
  return { entries: submitted, first };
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

// An omitted workstream is a split decision only when nothing assigned
// before the request already covered it. B1 represents the whole brief.
function planningOrigin(piece, pieces, journal, turns, workflowRunId) {
  const { id, round } = piece;
  const { evidence, plans, events, starts, findings, issues, amended, changedBriefs } = journal;
  const item = evidence.get(id);
  const plan = plans.get(round);
  if (piece.created_by !== 'reporter' || item?.attribution?.classification !== 'missing'
    || item.attribution.checkId !== null || item.originalIds.length || findings.has(id) || amended.has(id)
    || !workflowRunId || !plan || plan.turn === null || plan.id >= item.added.id
    || changedBriefs.get(round)?.some(seq => seq > plan.id && seq < item.added.id)) return;

  // A later fixing turn can identify a different workflow from the one
  // that requested the omission. Require a single workflow up to the request.
  if (turns.some(({ subject, origin }) => starts.get(subject) < item.added.id
    && origin.workflowRunId !== workflowRunId)) return;
  const split = pieces.get(plan.subject);
  const claim = events.get(plan.subject)?.at(-1);
  if (split?.kind !== 'split' || split.round !== round || split.status !== 'merged'
    || claim?.kind !== 'claim' || claim.actor !== plan.actor || claim.id >= plan.id) return;
  // Before the turn number was stored, only an unambiguous open interval
  // with a recorded origin can establish the actor's identity.
  const candidates = turns.filter(({ turn, subject }) => turn.member_id === plan.actor
    && starts.get(subject) < plan.id && turn.started_at <= plan.at
    && (plan.turn === undefined ? turn.ended_at === null || turn.ended_at > plan.at
      : turn.number === plan.turn && (turn.ended_at === null || turn.ended_at >= plan.at)));
  if (candidates.length !== 1) return;
  const { origin } = candidates[0];
  if (origin.workflowRunId !== workflowRunId || (claim.assignment &&
    ['provider', 'model', 'workflowRunId', 'stepIndex', 'attempt'].some(field => claim.assignment[field] !== origin[field]))) return;

  const requested = issues.links.get(id);
  const paths = [...piece.paths, ...item.files];
  let planned = 0;
  for (const prior of pieces.values()) {
    if (prior.kind !== 'work' || prior.round !== round) continue;
    const earlier = evidence.get(prior.id);
    if (earlier?.added?.id >= item.added.id) continue;
    if (!earlier?.added) {
      if (prior.created_by !== plan.actor) return;
      planned++;
    }
    if (amended.has(prior.id)) return;
    const assigned = issues.links.get(prior.id);
    if (requested && assigned?.activity === requested.activity && assigned.issueIds.some(key => requested.issueIds.includes(key))) return;
    if ((earlier?.units ?? prior.covers).some(unit => unit !== 'B1' && item.units.includes(unit))) return;
    const files = earlier?.merged?.id < item.added.id ? earlier.files : [];
    if ([...prior.paths, ...files].some(path => paths.some(target => touches(path, target)))) return;
  }
  if (planned === plan.count) return { pieceId: split.id, owner: ownerOf(candidates) };
}

function piecesOf(db, { runId, turns }, filter, commits, link = null) {
  const pieces = new Map(readRows(db, 'pieces', { run_id: runId }).map(piece => [piece.id, piece]));
  const journal = history(db, runId, pieces);
  const { events, plans, followUp, evidence, starts, findings, issues } = journal;
  const uses = new Map();
  const rows = [];
  for (const piece of pieces.values()) {
    const { id, round } = piece;
    const item = evidence.get(id);
    const log = events.get(id) ?? [];
    const plan = plans.get(round);
    const roundTurns = turns.filter(entry => entry.turn.round === round);
    const { entries, first } = heldTurns(piece.kind === 'split' && plan ? [...log, plan] : log, roundTurns, starts, uses);
    if (piece.kind === 'split' || piece.status === 'dropped') continue;
    const added = item?.added;
    const created = added ?? plan ?? log.find(e => e.kind === 'claim');
    // Unclaimed work has no owner. Only a single workflow in this round can
    // identify it. Never export another workflow's paths to a filtered query.
    commits.set(runId + '/' + id, piece.merged_commit);
    const parent = item?.parentCommit && { parentCommit: item.parentCommit };
    if (link) {
      if (!item?.merged || internalRepair(piece) || followUp.has(round)) continue;
      rows.push({entries:[],result:{
        crewRunId:runId, workflowRunId:link.workflowRunId, round, pieceId:id, inherited:true,
        paths:item.by ? item.files : piece.paths, internal:false, followUp:false, originalIds:[],
        createdAt:created?.at ?? null, mergedAt:item.merged.at,
        units:item.units ?? piece.covers, commit:piece.merged_commit, ...parent, changes:item.changes, initialOwner:null, attribution:null,
        owner:reviewedOwner(db,runId,log,link,item.merged), requester:null,
      }});
      continue;
    }
    const assignment = log.findLast(event => event.kind === 'claim')?.assignment;
    const workflows = !entries.length && assignment?.workflowRunId
      ? new Set([assignment.workflowRunId])
      : new Set((entries.length ? entries : roundTurns).map(entry => entry.origin.workflowRunId));
    const pin = issues.rounds.get(round);
    if (pin) {
      demand(followUp.has(round), 'Repair issues require follow_up scope for ' + id);
      demand([...workflows].every(flow => flow === pin.workflowRunId), 'Conflicting repair issue workflow for ' + id);
      workflows.add(pin.workflowRunId);
    }
    const workflowRunId = workflows.size === 1 ? [...workflows][0] : null;
    if (filter !== null && workflowRunId !== filter) continue;
    const planOrigin = planningOrigin(piece, pieces, journal, roundTurns, workflowRunId);
    const initialOwner = first && workflows.size <= 1 && first.origin.workflowRunId === workflowRunId
      ? ownerOf([{ turn: { member_id: first.actor }, origin: first.origin }]) : null;
    rows.push({ entries, result: {
      crewRunId: runId, workflowRunId, round, pieceId: id, paths: item?.by ? item.files : piece.paths, internal: internalRepair(piece),
      followUp: followUp.has(round), originalIds: findings.has(id) ? [] : links(piece, item, evidence, pieces),
      units: item?.units ?? piece.covers, commit: piece.merged_commit, ...parent, changes: item?.changes ?? [],
      attribution: item?.attribution ?? null, initialOwner,
      ...issues.links.get(id),
      ...(journal.proofs.has(id) && { proof:journal.proofs.get(id) }),
      ...(planOrigin && { planOrigin }),
      ...(findings.has(id) && {findingEvidence:{method:'reported',findings:findings.get(id)}}),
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
  const groups = new Map();
  if (db) {
    const runs = [...turnsByRun(db, query)];
    const commits = new Map();
    for (const run of runs) {
      pieces.push(...piecesOf(db, run, query.workflowRunId, commits));
      for (const { turn, origin } of run.turns) {
        const { workflowRunId, stepIndex, attempt, provider, model } = origin;
        if (query.workflowRunId !== null && workflowRunId !== query.workflowRunId) continue;
        // Count each selected turn once, including reporting and turns shared by several pieces.
        turns.push(turn);
        const identity = { crewRunId: run.runId, workflowRunId, stepIndex, attempt, memberId: turn.member_id, provider, model };
        const key = JSON.stringify(identity);
        if (!groups.has(key)) groups.set(key, { identity, entries: [] });
        groups.get(key).entries.push(turn);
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
  const timing = Array.from(groups.values(), ({ identity, entries }) => {
    const { effortMs, closed, unresolved } = turnMetrics(entries);
    return { ...identity, effortMs, closed, unresolved };
  });
  return { pieces, timing, costUsd, costTurns, closed, unresolved };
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
