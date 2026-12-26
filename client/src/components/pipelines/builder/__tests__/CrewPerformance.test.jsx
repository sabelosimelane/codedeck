import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { performanceCards } from '../../../../utils/performanceApi';
import WorkflowPerformance from '../WorkflowPerformance';

vi.mock('../../../../utils/performanceApi', () => ({ performanceCards: vi.fn(), performanceRuns: vi.fn() }));

const asOf = '2026-11-12T08:00:00.000Z';
const run = {
  id: '11111111-1111-4111-8111-111111111111', phase: 'Import records', createdAt: asOf,
  status: 'working', staffing: 'self', rounds: 3, pieces: 8, merged: 5, repairs: 2,
  releases: 3, conflicts: 4, checkFailures: 5, reopenings: 1, finishRefusals: 6,
  closed: 8, unresolved: 2, failed: 1, timedOut: 2, stopped: 1, limited: 1,
  activeMs: 360000, effortMs: 600000, errorMs: 150000, parallelMs: 180000, peak: 3,
  tokens: 100, tokenTurns: 7, costUsd: 1.25, costTurns: 1,
};
const page = (data, currentPage = 0, totalElements = data.length) => ({
  asOf, data, page: {
    currentPage, size: 10, totalElements, totalPages: Math.ceil(totalElements / 10),
    hasNextPage: currentPage + 1 < Math.ceil(totalElements / 10),
  },
});
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

async function open(fetch) {
  vi.stubGlobal('fetch', fetch);
  performanceCards.mockResolvedValue(page([]));
  render(<WorkflowPerformance workflows={[]} />);
  expect(await screen.findByText('No workflow runs recorded yet.')).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Crew' }));
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('only reads local Crew runs in the selected view and shows comparable closed-turn evidence', async () => {
  const fetch = vi.fn().mockResolvedValue(reply(page([run])));
  await open(fetch);
  const card = await screen.findByRole('region', { name: run.phase });
  const [url, { signal }] = fetch.mock.calls[0];
  expect(url).toBe('/api/crew-performance?page=0&size=10');
  for (const text of [
    '5 / 8', '6m 0s', '10m 0s', '2m 30s', '25% of effort', '3m 0s parallel · peak 3',
    '8 closed · 2 unresolved', '1 failed', '2 timed out', '1 stopped', '1 usage limit',
    '5 failed checks', '2 repair pieces', '3 releases', '4 conflicts', '1 reopening', '6 finish refusals',
    '100 tokens · 7/8 turns', '$1.25 · 1/8 turns',
  ]) expect(within(card).getByText(text)).toBeTruthy();
  expect(screen.getByText(/unresolved turns.*excluded/i)).toBeTruthy();
  expect(screen.getByText(/may still produce useful work/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Workflows' }));
  expect(signal.aborted).toBe(true);
  expect(await screen.findByText('No workflow runs recorded yet.')).toBeTruthy();
});

it('distinguishes missing usage, reported zero and an unmeasured effort share across pages', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    ...run, id: i + run.id.slice(1), phase: 'Step ' + i,
  }));
  const empty = {
    ...run, phase: null, status: 'preparing', staffing: 'fixed', closed: 0, unresolved: 0,
    failed: 0, timedOut: 0, stopped: 0, limited: 0, activeMs: 0, effortMs: 0, errorMs: 0,
    parallelMs: 0, peak: 0, tokens: null, tokenTurns: 0, costUsd: null, costTurns: 0,
    pieces: 0, merged: 0, repairs: 0,
  };
  const fetch = vi.fn().mockResolvedValueOnce(reply(page(rows, 0, 12)))
    .mockResolvedValueOnce(reply(page([empty, { ...rows[0], tokens: 0, costUsd: 0 }], 1, 12)));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Next Crew runs' }));
  expect(await screen.findByText('Tokens unreported')).toBeTruthy();
  expect(fetch.mock.calls[1][0]).toBe('/api/crew-performance?page=1&size=10');
  expect(screen.getByText('Cost unreported')).toBeTruthy();
  expect(screen.getByText('No measured effort')).toBeTruthy();
  expect(screen.getByText('0 tokens · 7/8 turns')).toBeTruthy();
  expect(screen.getByText('$0.00 · 1/8 turns')).toBeTruthy();
  expect(screen.queryByText(/NaN|Infinity/)).toBeNull();
});

