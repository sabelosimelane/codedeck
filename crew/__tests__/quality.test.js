import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readCommand } from '../src/service/protocol.js';
import { reporterPrompt, reporterAgainPrompt } from '../src/prompts.js';
import { dump, scriptedRun, planned } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';
import { performancePage } from '../src/performance.js';
import { statsOf } from '../src/report.js';
import { readRows } from '../src/board/rows.js';

let run, board, runId, as, tick;
const at = ms => new Date(ms).toISOString();
const workflowRunId = '01000000-0000-4000-8000-000000000002';
const link = { workflowRunId, stepIndex: 1, attempt: 2 };
const other = { ...link, workflowRunId: '01000000-0000-4000-8000-000000000003' };
const query = { crewRunId: null, workflowRunId };
const repair = { title: 'Fix', goal: 'a private reason', paths: ['src/form.js'], covers: ['T1'], depends_on: [] };
const claim = (id, member = 'm1') => board.claim(as(member), { id });
const start = (member = 'm1', from = link) => board.startTurn(runId, member, from);
const end = (member = 'm1', number = 1, outcome = 'ok') => board.endTurn(runId, member, number, {
  exitCode: 0, conversationId: null, tokens: null, costUsd: null, outcome, totals: { tokens: false, cost: false },
});
const merge = (piece = 'P1', changedFiles = ['src/form.js']) => board.merged(runId, {
  piece, changedFiles, commit: 'd'.repeat(40), summary: 'private summary',
});
function finished() {
  claim('P1');
  tick = 10;
  start();
  tick = 120;
  merge();
  tick = 130;
  end();
}

beforeEach(() => {
  tick = 0;
  run = scriptedRun({ now: () => new Date(tick) });
  ({ board, runId, as } = run);
  run.split([planned('form', ['T1'], ['src/']), planned('check', ['T2'], ['tests/'])]);
  board.addReporter(runId, { worktree: run.home, config: { name: 'report', provider: 'claude', model: 'opus', effort: null, count: 1 } });
});
afterEach(() => run.close());

describe('recording evidence', () => {
  it('persists exact files, submitting member and explicit original IDs in the same transactions', () => {
    finished();
    const { args } = readCommand('piece.add', { ...repair, repairs: ['P1'] });
    board.pieceAdd(as('reporter'), args);
    expect(readRows(run.db, 'events')).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'merged_by', subject: 'P1', actor: 'm1', detail: '1' }),
      expect.objectContaining({ kind: 'merged_path', subject: 'P1', actor: 'm1', detail: 'src/form.js' }),
      expect.objectContaining({ kind: 'repair_of', subject: 'P3', actor: 'reporter', detail: 'P1' }),
    ]));
  });
  it.each([null, [], ['P0'], ['P1', 'P1'], ['P2'], ['P90'], ['bad'], ['P1', 2]].map(value => [value]))('refuses invalid original IDs without changing the board %j', repairs => {
    finished();
    const before = dump(run.db);
    expect(() => board.pieceAdd(as('reporter'), { ...repair, repairs })).toThrow(/repair/i);
    expect(dump(run.db)).toEqual(before);
  });
  it('only allows a reporter to mark explicit repair links, only on add', () => {
    finished();
    expect(() => board.pieceAdd(as('m2'), { ...repair, repairs: ['P1'] })).toThrow(/reporter/);
    expect(() => readCommand('piece.amend', { id: 'P1', repairs: ['P2'] })).toThrow(/repairs/);
    for (const repairs of [null, [], [null], ['bad']]) expect(() => readCommand('piece.add', { ...repair, repairs })).toThrow(/repairs/);
  });
  it('asks the reporter to identify earlier pieces on the first and subsequent turns', () => {
    const instructions = { checks: [], units: [], summaries: [], notes: [], messages: [], workflow: true, runId, internalRepairs: 2 };
    for (const prompt of [reporterPrompt, reporterAgainPrompt]) {
      const text = prompt(instructions);
      expect(text).toContain('--repairs P1,P2');
      expect(text).toContain(runId);
      expect(text).toMatch(/piece ID.*changed path/);
      expect(text).toMatch(/2 internal repairs.*separately.*Verify/);
      expect(prompt({ ...instructions, workflow: false })).not.toContain('--repairs');
      expect(() => prompt({ ...instructions, runId: 'bad' })).toThrow(/runId/);
      expect(() => prompt({ ...instructions, internalRepairs: -1 })).toThrow(/internalRepairs/);
    }
  });
  it.each([['../x'], ['src/'], ['/a'], ['a','a'], ['a\0b'], ['a'.repeat(2001)], ['x\ty'], ['  ']].map(value => [value]))('rejects malformed changed files %#', files => {
    claim('P1');
    const before = dump(run.db);
    expect(() => merge('P1', files)).toThrow(/changedFiles/);
    expect(dump(run.db)).toEqual(before);
  });
  it('counts every retained reporter repair and explicit repair once in both summaries', () => {
    finished();
    board.pieceAdd(as('reporter'), repair);
    board.pieceAdd(as('reporter'), repair);
    board.pieceDrop(as('m1'), { id: 'P4' });
    board.addRepair(runId, 'repair a check');
    expect(statsOf(run.db, runId).repairPieces).toBe(2);
    const report = performancePage(run.home, { page: 0, size: 20, direction: 'asc', status: null });
    expect(report.data[0].repairs).toBe(2);
  });
  it('answers the internal CLI from a missing store without creating one', () => {
    const home = run.folder.root;
    const invoke = (...args) => spawnSync(process.execPath, [BIN, 'quality', ...args], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    expect(invoke(JSON.stringify(query)).status).toBe(0);
    expect(JSON.parse(invoke(JSON.stringify(query)).stdout)).toEqual({ asOf: expect.stringMatching(/Z$/), data: [] });
    expect(existsSync(path.join(home, '.codedeck-crew'))).toBe(false);
    expect(invoke('private text').stderr).toMatch(/query must be JSON/);
  });
});

