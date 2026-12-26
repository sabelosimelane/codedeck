import { demand, isObject } from '../guard.js';
import { checkedLink } from '../turn-origin.js';
import { eventData } from './accountability.js';
import { Refused } from './errors.js';
import { PATTERNS, readRows } from './rows.js';

export const activities = ['implementation', 'test', 'documentation', 'evidence'];
const validId = id => typeof id === 'string' && PATTERNS.sha256.test(id);
const validCheck = id => typeof id === 'string' && (id === '@remaining-tasks' || /^[a-zA-Z0-9_.:#-]{1,256}$/.test(id));
const count = n => Number.isSafeInteger(n) && n > 0;

// The dispatch line is reserved only inside a workflow brief. Quoted or
// indented examples and the body of a standalone brief are never declarations.
function declarations(brief, link) {
  const issues = new Map();
  if (link === null) return issues;
  for (const line of brief.split(/\r?\n/)) {
    if (!/^REPAIR_ISSUE(?:\s|$)/.test(line)) continue;
    const [, issueId, checkId, ...extra] = line.split(' ');
    if (!validId(issueId) || !validCheck(checkId) || extra.length || issues.has(issueId)) {
      throw new Refused('REPAIR_ISSUE requires a distinct lowercase SHA-256 issue ID and a canonical check ID.');
    }
    issues.set(issueId, checkId);
  }
  return issues;
}

export const validIssueIds = ids => Array.isArray(ids) && ids.length > 0
  && new Set(ids).size === ids.length && [...ids].every(validId);

export function issueProblem(value) {
  if (!Object.hasOwn(value, 'issueIds') && !Object.hasOwn(value, 'activity')) return null;
  const { issueIds, activity } = value;
  if (!validIssueIds(issueIds)) {
    return 'issueIds requires distinct lowercase SHA-256 issue IDs';
  }
  if (!activities.includes(activity)) return 'activity must be implementation, test, documentation or evidence';
  return null;
}

// Keep individual records below the event size limit. Counts and adjacency
// prevent a truncated journal from silently reducing coverage.
function readRounds(events) {
  const rounds = new Map();
  for (let i = 0; i < events.length; i++) {
    const row = events[i];
    const label = 'events row ' + row.id + ': repair issues';
    demand(row.kind !== 'repair_issue', label + ' require a preceding round');
    if (row.kind !== 'repair_round') continue;
    const round = Number(row.subject);
    const header = eventData(row);
    demand(row.actor === 'service' && count(round) && String(round) === row.subject && !rounds.has(round)
      && isObject(header) && Object.keys(header).length === 2 && count(header.count)
      && typeof header.workflowRunId === 'string' && PATTERNS.uuid.test(header.workflowRunId),
    label + ' require a distinct service round, workflow and count');
    const issues = new Map();
    for (let j = 0; j < header.count; j++) {
      const event = events[++i];
      demand(event?.kind === 'repair_issue' && event.subject === row.subject && event.actor === 'service'
        && event.run_id === row.run_id, label + ' require all declared issues');
      const value = eventData(event);
      demand(isObject(value) && Object.keys(value).length === 2 && validId(value.issueId) && validCheck(value.checkId)
        && !issues.has(value.issueId), label + ' require distinct IDs and valid checks');
      issues.set(value.issueId, value.checkId);
    }
    rounds.set(round, { workflowRunId: header.workflowRunId, issues });
  }
  return rounds;
}

export function roundIssues(db, run) {
  return readRounds(readRows(db, 'events', { run_id: run.id, subject: String(run.round) })).get(run.round);
}

export function pinIssues(db, run, brief, link, event) {
  const next = declarations(brief, link);
  const prior = roundIssues(db, run);
  if (prior) {
    if (link === null || checkedLink(link).workflowRunId !== prior.workflowRunId ||
      (next.size && (next.size !== prior.issues.size || [...next].some(([id, check]) => prior.issues.get(id) !== check)))) {
      throw new Refused('The workflow and repair issues are pinned. Start a new round to change them.');
    }
    return;
  }
  if (!next.size) return;
  const { workflowRunId } = checkedLink(link);
  if (run.scope !== null) throw new Refused('New repair issues need a new round after planning.');
  const write = (kind, value) => event(run.id, 'service', kind, String(run.round), JSON.stringify(value));
  write('repair_round', { workflowRunId, count: next.size });
  for (const [issueId, checkId] of next) write('repair_issue', { issueId, checkId });
}

export function checkIssues(pin, piece) {
  const problem = issueProblem(piece);
  if (problem) throw new Refused(problem);
  if (pin && !piece.issueIds) throw new Refused('Every piece needs issueIds and activity. See repairIssues in crew status.');
  if (piece.issueIds?.some(id => !pin?.issues.has(id))) throw new Refused('Use only issueIds declared for this round.');
}

export function requireCoverage(pin, entries) {
  if (!pin) return;
  const covered = new Set(entries.flatMap(piece => piece.issueIds));
  if ([...pin.issues.keys()].some(id => !covered.has(id))) throw new Refused('Every declared repair issue needs a piece.');
}

export function recordIssues(piece, input, event) {
  if (!input.issueIds) return;
  const write = (kind, detail) => event(piece.run_id, piece.created_by, kind, piece.id, detail);
  write('piece_activity', JSON.stringify({ activity: input.activity, count: input.issueIds.length }));
  for (const id of input.issueIds) write('piece_issue', id);
}

export function issueHistory(events, pieces) {
  const rounds = readRounds(events);
  const links = new Map();
  for (let i = 0; i < events.length; i++) {
    const row = events[i];
    const label = 'events row ' + row.id + ': piece issues';
    demand(row.kind !== 'piece_issue', label + ' require a preceding activity');
    if (row.kind !== 'piece_activity') continue;
    const header = eventData(row);
    const piece = pieces.get(row.subject);
    const pin = rounds.get(piece?.round);
    demand(pin && piece.kind === 'work' && row.actor === piece.created_by && !links.has(piece.id)
      && events[i-1]?.kind === 'piece_units' && events[i-1].subject === piece.id
      && isObject(header) && Object.keys(header).length === 2 && activities.includes(header.activity) && count(header.count),
    label + ' require one activity and count from the creator');
    const ids = new Set();
    for (let j = 0; j < header.count; j++) {
      const event = events[++i];
      demand(event?.kind === 'piece_issue' && event.actor === row.actor && event.subject === piece.id
        && event.run_id === row.run_id && pin.issues.has(event.detail) && !ids.has(event.detail),
      label + ' require distinct declared IDs');
      ids.add(event.detail);
    }
    links.set(piece.id, { issueIds: [...ids], activity: header.activity });
  }
  const active = new Map();
  for (const piece of pieces.values()) {
    if (!rounds.has(piece.round)) continue;
    if (piece.kind === 'work') demand(links.has(piece.id), 'Missing repair issue links for ' + piece.id);
    if (piece.kind === 'split' && piece.status !== 'merged') continue;
    if (!active.has(piece.round)) active.set(piece.round, []);
    if (piece.kind === 'work' && piece.status !== 'dropped') active.get(piece.round).push(links.get(piece.id));
  }
  for (const [round, entries] of active) requireCoverage(rounds.get(round), entries);
  return { rounds, links };
}
