import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, act, fireEvent } from '@testing-library/react';
import { performanceCards, performanceRuns } from '../../../utils/performanceApi';
import {
  RunPerformance,
  WorkflowRecommendations,
  PerformanceProvider,
  PerformanceButton,
  WorkflowHealth,
  RunPerformanceWarning,
} from '../PerformanceSignals';
vi.mock('../../../utils/performanceApi', () => ({ performanceCards: vi.fn(), performanceRuns: vi.fn() }));
const card = {
  mode: 'delivery',
  findings: 0,
  openExceptions: 0,
  resolvedExceptions: 0,
  currentRevision: true,
  incidents: [],
  name: 'Build',
  total: 7,
  userStops: 2,
  timed: 4,
  waiting: 0,
  interrupted: 0,
  kaizen: {
    verdict: 'learning',
    bottleneck: 'Repeated user stops',
    hypothesis: 'Confirm scope',
    target: 'Fewer stops',
    assessment: 'More data',
    previousRevision: 1,
    loopRounds: 0,
    escapes: 0,
    followUp: 'More data',
  },
  workflowId: 'a',
  revision: 2,
  purpose: 'work',
  active: 1,
  level: 'watch',
  completed: 4,
  settled: 5,
  medianActiveMs: 60000,
};
const page = (data, hasNextPage = false) => ({ data, page: { hasNextPage } });
function show(compact = false) {
  render(
    <PerformanceProvider>
      <PerformanceButton compact={compact} />
      <WorkflowHealth workflow={{ id: 'a', revision: 2 }} />
      <RunPerformanceWarning run={{ id: 'r', status: 'running' }} />
      <RunPerformanceWarning run={{ id: 'r', status: 'complete' }} />
    </PerformanceProvider>,
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it('counts workflows once across pages, matches exact revision and warns only on the live run', async () => {
  performanceCards
    .mockResolvedValueOnce(page([{ ...card, revision: 1, level: 'action', active: 0 }], true))
    .mockResolvedValueOnce(page([card]));
  performanceRuns
    .mockResolvedValueOnce(page([{ status: 'complete' }], true))
    .mockResolvedValueOnce(
      page([
        { id: 'r', status: 'running', issue: 'Execution reached twice the recent median', activeMs: 125000 },
      ]),
    );
  show(true);
  expect(await screen.findByRole('button', { name: /Performance.*1 workflow needs attention/ })).toBeTruthy();
  expect(screen.getByText(/Watch.*80%.*4\/5.*1m 0s/)).toBeTruthy();
  expect(await screen.findByText(/2m 5s.*1m 0s/)).toBeTruthy();
  expect(performanceCards).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
  expect(performanceCards.mock.lastCall[0]).not.toHaveProperty('purpose');
  expect(performanceRuns).toHaveBeenCalledTimes(2);
});
it('shows accepted deferrals without adding a sidebar alert', async () => {
  performanceCards.mockResolvedValue(page([{ ...card, active: 0, settled: 4, level: 'deferred' }]));
  show();
  await screen.findByRole('button', { name: /Performance.*0 workflows need attention/ });
  expect(screen.getByText(/Completed with deferred verification · 100% complete/)).toBeTruthy();
});
it('clears prior alerts on failure and recovers without inventing metrics', async () => {
  vi.useFakeTimers();
  performanceCards
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(
      page([{ ...card, active: 0, settled: 0, completed: 0, medianActiveMs: null, level: 'learning' }]),
    );
  show();
  await act(async () => {});
  expect(screen.getByRole('button').ariaLabel).toMatch(/unavailable/);
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(screen.getByText(/Learning.*No outcomes/)).toBeTruthy();
  expect(screen.queryByText(/0%/)).toBeNull();
  expect(performanceRuns).not.toHaveBeenCalled();
});

it('shows analysis for an ordinary run pinned to a prior revision and the definition separately', async () => {
  const older = {
    ...card,
    revision: 1,
    kaizen: {
      ...card.kaizen,
      previousRevision: null,
      hypothesis: 'Fix the old bottleneck',
      target: 'Old goal',
    },
  };
  performanceCards.mockResolvedValue(page([card, older]));
  performanceRuns.mockImplementation(async ({ revision }) =>
    page([{ id: revision === 1 ? 'r' : 'other', status: 'running', issue: null }]),
  );
  render(
    <PerformanceProvider>
      <RunPerformance run={{ id: 'r', status: 'running' }} />
      <WorkflowHealth workflow={{ id: 'a', revision: 2 }} />
    </PerformanceProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /Performance.*Revision 1/ }));
  expect(screen.getByText('Fix the old bottleneck')).toBeTruthy();
  expect(screen.getByText(/Establishing baseline/)).toBeTruthy();
  expect(screen.getByText(/4\/5 completed/)).toBeTruthy();
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function () {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function () {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    },
  });
  fireEvent.click(screen.getByRole('button', { name: /Revision history/ }));
  expect(screen.getByRole('dialog', { name: 'Build revision history' })).toBeTruthy();
  expect(screen.getByText('Confirm scope')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close history' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('resolves completed tasks by run ID and keeps missing revision data explicit', async () => {
  const done = { ...card, active: 0 };
  performanceCards.mockImplementation(async ({ runId }) => page(runId === 'missing' ? [] : [done]));
  const view = (id) => (
    <PerformanceProvider>
      <RunPerformance key={id} run={{ id, status: 'complete' }} />
    </PerformanceProvider>
  );
  const { rerender } = render(view('done'));
  expect(await screen.findByRole('button', { name: /Performance.*Revision 2/ })).toBeTruthy();
  expect(performanceCards).toHaveBeenCalledWith(expect.objectContaining({ runId: 'done' }));
  rerender(view('missing'));
  expect(await screen.findByText(/Awaiting run data/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Performance/ })).toBeNull();
});
it('lists the latest recommendation per workflow and scopes revision history in Improvements', async () => {
  const older = {
    ...card,
    active: 0,
    revision: 1,
    level: 'action',
    kaizen: { ...card.kaizen, bottleneck: 'Old signal', previousRevision: null },
  };
  performanceCards.mockResolvedValue(
    page([older, { ...card, active: 0 }, { ...card, active: 0, workflowId: 'b', name: 'Review' }]),
  );
  const view = (workflow, revision) => (
    <PerformanceProvider>
      <WorkflowRecommendations workflow={workflow} revision={revision} />
    </PerformanceProvider>
  );
  const { rerender } = render(view('', ''));
  expect(await screen.findByRole('button', { name: /Build.*Revision 2/ })).toBeTruthy();
  expect(screen.queryByText('Old signal')).toBeNull();
  rerender(view('a', '1'));
  fireEvent.click(screen.getByRole('button', { name: /Build.*Revision 1/ }));
  expect(screen.getByText('Confirm scope')).toBeTruthy();
  expect(screen.queryByText('Review')).toBeNull();
});

