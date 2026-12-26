import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { performanceCards } from '../../../../utils/performanceApi';
import WorkflowPerformance, { RunTable } from '../WorkflowPerformance';

vi.mock('../../../../utils/performanceApi', async (original) => ({
  ...(await original()),
  performanceCards: vi.fn(),
}));

const asOf = '2026-11-12T08:00:00.000Z';
const id = (n) => '11111111-1111-4111-8111-' + String(n).padStart(12, '0');
const card = {
  workflowId: id(0), name: 'Review', revision: 4, purpose: 'eval', mode: 'delivery',
  incidents: [], kaizen: { verdict: 'mixed' }, level: 'action', reason: 'Review evidence',
  settled: 3, completed: 2, verified: 1, risks: 1, unknown: 0, timed: 2,
  medianActiveMs: 120000, medianWaitMs: 0, baselineMs: null,
};
const row = {
  id: 'agent-1', name: 'Example builder', kind: 'agent',
  settled: 3, completed: 2, verified: 1, risks: 1, unknown: 0, timed: 1,
  errors: 2, repeated: 1, medianActiveMs: 150000, medianWaitMs: 0,
  runIds: [id(1), id(2), id(3)],
};
const page = (data, currentPage = 0, totalElements = data.length) => ({
  data, asOf, page: {
    currentPage, size: 10, totalPages: Math.ceil(totalElements / 10),
    totalElements, hasNextPage: currentPage + 1 < Math.ceil(totalElements / 10),
  },
});
const response = (...args) => new Response(JSON.stringify(page(...args)));
const base = '/api/pipelines/improvements/performance/components?workflowId=' + card.workflowId
  + '&revision=4&purpose=eval&page=0&size=10';

async function open(fetch) {
  vi.stubGlobal('fetch', fetch);
  performanceCards.mockResolvedValue(page([card]));
  render(<WorkflowPerformance workflows={[]} />);
  const compare = await screen.findByRole('button', { name: 'Compare components' });
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(compare);
  return compare;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('compares participation against the same settled outcomes and exposes the supporting run IDs', async () => {
  const kinds = ['workflow', 'step', 'agent', 'crew', 'team', 'run', 'executor', 'unattributed'];
  const data = kinds.map((kind, index) => ({
    ...row, id: kind + '-1', name: 'Example ' + index, kind,
    ...(kind === 'run' ? { settled: 1, completed: 1, verified: 1, risks: 0, errors: 0, runIds: [id(1)] } : {}),
    ...(kind === 'executor' ? { timed: 0, medianActiveMs: null, medianWaitMs: null } : {}),
  }));
  const fetch = vi.fn().mockResolvedValue(response(data));
  const compare = await open(fetch);
  const table = within(await screen.findByRole('table', { name: 'Component comparison' }));
  const [url, { signal }] = fetch.mock.calls[0];
  expect(url).toBe(base);
  expect(compare.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText(/latest 10 settled runs/i)).toBeTruthy();
  expect(screen.getByText(/do not add rows/i)).toBeTruthy();
  expect(screen.getByText(/actual team assignments/i)).toBeTruthy();
  expect(screen.getByText(/unconfirmed type/i)).toBeTruthy();
  const rows = table.getAllByRole('row').slice(1);
  expect(rows).toHaveLength(kinds.length);
  for (const [i, kind] of kinds.entries()) {
    expect(within(rows[i]).getByText(new RegExp('^' + kind + '$', 'i'))).toBeTruthy();
  }
  const agent = within(rows[2]);
  expect(agent.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
    '2/3', '1/3', '1 flagged0 unknown', '2/3', '1/3', '2m 30s', '0 ms', '1/3',
  ]);
  fireEvent.click(agent.getByRole('button', { name: 'Show run IDs for Example 2' }));
  for (const runId of row.runIds) expect(table.getByText(runId)).toBeTruthy();
  expect(within(rows[6]).getAllByText('Unavailable')).toHaveLength(2);
  fireEvent.click(compare);
  expect(signal.aborted).toBe(true);
  expect(screen.queryByRole('table')).toBeNull();
});

