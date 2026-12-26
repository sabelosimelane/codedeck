import { afterEach, beforeEach, expect, it } from 'vitest';
import { BRIEF, planned, scriptedRun } from '../test-support/board.js';
import { mergeRun } from '../test-support/merge.js';
import { readRows, update } from '../src/board/rows.js';
import { readUnits } from '../src/board/units.js';
import { turnsByRun } from '../src/effort.js';
import { commitSnapshot } from '../src/snapshot.js';

const workflowRunId = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const old = { workflowRunId, stepIndex: 1, attempt: 1 };
const next = { ...old, attempt: 3 };
const pieces = ['a','b','c','d','e'].map(key => planned(key, ['T1','T2'], ['src/' + key]));
const baseTree = 'c'.repeat(40);
const commit = 'd'.repeat(40);
let run;
beforeEach(() => { run = scriptedRun(); });
afterEach(() => run.close());

function turn(id, link) {
  const n = run.board.startTurn(id, 'm1', link);
  run.board.endTurn(id, 'm1', n, { outcome: 'timed_out', exitCode: 1, conversationId: null,
    totals: { tokens: false, cost: false }, tokens: null, costUsd: null });
}

function finish(id = run.runId, link = old, apply = true) {
  const who = { runId: id, memberId: 'm1' };
  run.board.claim(who, { id: 'P0' });
  run.board.planAdd(who, { scope: 'phase', reason: 'as planned', pieces });
  run.board.claim(who, { id: 'P5' });
  turn(id, link);
  run.board.merged(id, { piece: 'P5', submitted: '2'.repeat(40), changes: [], changedFiles: ['src/e'], commit, summary: 'merged late' });
  if (apply) run.board.setRun(id, { last_applied_tree: baseTree });
  run.board.setRun(id, { status: 'finished' });
}

function replace(link = next, tree = baseTree, newCommit = 'e'.repeat(40)) {
  const { board } = run;
  const { run: previous, members } = board.read(run.runId);
  const worktree = previous.run_worktree;
  const id = board.createRun({ runWorktree: worktree, gitDir: previous.git_dir, tree, commit: newCommit,
    profile: previous.profile, projectConfig: previous.project_config });
  board.startRound(id, { link, brief: BRIEF, found: readUnits({ worktree, brief: BRIEF }) });
  board.addMember(id, { config: members[0].config, worktree: members[0].worktree });
  return id;
}

const events = () => readRows(run.db, 'events', { kind: 'inherited_board' });
const read = async () => (await import('../src/ancestry.js')).predecessors(run.db, workflowRunId,
  [...turnsByRun(run.db, { workflowRunId, crewRunId: null })]);
const ids = async id => (await import('../src/ancestry.js')).inheritedIds(run.db, id);

it('P10 keeps the original board for a late P5 merge even when the replacement reuses P5', async () => {
  finish();
  const successorId = replace();
  finish(successorId, next);
  expect(events()).toHaveLength(1);
  expect(events()[0]).toMatchObject({ run_id: successorId, subject: run.runId, actor: 'service' });
  expect(JSON.parse(events()[0].detail)).toEqual({ ...next, previousAttempt: 1, commit, baseTree });
  expect(await read()).toEqual([{ runId: run.runId, successorId, commit, baseTree }]);
  expect(await ids(successorId)).toEqual(new Set([run.runId]));
  expect(await read()).toEqual([{ runId: run.runId, successorId, commit, baseTree }]);
  expect(events()).toHaveLength(1);
  // A second accepted source with the identical snapshot would be ambiguous.
  replace();
  expect(events()).toHaveLength(1);
});

