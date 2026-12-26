import { PATTERNS, readRows } from './board/rows.js';
import { turnsByRun } from './effort.js';
import { demand, integer, isObject } from './guard.js';
import { eventData } from './board/accountability.js';
import { checkedLink, checkedOrigin } from './turn-origin.js';

const gitId = id => typeof id === 'string' && PATTERNS.git.test(id);
const turnsOf = (db, crewRunId) => turnsByRun(db, { crewRunId, workflowRunId: null }).next().value.turns;
// A claim is recorded before its first turn. A conflicting pin rules
// out a handoff even when that turn never started.
export function linkedClaims(db, runId) {
  return readRows(db, 'events', { run_id: runId, kind: 'claim' })
    .filter(event => event.detail !== '')
    .map(event => checkedOrigin(eventData(event)))
    .filter(origin => origin.workflowRunId !== null);
}

function sameStep(db, runId, turns, link) {
  const matches = origin => origin.workflowRunId === link.workflowRunId && origin.stepIndex === link.stepIndex;
  return turns.length > 0 && turns.every(({ origin }) => matches(origin)) && linkedClaims(db, runId).every(matches);
}

// A matching path or tree alone says nothing about authorship. The coordinator
// must have applied this integration commit, with actual merged work, before
// the next board captured exactly that tree. Evidence survives Git cleanup.
function applied(db, run) {
  const events = readRows(db, 'events', { run_id: run.id, kind: 'applied_tree', subject: run.integration_commit });
  for (const e of events) {
    demand(e.actor === 'service' && gitId(e.detail) && e.detail === run.last_applied_tree,
      'events row ' + e.id + ': applied_tree requires the matching integration tree from the service');
  }
  return events.length > 0 && readRows(db, 'pieces', { run_id: run.id, status: 'merged' })
    .some(piece => piece.kind !== 'split' && piece.merged_commit !== null);
}

export function recordHandoff(db, run, link, record) {
  checkedLink(link);
  const matches = [];
  for (const previous of readRows(db, 'crew_runs', { run_worktree: run.run_worktree, git_dir: run.git_dir,
    status: 'finished', last_applied_tree: run.last_applied_tree })) {
    if (!applied(db, previous)) continue;
    const turns = turnsOf(db, previous.id);
    if (!sameStep(db, previous.id, turns, link)) continue;
    const previousAttempt = Math.max(...turns.map(({ origin }) => origin.attempt));
    if (previousAttempt <= link.attempt) matches.push({ previous, previousAttempt });
  }
  if (matches.length !== 1) return;
  const [{ previous, previousAttempt }] = matches;
  record(run.id, 'inherited_board', previous.id, JSON.stringify({
    ...link, previousAttempt, commit: previous.integration_commit, baseTree: run.last_applied_tree,
  }));
}

function handoff(db, successorId) {
  const events = readRows(db, 'events', { run_id: successorId, kind: 'inherited_board' });
  if (!events.length) return null;
  const [{ actor, id, subject: runId, detail }] = events;
  const label = 'events row ' + id + ': inherited_board ';
  demand(events.length === 1, label + 'duplicate handoff');
  demand(actor === 'service', label + 'must be recorded by the service');
  demand(PATTERNS.uuid.test(runId) && runId !== successorId, label + 'requires a distinct predecessor UUID');
  let value;
  try {
    value = JSON.parse(detail);
  } catch {
    throw new Error(label + 'must be JSON');
  }
  demand(isObject(value) && Object.keys(value).length === 6, label + 'requires six fields');
  const { workflowRunId, stepIndex, attempt, previousAttempt, commit, baseTree } = value;
  const link = checkedLink({ workflowRunId, stepIndex, attempt });
  integer(previousAttempt, label + 'previousAttempt', 1, attempt);
  demand(gitId(commit), label + 'requires an integration commit');
  demand(gitId(baseTree), label + 'requires a baseTree');
  const [old] = readRows(db, 'crew_runs', { id: runId });
  const [current] = readRows(db, 'crew_runs', { id: successorId });
  demand(old?.status === 'finished' && current?.git_dir === old.git_dir && current.run_worktree === old.run_worktree
    && old.integration_commit === commit && old.last_applied_tree === baseTree && applied(db, old),
  label + 'must match the applied integration');
  return { link, previousAttempt, edge: { runId, successorId, commit, baseTree } };
}

// A later brief can reuse a board. Recheck both endpoints before sharing
// anything with a workflow report or accepting a cross-board repair.
function confirmed(db, { link, previousAttempt, edge }, before, after) {
  return sameStep(db, edge.runId, before, link) && sameStep(db, edge.successorId, after, link)
    && Math.max(...before.map(({ origin }) => origin.attempt)) === previousAttempt
    && after.some(({ origin }) => origin.attempt === link.attempt);
}

export function predecessors(db, workflowRunId, runs) {
  const byId = new Map(runs.map(({ runId, turns }) => [runId, turns]));
  const edges = [];
  for (const [id, turns] of byId) {
    const entry = handoff(db, id);
    if (entry && entry.link.workflowRunId === workflowRunId && byId.has(entry.edge.runId)
      && confirmed(db, entry, byId.get(entry.edge.runId), turns)) edges.push(entry.edge);
  }
  return edges;
}

export function inheritedIds(db, successorId) {
  const ids = new Set();
  let id = successorId;
  let turns;
  for (let entry = handoff(db, id); entry; entry = handoff(db, id)) {
    const before = turnsOf(db, entry.edge.runId);
    if (!confirmed(db, entry, before, turns ?? turnsOf(db, id))) break;
    id = entry.edge.runId;
    demand(id !== successorId && !ids.has(id), 'inherited_board must not contain a cycle');
    ids.add(id);
    turns = before;
  }
  return ids;
}