it('pages the comparison, resets the page on kind change and clears old results', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(response(Array.from({ length: 10 }, (_, n) => ({ ...row, id: 'a' + n })), 0, 11))
    .mockResolvedValueOnce(response([{ ...row, name: 'Last participant' }], 1, 11))
    .mockResolvedValueOnce(response([]));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Next components' }));
  expect(await screen.findByText('Last participant')).toBeTruthy();
  expect(fetch.mock.calls[1][0]).toBe(base.replace('page=0', 'page=1'));
  fireEvent.change(screen.getByLabelText('Component type'), { target: { value: 'team' } });
  expect(await screen.findByText('No matching components in the settled runs.')).toBeTruthy();
  expect(fetch.mock.calls[2][0]).toBe(base + '&kind=team');
  expect(screen.queryByText('Last participant')).toBeNull();
});

it('rejects malformed evidence, surfaces a failed retry and leaves workflow results available', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(response([{ ...row, runIds: [] }]))
    .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Comparison unavailable' }), { status: 500 }));
  await open(fetch);
  await screen.findByRole('alert');
  expect(screen.queryByText(row.name)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Comparison unavailable')).toBeTruthy();
  expect(screen.getByText(card.reason)).toBeTruthy();
});

it('can isolate all components of one supporting instance and return to the full sample', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(response([row]))
    .mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([row]));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Show run IDs for Example builder' }));
  fireEvent.click(screen.getByRole('button', { name: 'Inspect run ' + id(2) }));
  await screen.findByText('No matching components in the settled runs.');
  expect(fetch.mock.calls[1][0]).toBe(base + '&runId=' + id(2));
  fireEvent.click(screen.getByRole('button', { name: 'All settled runs' }));
  await screen.findByText(row.name);
  expect(fetch.mock.calls[2][0]).toBe(base);
});

it('queries linked member effort for the selected workflow instance only while expanded', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(response([row])).mockResolvedValueOnce(response([]))
    .mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([row]));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Show run IDs for Example builder' }));
  expect(screen.queryByRole('button', { name: 'Crew effort' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Inspect run ' + id(2) }));
  await screen.findByText('No matching components in the settled runs.');
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Crew effort' }));
  expect(await screen.findByText(/No linked effort recorded/i)).toBeTruthy();
  expect(fetch.mock.calls[2][0]).toBe(
    '/api/crew-performance/effort?page=0&size=10&sort=errorMs%2Cdesc&workflowRunId=' + id(2),
  );
  fireEvent.click(screen.getByRole('button', { name: 'All settled runs' }));
  await screen.findByText(row.name);
  expect(fetch.mock.calls[2][1].signal.aborted).toBe(true);
  expect(screen.queryByRole('button', { name: 'Crew effort' })).toBeNull();
});

it('opens one live or historical workflow at a time and cancels the previous member read', async () => {
  const fetch = vi.fn().mockImplementation(async () => response([]));
  vi.stubGlobal('fetch', fetch);
  const runs = [1, 2].map(n => ({
    id: id(n), status: n === 1 ? 'running' : 'stopped', exceptions: [], updatedAt: asOf, quality: 'open',
    activeMs: 5000, waitMs: 1000, loops: 0, window: 'outside', timingWindow: 'outside',
  }));
  render(<RunTable runs={runs} />);
  expect(fetch).not.toHaveBeenCalled();
  const open = n => fireEvent.click(screen.getByRole('button', { name: 'Crew effort for ' + id(n) }));
  open(1);
  await screen.findByText('No linked effort recorded.');
  expect(fetch.mock.calls[0][0]).toContain('workflowRunId=' + id(1));
  open(2);
  await screen.findByText('No linked effort recorded.');
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(fetch.mock.calls[1][0]).toContain('workflowRunId=' + id(2));
  open(2);
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  expect(screen.queryByText('No linked effort recorded.')).toBeNull();
});