it('only records the matching applied integration tree of a real Git snapshot', async () => {
  run.close();
  run = await mergeRun();
  run.build('P1', { 'src/form/form.js': 'export const form = 1;\n' });
  turn(run.runId, old);
  const { merged } = await run.finish();
  const snapshot = await commitSnapshot(run.worktree, 'replacement');
  run.board.setRun(run.runId, { status: 'finished' });
  const successorId = replace(next, snapshot.tree, snapshot.commit);
  turn(successorId, next);
  expect(events()).toHaveLength(1);
  expect(await read()).toEqual([{ runId: run.runId, successorId, commit: merged, baseTree: snapshot.tree }]);
});

it.each([
  ['foreign workflow', { ...old, workflowRunId: other }, next, baseTree],
  ['another step', { ...old, stepIndex: 2 }, next, baseTree],
  ['a future attempt', { ...old, attempt: 4 }, next, baseTree],
  ['a standalone source', null, next, baseTree],
  ['a standalone successor', old, null, baseTree],
  ['mismatched base', old, next, 'f'.repeat(40)],
])('does not infer a predecessor from the worktree for %s', (_, previous, link, tree) => {
  finish(run.runId, previous);
  replace(link, tree);
  expect(events()).toHaveLength(0);
});

it('requires the applied commit witness even when the last tree column matches', () => {
  finish(run.runId, old, false);
  update(run.db, 'crew_runs', { id: run.runId }, { last_applied_tree: baseTree });
  replace();
  expect(events()).toHaveLength(0);
});

it('rejects foreign pins both when recording and replaying a predecessor without a matching turn', async () => {
  finish();
  const where = { run_id: run.runId, kind: 'claim', subject: 'P5' };
  const [claim] = readRows(run.db, 'events', where);
  const detail = JSON.stringify({ ...JSON.parse(claim.detail), ...old, workflowRunId: other });
  update(run.db, 'events', where, { detail });
  const refused = replace();
  expect(events()).toHaveLength(0);
  run.board.setRun(refused, { status: 'finished' });
  update(run.db, 'events', where, { detail: claim.detail });
  const id = replace();
  turn(id, next);
  expect(await ids(id)).toEqual(new Set([run.runId]));
  update(run.db, 'events', where, { detail });
  expect(await ids(id)).toEqual(new Set());
  expect(await read()).toEqual([]);
});
it('does not carry source evidence across shared boards', async () => {
  finish();
  const id = replace();
  turn(id, next);
  turn(id, { ...next, workflowRunId: other });
  expect(await read()).toEqual([]);
  expect(await ids(id)).toEqual(new Set());
});

it('refuses malformed or contradictory persisted handoffs without revealing their content', async () => {
  finish();
  const id = replace();
  turn(id, next);
  const detail = { ...next, previousAttempt: 1, commit, baseTree };
  const change = fields => update(run.db, 'events', { run_id: id, kind: 'inherited_board' }, fields);
  for (const field of Object.keys(detail)) {
    change({ detail: JSON.stringify({ ...detail, [field]: null }) });
    await expect(read()).rejects.toThrow(new RegExp(field));
  }
  change({ detail: 'private' });
  await expect(read()).rejects.toThrow(/inherited_board.*JSON$/);
  change({ detail: JSON.stringify({ ...detail, baseTree: '9'.repeat(40) }) });
  await expect(read()).rejects.toThrow(/applied integration/);
  change({ detail: JSON.stringify(detail), subject: id });
  await expect(read()).rejects.toThrow(/predecessor/);
  change({ subject: run.runId, actor: 'm1' });
  await expect(read()).rejects.toThrow(/service/);
  change({ actor: 'service' });
  run.board.record(id, 'inherited_board', run.runId, JSON.stringify(detail));
  await expect(read()).rejects.toThrow(/duplicate/);
});

it('rejects a corrupt application witness and an invalid start link', () => {
  finish();
  update(run.db, 'events', { kind: 'applied_tree' }, { detail: 'private' });
  expect(() => replace()).toThrow(/applied_tree/);
});

it('rejects a malformed workflow link before recording a board handoff', () => {
  finish();
  expect(() => replace({ ...next, attempt: null })).toThrow(/attempt/);
});
