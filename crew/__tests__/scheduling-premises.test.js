import { afterEach, describe, expect, it } from 'vitest';
import { parallelWork, turnsToGive } from '../src/staffing.js';
import { mergeRun } from '../test-support/merge.js';
import { readRows } from '../src/board/rows.js';
import { profile } from '../test-support/profile.js';

const piece = (id, status, holder) => ({
  id, kind: 'work', paths: ['src/' + id + '/'], depends_on: [], merge_after: [], status, claimed_by: holder, turns_used: holder ? 1 : 0,
});
const decide = ({ pieces, members }, running, auto, unread = []) => turnsToGive({
  members, pieces, sharedPaths: [], running: new Set(running), unread: new Set(unread),
  asking: new Set(), resting: new Set(), uncovered: 0,
  ready: auto ? parallelWork(pieces, [], members.length, 4) : undefined,
});

// The owner of the next useful action is the oracle. Busy peers, messages and
// unrelated new work cannot transfer integration ownership to a developer.
const scenarios = [];
for (const mode of ['manual', 'automatic']) for (const peers of [1, 3]) {
  for (const state of ['claimed', 'merging', 'merged']) for (const message of [false, true]) {
    for (const freeWork of [false, true]) scenarios.push({ mode, peers, state, message, freeWork });
  }
}
describe('integration ownership', () => {
  it.each(scenarios)('integration owns the member | $mode peers=$peers state=$state message=$message spare=$freeWork', ({ mode, peers, state, message, freeWork }) => {
    const others = Array.from({ length: peers }, (_, i) => 'm' + (i + 2));
    const members = [{ id: 'm1', status: 'idle' }, ...others.map(id => ({ id, status: 'working' })), { id: 'free', status: 'idle' }];
    const pieces = [piece('P1', state, state === 'merged' ? null : 'm1'), ...others.map(id => piece('P' + id.slice(1), 'claimed', id))];
    if (freeWork) pieces.push(piece('next', 'open', null));
    const selected = decide({ members, pieces }, others, mode === 'automatic', message ? ['m1'] : []);
    const expected = [];
    if (state === 'claimed' || (state === 'merged' && (message || freeWork))) expected.push('m1');
    if (freeWork && state !== 'merged') expected.push('free');
    expect(selected).toEqual(expected);
  });
});

let run;
afterEach(() => { run?.close(); run = undefined; });
const link = { workflowRunId: '00000000-0000-4000-8000-000000000001', stepIndex: 0, attempt: 1 };
const timeout = { outcome: 'timed_out', conversationId: null, tokens: null, costUsd: null, exitCode: null, totals: { tokens: false, cost: false } };
describe('timeout while the real merge queue owns a submission', () => {
  it.each([
    { workflow: true, accept: true }, { workflow: false, accept: true },
    { workflow: true, accept: false }, { workflow: false, accept: false },
  ])('workflow=$workflow accept=$accept', async ({ workflow, accept }) => {
    run = await mergeRun({ inWorkflow: () => workflow, checks: [accept ? 'true' : 'false'] });
    const { board, runId, who, merge } = run;
    run.build('P1', { 'src/form/login.js': 'export const login = 1;' });
    const peer = board.addMember(runId, { config: profile().members[0], worktree: run.worktree }).id;
    board.claim({ runId, memberId: peer }, { id: 'P2' });
    board.startTurn(runId, peer, workflow ? link : null);
    const number = board.startTurn(runId, who.memberId, workflow ? link : null);
    // finish reserves the piece synchronously. End the turn before the queue runs,
    // with no clock sleeps or live agent calls.
    const submission = merge.finish(who, { summary: 'form', ...(accept && workflow ? { tested: 'node --test login.test.js | 1 passed' } : {}) });
    const choices = () => decide(board.read(runId), [peer], workflow);
    board.endTurn(runId, who.memberId, number, timeout);
    const pending = run.piece('P1');
    const during = choices();
    if (accept) await expect(submission).resolves.toMatchObject({ piece: 'P1' });
    else await expect(submission).rejects.toThrow(workflow ? /--tested/ : /exit code/);
    await merge.idle();
    expect(pending).toMatchObject({ status: 'merging', claimed_by: 'm1', turns_used: 1 });
    expect(during).toEqual([]);
    expect(choices()).toEqual(accept ? [] : ['m1']);
    expect(readRows(run.db, 'events').filter(e => e.kind === 'merged')).toHaveLength(accept ? 1 : 0);
    expect(run.piece('P1')).toMatchObject({ status: accept ? 'merged' : 'claimed', turns_used: 1 });
    if (!accept) {
      board.startTurn(runId, 'm1', workflow ? link : null);
      expect(decide(board.read(runId), [peer, 'm1'], workflow)).toEqual([]);
    }
  });
});
