import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { dump, planned, scriptedRun } from '../test-support/board.js';
import { BIN } from '../test-support/project.js';
import { statsOf } from '../src/report.js';
import { performancePage } from '../src/performance.js';
import { readCommand } from '../src/service/protocol.js';
import { update } from '../src/board/rows.js';
import { reporterAgainPrompt, reporterPrompt } from '../src/prompts.js';

const workflowRunId = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const link = { workflowRunId, stepIndex: 2, attempt: 3 };
const query = { workflowRunId, crewRunId: null };
const form = planned('form', ['T1','T2'], ['src/form.js']);
const repair = { title: 'Blocked', goal: 'private finding', covers: ['T1'], paths: ['src/fix.js'], repairs: ['P1'] };
let run, clock;
const at = ms => new Date(ms).toISOString();
const read = async (scope = query) => (await import('../src/quality.js')).quality(run.home, scope);
const board = () => read({ workflowRunId: null, crewRunId: run.runId });
function claim(id, member = 'm1') { run.board.claim(run.as(member), { id }); }
function merge(piece, changedFiles = []) {
  run.board.merged(run.runId, { piece, changedFiles, commit: 'f'.repeat(40), summary: 'private summary', done: [] });
}
function start(member, origin = link) { return run.board.startTurn(run.runId, member, origin); }
function end(member, number, costUsd = null) {
  run.board.endTurn(run.runId, member, number, { outcome: 'ok', exitCode: 0, conversationId: null,
    totals: { tokens: false, cost: false }, tokens: null, costUsd });
}
function reporter() {
  run.board.addReporter(run.runId, { config: { name: 'reporter', provider: 'claude', model: 'opus', effort: null, count: 1 },
    worktree: path.join(run.home, 'root') });
}
beforeEach(() => {
  clock = 1;
  run = scriptedRun({ now: () => new Date(clock) });
});
afterEach(() => run.close());

describe('reporter repair provenance', () => {
  it('counts internal additions separately from ordinary work and alongside service repairs', () => {
    run.split([form]);
    claim('P1');
    merge('P1');
    reporter();
    run.board.pieceAdd(run.as('reporter'), { ...form, paths: ['src/a.js'] });
    run.board.addRepair(run.runId, 'private check');
    const { id } = run.board.pieceAdd(run.as('reporter'), form);
    run.board.pieceDrop(run.as('m1'), { id });
    expect(performancePage(run.home, { page: 0, size: 1, direction: 'asc', status: null }).data[0].repairs).toBe(2);
    expect(statsOf(run.db, run.runId).repairPieces).toBe(2);
  });

  it('accepts the optional reference only for a reporter and an already merged non-split piece', () => {
    run.split([form]);
    reporter();
    const add = (repairs, actor = 'reporter') => run.board.pieceAdd(run.as(actor), { ...form, repairs });
    for (const id of [['P0'], ['P1'], ['P2'], ['P1','P1'], [], 'P1', null]) expect(() => add(id)).toThrow(/repairs/);
    claim('P1');
    merge('P1');
    expect(() => add(['P1'], 'm1')).toThrow(/reporter/);
    expect(add(['P1'])).toMatchObject({ id: 'P2' });
  });

  it('validates the protocol and supports the optional flag on piece add only', () => {
    expect(readCommand('piece.add', repair).args.repairs).toEqual(['P1']);
    for (const repairs of [null, 1, 'private', ['private'], [], [null]]) expect(() => readCommand('piece.add', { ...repair, repairs })).toThrow();
    expect(() => readCommand('piece.amend', { id: 'P2', repairs: ['P1'] })).toThrow();
    const cli = spawnSync(process.execPath, [path.resolve('bin/crew.cjs'), 'piece', 'add', '--repairs', 'P1'], { env: {} });
    expect(cli.status).toBe(4); // Accepted by the parser, stopped before transport.
  });

  it('asks the reporter to identify earlier pieces on the first and subsequent turns', () => {
    const instructions = { checks: [], units: [], summaries: [], notes: [], messages: [], workflow: true, runId: run.runId, internalRepairs: 2 };
    for (const prompt of [reporterPrompt, reporterAgainPrompt]) {
      const text = prompt(instructions);
      expect(text).toContain('--repairs P1,P2');
      expect(text).toContain(run.runId);
      expect(text).toMatch(/piece ID.*changed path/);
      expect(text).toMatch(/2 internal repairs.*separately.*Verify/);
      expect(prompt({ ...instructions, workflow: false })).toContain('--repairs P1,P2');
      expect(() => prompt({ ...instructions, runId: 'bad' })).toThrow(/runId/);
      expect(() => prompt({ ...instructions, internalRepairs: -1 })).toThrow(/internalRepairs/);
    }
  });
  it.each([['../x'], ['src/'], ['/a'], ['a','a'], ['a\0b'], ['a'.repeat(2001)], ['x\ty'], ['  ']].map(value => [value]))('rejects malformed changed files %#', files => {
    run.split([form]);
    claim('P1');
    const before = dump(run.db);
    expect(() => merge('P1', files)).toThrow(/changedFiles/);
    expect(dump(run.db)).toEqual(before);
  });
});

