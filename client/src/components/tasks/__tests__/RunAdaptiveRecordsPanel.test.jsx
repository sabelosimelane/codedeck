import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RunAdaptiveRecordsPanel from '../RunAdaptiveRecordsPanel';
import * as objectiveApi from '../../../utils/objectiveApi';

vi.mock('../../../utils/objectiveApi', async () => {
  const actual = await vi.importActual('../../../utils/objectiveApi');
  return { ...actual, listObjectiveRecords: vi.fn() };
});

const at = (seconds) => `2030-01-01T10:00:${String(seconds).padStart(2, '0')}.000Z`;

const PAGE_0 = {
  throughSeq: 12,
  page: { currentPage: 0, size: 10, totalElements: 2, totalPages: 2, hasNextPage: true },
  data: [
    {
      id: 'staffing:board-1:12', seq: 12, kind: 'decision', state: 'recruit', code: 'positive_gain',
      memberId: 'm2', pieceId: 'p2', round: 1, withoutMs: 600000, withMs: 420000, gainMs: 180000, createdAt: at(12),
    },
    {
      id: 'reuse:board-1:10', seq: 10, kind: 'decision', state: 'stop_confirmed',
      memberId: 'm3', round: 1, stopLagMs: 3000, createdAt: at(10),
    },
  ],
};

const PAGE_1 = {
  throughSeq: 12,
  page: { currentPage: 1, size: 10, totalElements: 2, totalPages: 2, hasNextPage: false },
  data: [
    {
      id: 'm-1', seq: 5, kind: 'measurement', phase: 'closed', role: 'implementation',
      memberId: 'm1', round: 1, missing: [{ field: 'cost', reason: 'not_reported' }], createdAt: at(5),
    },
  ],
};

describe('RunAdaptiveRecordsPanel', () => {
  beforeEach(() => {
    objectiveApi.listObjectiveRecords.mockReset();
  });
  afterEach(() => {
    cleanup();
  });

  it('renders staffing benefit estimates, stop lag and missing measurement fields', async () => {
    objectiveApi.listObjectiveRecords.mockResolvedValueOnce(PAGE_0);
    render(<RunAdaptiveRecordsPanel runId="run-1" updatedAt={at(0)} />);

    expect(await screen.findByText(/Est\. saved: 3m 0s/)).toBeTruthy();
    expect(screen.getByText(/Finish: 7m 0s vs 10m 0s/)).toBeTruthy();
    expect(screen.getByText(/Stop lag: 3s/)).toBeTruthy();
    expect(screen.getByText(/through #12/)).toBeTruthy();
  });

  it('pins throughSeq across pagination and resets it on explicit Refresh', async () => {
    objectiveApi.listObjectiveRecords
      .mockResolvedValueOnce(PAGE_0)
      .mockResolvedValueOnce(PAGE_1)
      .mockResolvedValueOnce({ ...PAGE_0, throughSeq: 15 });

    render(<RunAdaptiveRecordsPanel runId="run-1" updatedAt={at(0)} />);
    await screen.findByText('#12');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText(/Missing: cost/);
    expect(objectiveApi.listObjectiveRecords).toHaveBeenLastCalledWith('run-1', expect.objectContaining({
      page: 1,
      size: 10,
      sort: 'seq,desc',
      throughSeq: 12,
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(objectiveApi.listObjectiveRecords).toHaveBeenLastCalledWith('run-1', expect.objectContaining({
        page: 0,
        size: 10,
        sort: 'seq,desc',
      }));
    });
    expect(objectiveApi.listObjectiveRecords.mock.calls.at(-1)[1]).not.toHaveProperty('throughSeq');
  });

  it('filters by kind and toggles sort direction', async () => {
    objectiveApi.listObjectiveRecords
      .mockResolvedValueOnce(PAGE_0)
      .mockResolvedValueOnce({ ...PAGE_0, data: [] })
      .mockResolvedValueOnce({ ...PAGE_0, data: [] });

    render(<RunAdaptiveRecordsPanel runId="run-1" updatedAt={at(0)} />);
    await screen.findByText('#12');

    fireEvent.change(screen.getByLabelText('Filter records by kind'), { target: { value: 'hold' } });
    await waitFor(() => {
      expect(objectiveApi.listObjectiveRecords).toHaveBeenLastCalledWith('run-1', expect.objectContaining({
        kind: 'hold',
        page: 0,
      }));
    });

    fireEvent.click(screen.getByRole('button', { name: 'Newest first' }));
    await waitFor(() => {
      expect(objectiveApi.listObjectiveRecords).toHaveBeenLastCalledWith('run-1', expect.objectContaining({
        sort: 'seq,asc',
        page: 0,
      }));
    });
  });

  it('keeps prior rows visible and marks stale when a refresh fails, then recovers', async () => {
    objectiveApi.listObjectiveRecords
      .mockResolvedValueOnce(PAGE_0)
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(PAGE_0);

    render(<RunAdaptiveRecordsPanel runId="run-1" updatedAt={at(0)} />);
    await screen.findByText(/Est\. saved: 3m 0s/);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/may be out of date: network down/);
    expect(screen.getByText(/Est\. saved: 3m 0s/)).toBeTruthy();
    expect(screen.getByLabelText('Adaptive activity').getAttribute('data-stale')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
    expect(screen.getByLabelText('Adaptive activity').getAttribute('data-stale')).toBeNull();
  });
});
