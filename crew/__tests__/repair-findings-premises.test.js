import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readRows, update } from '../src/board/rows.js';
import { reporterAgainPrompt, reporterPrompt } from '../src/prompts.js';
import { readCommand } from '../src/service/protocol.js';
import { readUnits } from '../src/board/units.js';
import { BRIEF, dump, planned, scriptedRun } from '../test-support/board.js';

const foreign = '00000000-0000-4000-8000-000000000001';
const revision = 'f'.repeat(40);
const finding = { category: 'policy', checkId: 'B3', revision, path: 'src/a.js', line: 5, originalIds: [] };
const form = { title: 'Boundary', goal: 'Fix violations', covers: ['T1'], paths: ['src/a.js'], depends_on: [] };
const cause = { classification: 'integration', reason: 'Contract changed across components', checkId: 'T1' };
const input = findings => readCommand('piece.add', { ...form, ...cause, findings }).args;
const cli = value => spawnSync(process.execPath, ['bin/crew.cjs', 'piece', 'add', '--findings', value], { env: {}, encoding: 'utf8' });

it('transports structured findings on piece add and explains unresolved omissions to reporters', () => {
  expect(input([finding]).findings).toEqual([finding]);
  expect(() => readCommand('piece.amend', { ...form, id: 'P1', findings: [finding] })).toThrow(/findings/);
  expect(() => readCommand('piece.add', { ...form, repairs: ['P1'], findings: [finding] })).toThrow(/findings/);
  expect(cli(JSON.stringify([finding])).status).toBe(4);
  const bad = cli('private invalid');
  expect(bad.status).toBe(2);
  expect(bad.stderr).toMatch(/findings.*JSON/);
  expect(bad.stderr).not.toContain('private');
  for (const prompt of [reporterPrompt, reporterAgainPrompt]) {
    const text = prompt({ workflow: true, runId: foreign, internalRepairs: 0, checks: [], units: [], summaries: [], notes: [], messages: [] });
    expect(text).toMatch(/--findings.*--classification.*--reason/);
    expect(text).toContain('originalIds');
    expect(text).toContain('earlier rounds');
  }
});

const badFields = [
  ['category', 'defect'], ['checkId', '  '], ['checkId', 'x\ny'], ['checkId', 'a'.repeat(121)], ['revision', 'abcdef'],
  ['path', '../a'], ['path', './'], ['path', 'src/'], ['path', 'C:/a.js'], ['path', '/a'], ['path', 'x\ty'],
  ['line', 0], ['line', 2.1], ['originalIds', null], ['originalIds', ['P1']], ['originalIds', [foreign + '/P0']],
  ['originalIds', [foreign + '/P1', foreign + '/P1']], ['originalIds', Array.from({ length: 31 }, (_, i) => foreign + '/P' + (i + 1))],
  ['unknown', 1], ...Object.keys(finding).map(key => [key, undefined]),
];
it.each(badFields)('validates finding field %s on command input and replay %#', async (key, value) => {
  const item = { ...finding, [key]: value };
  expect(() => input([item])).toThrow(/findings/);
  const { validateFinding } = await import('../src/repair-findings.js');
  expect(() => validateFinding(item, 'event 10')).toThrow(/event 10/);
});
it('rejects malformed arrays, duplicate locations and oversized evidence', () => {
  const large = { ...finding, path: '"'.repeat(512), originalIds: Array.from({ length: 30 }, (_, i) => foreign + '/P' + (i + 1)) };
  for (const list of [null, {}, [], [null], [finding, { ...finding, category: 'test' }], [large],
    Array.from({ length: 101 }, (_, i) => ({ ...finding, line: i + 1 }))]) expect(() => input(list)).toThrow(/findings/);
});

