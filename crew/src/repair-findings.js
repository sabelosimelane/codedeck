import { inheritedIds } from './ancestry.js';
import { Refused } from './board/errors.js';
import { changedFile, pathProblem } from './board/paths.js';
import { internalRepair, PATTERNS, readRows } from './board/rows.js';
import { demand, isObject } from './guard.js';
import { checkedOrigin } from './turn-origin.js';

const categories = ['product', 'test', 'policy', 'documentation', 'integration', 'scope', 'evidence', 'unclassified'];
const count = n => Number.isSafeInteger(n) && n > 0 && n <= 100;
function qualified(id) {
  if (typeof id !== 'string') return false;
  const [board, piece, ...extra] = id.split('/');
  return !extra.length && PATTERNS.uuid.test(board) && /^P[1-9]\d*$/.test(piece);
}

export function validateFinding(value, label) {
  demand(isObject(value) && Object.keys(value).length === 6, label + ' requires exactly six finding fields');
  const { category, checkId, revision, path, line, originalIds } = value;
  demand(categories.includes(category), label + '.category is invalid');
  demand(typeof checkId === 'string' && checkId.trim() && checkId.length <= 120 && !/[\x00-\x1f\x7f]/.test(checkId),
    label + '.checkId requires up to 120 printable characters');
  demand(typeof revision === 'string' && PATTERNS.git.test(revision), label + '.revision requires a full commit id');
  demand(changedFile(path) && !pathProblem(path) && !/^[a-z]:/i.test(path), label + '.path requires a repository file');
  demand(line === null || (Number.isSafeInteger(line) && line > 0), label + '.line requires a positive number or null');
  demand(Array.isArray(originalIds) && originalIds.length <= 30 && new Set(originalIds).size === originalIds.length
    && originalIds.every(qualified), label + '.originalIds requires up to 30 distinct board UUID/Pn references');
  demand(JSON.stringify(value).length <= 2000, label + ' exceeds the 2000 character event limit');
  return value;
}

export function validateFindings(values, label) {
  demand(Array.isArray(values) && count(values.length), label + ' requires 1 to 100 findings');
  const locations = new Set();
  for (const [i, value] of values.entries()) {
    const { checkId, revision, path, line } = validateFinding(value, label + '[' + i + ']');
    const location = JSON.stringify([checkId, revision, path, line]);
    demand(!locations.has(location), label + ' repeats a check location. List all originals in one finding.');
    locations.add(location);
  }
}

function parse(detail, label) {
  try {
    return JSON.parse(detail);
  } catch {
    throw new TypeError(label + ' requires JSON');
  }
}

// A board can be reused across workflows. Never offer a source from another
// workflow, even if its piece number exists and its path matches.
function workflows(events, pieces) {
  const byRound = new Map();
  for (const { kind, id, detail, subject } of events) {
    const pin = kind === 'claim' && detail !== '';
    if (!pin && kind !== 'turn_origin') continue;
    const { workflowRunId } = checkedOrigin(parse(detail, 'events row ' + id + ': ' + kind));
    if (pin && workflowRunId === null) continue;
    const round = pin ? pieces.get(subject)?.round : Number(subject.split(':')[0]);
    demand(Number.isSafeInteger(round) && round > 0, 'events row ' + id + ': invalid ' + kind + ' round');
    if (!byRound.has(round)) byRound.set(round, new Set());
    byRound.get(round).add(workflowRunId);
  }
  return byRound;
}

function eligible(db, runId, pieces, events, round, before) {
  const sources = new Map();
  const rounds = workflows(events.filter(e => e.id < before), pieces);
  const current = rounds.get(round);
  function collect(board, rows, log) {
    for (const event of log) {
      if (event.id >= before || event.kind !== 'merged') continue;
      const p = rows.get(event.subject);
      if (!p || p.kind === 'split' || p.status !== 'merged') continue;
      if (board === runId) {
        const previous = rounds.get(p.round);
        if (p.round > round || (current && current.size !== 1)) continue;
        if (p.round !== round && (current || previous)
          && !(current && previous?.size === 1 && current.has([...previous][0]))) continue;
      }
      sources.set(board + '/' + p.id, p);
    }
  }
  collect(runId, pieces, events);
  for (const board of inheritedIds(db, runId)) {
    const rows = readRows(db, 'pieces', { run_id: board });
    collect(board, new Map(rows.map(p => [p.id, p])), readRows(db, 'events', { run_id: board, kind: 'merged' }));
  }
  return sources;
}

