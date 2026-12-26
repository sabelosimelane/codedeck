import { afterEach, expect, it } from 'vitest';
import { scriptedRun } from '../test-support/board.js';
import { effortPage } from '../src/effort.js';
import { performancePage } from '../src/performance.js';

const workflowRunId = '00000000-0000-4000-8000-000000000028';
const link = attempt => ({ workflowRunId, stepIndex: 0, attempt });
const page = { page: 0, size: 10, direction: 'asc' };
let run;
afterEach(() => { run?.close(); run = undefined; });

function report(attempt, tokens, costUsd, totals, conversationId = 'session') {
  const number = run.board.startTurn(run.runId, 'm1', link(attempt));
  run.board.endTurn(run.runId, 'm1', number, {
    outcome: 'ok', exitCode: 0, conversationId, tokens: { input: tokens, output: 0 }, costUsd, totals,
  });
}
const effort = () => effortPage(run.home, { ...page, crewRunId: null, workflowRunId }).data;
const total = () => performancePage(run.home, { ...page, status: null }).data[0];

it.each([
  { tokens: true, cost: false }, { tokens: false, cost: true }, { tokens: true, cost: true },
])('after a crash the next attempt cannot own a combined total (tokens=$tokens cost=$cost)', totals => {
  run = scriptedRun();
  report(1, 10, 1, totals);
  run.board.startTurn(run.runId, 'm1', link(1));
  run.board.endUnfinishedTurns(run.runId);
  // We know what the whole conversation consumed. The provider supplies no
  // baseline separating the interrupted turn from the replacement's usage.
  report(2, 30, 3, totals);
  expect(total()).toMatchObject({ closed: 3, tokens: totals.tokens ? 30 : 40, costUsd: totals.cost ? 3 : 4 });
  expect(effort()).toMatchObject([
    { attempt: 1, closed: 2, stopped: 1, tokens: 10, costUsd: 1 },
    { attempt: 2, closed: 1, tokens: totals.tokens ? null : 30, costUsd: totals.cost ? null : 3,
      tokenTurns: totals.tokens ? 0 : 1, costTurns: totals.cost ? 0 : 1 },
  ]);
  report(2, 40, 4, totals);
  expect(effort()[1]).toMatchObject({ attempt: 2, tokens: totals.tokens ? 10 : 70, costUsd: totals.cost ? 1 : 7 });
});

it.each(['same attempt', 'fresh conversation', 'continuous'])('retains directly attributable usage with %s', scenario => {
  run = scriptedRun();
  const totals = { tokens: true, cost: true };
  report(1, 10, 1, totals);
  if (scenario !== 'continuous') {
    run.board.startTurn(run.runId, 'm1', link(1));
    run.board.endUnfinishedTurns(run.runId);
  }
  report(scenario === 'same attempt' ? 1 : 2, 30, 3, totals, scenario === 'fresh conversation' ? 'other' : 'session');
  expect(effort().at(-1)).toMatchObject({ tokens: scenario === 'continuous' ? 20 : 30, costUsd: scenario === 'continuous' ? 2 : 3 });
});

it.each([
  ['1:m1:1', 'unexpected'], ['1:m1:9', 'tokens'], ['1:m1:1', 'tokens'],
])('rejects invalid, orphaned or duplicate usage handoffs (%s, %s)', (subject, metric) => {
  run = scriptedRun();
  report(1, 10, 1, { tokens: true, cost: false });
  if (subject === '1:m1:1' && metric === 'tokens') run.board.record(run.runId, 'shared_usage', subject, metric);
  run.board.record(run.runId, 'shared_usage', subject, metric);
  expect(effort).toThrow(/shared_usage/);
});

it('a falling counter gives the next attempt a fresh baseline even if the previous delta was unknown', () => {
  run = scriptedRun();
  const totals = { tokens: true, cost: true };
  report(1, 100, 5, totals);
  report(1, 10, 1, totals);
  report(2, 30, 3, totals);
  expect(effort()[1]).toMatchObject({ attempt: 2, tokens: 20, costUsd: 2 });
});

it('a missing cost report does not hide known token deltas after transfer', () => {
  run = scriptedRun();
  const totals = { tokens: true, cost: true };
  report(1, 10, 1, totals);
  report(1, 20, null, totals);
  report(2, 30, 3, totals);
  expect(effort()[1]).toMatchObject({ attempt: 2, tokens: 10, costUsd: null });
  expect(total()).toMatchObject({ tokens: 30, costUsd: 3 });
});