describe('quality evidence', () => {
  it('records multiple distinct earlier pieces, the actual changed paths and the submitting members', async () => {
    run.split([planned('a', ['T1'], ['src/']), planned('b', ['T2'], ['tests/'])]);
    claim('P1'); merge('P1', ['src/form.js']);
    claim('P2', 'm2'); merge('P2', ['tests/x.js']);
    reporter();
    const before = dump(run.db);
    expect(() => run.board.pieceAdd(run.as('reporter'), { ...repair, depends_on: [], repairs: ['P1', 'P1'] })).toThrow(/repair/);
    expect(dump(run.db)).toEqual(before);
    run.board.pieceAdd(run.as('reporter'), readCommand('piece.add', { ...repair, repairs: ['P1', 'P2'] }).args);
    expect((await board()).pieces).toMatchObject([
      { paths: ['src/form.js'], originalIds: [] },
      { paths: ['tests/x.js'], originalIds: [] },
      { paths: repair.paths, originalIds: ['P1', 'P2'] },
    ]);
    const rows = run.db.prepare('SELECT * FROM events').all();
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'merged_by', subject: 'P2', actor: 'm2', detail: '1' }),
      expect.objectContaining({ kind: 'merged_path', subject: 'P2', actor: 'm2', detail: 'tests/x.js' }),
      expect.objectContaining({ kind: 'repair_of', subject: 'P3', actor: 'reporter', detail: 'P2' }),
    ]));
    for (const [kind, field, value] of [
      ['merged_by', 'actor', 'm2'], ['merged_by', 'detail', '0'], ['merged_by', 'subject', 'P77'],
      ['merged_path', 'actor', 'm2'], ['merged_path', 'detail', '../private-value'], ['merged_path', 'subject', 'P2'],
      ['repair_of', 'detail', 'P2'], ['repair_of', 'actor', 'm1'], ['repair_of', 'subject', 'P2'],
    ]) {
      const row = rows.find(e => e.kind === kind);
      const set = run.db.prepare(`UPDATE events SET ${field}=? WHERE id=?`);
      set.run(value, row.id);
      await expect(board(), kind + '.' + field).rejects.toThrow(/event|merge|repair/);
      set.run(row[field], row.id);
    }
  });

  it('uses an exact legacy reporter reference only with an earlier same-round merge and a shared file', async () => {
    run.split([form]);
    claim('P1'); merge('P1', ['src/form.js']);
    reporter();
    const goal = 'Repair of P1 in src/form.js, found by the reporter.';
    run.board.pieceAdd(run.as('reporter'), { ...form, goal });
    expect((await board()).pieces.at(-1).originalIds).toEqual(['P1']);
    run.db.prepare("DELETE FROM events WHERE kind IN ('merged_by','merged_path')").run();
    expect((await board()).pieces.at(-1).originalIds).toEqual(['P1']);
    for (const invalid of ['Text ' + goal, goal.toLowerCase(), 'Repair of P2 in src/form.js', 'Repair of P1 in src/form.js.bak',
      'Repair of P1 in src/form.js, Repair of P3 in src/form.js']) {
      update(run.db, 'pieces', { id: 'P2' }, { goal: invalid });
      expect((await board()).pieces.at(-1).originalIds).toEqual([]);
    }
    update(run.db, 'pieces', { id: 'P2' }, { goal, round: 2 });
    expect((await board()).pieces.at(-1).originalIds).toEqual([]);
    update(run.db, 'pieces', { id: 'P2' }, { round: 1 });
    claim('P2'); merge('P2', []);
    expect((await board()).pieces.at(-1).originalIds).toEqual([]);
  });

  const empty = { pieces: [], costUsd: null, costTurns: 0, closed: 0, unresolved: 0 };
  const owner = { memberId: 'm1', provider: 'claude', model: 'opus', stepIndex: 2, attempt: 3 };
  const batch = [query, { ...query, workflowRunId: other }];
  it('uses the final claim after release and sums closed retries without the waiting interval', async () => {
    run.split([form]);
    claim('P1'); start('m1', { ...link, workflowRunId: other });
    clock = 10; run.board.release(run.as('m1'), { reason: 'handoff' }); end('m1', 1, 0.1);
    clock = 20; start('m2');
    clock = 21; claim('P1', 'm2');
    clock = 40; end('m2', 1, 0.2);
    clock = 100; start('m2');
    clock = 125; end('m2', 2, 0.3);
    clock = 140; merge('P1', ['src/form.js']);
    const [current, earlier] = await read(batch);
    expect(current).toMatchObject({ pieces: [
      { owner: { ...owner, memberId: 'm2' }, effortMs: 45, paths: ['src/form.js'], mergedAt: at(140) },
    ], costUsd: 0.5, closed: 2 });
    expect(earlier).toEqual({ ...empty, closed: 1, costUsd: 0.1, costTurns: 1 });
  });

  it('keeps the submitting turn when a scheduler starts and finishes in one clock tick', async () => {
    run.split([form]);
    claim('P1'); start('m1'); merge('P1'); end('m1', 1);
    start('m1', { ...link, workflowRunId: other });
    clock = 100; end('m1', 2);
    const [current, later] = await read(batch);
    expect(current.pieces).toMatchObject([{ pieceId: 'P1', owner, effortMs: 0 }]);
    expect(later.pieces).toEqual([]);
  });

  it('does not assign an entire turn to the second piece after a release', async () => {
    run.split([planned('one', ['T1'], ['a']), planned('two', ['T2'], ['b'])]);
    start('m1');
    clock = 5; claim('P1');
    clock = 12; run.board.release(run.as('m1'), { reason: 'waiting' });
    clock = 18; claim('P2');
    clock = 25; merge('P2');
    clock = 30; end('m1', 1);
    expect((await board()).pieces).toMatchObject([
      { pieceId: 'P1', owner: null, effortMs: null },
      { pieceId: 'P2', owner, effortMs: null },
    ]);
  });

  it('withholds partial effort while the final retry remains open', async () => {
    run.split([form]);
    claim('P1'); start('m1');
    clock = 10; end('m1', 1);
    clock = 13; start('m1');
    clock = 19; merge('P1');
    expect((await read()).pieces[0]).toMatchObject({ owner, effortMs: null });
  });

  it('retains the recorded submitter without inventing a model when there is no turn', async () => {
    run.split([form]);
    claim('P1', 'm2'); merge('P1');
    expect((await board()).pieces[0]).toMatchObject({
      owner: { memberId: 'm2', model: null, provider: null, stepIndex: null, attempt: null }, effortMs: null,
    });
  });

  it('measures closed post-claim turns including handoff, preserves the reporter link, and omits dropped work', async () => {
    run.split([form]);
    clock = 4; claim('P1');
    clock = 8; start('m1');
    clock = 12; merge('P1');
    clock = 13; end('m1', 1, 1);
    reporter();
    clock = 16; start('reporter');
    clock = 18; run.board.pieceAdd(run.as('reporter'), readCommand('piece.add', repair).args);
    const { id } = run.board.pieceAdd(run.as('reporter'), form);
    run.board.pieceDrop(run.as('m1'), { id });
    clock = 20; end('reporter', 1, 0.25);
    clock = 23; start('m2');
    clock = 24; claim('P2', 'm2');
    clock = 26; end('m2', 1, 0);
    clock = 30; start('m2');
    clock = 32; merge('P2', repair.paths);
    clock = 34; end('m2', 2, 99);
    run.board.record(run.runId, 'shared_usage', '1:m2:2', 'cost');
    clock = 36; start('reporter');
    const before = dump(run.db);
    const piece = { crewRunId: run.runId, workflowRunId, round: 1, followUp: false };
    const evidence = { costUsd: 1.25, costTurns: 3, closed: 4, unresolved: 1, pieces: [
      { ...piece, pieceId: 'P1', internal: false, originalIds: [], paths: [], owner, requester: null,
        effortMs: 5, createdAt: at(1), mergedAt: at(12) },
      { ...piece, pieceId: 'P2', internal: true, originalIds: ['P1'], paths: repair.paths,
        requester: { ...owner, memberId: 'reporter' },
        owner: { ...owner, memberId: 'm2' }, effortMs: 7, createdAt: at(18), mergedAt: at(32) },
    ] };
    expect(await read()).toEqual(evidence);
    expect(await board()).toEqual(evidence);
    expect(await read(batch)).toEqual([evidence, empty]);
    expect(dump(run.db)).toEqual(before);
    update(run.db, 'events', { kind: 'repair_of', subject: 'P2' }, { detail: 'private' });
    await expect(board()).rejects.toThrow(/repair_of/);
    update(run.db, 'events', { kind: 'repair_of', subject: 'P2' }, { detail: 'P7' });
    await expect(board()).rejects.toThrow(/repair_of/);
  });

  it.each(['missing', 'other workflow', 'ambiguous'])('preserves reporter identity without guessing the %s turn', async mode => {
    run.split([form]);
    reporter();
    if (mode !== 'missing') {
      clock = 2; start('reporter', mode === 'ambiguous' ? link : { ...link, workflowRunId: other });
    }
    clock = 3; run.board.pieceAdd(run.as('reporter'), form);
    if (mode !== 'missing') {
      clock = 4; end('reporter', 1);
    }
    if (mode === 'ambiguous') {
      clock = 5; start('reporter');
      clock = 6; end('reporter', 2);
      update(run.db, 'turns', { member_id: 'reporter', number: 2 }, { started_at: at(2) });
    }
    clock = 7; claim('P2'); start('m1');
    clock = 8; merge('P2'); end('m1', 1);
    const piece = (await read()).pieces.find(item => item.pieceId === 'P2');
    expect(piece.owner).toEqual(owner);
    expect(piece.requester).toEqual({ memberId: 'reporter', provider: null, model: null, stepIndex: null, attempt: null });
  });

  it('uses the requesting turn even when a later workflow attempt builds the fix', async () => {
    run.split([form]);
    reporter();
    clock = 2; start('reporter', { ...link, attempt: 1 });
    clock = 3; run.board.pieceAdd(run.as('reporter'), form);
    clock = 4; end('reporter', 1);
    clock = 5; claim('P2'); start('m1');
    clock = 6; merge('P2'); end('m1', 1);
    expect((await read()).pieces[1]).toMatchObject({ owner, requester: { ...owner, memberId: 'reporter', attempt: 1 } });
  });

  it('keeps follow-up scope separate from internal repairs and isolates mixed workflow attempts', async () => {
    run.split([planned('fix', ['B1'], ['src/a']), planned('other', ['B1'], ['src/b'])], { scope: 'follow_up' });
    clock = 4; claim('P1'); start('m1');
    clock = 7; end('m1', 1, 1);
    clock = 10; start('m1', { ...link, attempt: 4 });
    clock = 11; merge('P1'); end('m1', 2);
    clock = 13; claim('P2'); start('m1', { ...link, workflowRunId: other });
    clock = 19; merge('P2'); end('m1', 3, 5);
    const [a,b] = await read(batch);
    expect(a).toMatchObject({ closed: 2, costUsd: 1, pieces: [
      { pieceId: 'P1', followUp: true, internal: false, owner: null, effortMs: 4 },
    ] });
    expect(b).toMatchObject({ closed: 1, costUsd: 5, pieces: [
      { pieceId: 'P2', workflowRunId: other, owner, effortMs: 6 },
    ] });
    update(run.db, 'events', { kind: 'scope' }, { subject: 'private' });
    await expect(board()).rejects.toThrow(/scope/);
  });

  it('refuses invalid event references before assigning a round or an author', async () => {
    run.split([form]);
    run.board.record(run.runId, 'round', 'private');
    await expect(board()).rejects.toThrow(/invalid round/);
    update(run.db, 'events', { kind: 'round' }, { subject: '2' });
    run.board.record(run.runId, 'claim', 'P1');
    await expect(board()).rejects.toThrow(/claim.*member/);
    update(run.db, 'events', { kind: 'claim', subject: 'P1' }, { actor: 'm1', subject: 'private' });
    await expect(board()).rejects.toThrow(/claim.*piece/);
  });

  it('keeps unclaimed repairs visible for a single linked round and service work unassigned', async () => {
    start('m1');
    run.split([form]);
    clock = 4; end('m1', 1);
    clock = 8; run.board.addRepair(run.runId, 'private details');
    expect((await read()).pieces).toMatchObject([
      { pieceId: 'P1', workflowRunId, owner: null, mergedAt: null, effortMs: null },
      { pieceId: 'P2', internal: true, workflowRunId, owner: null, requester: null, createdAt: at(8), effortMs: null },
    ]);
  });

  it('does not double charge shared turns or link standalone or historical work to a workflow', async () => {
    run.split([planned('one', ['T1'], ['a']), planned('two', ['T2'], ['b'])]);
    clock = 3; start('m1', null);
    clock = 4; claim('P1'); merge('P1');
    clock = 6; claim('P2'); merge('P2');
    clock = 7; end('m1', 1);
    expect(await read()).toEqual(empty);
    expect((await board()).pieces).toMatchObject([1,2].map(() => ({
      owner: { ...owner, stepIndex: null, attempt: null }, effortMs: null,
    })));
    run.db.prepare("DELETE FROM events WHERE kind='turn_origin'").run();
    expect((await board()).pieces[0].owner).toEqual({ ...owner, provider: null, model: null, stepIndex: null, attempt: null });
  });

  it.each([
    [null, /query/], [{}, /crewRunId/], [{ ...query, workflowRunId: null }, /exactly one/],
    [{ ...query, crewRunId: other }, /exactly one/], [{ ...query, workflowRunId: 'x' }, /workflowRunId/],
    [{ ...query, crewRunId: [] }, /crewRunId/], [{ ...query, extra: 1 }, /fields/],
    [[], /batch/], [[query, query], /distinct/], [Array(11).fill(query), /batch/],
    [[{ workflowRunId: null, crewRunId: other }], /workflowRunId/],
  ])('refuses bad queries %j', async (bad, why) => {
    await expect(read(bad)).rejects.toThrow(why);
  });

  it('returns no data from a missing store and supports the batch CLI in the same order', async () => {
    const { quality } = await import('../src/quality.js');
    expect(() => quality(null, query)).toThrow(/home/);
    const home = run.folder.root;
    const invoke = (...args) => spawnSync(process.execPath, [BIN, 'quality', ...args],
      { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    expect(JSON.parse(invoke(JSON.stringify(query)).stdout)).toEqual(empty);
    expect(JSON.parse(invoke(JSON.stringify(batch)).stdout)).toEqual([empty, empty]);
    expect(existsSync(path.join(home, '.codedeck-crew'))).toBe(false);
    expect(invoke('bad input').stderr).toMatch(/query must be JSON/);
  });
});