it('rejects malformed data, reports a failed retry and recovers to the empty state', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([{ ...run, errorMs: null }])))
    .mockResolvedValueOnce(reply({ detail: 'Cannot read local performance' }, 500))
    .mockResolvedValueOnce(reply(page([])));
  await open(fetch);
  await screen.findByRole('alert');
  expect(screen.queryByText(run.phase)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/Cannot read local performance/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No local Crew runs recorded yet.')).toBeTruthy();
});

it('keeps small nonzero costs and loss shares distinct from zero', async () => {
  await open(vi.fn().mockResolvedValue(reply(page([{ ...run, costUsd: 0.0001, errorMs: 4 }]))));
  expect(await screen.findByText('<0.1% of effort')).toBeTruthy();
  expect(screen.getByText('<$0.01 · 1/8 turns')).toBeTruthy();
});

it('rejects invalid server error details without echoing the response', async () => {
  await open(vi.fn().mockResolvedValue(reply({ detail: ['private'] }, 500)));
  expect((await screen.findByRole('alert')).textContent).toContain('Invalid Crew performance error response (500)');
  expect(screen.queryByText(/private/)).toBeNull();
});

const member = {
  crewRunId: run.id, workflowRunId: '22222222-2222-4222-8222-222222222222', stepIndex: 0,
  attempt: 2, round: 1, memberId: 'm1', provider: 'codex', model: 'example', effort: 'high',
  closed: 5, unresolved: 1, failed: 1, timedOut: 1, stopped: 2, limited: 1,
  effortMs: 240000, errorMs: 120000, tokens: 90, tokenTurns: 3, costUsd: 0.55, costTurns: 2,
  agentId: '33333333-3333-4333-8333-333333333333', agentName: 'Builder', agentRevision: 5,
  teamId: '44444444-4444-4444-8444-444444444444', teamName: 'North', teamRevision: 2,
  originTeamId: '55555555-5555-4555-8555-555555555555', originTeamName: 'Central', originTeamRevision: 3,
};
const effortUrl = '/api/crew-performance/effort?page=0&size=10&sort=errorMs%2Cdesc&crewRunId=' + run.id;

it('opens independent paged member evidence ordered by failed and timed-out effort for one Crew run', async () => {
  const members = Array.from({ length: 10 }, (_, index) => ({ ...member, memberId: 'm' + (index + 1) }));
  const legacy = {
    ...member, memberId: 'reporter', round: 2, workflowRunId: null, stepIndex: null, attempt: null,
    provider: null, model: null, effort: null, agentId: null, agentName: null, agentRevision: null,
    teamId: null, teamName: null, teamRevision: null, tokens: null, tokenTurns: 0, costUsd: null, costTurns: 0,
    originTeamId: null, originTeamName: null, originTeamRevision: null,
  };
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([run])))
    .mockResolvedValueOnce(reply(page(members, 0, 11))).mockResolvedValueOnce(reply(page([legacy], 1, 11)));
  await open(fetch);
  const toggle = await screen.findByRole('button', { name: 'Crew effort' });
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(toggle);
  const table = within(await screen.findByRole('table', { name: 'Crew member effort' }));
  expect(fetch.mock.calls[1][0]).toBe(effortUrl);
  const row = within(table.getAllByRole('row')[1]);
  for (const text of [
    'm1', 'Round 1', 'codex · example · high', 'Step 1 · attempt 2', 'Builder · r5', 'North · r2',
    'Central · r3', '4m 0s', '2m 0s', '50% of effort', '5 closed · 1 unresolved', '1 failed · 1 timed out',
    '2 stopped · 1 usage limit', '90 tokens · 3/5 turns', '$0.55 · 2/5 turns',
  ]) expect(row.getByText(text)).toBeTruthy();
  for (const id of [member.crewRunId, member.workflowRunId, member.agentId, member.teamId, member.originTeamId])
    expect(row.getByTitle(id)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Next effort' }));
  const older = within(await screen.findByRole('table', { name: 'Crew member effort' }));
  expect(fetch.mock.calls[2][0]).toBe(effortUrl.replace('page=0', 'page=1'));
  for (const text of ['reporter', 'Round 2', 'Workflow unlinked', 'No model recorded', 'Agent unknown',
    'No team recorded', 'No origin team recorded', 'Tokens unreported', 'Cost unreported'])
    expect(older.getByText(text)).toBeTruthy();
  fireEvent.click(toggle);
  expect(fetch.mock.calls[2][1].signal.aborted).toBe(true);
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(false);
  expect(screen.queryByRole('table')).toBeNull();
});