it('labels the expanded sidebar count as workflows to review', async () => {
  performanceCards.mockResolvedValue(page([{ ...card, active: 0 }]));
  show();
  expect(await screen.findByText('1 to review')).toBeTruthy();
});

const incident = {
  cause: 'workflow',
  runId: 'abc12345-9553-4993-b13f-a767f03254c1',
  live: true,
  step: 'Verify',
  reason: 'No progress',
  action: 'Inspect the last attempt.',
};

it('counts earlier revisions only for live incidents and distinguishes stalls from elapsed time', async () => {
  performanceCards.mockResolvedValue(
    page([
      { ...card, currentRevision: false, incidents: [incident] },
      {
        ...card,
        workflowId: 'b',
        currentRevision: false,
        active: 0,
        incidents: [{ ...incident, runId: 'old', live: false }],
      },
    ]),
  );
  performanceRuns.mockResolvedValue(
    page([{ id: 'r', status: 'running', issue: 'No progress', activeMs: 1234 }]),
  );
  show();
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('abc12345');
  expect(alert.textContent).toContain('Verify');
  expect(alert.textContent).toContain('Workflow');
  expect(alert.textContent).toContain(incident.action);
  expect(alert.textContent).not.toContain('old');
  expect(screen.getByText('1 to review')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain(incident.reason);
  expect(screen.queryByText(/Slow run/)).toBeNull();
});

it('keeps elapsed time without a baseline inline across steps and still alerts on a stall', async () => {
  vi.useFakeTimers();
  const reason = 'At least 2 hours active without a timing baseline';
  const timing = { ...incident, runId: 'r', reason, action: 'Check the latest step output for progress.' };
  const stall = { ...incident, runId: 'r', reason: 'No screen change past the stall timeout' };
  const sample = (...incidents) => page([{ ...card, timed: 0, medianActiveMs: null, incidents }]);
  performanceCards
    .mockResolvedValueOnce(sample({ ...timing, step: 'Develop' }))
    .mockResolvedValueOnce(sample(timing))
    .mockResolvedValueOnce(sample(stall, timing))
    .mockResolvedValue(sample(timing));
  const running = (issue) => page([{ id: 'r', status: 'running', issue, activeMs: 7200000 }]);
  performanceRuns
    .mockResolvedValueOnce(running(reason))
    .mockResolvedValueOnce(running(reason))
    .mockResolvedValueOnce(running(stall.reason))
    .mockResolvedValue(running(reason));
  show();
  await act(async () => {});
  const tick = () => act(() => vi.advanceTimersByTimeAsync(10000));
  expect(screen.getByRole('status').textContent).toContain(reason);
  expect(screen.queryByRole('alert')).toBeNull();
  await tick();
  expect(screen.queryByRole('alert')).toBeNull();
  await tick();
  expect(screen.getByRole('alert').textContent).toContain(stall.reason);
  await tick();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain(reason);
});

it('surfaces new issues at the same count, respects dismissal, clears recovery and re-alerts on recurrence', async () => {
  vi.useFakeTimers();
  const sample = (...incidents) => page([{ ...card, active: 0, incidents }]);
  const failure = { ...incident, live: false, reason: 'Execution failed' };
  const review = { ...failure, runId: '98765432-9553-4993-b13f-a767f03254c1' };
  performanceCards
    .mockResolvedValueOnce(sample(failure))
    .mockResolvedValueOnce(sample(failure, review))
    .mockResolvedValueOnce(sample(failure, review))
    .mockResolvedValueOnce(sample(failure, incident))
    .mockResolvedValueOnce(sample())
    .mockResolvedValue(sample(incident));
  show();
  await act(async () => {});
  expect(screen.queryByRole('alert')).toBeNull();
  const tick = () => act(() => vi.advanceTimersByTimeAsync(10000));
  await tick();
  expect(screen.getByRole('alert').textContent).toContain('98765432');
  fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }));
  await tick();
  expect(screen.queryByRole('alert')).toBeNull();
  await tick();
  expect(screen.getByRole('alert').textContent).toContain(incident.reason);
  await tick();
  expect(screen.queryByRole('alert')).toBeNull();
  await tick();
  expect(screen.getByRole('alert').textContent).toContain(incident.reason);
});

