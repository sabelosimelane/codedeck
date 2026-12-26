import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { insert, readRows, update } from '../src/board/rows.js';
import { dump, scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';
import { effortPage } from '../src/effort.js';

let run;
afterEach(() => {
  run?.close();
  run = undefined;
});

const workflowRunId = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const query = { page: 0, size: 10, direction: 'desc', crewRunId: null, workflowRunId };
const read = (changes = {}) => effortPage(run.home, { ...query, ...changes });
const forCrew = () => read({ crewRunId: run.runId, workflowRunId: null });
const origin = { workflowRunId, stepIndex: 0, attempt: 1, provider: 'claude', model: 'opus', effort: null };
const standalone = { workflowRunId: null, stepIndex: null, attempt: null };
function turn(number, seconds, outcome, meta = origin, fields = {}) {
  const row = {
    run_id: run.runId, round: 1, member_id: 'm1', number, started_at: new Date(0).toISOString(),
    ended_at: outcome === null ? null : new Date(seconds * 1000).toISOString(), exit_code: null, outcome,
    input_tokens: null, output_tokens: null, cost_usd: null, ...fields,
  };
  insert(run.db, 'turns', row);
  if (meta !== null) run.board.record(row.run_id, 'turn_origin', [row.round, row.member_id, number].join(':'), JSON.stringify(meta));
}

describe('Crew effort', () => {
  it('counts only closed turns toward effort and usage, keeping zero, missing data and failures distinct', () => {
    run = scriptedRun();
    turn(1, 10, 'ok', origin, { input_tokens: 2, output_tokens: 8, cost_usd: 0.5 });
    turn(2, 2, 'timed_out', origin, { input_tokens: 15 });
    turn(3, 3, 'failed', origin, { input_tokens: 0, output_tokens: 0, cost_usd: 0 });
    turn(4, 4, 'stopped');
    turn(5, 5, 'usage_limit');
    turn(6, 0, null, origin, { input_tokens: 3, output_tokens: 1, cost_usd: 1 });
    const before = dump(run.db);
    expect(read()).toEqual({
      asOf: expect.stringMatching(/^\d{4}-.*Z$/),
      page: { currentPage: 0, size: 10, totalElements: 1, totalPages: 1, hasNextPage: false },
      data: [{
        crewRunId: run.runId, round: 1, memberId: 'm1', ...origin, closed: 5, unresolved: 1,
        failed: 1, timedOut: 1, stopped: 1, limited: 1, effortMs: 24000, errorMs: 5000,
        tokens: 10, tokenTurns: 2, costUsd: 0.5, costTurns: 2,
      }],
    });
    expect(dump(run.db)).toEqual(before);
  });

  it('keeps historical, standalone, and other workflow turns out of the linked totals even in a shared Crew run', () => {
    run = scriptedRun();
    turn(1, 1, 'ok', null);
    turn(2, 2, 'ok', { ...origin, ...standalone });
    turn(3, 3, 'ok', { ...origin, workflowRunId: other });
    turn(4, 4, 'ok');
    expect(read().data).toMatchObject([{ ...origin, effortMs: 4000 }]);
    expect(forCrew().data).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...standalone, provider: null, model: null, effort: null, effortMs: 1000, tokens: null, costUsd: null }),
      expect.objectContaining({ ...standalone, provider: 'claude', model: 'opus', effort: null, effortMs: 2000 }),
      expect.objectContaining({ workflowRunId: other, effortMs: 3000 }),
      expect.objectContaining({ workflowRunId, effortMs: 4000 }),
    ]));
    expect(read({ crewRunId: other, workflowRunId: null }).data).toEqual([]);
  });

  it('groups by the full attribution and config across Crew runs, sorting before paging with deterministic ties', () => {
    run = scriptedRun();
    insert(run.db, 'crew_runs', { ...readRows(run.db, 'crew_runs')[0], id: other, status: 'finished' });
    turn(1, 11, 'failed');
    turn(2, 10, 'failed', { ...origin, attempt: 2 });
    turn(3, 9, 'failed', { ...origin, stepIndex: 2 });
    turn(4, 8, 'failed', { ...origin, model: 'sonnet' });
    turn(5, 7, 'failed', { ...origin, effort: 'high' });
    turn(1, 6, 'failed', origin, { round: 2 });
    turn(1, 1, 'failed', origin, { member_id: 'reporter' });
    turn(1, 1, 'failed', origin, { member_id: 'm2' });
    turn(1, 5, 'failed', origin, { run_id: other });
    expect(read().data.map(row => row.errorMs)).toEqual([11000, 10000, 9000, 8000, 7000, 6000, 5000, 1000, 1000]);
    expect(read({ size: 1, direction: 'asc' })).toMatchObject({
      data: [{ memberId: 'm2' }], page: { currentPage: 0, totalElements: 9, totalPages: 9, hasNextPage: true },
    });
    expect(read({ size: 1, direction: 'asc', page: 1 }).data[0].memberId).toBe('reporter');
    expect(read({ size: 1, page: 8 })).toMatchObject({ data: [{ memberId: 'reporter' }], page: { hasNextPage: false } });
    expect(read({ page: 2 }).data).toEqual([]);
    expect(forCrew().page.totalElements).toBe(8);
  });

  it('scopes turn reads to exact matching origin records', () => {
    run = scriptedRun();
    turn(1, 1, 'ok');
    turn(1, -1, 'failed', { ...origin, workflowRunId: other }, { run_id: other });
    run.board.record(other, 'comment', '1:m1:1', JSON.stringify(origin));
    expect(read().data).toMatchObject([{ effortMs: 1000 }]);
    expect(() => read({ workflowRunId: other })).toThrow(/ended_at/);
  });

  it('rejects duplicate or orphaned origin events', () => {
    run = scriptedRun();
    run.board.record(run.runId, 'turn_origin', '1:m1:1', JSON.stringify(origin));
    expect(read).toThrow(/turn_origin.*turn/);
    turn(1, 1, 'ok');
    expect(read).toThrow(/duplicate.*turn_origin/);
  });

  it('identifies invalid data during the workflow lookup without disclosing the detail', () => {
    run = scriptedRun();
    turn(1, 2, 'ok');
    update(run.db, 'events', { kind: 'turn_origin' }, { run_id: 'invalid' });
    expect(read).toThrow(/turn_origin run_id must be a UUID$/);
    update(run.db, 'events', { kind: 'turn_origin' }, { run_id: run.runId, detail: 'private' });
    expect(read).toThrow(/events row \d+: turn_origin detail must be JSON$/);
  });

  it('rejects malformed origins, stored field errors and reversed intervals without leaking content', () => {
    run = scriptedRun();
    turn(1, -1, 'ok');
    expect(read).toThrow(/turns.*ended_at/);
    update(run.db, 'events', { kind: 'turn_origin' }, { detail: 'private' });
    expect(forCrew).toThrow(/turn_origin.*JSON$/);
    update(run.db, 'events', { kind: 'turn_origin' }, { detail: JSON.stringify({ ...origin, provider: null }) });
    expect(forCrew).toThrow(/provider/);
  });

  it.each([
    ['page', -1], ['page', 100001], ['page', 0.5], ['size', 0], ['size', 101], ['size', '1'],
    ['direction', 'DESC'], ['workflowRunId', 'x'], ['crewRunId', [other]], ['workflowRunId', undefined],
    ['crewRunId', undefined], ['other', true],
  ])('rejects invalid %s %j before reading', (field, value) => {
    expect(() => effortPage('/unused', { ...query, [field]: value })).toThrow(field);
  });
  it('requires a home, a query and exactly one id', () => {
    expect(() => effortPage(null, query)).toThrow(/home/);
    expect(() => effortPage('/unused', null)).toThrow(/query/);
    expect(() => effortPage('/unused', { ...query, crewRunId: other })).toThrow(/exactly one/);
    expect(() => effortPage('/unused', { ...query, workflowRunId: null })).toThrow(/exactly one/);
  });

  it('serves the CLI without creating a missing store and refuses malformed commands', () => {
    run = scriptedRun();
    const home = run.folder.root;
    const invoke = (...args) => spawnSync(process.execPath, [BIN, 'effort', ...args],
      { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    expect(JSON.parse(invoke(JSON.stringify(query)).stdout)).toMatchObject({ data: [], page: { totalElements: 0 } });
    expect(existsSync(path.join(home, '.codedeck-crew'))).toBe(false);
    expect(invoke('private string').stderr).toMatch(/query must be JSON\s*$/);
    expect(invoke('{}', '{}').stderr).toMatch(/one query/);
  });
});
