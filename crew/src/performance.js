/** One consistent, read-only snapshot. Never open the writer, migrate or create a missing store. */
import { statSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { readRows, readRunPage, RUN_STATUS } from './board/rows.js';
import { absolute, demand, integer, isObject } from './guard.js';

// Sweep half-open intervals. A reporter adds to cost and active time, never to builder concurrency.
// Track counts by member so even two overlapping records for one developer cannot suggest a pair.
function timing(turns) {
  const edges = [];
  let effortMs = 0;
  let errorMs = 0;
  for (const turn of turns) {
    const start = Date.parse(turn.started_at);
    const end = Date.parse(turn.ended_at);
    demand(end >= start, `turns ${turn.run_id}/${turn.round}/${turn.member_id}/${turn.number}: ended_at precedes started_at`);
    if (end === start) continue;
    effortMs += end - start;
    if (turn.outcome === 'failed' || turn.outcome === 'timed_out') errorMs += end - start;
    edges.push([start, 1, turn.member_id], [end, -1, turn.member_id]);
  }
  const open = new Map();
  let previous = 0;
  let activeMs = 0;
  let parallelMs = 0;
  let peak = 0;
  for (const [at, change, member] of edges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const builders = open.size - Number(open.has('reporter'));
    if (open.size) activeMs += at - previous;
    if (builders >= 2) parallelMs += at - previous;
    peak = Math.max(peak, builders);
    previous = at;
    const count = (open.get(member) ?? 0) + change;
    if (count === 0) open.delete(member);
    else open.set(member, count);
  }
  return { activeMs, effortMs, errorMs, parallelMs, peak };
}

export function internalRepair(piece) {
  return piece.status !== 'dropped' && (piece.kind === 'repair' || piece.created_by === 'reporter');
}

function summarize(db, run) {
  const rows = table => readRows(db, table, { run_id: run.id });
  const pieces = rows('pieces').filter(piece => piece.kind !== 'split');
  const events = rows('events');
  const count = kind => events.filter(event => event.kind === kind).length;
  return {
    id: run.id, phase: run.phase_heading, status: run.status, staffing: run.profile.staffing,
    createdAt: run.created_at, rounds: run.round,
    pieces: pieces.length, merged: pieces.filter(piece => piece.status === 'merged').length,
    repairs: pieces.filter(internalRepair).length,
    releases: count('release'), conflicts: count('update_conflict'), checkFailures: count('check_failed'),
    reopenings: count('reopened'), finishRefusals: count('finish_refused'),
    ...turnMetrics(rows('turns')),
  };
}

export function turnMetrics(turns) {
  const closed = turns.filter(turn => turn.ended_at !== null);
  const outcomes = outcome => closed.filter(turn => turn.outcome === outcome).length;
  const usage = closed.filter(turn => turn.input_tokens !== null && turn.output_tokens !== null);
  const costs = closed.filter(turn => turn.cost_usd !== null);
  return {
    closed: closed.length, unresolved: turns.length - closed.length,
    failed: outcomes('failed'), timedOut: outcomes('timed_out'), stopped: outcomes('stopped'), limited: outcomes('usage_limit'),
    ...timing(closed),
    tokens: usage.length ? usage.reduce((n, t) => n + t.input_tokens + t.output_tokens, 0) : null,
    tokenTurns: usage.length,
    costUsd: costs.length ? costs.reduce((n, t) => n + t.cost_usd, 0) : null,
    costTurns: costs.length,
  };
}

export function performancePage(home, query) {
  checkPage(home, query, 'performance');
  demand(query.status === null || RUN_STATUS.includes(query.status), 'status must be a run status or null');
  demand(Object.keys(query).length === 4, 'performance query must have no other fields');
  return readSnapshot(home, query, db => {
    const { total, runs } = readRunPage(db, query);
    return { total, data: runs.map(run => summarize(db, run)) };
  });
}

export function checkPage(home, query, command) {
  absolute(home, `${command} home`);
  demand(isObject(query), `${command} query must be an object`);
  const { page, size, direction } = query;
  integer(page, 'page', 0, 100000);
  integer(size, 'size', 1, 100);
  demand(['asc', 'desc'].includes(direction), 'direction must be asc or desc');
}

export function readSnapshot(home, { page, size }, select) {
  function snapshot(db) {
    const { total, data } = db ? select(db) : { total: 0, data: [] };
    const totalPages = Math.ceil(total / size);
    return {
      asOf: new Date().toISOString(),
      data,
      page: { currentPage: page, size, totalElements: total, totalPages, hasNextPage: page + 1 < totalPages },
    };
  }
  return readStore(home, snapshot);
}

export function readStore(home, snapshot) {
  const file = path.join(home, 'crew.db');
  if (!statSync(file, { throwIfNoEntry: false })) return snapshot(null);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return db.transaction(() => snapshot(db))();
  } finally {
    db.close();
  }
}
