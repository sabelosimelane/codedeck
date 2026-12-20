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
  expect(performanceCards).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, purpose: 'work' }));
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