describe('reporter finding history', () => {
  let run;
  const add = (fields, member = 'reporter') => run.board.pieceAdd(run.as(member), {
    ...form, ...(fields.findings && cause), ...fields,
  });
  async function history() {
    const { readFindings } = await import('../src/repair-findings.js');
    return readFindings(run.db, run.runId, new Map(readRows(run.db, 'pieces').map(p => [p.id, p])), readRows(run.db, 'events'));
  }
  beforeEach(() => {
    run = scriptedRun();
    run.split([planned('a', ['T1', 'T2'], ['src/a.js'])]);
    run.board.claim(run.as('m1'), { id: 'P1' });
    run.board.merged(run.runId, { piece: 'P1', submitted: '2'.repeat(40), changes: [], changedFiles: ['src/a.js'], commit: revision, summary: 'done' });
    run.board.addReporter(run.runId, { config: { name: 'reporter', provider: 'claude', model: 'opus', effort: null, count: 1 }, worktree: run.home });
  });
  afterEach(() => run.close());

  it('requires a cause for structured evidence and never infers a defect from an unknown source', async () => {
    const missing = { classification: 'missing', reason: 'Required check not implemented', checkId: 'T1' };
    const fields = { ...form, findings: [finding] };
    const before = dump(run.db);
    for (const invalid of [{}, { reason: 'No source' }, { classification: 'missing' },
      { ...missing, classification: 'implementation' }, { ...missing, checkId: 'T2' }]) {
      const request = { ...fields, ...invalid };
      expect(() => readCommand('piece.add', request)).toThrow(/classification|reason|checkId|origin/i);
      expect(() => run.board.pieceAdd(run.as('reporter'), request)).toThrow(/classification|reason|checkId|origin/i);
    }
    expect(dump(run.db)).toEqual(before);
    const { id } = add({ ...missing, findings: [finding] });
    const { quality } = await import('../src/quality.js');
    const read = () => quality(run.home, { crewRunId: run.runId, workflowRunId: null }).pieces.find(p => p.pieceId === id);
    expect(read()).toMatchObject({
      originalIds: [], attribution: missing, findingEvidence: { method: 'reported', findings: [finding] },
    });
    const where = { kind: 'piece_add', subject: id };
    update(run.db, 'events', where, { detail: JSON.stringify({ findingCount: 1 }) });
    expect(read).toThrow(/attribution|finding/i);
    // Pre-accountability evidence had no immutable unit snapshot or cause.
    run.db.prepare("DELETE FROM events WHERE kind='piece_units' AND subject=?").run(id);
    expect(read()).toMatchObject({
      attribution: null, originalIds: [], findingEvidence: { method: 'reported', findings: [finding] },
    });
  });

  it('preserves the independent implementation classification for every cited finding', async () => {
    const findings = [{ ...finding, originalIds: [run.runId + '/P1'] }];
    const attribution = { ...cause, classification: 'implementation' };
    const { id } = add(readCommand('piece.add', { ...form, ...attribution, findings }).args);
    const { quality } = await import('../src/quality.js');
    const row = quality(run.home, { crewRunId: run.runId, workflowRunId: null }).pieces.find(p => p.pieceId === id);
    expect(row).toMatchObject({ attribution, originalIds: [], findingEvidence: { method: 'reported', findings } });
  });

  it('exposes scoped merge revisions for a reporter and rejects unobserved commits and later merges', async () => {
    expect(run.board.status(run.as('reporter')).evidence).toEqual({
      revision, originals: [{ id: run.runId + '/P1', revision, round: 1 }],
    });
    expect(run.board.status(run.as('m1'))).not.toHaveProperty('evidence');
    expect(() => add({ findings: [{ ...finding, revision: 'a'.repeat(40) }] })).toThrow(/revision/);
    add({ findings: [finding] });
    const { id } = add({}, 'm1');
    run.board.claim(run.as('m1'), { id });
    run.board.merged(run.runId, { piece: id, submitted: '2'.repeat(40), changes: [], changedFiles: [], commit: 'c'.repeat(40), summary: 'later' });
    update(run.db, 'events', { kind: 'repair_finding' }, { detail: JSON.stringify({ ...finding, originalIds: [run.runId + '/' + id] }) });
    await expect(history()).rejects.toThrow(/finding/i);
  });
  it('refuses sources assigned to a different workflow before the first turn', () => {
    const claim = { run_id: run.runId, kind: 'claim', subject: 'P1' };
    const [entry] = readRows(run.db, 'events', claim);
    const pin = { ...JSON.parse(entry.detail), workflowRunId: foreign, stepIndex: 0, attempt: 1 };
    update(run.db, 'events', claim, { detail: JSON.stringify(pin) });
    run.board.startTurn(run.runId, 'reporter', {workflowRunId:run.runId,stepIndex:0,attempt:1});
    expect(run.board.status(run.as('reporter')).evidence.originals).toEqual([]);
    expect(() => add({ findings: [{ ...finding, originalIds: [run.runId + '/P1'] }] })).toThrow(/findings/);
    expect(() => add({ repairs: ['P1'] })).toThrow(/repairs/);
  });
  it('P10 accepts inherited originals only through a confirmed workflow handoff', async () => {
    const { board, runId, db } = run;
    const link = { workflowRunId: foreign, stepIndex: 0, attempt: 1 };
    board.startTurn(runId, 'm1', link);
    const tree = 'c'.repeat(40);
    board.setRun(runId, { last_applied_tree: tree });
    board.setRun(runId, { status: 'finished' });
    const { run: previous, members } = board.read(runId);
    const worktree = previous.run_worktree;
    const id = board.createRun({ runWorktree: worktree, gitDir: previous.git_dir, tree, commit: revision,
      profile: previous.profile, projectConfig: previous.project_config });
    const next = { ...link, attempt: 2 };
    board.startRound(id, { link: next, brief: BRIEF, found: readUnits({ worktree, brief: BRIEF }) });
    board.addMember(id, { config: members[0].config, worktree: members[0].worktree });
    const builder = { runId: id, memberId: 'm1' };
    const reporter = { runId: id, memberId: 'reporter' };
    board.claim(builder, { id: 'P0' });
    board.planAdd(builder, { scope: 'phase', reason: 'continued', pieces: [planned('new', ['T1', 'T2'], ['other.js'])] });
    board.addReporter(id, { config: members.find(m => m.id === 'reporter').config, worktree: run.home });
    const original = runId + '/P1';
    const findings = [{ ...finding, originalIds: [original] }];
    expect(() => board.pieceAdd(reporter, { ...form, ...cause, findings })).toThrow(/findings/);
    board.startTurn(id, 'reporter', next);
    expect(board.status(reporter).evidence.originals).toEqual([{ id: original, revision, round: 1 }]);
    const added = board.pieceAdd(reporter, { ...form, ...cause, findings });
    const { readFindings } = await import('../src/repair-findings.js');
    const pieces = new Map(readRows(db, 'pieces', { run_id: id }).map(p => [p.id, p]));
    expect(readFindings(db, id, pieces, readRows(db, 'events', { run_id: id })).get(added.id)).toEqual(findings);
  });
  it('P39 preserves 13 locations across five merged originals in three rounds plus a separate unassigned document', async () => {
    const ids = [12, 17, 18, 22, 33];
    for (const id of ids) {
      update(run.db, 'counters', { name: 'piece' }, { next: id });
      const { id: piece } = add({ paths: ['src/' + id + '.js'] }, 'm1');
      run.board.claim(run.as('m1'), { id: piece });
      run.board.merged(run.runId, { piece, submitted: '2'.repeat(40), changes: [], changedFiles: ['src/' + id + '.js'], commit: revision, summary: 'done' });
    }
    update(run.db, 'crew_runs', { id: run.runId }, { round: 4 });
    update(run.db, 'units', { run_id: run.runId }, { round: 4 });
    for (const [id, round] of [[0, 4], [1, 4], [12, 2], [17, 2], [18, 3], [22, 3], [33, 4]]) {
      update(run.db, 'pieces', { id: 'P' + id }, { round });
    }
    update(run.db, 'counters', { name: 'piece' }, { next: 39 });
    const findings = ids.flatMap((id, i) => Array.from({ length: [1, 1, 4, 6, 1][i] }, (_, j) => ({
      ...finding, line: j + 1, path: 'src/' + id + '.js', category: [12, 33].includes(id) ? 'test' : 'policy',
      originalIds: [run.runId + '/P' + id],
    })));
    findings.push({ ...finding, category: 'documentation', path: 'docs/overview.md', line: null });
    expect(add(input(findings)).id).toBe('P39');
    expect((await history()).get('P39')).toEqual(findings);
    expect(add({ repairs: ['P12', 'P33'] }).id).toBe('P40');
    const both = { ...finding, originalIds: [run.runId + '/P12', run.runId + '/P33'] };
    add({ findings: [both] });
    expect((await history()).get('P41')).toEqual([both]);
    const { quality } = await import('../src/quality.js');
    const { pieces } = quality(run.home, {crewRunId:run.runId,workflowRunId:null});
    const report = pieces.find(piece=>piece.pieceId==='P39');
    expect(report.attribution).toEqual(cause);
    expect(report.findingEvidence).toEqual({method:'reported',findings});
    expect(report.originalIds).toEqual([]);
    expect(pieces.find(piece=>piece.pieceId==='P40').originalIds).toEqual(['P12','P33']);
  });
  it('refuses foreign, unmerged, future, malformed or contradictory links atomically', () => {
    add({}, 'm1');
    const before = dump(run.db);
    for (const ref of [foreign + '/P1', run.runId + '/P2', run.runId + '/P3']) {
      expect(() => add({ findings: [{ ...finding, originalIds: [ref] }] })).toThrow(/findings/);
    }
    expect(() => add({ findings: [finding] }, 'm1')).toThrow(/reporter/);
    expect(() => add({ findings: [finding], repairs: ['P1'] })).toThrow(/findings/);
    expect(() => add({ findings: [] })).toThrow(/findings/);
    expect(dump(run.db)).toEqual(before);
  });
  it('fails loudly on corrupt, missing, misattributed or unlinked finding records', async () => {
    add({ findings: [finding] });
    const rows = readRows(run.db, 'events');
    for (const [kind, field, value] of [
      ['piece_add', 'detail', 'bad'], ['piece_add', 'detail', '{}'], ['piece_add', 'detail', '{"findingCount":2}'],
      ['piece_add', 'detail', ''], ['piece_add', 'actor', 'm1'], ['repair_finding', 'actor', 'm1'],
      ['repair_finding', 'subject', 'P1'], ['repair_finding', 'kind', 'other'], ['repair_finding', 'detail', 'bad'],
      ['repair_finding', 'detail', JSON.stringify({ ...finding, originalIds: [run.runId + '/P2'] })],
    ]) {
      const row = rows.find(e => e.kind === kind);
      update(run.db, 'events', { id: row.id }, { [field]: value });
      await expect(history()).rejects.toThrow(/finding/i);
      update(run.db, 'events', { id: row.id }, { [field]: row[field] });
    }
  });
});