it('refuses malformed or wrongly linked member evidence without losing the parent run', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([run])))
    .mockResolvedValueOnce(reply(page([{ ...member, round: 0 }])))
    .mockResolvedValueOnce(reply(page([{ ...member, crewRunId: member.workflowRunId }])));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Crew effort' }));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/Crew effort belongs to a different run/)).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.getByText(run.phase)).toBeTruthy();
});

it('keeps changes of attempt and configuration visible even for the same member and round', async () => {
  const later = { ...member, attempt: 3, effort: null, agentName: null, teamName: null };
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([run])))
    .mockResolvedValueOnce(reply(page([member, later])));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'Crew effort' }));
  const table = within(await screen.findByRole('table', { name: 'Crew member effort' }));
  expect(table.getAllByText('m1')).toHaveLength(2);
  for (const text of ['codex · example · effort unreported', 'Agent 33333333 · r5', 'Team 44444444 · r2',
    'Step 1 · attempt 3']) expect(table.getByText(text)).toBeTruthy();
});

const original = {
  crewRunId: run.id, round: 1, pieceId: 'P1', memberId: 'm1', provider: 'codex', model: 'example',
  stepIndex: 0, attempt: 1, agentId: member.agentId, agentName: 'Builder', agentRevision: 5,
  teamId: member.teamId, teamRevision: 2, teamName: 'North',
};
const fix = { ...original, pieceId: 'P4', memberId: 'm3', teamName: 'Central', teamId: member.originTeamId,
  teamRevision: 3, agentName: 'Fixer', agentId: member.workflowRunId, agentRevision: 1, attempt: 2 };
const trace = {
  id: 'internal-1', source: 'internal', workflowRunId: member.workflowRunId, createdAt: asOf,
  checkId: null, impact: null, link: 'explicit', original, additionalOriginals: [], repair: fix,
  classification: 'implementation', confidence: 'confirmed', needsReview: false, reviewed: false, version: 0,
  requestedBy: null, effortMs: 72000,
};
const prevention = { firstRepairs: 0, reopened: 0, executions: 0, repeatMs: 0, testMs: 0, untimed: 0 };
const summary = {
  prevention: { ...prevention, failed: 0, stopped: 0, assessedPauses: 0, unnecessaryPauses: 0 },
  metrics: { crewMs: null, repairMs: 72000, linkedRepairMs: 72000, implementationMs: 0, repeatMs: 0, linkedRepeatMs: 0 },
  accountability: { captured: 1, classified: 1, applicable: 1, linked: 1, assignments: 1, pinned: 1,
    unresolved: 0, duplicateMs: 0, confirmed: 1, inferred: 0, complete: true },
  originals: 4, firstPass: 3, internalAffected: 1, escaped: 0, internalRepairs: 1, verifierRequests: 0,
  coverage: { complete: 1, partial: 0, unresolved: 0, inheritedOriginals: 0, findings: 0, linkedFindings: 0 },
  unknownOrigins: 0, repairMs: 72000, measuredRepairs: 1, repairPieces: 1, verified: 0, runs: 0,
  costUsd: 1.25, costTurns: 1, closed: 8, unresolved: 2, costPerVerifiedUsd: null,
};
it('shows the original assignment separately from the repairer and explains which verifier requests are included', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([run])))
    .mockResolvedValueOnce(reply({ source: null, ...page([trace]), summary }));
  await open(fetch);
  const toggle = await screen.findByRole('button', { name: 'First-pass quality' });
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(toggle);
  const table = await screen.findByRole('table', { name: 'Repair attribution' });
  expect(fetch.mock.calls[1][0]).toBe('/api/crew-performance/quality?page=0&size=10&sort=createdAt%2Cdesc&crewRunId=' + run.id);
  const cells = within(table).getAllByRole('cell');
  for (const label of ['P1', 'm1', 'codex', 'Agent Builder · r5', 'Team North · r2']) expect(cells[0].textContent).toContain(label);
  for (const label of ['P4', 'm3', 'Agent Fixer · r1', 'Team Central · r3']) expect(cells[1].textContent).toContain(label);
  expect(cells[0].textContent).not.toMatch(/Central|Fixer/);
  for (const label of ['75%', '25%', '1m 12s', 'Crew run', '3 / 4 without a linked repair'])
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
  expect(screen.getByText(/Only verifier requests linked to this Crew are shown/)).toBeTruthy();
  expect(screen.queryByText('Escaped defect rate')).toBeNull();
  expect(screen.queryByText('Cost per verified outcome')).toBeNull();
  fireEvent.click(toggle);
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  expect(screen.queryByRole('table')).toBeNull();
});

