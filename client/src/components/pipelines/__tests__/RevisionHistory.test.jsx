import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { performanceCards } from '../../../utils/performanceApi';
import RevisionHistory from '../RevisionHistory';

vi.mock('../../../utils/performanceApi', () => ({ performanceCards: vi.fn(), performanceRuns: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const card = {
  workflowId: 'invented-id', purpose: 'work', revision: 2, name: 'Sample flow', total: 2,
  settled: 2, completed: 2, verified: 2, risks: 0, unknown: 0, timed: 0,
  active: 0, waiting: 0, interrupted: 0, userStops: 0, looped: 0,
  medianActiveMs: null, medianWaitMs: null,
  kaizen: { previousRevision: null, verdict: 'baseline', assessment: 'Baseline',
    bottleneck: 'None', hypothesis: 'Observe', target: 'Collect runs', followUp: 'No target',
    loopRounds: 0, escapes: 0 },
};
const older = { ...card, revision: 1, total: 1 };

it('opens on recent cards, loads a period, and restores an owner pick when returning', async () => {
  performanceCards.mockResolvedValue({ asOf: '2026-01-01T00:00:00.000Z',
    page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false },
    data: [{ ...older, total: 0 }], });
  render(<RevisionHistory card={card} cards={[older, card]} onClose={() => {}} />);
  expect(screen.getByRole('button', { name: 'Latest 10 runs', pressed: true })).toBeTruthy();
  expect(performanceCards).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Revision 1' }));
  expect(screen.getByRole('button', { name: 'Revision 1', pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '7 days' }));
  expect(screen.queryByText('Baseline')).toBeNull();
  await waitFor(() => expect(performanceCards).toHaveBeenCalledWith(expect.objectContaining({
    workflowId: card.workflowId, purpose: 'work', page: 0, size: 100,
    period: { from: expect.any(String), to: null },
  })));
  expect(await screen.findByText('No runs in this time frame.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Latest 10 runs' }));
  expect(screen.getByRole('button', { name: 'Revision 1', pressed: true })).toBeTruthy();
});

it('lists a revision without runs in the latest view, as before there were time frames', () => {
  const unused = { ...card, revision: 3, total: 0, settled: 0, completed: 0, verified: 0 };
  render(<RevisionHistory card={unused} cards={[older, card, unused]} onClose={() => {}} />);
  expect(screen.getByRole('button', { name: 'Revision 3', pressed: true })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Revision 1' })).toBeTruthy();
});

it('asks for the date while a year is being typed, instead of reporting a failed request', async () => {
  performanceCards.mockResolvedValue({ asOf: '2026-01-01T00:00:00.000Z', page: { hasNextPage: false }, data: [card] });
  render(<RevisionHistory card={card} cards={[card]} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
  await screen.findByRole('button', { name: 'Revision 2' });
  const requests = performanceCards.mock.calls.length;
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '0002-12-01' } });
  expect(screen.getByRole('alert').textContent).toBe('Choose both dates.');
  expect(performanceCards).toHaveBeenCalledTimes(requests);
});

it('blocks incomplete custom dates and shows local date inputs', () => {
  render(<RevisionHistory card={card} cards={[card]} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
  expect(screen.getByLabelText('From')).toBeTruthy();
  expect(screen.getByLabelText('To')).toBeTruthy();
  const requests = performanceCards.mock.calls.length;
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '' } });
  expect(screen.getByRole('alert').textContent).toContain('Choose both dates.');
  expect(performanceCards).toHaveBeenCalledTimes(requests);
});

it('uses one rolling period across all pages of a refresh', async () => {
  performanceCards.mockImplementation(async ({ page }) => {
    if (page === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    return { asOf: '2026-01-01T00:00:00.000Z',
      page: { currentPage: page, size: 100, totalElements: 101, totalPages: 2, hasNextPage: page === 0 },
      data: page === 0 ? [card] : [older] };
  });
  render(<RevisionHistory card={card} cards={[card]} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '7 days' }));
  await waitFor(() => expect(performanceCards).toHaveBeenCalledTimes(2));
  expect(performanceCards.mock.calls[0][0].period).toEqual(performanceCards.mock.calls[1][0].period);
  expect(await screen.findByRole('button', { name: 'Revision 1' })).toBeTruthy();
});

it('starts Custom on the last 30 days, loads those local days and refuses reversed dates', async () => {
  performanceCards.mockResolvedValue({ asOf: '2026-01-01T00:00:00.000Z', page: { hasNextPage: false }, data: [card] });
  render(<RevisionHistory card={card} cards={[card]} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
  await screen.findByRole('button', { name: 'Revision 2' });
  const [from, to] = ['From', 'To'].map((label) => screen.getByLabelText(label));
  expect(to.max).toBe(to.value);
  const { period } = performanceCards.mock.calls[0][0];
  const tomorrow = new Date();
  tomorrow.setHours(24, 0, 0, 0);
  const first = new Date(tomorrow);
  first.setDate(first.getDate() - 30);
  expect(period).toEqual({ from: first.toISOString(), to: tomorrow.toISOString() });

  const requests = performanceCards.mock.calls.length;
  fireEvent.change(to, { target: { value: '2026-01-01' } });
  fireEvent.change(from, { target: { value: '2026-01-02' } });
  expect(screen.getByRole('alert').textContent).toBe('The first date must not be after the last.');
  expect(screen.queryByRole('table')).toBeNull();
  expect(performanceCards.mock.calls.slice(requests).every(([sent]) => sent.period.from < sent.period.to)).toBe(true);
});

it('says why a period could not be read and reads it again on Retry', async () => {
  performanceCards
    .mockRejectedValueOnce(Object.assign(new Error('Collection failed'), { status: 503 }))
    .mockResolvedValue({ asOf: '2026-01-01T00:00:00.000Z', page: { hasNextPage: false }, data: [card] });
  render(<RevisionHistory card={card} cards={[card]} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '30 days' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Collection failed');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Revision 2' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
