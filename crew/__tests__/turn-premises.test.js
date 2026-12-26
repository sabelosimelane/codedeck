import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dump, scriptedRun, planned } from '../test-support/board.js';
import { readRows } from '../src/board/rows.js';

const link = { workflowRunId: '00000000-0000-4000-8000-000000000001', stepIndex: 0, attempt: 1 };
const result = outcome => ({
  outcome, exitCode: outcome === 'ok' ? 0 : null, conversationId: 'session', totals: { tokens: true, cost: true },
  tokens: { input: 50, output: 3 }, costUsd: 1,
});
let run, board, runId;
beforeEach(() => {
  run = scriptedRun();
  ({ board, runId } = run);
  run.split([planned('work', ['T1', 'T2'], ['src/'])]);
  board.claim(run.as('m1'), { id: 'P1' });
});
afterEach(() => run.close());

function unchanged(action, reason) {
  const before = dump(run.db);
  expect(action).toThrow(reason);
  expect(dump(run.db)).toEqual(before);
}
describe('one member, one open turn, one immutable result', () => {
  it('reserves the member across attempts while allowing another member to work', () => {
    board.startTurn(runId, 'm1', link);
    board.startTurn(runId, 'm2', link);
    unchanged(() => board.startTurn(runId, 'm1', { ...link, attempt: 2 }), /m1.*open turn/);
  });
  it('keeps integration exclusive even if dispatch is invoked directly', () => {
    board.beginFinish(run.as('m1'));
    unchanged(() => board.startTurn(runId, 'm1', link), /m1.*merging/);
  });
  it('cannot post usage or a verdict for a turn that never started', () => {
    unchanged(() => board.endTurn(runId, 'm1', 1, result('ok')), /m1.*turn 1/);
  });
  it.each(['ok', 'failed', 'timed_out', 'stopped', 'usage_limit'])('a late completion cannot overwrite %s or interrupt a retry', outcome => {
    const first = board.startTurn(runId, 'm1', link);
    board.endTurn(runId, 'm1', first, result(outcome));
    const next = board.startTurn(runId, 'm1', { ...link, attempt: 2 });
    unchanged(() => board.endTurn(runId, 'm1', first, result('failed')), /m1.*turn 1/);
    board.endTurn(runId, 'm1', next, { ...result('ok'), tokens: { input: 70, output: 4 }, costUsd: 1.5 });
    expect(readRows(run.db, 'turns').map(row => [row.outcome, row.input_tokens, row.output_tokens, row.cost_usd]))
      .toEqual([[outcome, 50, 3, 1], ['ok', 20, 1, 0.5]]);
  });
  it('keeps recovery idempotent across repeated restarts and late results', () => {
    const number = board.startTurn(runId, 'm1', link);
    board.endUnfinishedTurns(runId);
    const recovered = dump(run.db);
    board.endUnfinishedTurns(runId);
    expect(dump(run.db)).toEqual(recovered);
    unchanged(() => board.endTurn(runId, 'm1', number, result('ok')), /m1.*turn 1/);
    expect(board.startTurn(runId, 'm1', link)).toBe(2);
  });
  it.each(['retired', 'failed'])('closing a turn never revives a %s member', status => {
    const number = board.startTurn(runId, 'm1', link);
    board.endMember(runId, 'm1', status);
    board.endTurn(runId, 'm1', number, result('ok'));
    expect(board.read(runId).members.find(m => m.id === 'm1').status).toBe(status);
  });
});
