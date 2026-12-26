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
import { createBoard } from '../src/board/board.js';
import { reporterAgainPrompt, reporterPrompt } from '../src/prompts.js';

const workflowRunId = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const link = { workflowRunId, stepIndex: 2, attempt: 3 };
const query = { workflowRunId, crewRunId: null };
const form = planned('form', ['T1','T2'], ['src/form.js']);
const missing = { ...form, classification: 'missing', reason: 'The brief requires both units.', checkId: 'T1' };
const failed = { passed: false, command: 'npm test', ended: 'exit code 1', output: 'private failing test' };
const repair = { title: 'Blocked', goal: 'private finding', covers: ['T1'], paths: ['src/fix.js'], repairs: ['P1'] };
let run, clock;
const at = ms => new Date(ms).toISOString();
const read = async (scope = query) => (await import('../src/quality.js')).quality(run.home, scope);
const board = () => read({ workflowRunId: null, crewRunId: run.runId });
function claim(id, member = 'm1') { run.board.claim(run.as(member), { id }); }
function merge(piece, changedFiles = [], commit = 'f'.repeat(40)) {
  run.board.merged(run.runId, { piece, submitted: '1'.repeat(40), changes: [], changedFiles, commit, summary: 'private summary', done: [] });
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
  it('identifies a workflow assignment even when work has not started, without borrowing a different workflow', async () => {
    run.split([form]);
    const { db, home } = run;
    expect(() => createBoard({ db, home, currentLink: false })).toThrow(/currentLink/);
    const restarted = createBoard({ db, home, currentLink: () => link, now: () => new Date(clock) });
    restarted.claim(run.as('m1'), { id: 'P1' });
    const [one, two] = await read([query, { ...query, workflowRunId: other }]);
    expect(one.pieces).toMatchObject([{ pieceId: 'P1', owner: null, initialOwner: {
      memberId: 'm1', provider: 'claude', model: 'opus', stepIndex: 2, attempt: 3,
    } }]);
    expect(two.pieces).toEqual([]);
    expect(one.closed).toBe(0);
  });

  it('never relabels a historical unrecorded assignment after the next claim', async () => {
    run.split([form]);
    claim('P1');
    run.board.release(run.as('m1'), { reason: 'waiting' });
    run.db.prepare("DELETE FROM events WHERE kind = 'piece_units'").run();
    update(run.db, 'events', { kind: 'claim' }, { detail: '' });
    claim('P1', 'm2');
    expect((await board()).pieces[0].initialOwner).toBeNull();
  });

  it('requires explicit sources or an evidenced classification for every reporter addition', async () => {
    run.split([form]);
    reporter();
    const before = dump(run.db);
    for (const invalid of [{}, { classification: 'missing' }, { reason: 'A gap' }, { ...missing, reason: ' ' },
      { ...missing, reason: 'x'.repeat(1001) }, { ...missing, checkId: 'T9' }, { ...missing, classification: 'implementation' },
      { ...missing, classification: 'incorrect' }, { ...missing, checkId: null }]) {
      expect(() => run.board.pieceAdd(run.as('reporter'), { ...form, ...invalid })).toThrow(/classification|reason|checkId|repairs/);
    }
    expect(() => run.board.pieceAdd(run.as('m1'), missing)).toThrow(/reporter/);
    expect(dump(run.db)).toEqual(before);
    const { key, ...input } = missing;
    expect(readCommand('piece.add', input).args).toMatchObject(input);
    for (const invalid of [{ checkId: 'private' }, { classification: 'incorrect' }, { reason: ' ' },
      { reason: 'x'.repeat(1001) }, { repairs: ['P1'] }, { repairs: ['P1', 'P1'] }]) {
      expect(() => readCommand('piece.add', { ...input, ...invalid })).toThrow();
    }
    expect(() => readCommand('piece.amend', { id: 'P1', classification: 'missing' })).toThrow();
    run.board.pieceAdd(run.as('m1'), form);
    const kinds = ['missing', 'integration', 'specification', 'verification', 'infrastructure', 'baseline', 'unresolved'];
    for (const classification of kinds) run.board.pieceAdd(run.as('reporter'), { ...missing, classification });
    const pieces = (await board()).pieces;
    expect(pieces[1]).toMatchObject({ attribution: null, internal: false, units: form.covers, commit: null, changes: [] });
    expect(pieces.slice(2)).toMatchObject(kinds.map(classification => ({
      originalIds: [], attribution: { classification, reason: missing.reason, checkId: missing.checkId },
    })));
  });

  it('freezes the original unit and owner before work, preserving later reassignments across restarts', async () => {
    run.split([planned('first', ['T1'], ['src/']), planned('backup', ['T1', 'T2'], ['tests/'])]);
    clock = 2; claim('P1');
    const initial = { memberId: 'm1', provider: 'claude', model: 'opus', stepIndex: null, attempt: null };
    expect((await board()).pieces[0]).toMatchObject({ units: ['T1'], initialOwner: initial });
    clock = 3; start('m1', { ...link, attempt: 1 });
    clock = 4; run.board.release(run.as('m1'), { reason: 'waiting' }); end('m1', 1);
    run.board.pieceAmend(run.as('m2'), { id: 'P1', covers: ['T2'] });
    clock = 5; claim('P1', 'm2'); start('m2');
    clock = 7; merge('P1', ['src/new.js']); end('m2', 1);
    const expected = { units: ['T1'], initialOwner: { ...initial, stepIndex: 2, attempt: 1 },
      owner: { ...initial, memberId: 'm2', stepIndex: 2, attempt: 3 }, commit: 'f'.repeat(40), effortMs: 2 };
    expect((await read()).pieces[0]).toMatchObject(expected);
    const { openDatabase } = await import('../src/board/db.js');
    const fresh = openDatabase(path.join(run.home, 'crew.db'));
    fresh.close();
    expect((await read()).pieces[0]).toMatchObject(expected);
  });

  it('requires the actual failed final check and persists its private cause without guessing a developer', async () => {
    run.split([form]);
    const before = dump(run.db);
    for (const check of [undefined, {}, { ...failed, passed: true }, { ...failed, output: null },
      { ...failed, ended: '' }, { ...failed, command: ' ' }]) {
      expect(() => run.board.addRepair(run.runId, 'repair', check)).toThrow(/check/);
    }
    expect(dump(run.db)).toEqual(before);
    run.board.addRepair(run.runId, 'repair', failed);
    run.board.addRepair(run.runId, 'another', { ...failed, output: 'another failure' });
    run.board.addRepair(run.runId, 'silent', { ...failed, output: '' });
    const [one, two, silent] = (await board()).pieces.slice(1);
    expect(silent.attribution.reason).toContain('exit code 1');
    expect(one).toMatchObject({ internal: true, originalIds: [], units: [], requester: null, owner: null,
      attribution: { classification: 'unresolved', reason: expect.stringContaining(failed.output), checkId: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(two.attribution.checkId).toBe(one.attribution.checkId);
    expect(JSON.stringify(performancePage(run.home, { page: 0, size: 1, direction: 'asc', status: null }))).not.toContain(failed.output);
  });

  it('pins the integration at delivery, validates its parent and reads count-only history without inventing one', async () => {
    run.split([form]);
    claim('P1');
    expect((await board()).pieces[0]).not.toHaveProperty('parentCommit');
    const parentCommit = 'e'.repeat(40);
    run.board.setRun(run.runId, { integration_commit: parentCommit });
    merge('P1');
    run.board.setRun(run.runId, { integration_commit: 'd'.repeat(40) });
    expect((await board()).pieces[0].parentCommit).toBe(parentCommit);
    const write = detail => update(run.db, 'events', {kind:'merged',subject:'P1'}, {detail});
    for (const invalid of [{parentCommit:null}, {parentCommit:1}, {parentCommit:'private'}, {parentCommit:'e'.repeat(39)},
      {count:null}, {count:1}, {count:'0'}, {extra:1}]) {
      write(JSON.stringify({ parentCommit, count:0, ...invalid }));
      await expect(board()).rejects.toThrow(/events row.*merged/);
    }
    write('0');
    expect((await board()).pieces[0]).not.toHaveProperty('parentCommit');
  });

  it('rejects corrupted provenance, initial ownership and changed-line data without revealing private content', async () => {
    run.split([form]);
    claim('P1');
    const submission = { piece: 'P1', changedFiles: form.paths, commit: 'a'.repeat(40), summary: 'done',
      submitted: 'c'.repeat(40), changes: [{ path: form.paths[0], from: 3, to: 4 }] };
    for (const invalid of [{ submitted: 'bad' }, { changes: null }, { changes: [{ path: '../private', from: 1, to: 2 }] },
      { changes: [{ path: form.paths[0], from: 0, to: 2 }] }, { changes: [{ path: form.paths[0], from: 3, to: 2 }] }]) {
      expect(() => run.board.merged(run.runId, { ...submission, ...invalid })).toThrow(/submitted|change/);
    }
    run.board.merged(run.runId, submission);
    reporter();
    run.board.pieceAdd(run.as('reporter'), missing);
    expect((await board()).pieces[0]).toMatchObject({ changes: submission.changes });
    const rows = run.db.prepare('SELECT * FROM events').all();
    for (const [kind, subject, detail] of [
      ['piece_units', 'P1', '["private"]'], ['claim', 'P1', '{}'], ['submitted', 'P1', 'bad'],
      ['changed_lines', 'P1', '[9,1,2]'], ['changed_lines', 'P1', '[0,3,2]'],
      ['piece_add', 'P2', ''], ['piece_add', 'P2', 'invalid'],
      ...[{ classification: 'bad' }, { classification: 'implementation' }, { reason: ' ' }, { checkId: 'T9' },
        { extra: 1 }].map(value => ['piece_add', 'P2', JSON.stringify({
        classification: 'missing', reason: 'private content', checkId: 'T1', ...value,
      })]),
    ]) {
      const event = rows.find(e => e.kind === kind && e.subject === subject);
      update(run.db, 'events', { id: event.id }, { detail });
      await expect(board(), kind).rejects.toThrow(/event|origin|attribution|changed/);
      update(run.db, 'events', { id: event.id }, { detail: event.detail });
    }
  });

  it('counts internal additions separately from ordinary work and alongside service repairs', () => {
    run.split([form]);
    claim('P1');
    merge('P1');
    reporter();
    run.board.pieceAdd(run.as('reporter'), { ...missing, paths: ['src/a.js'] });
    run.board.addRepair(run.runId, 'private check', failed);
    const { id } = run.board.pieceAdd(run.as('reporter'), missing);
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
      expect(text).toContain('--classification missing');
      expect(text).toContain('--classification integration');
      expect(text).toContain('--reason');
      expect(text).toMatch(/unresolved.*guess/i);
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
    run.board.pieceAdd(run.as('reporter'), readCommand('piece.add', {
      ...repair, classification: 'integration', repairs: ['P1', 'P2'], reason: 'The published contracts conflict',
    }).args);
    expect((await board()).pieces).toMatchObject([
      { paths: ['src/form.js'], originalIds: [] },
      { paths: ['tests/x.js'], originalIds: [] },
      { paths: repair.paths, originalIds: ['P1', 'P2'], attribution: {
        classification: 'integration', reason: 'The published contracts conflict', checkId: null,
      } },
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
    run.board.pieceAdd(run.as('reporter'), { ...missing, goal });
    expect((await board()).pieces.at(-1).originalIds).toEqual([]);
    // Restore the persisted shape of a pre-accountability reporter addition.
    run.db.prepare("DELETE FROM events WHERE kind = 'piece_units'").run();
    update(run.db, 'events', { kind: 'piece_add' }, { detail: '' });
    expect((await board()).pieces.at(-1).originalIds).toEqual(['P1']);
    run.db.prepare("DELETE FROM events WHERE kind IN ('merged_by','merged_path','submitted','changed_lines')").run();
    update(run.db, 'events', { kind: 'merged' }, { detail: '' });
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

  const empty = { pieces: [], timing: [], costUsd: null, costTurns: 0, closed: 0, unresolved: 0 };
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
      { initialOwner: null, owner: { ...owner, memberId: 'm2' }, effortMs: 45, paths: ['src/form.js'], mergedAt: at(140) },
    ], costUsd: 0.5, closed: 2 });
    expect(current.timing).toEqual([
      { ...owner, memberId: 'm2', crewRunId: run.runId, workflowRunId, closed: 2, unresolved: 0, effortMs: 45 },
    ]);
    expect(earlier).toEqual({ ...empty, closed: 1, costUsd: 0.1, costTurns: 1, timing: [
      { ...owner, crewRunId: run.runId, workflowRunId: other, closed: 1, unresolved: 0, effortMs: 9 },
    ] });
    expect((await board()).timing).toEqual(expect.arrayContaining([...current.timing, ...earlier.timing]));
  });

  it('counts all turns once even without pieces, keeping distinct steps, attempts and open turns separate', async () => {
    start('m1');
    clock = 5; end('m1', 1);
    clock = 9; start('m1', { ...link, attempt: 4 });
    clock = 12; end('m1', 2);
    clock = 16; start('m1', { ...link, stepIndex: 3 });
    const row = { ...owner, crewRunId: run.runId, workflowRunId, closed: 1, unresolved: 0 };
    const result = await read();
    expect(result.timing).toHaveLength(3);
    expect(result.timing).toEqual(expect.arrayContaining([
      { ...row, effortMs: 4 },
      { ...row, attempt: 4, effortMs: 3 },
      { ...row, stepIndex: 3, effortMs: 0, closed: 0, unresolved: 1 },
    ]));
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
    const { id } = run.board.pieceAdd(run.as('reporter'), missing);
    run.board.pieceDrop(run.as('m1'), { id });
    clock = 20; end('reporter', 1, 0.25);
    clock = 23; start('m2');
    clock = 24; claim('P2', 'm2');
    clock = 26; end('m2', 1, 0);
    clock = 30; start('m2');
    clock = 32; merge('P2', repair.paths, 'e'.repeat(40));
    clock = 34; end('m2', 2, 99);
    run.board.record(run.runId, 'shared_usage', '1:m2:2', 'cost');
    clock = 36; start('reporter');
    const before = dump(run.db);
    const piece = { crewRunId: run.runId, workflowRunId, round: 1, followUp: false, commit: 'f'.repeat(40), changes: [] };
    const timing = { ...owner, crewRunId: run.runId, workflowRunId, closed: 1, unresolved: 0 };
    const evidence = { timing: expect.arrayContaining([
      { ...timing, effortMs: 5 },
      { ...timing, memberId: 'm2', effortMs: 7, closed: 2 },
      { ...timing, memberId: 'reporter', effortMs: 4, unresolved: 1 },
    ]), costUsd: 1.25, costTurns: 3, closed: 4, unresolved: 1, pieces: [
      { ...piece, pieceId: 'P1', parentCommit: 'b'.repeat(40), internal: false, originalIds: [], paths: [], owner, requester: null,
        units: form.covers, attribution: null, initialOwner: owner, effortMs: 5, createdAt: at(1), mergedAt: at(12) },
      { ...piece, pieceId: 'P2', commit: 'e'.repeat(40), parentCommit: piece.commit, internal: true, originalIds: ['P1'], paths: repair.paths,
        units: repair.covers, attribution: { classification: 'implementation', reason: repair.goal, checkId: null },
        initialOwner: { ...owner, memberId: 'm2' }, requester: { ...owner, memberId: 'reporter' },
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
    clock = 3; run.board.pieceAdd(run.as('reporter'), missing);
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
    clock = 3; run.board.pieceAdd(run.as('reporter'), missing);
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
    clock = 8; run.board.addRepair(run.runId, 'private details', failed);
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
    const row = { ...owner, stepIndex: null, attempt: null, workflowRunId: null, crewRunId: run.runId,
      effortMs: 4, closed: 1, unresolved: 0 };
    expect((await board()).timing).toEqual([row]);
    expect((await board()).pieces).toMatchObject([1,2].map(() => ({
      owner: { ...owner, stepIndex: null, attempt: null }, effortMs: null,
    })));
    run.db.prepare("DELETE FROM events WHERE kind='turn_origin'").run();
    expect((await board()).timing).toEqual([{ ...row, model: null, provider: null }]);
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