it('reports new failures on older revisions even when the active run had no prior incident', async () => {
  vi.useFakeTimers();
  const older = { ...card, currentRevision: false, revision: 1 };
  const failed = { ...incident, live: false, reason: 'Execution failed' };
  const oldFailure = { ...failed, runId: '98765432-9553-4993-b13f-a767f03254c1' };
  performanceCards
    .mockResolvedValueOnce(page([{ ...older, incidents: [oldFailure] }]))
    .mockResolvedValue(page([{ ...older, active: 0, incidents: [failed, oldFailure] }]));
  performanceRuns.mockResolvedValue(page([{ id: incident.runId, status: 'running', issue: null }]));
  show();
  await act(async () => {});
  expect(screen.queryByRole('alert')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(screen.getByRole('alert').textContent).toContain('abc12345');
  expect(screen.getByRole('alert').textContent).toContain('Execution failed');
  expect(screen.getByRole('button', { name: /Performance/ }).ariaLabel).toContain('0 workflows');
});

it('directs definitions without Work metrics to Evaluation without counting them', async () => {
  performanceCards.mockResolvedValue(page([]));
  show();
  expect(await screen.findByText(/No work data.*Evaluation/)).toBeTruthy();
  expect(screen.getByRole('button').ariaLabel).toContain('0 workflows');
});

it('alerts on a new evaluation failure separately from work', async () => {
  vi.useFakeTimers();
  const evaluation = { ...card, active: 0, purpose: 'eval', level: 'action' };
  performanceCards.mockResolvedValueOnce(page([]))
    .mockResolvedValue(page([{ ...evaluation, incidents: [{ ...incident, live: false }] }]));
  show();
  await act(async () => {});
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(screen.getByRole('alert').textContent).toContain('Evaluation');
  expect(screen.getByRole('button', { name: /Performance/ }).ariaLabel).toContain('0 workflows');
});
