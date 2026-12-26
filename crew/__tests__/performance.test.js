import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { insert, readRows, update } from '../src/board/rows.js';
import { planned, scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';
import { performancePage } from '../src/performance.js';

let run;
afterEach(() => {
  run?.close();
  run = undefined;
});
const query = { page: 0, size: 10, direction: 'desc', status: null };
const read = (changes = {}) => performancePage(run.home, { ...query, ...changes });
const minute = 60000;
const at = n => new Date(Date.UTC(2026, 1, 1, 10, n)).toISOString();
function turn(member, number, start, end, outcome, usage = {}) {
  insert(run.db, 'turns', {
    run_id: run.runId, round: 1, member_id: member, number, started_at: at(start),
    ended_at: end === null ? null : at(end), exit_code: null, outcome,
    input_tokens: null, output_tokens: null, cost_usd: null, ...usage,
  });
}

describe('Crew performance snapshot', () => {
  it('separates wall time, builder overlap, effort, failure time and unknowns across rounds', () => {
    run = scriptedRun();
    run.split([planned('form', ['T1'], ['src/form/']), planned('check', ['T2'], ['src/check/'])]);
    update(run.db, 'pieces', { id: 'P1' }, { status: 'merged', summary: 'done', merged_commit: 'a'.repeat(40) });
    run.board.addRepair(run.runId, 'private details', { passed: false, command: 'npm test', ended: 'exit code 1', output: 'failure' });
    for (const kind of ['release', 'check_failed', 'check_failed', 'finish_refused', 'update_conflict', 'reopened']) {
      run.board.record(run.runId, kind, 'x', 'private details');
    }
    update(run.db, 'crew_runs', { id: run.runId }, { round: 2 });
    turn('m1', 1, 0, 5, 'ok', { input_tokens: 70, output_tokens: 10, cost_usd: 0.25 });
    turn('m2', 1, 2, 6, 'timed_out');
    turn('m1', 2, 5, 8, 'failed', { input_tokens: 20 });
    turn('reporter', 1, 6, 9, 'ok', { cost_usd: 0 });
    turn('m2', 2, 10, 11, 'stopped');
    turn('m1', 1, 11, 12, 'usage_limit', { round: 2 });
    turn('m1', 2, 12, null, null, { round: 2 });
    const result = read();
    expect(result.data).toEqual([{
      id: run.runId, phase: expect.stringContaining('Login'), status: 'working', staffing: 'fixed',
      createdAt: expect.any(String), rounds: 2, pieces: 3, merged: 1, repairs: 1, releases: 1,
      conflicts: 1, checkFailures: 2, reopenings: 1, finishRefusals: 1,
      closed: 6, unresolved: 1, failed: 1, timedOut: 1, stopped: 1, limited: 1,
      activeMs: 11 * minute, effortMs: 17 * minute, errorMs: 7 * minute, parallelMs: 4 * minute, peak: 2,
      tokens: 80, tokenTurns: 1, costUsd: 0.25, costTurns: 2,
    }]);
    expect(JSON.stringify(result)).not.toContain('private details');
  });

  it('never treats unresolved, instantaneous or overlapping turns of the same member as parallel developers', () => {
    run = scriptedRun();
    turn('m1', 1, 1, null, null);
    turn('m1', 2, 2, 6, 'ok');
    turn('m1', 3, 3, 5, 'ok');
    turn('m2', 1, 4, 4, 'failed');
    turn('m2', 2, 6, 8, 'ok');
    expect(read().data[0]).toMatchObject({
      activeMs: 6 * minute, parallelMs: 0, peak: 1, unresolved: 1, tokens: null, costUsd: null,
    });
  });

  it('preserves reported zero and separates it from missing data', () => {
    run = scriptedRun();
    expect(read().data[0]).toMatchObject({ closed: 0, peak: 0, tokens: null, costUsd: null });
    turn('m1', 1, 1, 3, 'ok', { input_tokens: 0, output_tokens: 0, cost_usd: 0 });
    expect(read().data[0]).toMatchObject({ tokens: 0, costUsd: 0, tokenTurns: 1, costTurns: 1 });
  });

  it('rejects reversed intervals and malformed stored values without disclosing them', () => {
    run = scriptedRun();
    turn('m1', 1, 6, 1, 'ok');
    expect(read).toThrow(/turns.*ended_at/);
    update(run.db, 'turns', { number: 1 }, { ended_at: 'private' });
    expect(read).toThrow(/turns row 1: ended_at must be an ISO-8601 time$/);
  });

  it('pages by creation with a stable id tie-breaker and applies the filter before counting', () => {
    run = scriptedRun();
    const [one] = readRows(run.db, 'crew_runs');
    const other = '00000000-0000-4000-8000-000000000000';
    insert(run.db, 'crew_runs', { ...one, id: other, status: 'finished' });
    const ids = [one.id, other].sort();
    expect(read({ size: 1 })).toMatchObject({ data: [{ id: ids[0] }], page: {
      currentPage: 0, size: 1, totalElements: 2, totalPages: 2, hasNextPage: true,
    } });
    expect(read({ size: 1, page: 1 }).data[0].id).toBe(ids[1]);
    update(run.db, 'crew_runs', { id: other }, { created_at: '2000-01-01T00:00:00.000Z' });
    expect(read({ direction: 'asc' }).data[0].id).toBe(other);
    expect(read().data[0].id).toBe(one.id);
    expect(read({ status: 'finished' })).toMatchObject({ data: [{ id: other }], page: { totalElements: 1 } });
    expect(read({ status: 'failed' }).data).toEqual([]);
  });

  it.each([
    ['page', -1], ['page', 100001], ['page', 0.5], ['size', 0], ['size', 101], ['size', '1'],
    ['direction', 'DESC'], ['status', 'unknown'], ['other', true],
  ])('rejects invalid %s %j before reading', (field, value) => {
    expect(() => performancePage('/unused', { ...query, [field]: value })).toThrow(field);
  });
  it('requires a home and a query', () => {
    expect(() => performancePage(null, query)).toThrow(/home/);
    expect(() => performancePage('/unused', null)).toThrow(/query/);
  });

  it('serves the CLI without creating a missing store and refuses malformed commands', () => {
    run = scriptedRun();
    const home = run.folder.root;
    const invoke = (...args) => spawnSync(process.execPath, [BIN, 'performance', ...args],
      { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    expect(JSON.parse(invoke(JSON.stringify(query)).stdout)).toMatchObject({ data: [], page: { totalElements: 0 } });
    expect(existsSync(path.join(home, '.codedeck-crew'))).toBe(false);
    expect(invoke('private string').stderr).toMatch(/query must be JSON\s*$/);
    expect(invoke('{}', '{}').stderr).toMatch(/one query/);
  });
});
