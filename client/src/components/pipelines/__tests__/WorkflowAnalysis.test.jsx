import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, within } from '@testing-library/react';
import { performanceRuns } from '../../../utils/performanceApi';
import WorkflowAnalysis, { Analysis } from '../WorkflowAnalysis';

vi.mock('../../../utils/performanceApi', () => ({ performanceRuns: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const card = {
  name: 'Delivery',
  workflowId: 'alpha',
  purpose: 'work',
  revision: 3,
  level: 'watch',
  reason: 'Longer execution',
  total: 16,
  active: 1,
  userStops: 2,
  interrupted: 1,
  waiting: 2,
  settled: 10,
  completed: 8,
  verified: 6,
  unknown: 1,
  risks: 1,
  looped: 3,
  timed: 6,
  medianActiveMs: 90000,
  medianWaitMs: 0,
  kaizen: {
    previousRevision: 2,
    escapes: 2,
    loopRounds: 7,
    bottleneck: 'Repeated approvals',
    hypothesis: 'Combine requests.',
    target: 'Cut wait by 20%.',
    verdict: 'mixed',
    assessment: 'Lower wait, higher risk.',
    followUp: 'The previous wait target was met.',
  },
};
const older = {
  ...card,
  revision: 2,
  kaizen: {
    ...card.kaizen,
    previousRevision: null,
    verdict: 'baseline',
    hypothesis: 'Clarify step 1.',
    target: 'At most one cancellation.',
  },
};
const cards = [
  older,
  { ...card, revision: 8, purpose: 'eval' },
  card,
  { ...card, revision: 9, workflowId: 'beta' },
];

it('focuses the requested revision and compares only its workflow and purpose, newest first', () => {
  render(<WorkflowAnalysis card={card} cards={cards} />);
  for (const text of [
    'Objective',
    'Revision 3 vs 2',
    'Mixed',
    card.kaizen.bottleneck,
    card.kaizen.hypothesis,
    card.kaizen.target,
    card.kaizen.assessment,
    card.kaizen.followUp,
    older.kaizen.target,
  ]) {
    expect(screen.getByText(text)).toBeTruthy();
  }
  const rows = within(screen.getByRole('table', { name: 'Revision history' })).getAllByRole('row');
  expect(rows).toHaveLength(3);
  const current = within(rows[1]);
  expect(current.getByRole('button', { name: 'Revision 3', pressed: true })).toBeTruthy();
  expect(within(rows[2]).getByText('Previous')).toBeTruthy();
  expect(current.getByText('80% (8/10)')).toBeTruthy();
  expect(current.getByText('60% (6/10)')).toBeTruthy();
  expect(current.getByText('1m 30s')).toBeTruthy();
  expect(current.getByText('0 ms')).toBeTruthy();
  expect(current.getByText('7')).toBeTruthy();
  expect(screen.getByText(/10 settled/)).toBeTruthy();
  expect(screen.getByText(/5 timed/)).toBeTruthy();
  expect(performanceRuns).not.toHaveBeenCalled();
});

it('distinguishes unavailable rates and timing from measured zero', () => {
  const empty = {
    ...card,
    settled: 0,
    completed: 0,
    verified: 0,
    risks: 0,
    unknown: 0,
    looped: 0,
    timed: 0,
    medianActiveMs: null,
    medianWaitMs: null,
  };
  render(<WorkflowAnalysis card={empty} cards={[older, empty]} />);
  const row = screen.getByRole('button', { name: 'Revision 3' }).closest('tr');
  expect(within(row).getAllByText('N/A').length).toBeGreaterThanOrEqual(4);
  expect(row.textContent).not.toContain('0%');
});

it('pages evidence on demand and clears the previous evidence when inspecting another revision', async () => {
  const response = (n) => ({
    asOf: '2026-01-01T00:00:00Z',
    page: { currentPage: n, totalPages: 2, hasNextPage: n === 0 },
    data: [
      {
        id: 'test-run-' + n,
        reportDelivered: false,
        findings: 0,
        exceptions: [],
        updatedAt: '2026-01-01T00:00:00Z',
        status: 'complete',
        quality: 'verified',
        activeMs: 1000,
        waitMs: 0,
        loops: 0,
      },
    ],
  });
  performanceRuns
    .mockResolvedValueOnce(response(0))
    .mockResolvedValueOnce(response(1))
    .mockResolvedValue(response(0));
  const view = render(<WorkflowAnalysis card={card} cards={cards} />);
  fireEvent.click(screen.getByRole('button', { name: 'Show runs' }));
  await screen.findByText('test-run-0');
  fireEvent.click(screen.getByRole('button', { name: 'Next runs' }));
  await screen.findByText('test-run-1');
  expect(performanceRuns).toHaveBeenLastCalledWith(
    expect.objectContaining({ workflowId: 'alpha', purpose: 'work', revision: 3, page: 1 }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Revision 2' }));
  expect(screen.getByText(older.kaizen.hypothesis)).toBeTruthy();
  expect(screen.queryByText('test-run-1')).toBeNull();
  expect(performanceRuns.mock.calls.at(-1)[0].signal.aborted).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Show runs' }));
  await screen.findByText('test-run-0');
  expect(performanceRuns).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 2, page: 0 }));
  view.rerender(
    <WorkflowAnalysis card={{ ...card, revision: 4 }} cards={[...cards, { ...card, revision: 4 }]} />,
  );
  expect(screen.getByRole('button', { name: 'Revision 4', pressed: true })).toBeTruthy();
});

it('uses the selected period for each evidence load', async () => {
  const periodFor = vi.fn(() => ({ from: '2026-01-01T00:00:00.000Z', to: null }));
  performanceRuns.mockResolvedValue({ asOf: '2026-01-01T00:00:00.000Z',
    page: { currentPage: 0, totalPages: 0, hasNextPage: false }, data: [] });
  render(<Analysis card={card} cards={cards} picked={3} onPick={() => {}} periodFor={periodFor} />);
  expect(screen.getByText(/Figures cover every run last updated in this time frame/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show runs' }));
  await screen.findByText('No runs on this page.');
  expect(periodFor).toHaveBeenCalledTimes(1);
  expect(performanceRuns).toHaveBeenCalledWith(expect.objectContaining({
    workflowId: 'alpha', revision: 3, period: { from: '2026-01-01T00:00:00.000Z', to: null },
  }));
});