it('shows both original contributors on one repair row and counts the effort once', async () => {
  const second = { ...original, pieceId: 'P2', memberId: 'm2', agentId: run.id, agentName: 'Designer',
    teamId: member.workflowRunId, teamName: 'South' };
  const row = { ...trace, additionalOriginals: [second] };
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([run])))
    .mockResolvedValueOnce(reply({ source: null, ...page([row]), summary: { ...summary, firstPass: 2, internalAffected: 2 } }));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'First-pass quality' }));
  const table = within(await screen.findByRole('table', { name: 'Repair attribution' }));
  expect(table.getAllByRole('row')).toHaveLength(2);
  const [originals, repairer, , effort] = table.getAllByRole('cell');
  expect(originals.textContent).toMatch(/P1.*Agent Builder · r5.*Team North · r2.*P2.*m2.*Agent Designer · r5.*Team South · r2/);
  expect(repairer.textContent).toContain('Agent Fixer · r1');
  expect(effort.textContent).toBe('1m 12s');
  expect(screen.getByText('1 internal repair')).toBeTruthy();
  expect(screen.getByText('1 / 1 linked to an original')).toBeTruthy();
  expect(screen.getByText('1 / 1 repair pieces timed')).toBeTruthy();
});

it('pages repair attribution without recalculating rates from the visible page', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ ...trace, id: 'repair-' + i }));
  const totals = { ...summary, metrics: { crewMs: null, repairMs: 720000, linkedRepairMs: 720000, implementationMs: 0, repeatMs: 0, linkedRepeatMs: 0 },
    internalRepairs: 11, unknownOrigins: 1, repairPieces: 11, measuredRepairs: 10, repairMs: 720000,
    coverage: { ...summary.coverage, complete: 10, unresolved: 1 },
    accountability: { captured: 11, classified: 10, applicable: 11, linked: 10, assignments: 10, pinned: 10,
      unresolved: 1, duplicateMs: 0, confirmed: 10, inferred: 0, complete: false } };
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([run])))
    .mockResolvedValueOnce(reply({ source: null, ...page(rows, 0, 11), summary: totals }))
    .mockResolvedValueOnce(reply({ source: null, ...page([{ ...trace, link: 'ambiguous', original: null, effortMs: null,
      confidence: 'unresolved', classification: 'unresolved', needsReview: true }], 1, 11),
      summary: totals }));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'First-pass quality' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Next repairs' }));
  expect(await screen.findByText('Multiple possible originals')).toBeTruthy();
  expect(fetch.mock.calls[2][0]).toContain('page=1&size=10');
  expect(screen.getByText('75%')).toBeTruthy();
  const coverage = screen.getByText('Repair attribution').parentElement;
  expect(within(coverage).getByText('90.9%')).toBeTruthy();
  expect(within(coverage).getByText('10 / 11 linked to an original')).toBeTruthy();
  expect(within(coverage).getByText('Includes inferred matches')).toBeTruthy();
  expect(screen.getByText('10 / 11 repair pieces timed')).toBeTruthy();
  expect(screen.getByText(/1 repair without a clear origin/)).toBeTruthy();
});

it('isolates a repair response for a different board', async () => {
  const other = { ...trace, repair: { ...fix, crewRunId: member.workflowRunId } };
  const fetch = vi.fn().mockResolvedValueOnce(reply(page([run])))
    .mockResolvedValueOnce(reply({ source: null, ...page([other]), summary }));
  await open(fetch);
  fireEvent.click(await screen.findByRole('button', { name: 'First-pass quality' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Repair evidence belongs to a different run');
  expect(screen.queryByRole('table')).toBeNull();
});