function available(db, run) {
  const pieces = new Map(readRows(db, 'pieces', { run_id: run.id }).map(p => [p.id, p]));
  return eligible(db, run.id, pieces, readRows(db, 'events', { run_id: run.id }), run.round, Infinity);
}

export function reporterEvidence(db, run) {
  const originals = [];
  for (const [id, piece] of available(db, run)) {
    if (!internalRepair(piece)) originals.push({ id, revision: piece.merged_commit, round: piece.round });
  }
  return { revision: run.integration_commit, originals };
}

function checkOriginals(items, sources, label) {
  for (const item of items) {
    for (const id of item.originalIds) {
      if (!sources.has(id) || internalRepair(sources.get(id))) {
        throw new Refused(label + ' must name an earlier merged original in this board or its recorded predecessors');
      }
    }
  }
}

export function checkRepairLinks(db, run, given) {
  const sources = available(db, run);
  if (Object.hasOwn(given, 'findings')) {
    demand(!Object.hasOwn(given, 'repairs'), 'findings and repairs cannot be combined');
    validateFindings(given.findings, 'findings');
    if (given.findings.some(item => item.revision !== run.integration_commit)) {
      throw new Refused('findings revision must match the current integration. See crew status.');
    }
    checkOriginals(given.findings, sources, 'findings');
  } else {
    const ids = given.repairs;
    if (!Array.isArray(ids) || !ids.length || ids.length > 30 || new Set(ids).size !== ids.length
      || !ids.every(ref => typeof ref === 'string' && sources.has(run.id + '/' + ref))) {
      throw new Refused('repairs must name distinct, already merged pieces on this board.');
    }
  }
}

// A finding has its own bounded row. The count on the request prevents a
// truncated set of finding events from silently appearing fully attributed.
export function readFindings(db, runId, pieces, events) {
  const result = new Map();
  const pinned = new Set(events.filter(event => event.kind === 'piece_units').map(event => event.subject));
  for (let i = 0; i < events.length; i++) {
    const { kind, id, actor, subject, detail } = events[i];
    const label = 'events row ' + id + ': findings';
    demand(kind !== 'repair_finding', label + ' requires a preceding piece_add');
    if (kind === 'repair_of') demand(!result.has(subject), label + ' cannot also use repair_of');
    if (kind !== 'piece_add' || detail === '') continue;
    const header = parse(detail, label);
    // Ordinary additions have a cause only. Historical findings predate
    // immutable units and included a count without the new cause.
    if (isObject(header) && Object.hasOwn(header, 'classification') && !Object.hasOwn(header, 'findingCount')) continue;
    const piece = pieces.get(subject);
    const hasCause = pinned.has(subject);
    demand(isObject(header) && Object.keys(header).length === (hasCause ? 2 : 1)
      && Object.hasOwn(header, 'attribution') === hasCause && count(header.findingCount)
      && actor === 'reporter' && piece?.created_by === actor && !result.has(subject), label + ' requires a reporter request and count');
    const items = [];
    for (let j = 0; j < header.findingCount; j++) {
      const row = events[++i];
      demand(row?.kind === 'repair_finding' && row.subject === subject && row.actor === actor && row.run_id === runId,
        label + ' requires all its finding events');
      items.push(parse(row.detail, 'events row ' + row.id + ': finding'));
    }
    validateFindings(items, label);
    checkOriginals(items, eligible(db, runId, pieces, events, piece.round, id), label);
    result.set(subject, items);
  }
  return result;
}
