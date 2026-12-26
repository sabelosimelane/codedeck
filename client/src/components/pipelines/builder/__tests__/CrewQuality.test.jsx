import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Results, RunTable } from '../WorkflowPerformance';
import { CrewEffort } from '../CrewPerformance';

const crewRunId = '11111111-1111-4111-8111-111111111111';
const workflowRunId = '22222222-2222-4222-8222-222222222222';
const asOf = '2026-11-12T08:00:00.000Z';
const run = {
  id: workflowRunId, status: 'running', exceptions: [], updatedAt: asOf, quality: 'open',
  activeMs: 5000, waitMs: 1000, loops: 0, window: 'outside', timingWindow: 'outside',
};
const origin = {
  crewRunId, workflowRunId, stepIndex: 0, attempt: 2, round: 1, pieceId: 'P1',
  memberId: 'm1', provider: 'codex', model: 'example', effort: 'high',
  agentId: '33333333-3333-4333-8333-333333333333', agentName: 'Builder', agentRevision: 5,
  teamId: '44444444-4444-4444-8444-444444444444', teamName: 'North', teamRevision: 2,
};
const repair = {
  id: 'internal:P8:P1', source: 'internal', reference: 'P8', stepIndex: 0, attempt: 3,
  effortMs: 102000, match: 'explicit', origin, internal: 1, verifier: 1,
};
const finding = {
  ...repair, id: 'verifier:AC-1:P1', source: 'verifier', reference: 'AC-1', stepIndex: 1, attempt: 1,
  match: 'path', effortMs: null,
};
const summary = { originals: 7, affected: 1, internal: 1, verifier: 1, unlinked: 0, repairMs: 102000, measured: 1 };
function reply(data, extra = {}, currentPage = 0, totalElements = data.length) {
  const totalPages = Math.ceil(totalElements / 10);
  return new Response(JSON.stringify({
    asOf, workflowRunId, crewRunId: null, summary, data,
    page: { currentPage, size: 10, totalElements, totalPages, hasNextPage: currentPage + 1 < totalPages },
    ...extra,
  }));
}
const quality = () => screen.getByRole('button', { name: 'First-pass quality for ' + workflowRunId });
const table = async () => within(await screen.findByRole('table', { name: 'Repair attribution' }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('inspects a workflow without loading effort, counting distinct repaired originals and showing pinned assignments', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding]));
  vi.stubGlobal('fetch', fetch);
  render(<RunTable runs={[run]} />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(quality());
  const rows = (await table()).getAllByRole('row');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('/api/crew-performance/quality?page=0&size=10&workflowRunId=' + workflowRunId);
  expect(screen.getByText('6 / 7')).toBeTruthy();
  expect(screen.getByText('Original pieces without linked repairs')).toBeTruthy();
  expect(screen.getByText('1 of 1 repairs timed')).toBeTruthy();
  const first = within(rows[1]);
  for (const text of ['Crew · P8', 'Step 1 · attempt 3', '1m 42s', 'Explicit link', 'P1 · m1',
    'Round 1', 'codex · example · high', 'Step 1 · attempt 2', 'Builder · r5', 'North · r2']) {
    expect(first.getByText(text)).toBeTruthy();
  }
  for (const id of [origin.crewRunId, origin.workflowRunId, origin.agentId, origin.teamId])
    expect(first.getByTitle(id)).toBeTruthy();
  expect(within(rows[2]).getByText('Verify · AC-1')).toBeTruthy();
  expect(within(rows[2]).getByText('Path match')).toBeTruthy();
  fireEvent.click(quality());
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
});

it('keeps assignment-only and ambiguous verifier evidence distinct from Crew pieces and shows missing attribution', async () => {
  const assignment = {
    ...origin, attempt: null, crewRunId: null, pieceId: null, memberId: null, round: null, model: null, provider: null, effort: null,
    teamId: null, teamName: null, teamRevision: null,
  };
  const one = { ...finding, match: 'assignment', origin: assignment, internal: 0 };
  const fetch = vi.fn().mockResolvedValueOnce(reply([
    one, { ...one, id: 'verifier:AC-2', reference: 'AC-2', match: 'ambiguous', origin: null, verifier: 0 },
  ], { summary: { originals: 0, affected: 0, internal: 0, verifier: 2, unlinked: 1, measured: 0, repairMs: 0 } }));
  vi.stubGlobal('fetch', fetch);
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
  const rows = (await table()).getAllByRole('row');
  expect(screen.getByText(/1 repair without a unique link/)).toBeTruthy();
  expect(screen.getByText('No original pieces')).toBeTruthy();
  expect(within(rows[1]).getByText('Step 1 · multiple attempts')).toBeTruthy();
  expect(within(rows[1]).getByText('Assignment only')).toBeTruthy();
  expect(within(rows[1]).getByText('No team recorded')).toBeTruthy();
  expect(within(rows[2]).getByText('Multiple candidates')).toBeTruthy();
  expect(within(rows[2]).queryByTitle(assignment.agentId)).toBeNull();
});

it('pages Crew repair links, resets the page on filter change and retains the summary without matching rows', async () => {
  const work = { ...repair, id: 'work:P1', source: 'work', reference: 'P1', match: 'original', attempt: 2 };
  const options = { crewRunId, workflowRunId: null, summary: { ...summary, verifier: 10 } };
  const rows = Array.from({ length: 10 }, (_, n) => ({
    ...finding, reference: 'AC-' + (n + 1), id: 'verifier:' + n, verifier: 10,
  }));
  const fetch = vi.fn().mockResolvedValueOnce(reply(rows, options, 0, 11))
    .mockResolvedValueOnce(reply([{ ...repair, verifier: 10 }], options, 1, 11))
    .mockResolvedValueOnce(reply([work], { ...options, summary: { ...summary, originals: 1 } }))
    .mockResolvedValueOnce(reply([], { ...options, summary: { ...summary, verifier: 0 } }));
  vi.stubGlobal('fetch', fetch);
  render(<CrewEffort Results={Results} scope="crewRunId" runId={crewRunId} />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'First-pass quality' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Next quality' }));
  await screen.findByText('Crew · P8');
  const base = '/api/crew-performance/quality?page=0&size=10&crewRunId=' + crewRunId;
  expect(fetch.mock.calls[1][0]).toBe(base.replace('page=0', 'page=1'));
  const filter = screen.getByLabelText('Show evidence');
  fireEvent.change(filter, { target: { value: 'work' } });
  const originals = within(await screen.findByRole('table', { name: 'Original work' }));
  expect(originals.getByText('1 Crew · 1 Verify')).toBeTruthy();
  expect(fetch.mock.calls[2][0]).toBe(base + '&source=work');
  fireEvent.change(filter, { target: { value: 'verifier' } });
  await screen.findByText('No matching evidence.');
  expect(fetch.mock.calls[3][0]).toBe(base + '&source=verifier');
  expect(screen.getByText('6 / 7')).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});

it('rejects malformed summaries, other runs and mismatched repair sources', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair], { summary: { ...summary, affected: 8 } }))
    .mockResolvedValueOnce(reply([], { workflowRunId: null, crewRunId }))
    .mockResolvedValueOnce(reply([finding]));
  vi.stubGlobal('fetch', fetch);
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText(/Quality evidence belongs to a different run/);
  fireEvent.change(screen.getByLabelText('Show evidence'), { target: { value: 'internal' } });
  await screen.findByText(/Quality evidence has a different source/);
  expect(fetch.mock.calls[2][0]).toContain('source=internal');
  expect(screen.queryByRole('table', { name: 'Repair attribution' })).toBeNull();
});
