import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, act } from '@testing-library/react';
import { performanceCards, performanceRuns } from '../../../utils/performanceApi';
import {
  PerformanceProvider,
  PerformanceButton,
  WorkflowHealth,
  RunPerformanceWarning,
} from '../PerformanceSignals';
vi.mock('../../../utils/performanceApi', () => ({ performanceCards: vi.fn(), performanceRuns: vi.fn() }));
const card = {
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