// Exercise the board and real read transaction together, including the historical event format.
describe('quality snapshot', () => {
  let read;
  beforeEach(async () => {
    const { qualitySnapshot } = await import('../src/quality.js');
    read = (filter = query) => qualitySnapshot(run.home, filter).data;
  });
  const byCrew = () => read({ crewRunId: runId, workflowRunId: null });

  it('reports a workflow-scoped original and each internal repair without leaking text or counting reporting time', () => {
    finished();
    tick = 150;
    start('reporter');
    tick = 160;
    board.pieceAdd(as('reporter'), { ...repair, repairs: ['P1'] });
    tick = 170;
    end('reporter');
    expect(read().find(row => row.pieceId === 'P3')).toMatchObject({ memberId: null, model: null, status: 'open', source: 'internal' });
    tick = 200;
    claim('P3', 'm2');
    tick = 210;
    start('m2', { ...link, attempt: 3 });
    tick = 240;
    merge('P3');
    expect(read().at(-1).effortMs).toBeNull();
    tick = 260;
    end('m2');
    const before = dump(run.db);
    const common = { ...link, crewRunId: runId, provider: 'claude', model: 'opus', effort: null, round: 1, status: 'merged', paths: ['src/form.js'], followUp: false };
    expect(read()).toEqual([
      { ...common, pieceId: 'P1', memberId: 'm1', source: 'work', createdAt: at(0), mergedAt: at(120), effortMs: 120, originalPieceIds: [] },
      { ...common, attempt: 3, pieceId: 'P3', memberId: 'm2', source: 'internal', createdAt: at(160), mergedAt: at(240), effortMs: 50, originalPieceIds: ['P1'] },
    ]);
    expect(dump(run.db)).toEqual(before);
  });
  it('uses the final claim after release and sums closed retries without the waiting interval', () => {
    claim('P1');
    start('m1', other);
    tick = 10;
    board.release(as('m1'), { reason: 'handoff' });
    end();
    tick = 20;
    start('m2');
    tick = 21;
    claim('P1', 'm2');
    tick = 40;
    end('m2', 1, 'timed_out');
    tick = 100;
    start('m2');
    tick = 125;
    end('m2', 2);
    tick = 140;
    merge();
    expect(read()).toMatchObject([{ memberId: 'm2', effortMs: 45, mergedAt: at(140) }]);
    expect(read({ ...query, workflowRunId: other.workflowRunId })).toEqual([]);
  });
  it('keeps the submitting turn when a scheduler starts and finishes in one clock tick', () => {
    claim('P1');
    start();
    merge();
    end();
    start('m1', other);
    tick = 100;
    end('m1', 2);
    expect(read()).toMatchObject([{ pieceId: 'P1', memberId: 'm1', effortMs: 0 }]);
  });
  it('does not assign an entire turn to the second piece after a release', () => {
    start();
    tick = 5;
    claim('P1');
    tick = 12;
    board.release(as('m1'), { reason: 'waiting' });
    tick = 18;
    claim('P2');
    tick = 25;
    merge('P2', []);
    tick = 30;
    end();
    expect(read()).toMatchObject([{ pieceId: 'P2', effortMs: null }]);
  });
  it('does not double count one turn spent on two pieces', () => {
    start();
    tick = 10;
    claim('P1');
    tick = 15;
    merge();
    tick = 20;
    claim('P2');
    tick = 30;
    merge('P2', []);
    tick = 35;
    end();
    expect(read()).toMatchObject([{ pieceId: 'P1', effortMs: null }, { pieceId: 'P2', paths: [], effortMs: null }]);
  });
  it('treats scope as round-local, leaves older paths declared and isolates unlinked work', () => {
    finished();
    run.db.prepare("UPDATE events SET subject='follow_up' WHERE kind='scope'").run();
    run.db.prepare("DELETE FROM events WHERE kind IN ('merged_by','merged_path')").run();
    expect(read()).toMatchObject([{ memberId: 'm1', followUp: true, paths: ['src/'], effortMs: 120 }]);
    run.db.prepare("DELETE FROM events WHERE kind='turn_origin'").run();
    expect(read()).toEqual([]);
    expect(byCrew()[0]).toMatchObject({ memberId: 'm1', workflowRunId: null, model: null, provider: null, stepIndex: null, attempt: null });
  });
  it('records service repairs and omits dropped pieces and split work', () => {
    finished();
    board.pieceAdd(as('reporter'), repair);
    board.pieceDrop(as('m2'), { id: 'P3' });
    board.addRepair(runId, 'bad check');
    expect(byCrew()).toMatchObject([{ pieceId: 'P1' }, { pieceId: 'P2' }, { pieceId: 'P4', source: 'internal', status: 'open' }]);
  });
  it('recognizes only an exact leading reporter reference with a matching file and earlier merge', () => {
    finished();
    const goal = 'Repair of P1 in src/form.js, found by the reporter.';
    board.pieceAdd(as('reporter'), { ...repair, goal });
    expect(byCrew().at(-1).originalPieceIds).toEqual(['P1']);
    for (const invalid of ['Text ' + goal, goal.toLowerCase(), 'Repair of P2 in src/form.js', 'Repair of P1 in src/form.js.bak']) {
      run.db.prepare("UPDATE pieces SET goal=? WHERE id='P3'").run(invalid);
      expect(byCrew().at(-1).originalPieceIds).toEqual([]);
    }
    board.pieceAdd(as('m1'), { ...repair, goal });
    expect(byCrew().at(-1).originalPieceIds).toEqual([]);
    board.pieceAdd(as('reporter'), { ...repair, goal, paths: ['src/other.js'] });
    expect(byCrew().at(-1).originalPieceIds).toEqual([]);
    board.pieceAdd(as('reporter'), { ...repair, goal: 'Repair of P1 in src/other.js', paths: ['src/other.js'] });
    expect(byCrew().at(-1).originalPieceIds).toEqual([]);
    claim('P2');
    merge('P2', ['tests/check.js']);
    board.pieceAdd(as('reporter'), { ...repair, goal, repairs: ['P2'] });
    expect(byCrew().at(-1).originalPieceIds).toEqual(['P2']);
  });
  it('rejects invalid filters, malformed origin records, orphan events and mismatched piece evidence', () => {
    for (const filter of [null, {}, { ...query, crewRunId: runId }, { ...query, workflowRunId: null }, { ...query, crewRunId: 'x' },
      { ...query, workflowRunId: 4 }, { ...query, extra: null }]) expect(() => read(filter)).toThrow(/quality|RunId/);
    finished();
    board.pieceAdd(as('reporter'), { ...repair, repairs: ['P1'] });
    const change = (kind, field, value) => run.db.prepare(`UPDATE events SET ${field}=? WHERE kind=?`).run(value, kind);
    for (const [kind, field, value] of [
      ['merged_by', 'actor', 'm2'], ['merged_by', 'detail', '0'], ['merged_by', 'subject', 'P77'],
      ['merged_path', 'actor', 'm2'], ['merged_path', 'detail', '../private-value'], ['merged_path', 'subject', 'P2'],
      ['repair_of', 'detail', 'P2'], ['repair_of', 'actor', 'm1'], ['repair_of', 'subject', 'P2'],
      ['scope', 'subject', 'bogus'], ['turn_origin', 'detail', 'private-value'], ['turn_origin', 'subject', '1:m1:2'],
    ]) {
      const previous = readRows(run.db, 'events', { kind })[0][field];
      change(kind, field, value);
      expect(byCrew, kind + '.' + field).toThrow(/event|turn_origin|merge|scope|repair/);
      expect(byCrew).not.toThrow(/private-value/);
      change(kind, field, previous);
    }
  });
});
