import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Results, RunTable } from '../WorkflowPerformance';
import { QualityDetails } from '../CrewPerformance';
import { QualityReport } from '../CrewQuality';

const crewRunId = '11111111-1111-4111-8111-111111111111';
const workflowRunId = '22222222-2222-4222-8222-222222222222';
const asOf = '2026-11-12T08:00:00.000Z';
const run = {
  id: workflowRunId, status: 'running', exceptions: [], updatedAt: asOf, quality: 'open',
  activeMs: 5000, waitMs: 1000, loops: 0, window: 'outside', timingWindow: 'outside',
};
const origin = {
  crewRunId, stepIndex: 0, attempt: 2, round: 1, pieceId: 'P1',
  memberId: 'm1', provider: 'codex', model: 'example',
  agentId: '33333333-3333-4333-8333-333333333333', agentName: 'Builder', agentRevision: 5,
  teamId: '44444444-4444-4444-8444-444444444444', teamName: 'North', teamRevision: 2,
};
const repair = {
  classification: 'integration', confidence: 'confirmed', needsReview: false, reviewed: false, version: 0,
  id: 'internal:P8:P1', source: 'internal', workflowRunId, createdAt: asOf, checkId: null, impact: null,
  effortMs: 102000, link: 'explicit', original: origin, additionalOriginals: [],
  repair: { ...origin, pieceId: 'P8', attempt: 3, memberId: 'm3' }, requestedBy: null,
};
const finding = {
  ...repair, id: 'verifier:AC-1:P1', source: 'verifier', checkId: 'AC-1', impact: 'product',
  link: 'path', effortMs: null, repair: null,
  classification: 'implementation', confidence: 'inferred', needsReview: true,
};
const work = { id: 'work:P1', source: 'work', workflowRunId, createdAt: asOf, original: origin, internal: 1,
  verifier: 1, units: ['T1'], commit: 'ab'.repeat(20) };
const accountability = { captured: 2, classified: 2, applicable: 2, linked: 2, assignments: 2, pinned: 2,
  unresolved: 1, duplicateMs: 0, confirmed: 1, inferred: 1, complete: false };
const justInternal = { captured: 1, classified: 1, applicable: 1, linked: 1, assignments: 1, pinned: 1,
  unresolved: 0, duplicateMs: 0, confirmed: 1, inferred: 0, complete: true };
const prevention = { firstRepairs: 0, reopened: 0, executions: 0, repeatMs: 0, testMs: 0, untimed: 0 };
const summary = {
  prevention: { ...prevention, failed: 0, stopped: 0, assessedPauses: 0, unnecessaryPauses: 0 },
  metrics: { crewMs: null, repairMs: 102000, linkedRepairMs: 102000, implementationMs: 0, repeatMs: 0, linkedRepeatMs: 0 },
  accountability,
  originals: 7, firstPass: 6, internalAffected: 1, escaped: 1, internalRepairs: 1, verifierRequests: 1,
  coverage: { complete: 2, partial: 0, unresolved: 0, inheritedOriginals: 0, findings: 0, linkedFindings: 0 },
  unknownOrigins: 0, repairMs: 102000, measuredRepairs: 1, repairPieces: 1, runs: 1, verified: 0,
  closed: 1, costTurns: 0, costUsd: null, unresolved: 0, costPerVerifiedUsd: null,
};
const base = '/api/crew-performance/quality?page=0&size=10&sort=createdAt%2Cdesc&';
function reply(data, extra = {}, currentPage = 0, totalElements = data.length) {
  const totalPages = Math.ceil(totalElements / 10);
  return new Response(JSON.stringify({
    asOf, source: null, summary, data,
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

const assigned = { ...origin, teamId: null, teamName: null, teamRevision: null, assignmentSource: 'override',
  originTeamName: 'Med Tier', originTeamRevision: 8 };
const traceability = { failedChecks: 16, linkedChecks: 16, followUpPieces: 6, linkedPieces: 6, unmeasuredPieces: 0,
  implementationMs: 90000, supportingMs: 30000, unallocatedMs: 0 };
const grouped = {
  ...summary, metrics: { crewMs: null, repairMs: 222000, linkedRepairMs: 222000, implementationMs: 90000, repeatMs: 0, linkedRepeatMs: 0 },
  traceability, verifierRequests: 5, repairMs: 222000, repairPieces: 7, measuredRepairs: 7,
  coverage: { ...summary.coverage, complete: 6 },
  accountability: { ...accountability, captured: 6, classified: 6, applicable: 6, linked: 6, assignments: 6,
    pinned: 6, confirmed: 6, inferred: 0, unresolved: 0, complete: true },
};
const pieces = ['implementation', 'implementation', 'test', 'documentation', 'evidence', 'implementation']
  .map((activity, i) => ({
    activity, effortMs: activity === 'implementation' ? 30000 : 10000,
    piece: { ...origin, pieceId: 'P' + (i + 9), memberId: 'm' + (i + 4), round: 2, attempt: 3,
      assignmentSource: 'team', originTeamName: null, originTeamRevision: null },
  }));
const issues = [[0, 2], [1, 2], [3], [4], [5]].map((indexes, i) => {
  const checkIds = Array.from({ length: [5, 3, 3, 2, 3][i] }, (_, j) => 'check-' + i + '-' + j);
  const followUps = indexes.map(n => pieces[n]);
  const primary = followUps.find(f => f.activity === 'implementation');
  return {
    ...finding, original: assigned, link: 'explicit', confidence: 'confirmed', needsReview: false,
    id: 'issue-' + i, checkId: checkIds[0], checkIds, followUps,
    repair: primary?.piece ?? null, effortMs: primary?.effortMs ?? null,
  };
});

it('shows Verify 3 origins from an earlier board and pending evidence on the board doing the repairs', async () => {
  const previous = '55555555-5555-4555-8555-555555555555';
  const crossBoard = { ...issues[0], original: { ...assigned, crewRunId: previous, pieceId: 'P68' },
    originBasis: 'delivery' };
  const pending = { ...issues[1], original: null, link: 'unknown', confidence: 'unresolved', needsReview: true };
  const totals = { ...grouped, unknownOrigins: 1, coverage: { ...grouped.coverage, complete: 5, unresolved: 1 },
    accountability: { ...grouped.accountability, linked: 5, assignments: 5, pinned: 5, confirmed: 5,
      unresolved: 1, complete: false } };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply([repair, crossBoard, pending, ...issues.slice(2)],
    { summary: totals })));
  render(<QualityDetails Results={Results} crewRunId={crewRunId} />);
  const rows = await table();
  expect(rows.getByText('P68')).toBeTruthy();
  expect(rows.getByText('Replaced source lines')).toBeTruthy();
  expect(rows.getByText('Pending review')).toBeTruthy();
});

it.each(['mixed pieces', 'foreign primary', 'no link'])('rejects out-of-scope verifier evidence with %s', async kind => {
  const foreign = { ...pieces[2], piece: { ...pieces[2].piece, crewRunId: workflowRunId } };
  const invalid = { ...issues[0] };
  if (kind === 'mixed pieces') invalid.followUps = [pieces[0], foreign];
  if (kind === 'foreign primary') invalid.repair = foreign.piece;
  if (kind === 'no link') {
    invalid.followUps = [];
    invalid.original = foreign.piece;
  }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply([repair, invalid, ...issues.slice(1)], { summary: grouped })));
  render(<QualityDetails Results={Results} crewRunId={crewRunId} />);
  expect((await screen.findByRole('alert')).textContent).toContain('Repair evidence belongs to a different run');
});

it('distinguishes failed checks, verifier issues and shared follow-up pieces without adding time twice', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply([repair, ...issues], { summary: grouped })));
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
  const repairs = await table();
  expect(screen.getByText('Assessment complete')).toBeTruthy();
  expect(screen.getByText('5 verifier issues')).toBeTruthy();
  expect(screen.getByText('16 failed checks')).toBeTruthy();
  expect(screen.getByText('7 / 7 repair pieces timed')).toBeTruthy();
  expect(screen.getByText('3m 42s')).toBeTruthy();
  const coverage = within(screen.getByRole('region', { name: 'Verifier follow-up' }));
  for (const [label, value] of [['Checks linked to issues', '16 / 16'], ['Pieces explicitly linked', '6 / 6'],
    ['Pieces timed', '6 / 6'], ['Implementation', '1m 30s'], ['Supporting work', '30s']])
    expect(coverage.getByText(label).nextElementSibling.textContent).toBe(value);
  expect(coverage.getByText(/Shared pieces count once/)).toBeTruthy();
  expect(coverage.queryByText(/incomplete/)).toBeNull();
  const rows = repairs.getAllByRole('row');
  expect(rows.length).toBe(7);
  const first = within(rows[2]);
  const effort = within(first.getAllByRole('cell').at(-1));
  expect(effort.getByText('Implementation · 30s')).toBeTruthy();
  expect(effort.getByText('Test · 10s')).toBeTruthy();
  expect(effort.getByText('11111111/P11')).toBeTruthy();
  for (const text of ['check-0-0', 'check-0-4', 'P9', 'P11', 'Implementation · 30s', 'Test · 10s',
    'm6 · codex · example', 'Individual override', 'Workflow team · Med Tier · r8']) {
    expect(first.getByText(text)).toBeTruthy();
  }
  expect(first.getAllByText('North · r2')).toHaveLength(2);
  expect(first.queryByText('No team recorded')).toBeNull();
  expect(repairs.getAllByText('P11')).toHaveLength(2);
  expect(repairs.getByText('Documentation · 10s')).toBeTruthy();
  expect(repairs.getByText('Evidence · 10s')).toBeTruthy();
});

it('flags unlinked and untimed verifier work separately and labels legacy path matches', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply([repair,
    { ...issues[0], repair: pieces[0].piece, effortMs: 30000, followUps: [] },
    { ...issues[1], followUps: [{ ...pieces[2], effortMs: null }], repair: null, effortMs: null },
    ...issues.slice(2)], { summary: { ...grouped, metrics: { crewMs: null, repairMs: 182000, linkedRepairMs: 182000, implementationMs: 60000, repeatMs: 0, linkedRepeatMs: 0 },
    repairMs: 182000, repairPieces: 6, measuredRepairs: 5,
      accountability: { ...grouped.accountability, complete: false }, traceability: {
        ...traceability, linkedChecks: 14, linkedPieces: 4, unmeasuredPieces: 1, unallocatedMs: 30000,
        implementationMs: 30000, supportingMs: 20000 } } })));
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
  await table();
  const coverage = within(screen.getByRole('region', { name: 'Verifier follow-up' }));
  expect(screen.getByText('Assessment incomplete')).toBeTruthy();
  for (const text of ['Follow-up coverage incomplete', '14 / 16', '4 / 6', '5 / 6', 'Time without an explicit link'])
    expect(coverage.getByText(text)).toBeTruthy();
  expect(coverage.getByText(/may include inferred matches/)).toBeTruthy();
  expect(screen.getByText('Inferred repair by path')).toBeTruthy();
  expect(screen.getByText('P9')).toBeTruthy();
  expect(screen.getByText('Test · Unavailable')).toBeTruthy();
});

it('keeps the assigned team distinct from the workflow team on original pieces', () => {
  render(<QualityReport source="work" rows={[{ ...work, original: assigned }]} summary={grouped} />);
  const originals = within(screen.getByRole('table', { name: 'Original work' }));
  for (const text of ['Individual override', 'Workflow team · Med Tier · r8'])
    expect(originals.getByText(text)).toBeTruthy();
  expect(originals.queryByText('No team recorded')).toBeNull();
});

it('inspects a workflow without loading effort, counting distinct repaired originals and showing pinned assignments', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding]));
  vi.stubGlobal('fetch', fetch);
  render(<RunTable runs={[run]} />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(quality());
  const rows = (await table()).getAllByRole('row');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(base + 'workflowRunId=' + workflowRunId);
  expect(screen.getByText('6 / 7 without a linked repair')).toBeTruthy();
  expect(screen.getByText('1 / 1 repair pieces timed')).toBeTruthy();
  const first = within(rows[1]);
  for (const text of ['P8', 'Step 1 · attempt 3', '1m 42s', 'Recorded link', 'P1',
    'm1 · codex · example', 'Step 1 · attempt 2', 'Builder · r5', 'North · r2']) {
    expect(first.getAllByText(text).length).toBeGreaterThan(0);
  }
  for (const id of [origin.crewRunId, workflowRunId, origin.agentId, origin.teamId])
    expect(first.getAllByTitle(id).length).toBeGreaterThan(0);
  expect(within(rows[2]).getByText('AC-1')).toBeTruthy();
  expect(within(rows[2]).getByText('Inferred from path')).toBeTruthy();
  fireEvent.click(quality());
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
});

it('keeps assignment-only and ambiguous verifier evidence distinct from Crew pieces and shows missing attribution', async () => {
  const assignment = {
    ...origin, attempt: null, crewRunId: null, pieceId: null, memberId: null, round: null, model: null, provider: null,
    teamId: null, teamName: null, teamRevision: null,
  };
  const one = { ...finding, link: 'step', original: assignment };
  const fetch = vi.fn().mockResolvedValueOnce(reply([
    one, { ...one, id: 'verifier:AC-2', checkId: 'AC-2', link: 'ambiguous', original: null,
      classification: 'unresolved', confidence: 'unresolved' },
  ], { summary: { ...summary, originals: 0, firstPass: 0, internalAffected: 0, escaped: 0,
    coverage: { ...summary.coverage, complete: 1, unresolved: 1 },
    accountability: { ...accountability, classified: 1, linked: 1, assignments: 1, pinned: 0, confirmed: 0, unresolved: 2 },
    internalRepairs: 0, verifierRequests: 2, unknownOrigins: 1, measuredRepairs: 0, repairPieces: 0, repairMs: 0,
    metrics: { crewMs: null, repairMs: 0, linkedRepairMs: 0, implementationMs: 0, repeatMs: 0, linkedRepeatMs: 0 }, } }));
  vi.stubGlobal('fetch', fetch);
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
  const rows = (await table()).getAllByRole('row');
  expect(screen.getByText(/1 repair without a clear origin/)).toBeTruthy();
  expect(screen.getByText('No original pieces measured.')).toBeTruthy();
  expect(within(rows[1]).getByText('Step 1 · multiple attempts')).toBeTruthy();
  expect(within(rows[1]).getByText('Inferred from step')).toBeTruthy();
  expect(within(rows[1]).getByText('No team recorded')).toBeTruthy();
  expect(within(rows[2]).getByText('Multiple possible originals')).toBeTruthy();
  expect(within(rows[2]).queryByTitle(assignment.agentId)).toBeNull();
});

it('pages Crew repair links, resets the page on filter change and retains the summary without matching rows', async () => {
  const totals = { ...summary, runs: 0, originals: 1, firstPass: 0, verifierRequests: 10,
    coverage: { ...summary.coverage, complete: 11 },
    accountability: { ...accountability, captured: 11, classified: 11, applicable: 11, linked: 11,
      assignments: 11, pinned: 11, unresolved: 10, inferred: 10 } };
  const rows = Array.from({ length: 10 }, (_, n) => ({
    ...finding, checkId: 'AC-' + (n + 1), id: 'verifier:' + n,
  }));
  const fetch = vi.fn().mockResolvedValueOnce(reply(rows, { summary: totals }, 0, 11))
    .mockResolvedValueOnce(reply([repair], { summary: totals }, 1, 11))
    .mockResolvedValueOnce(reply([{ ...work, verifier: 10 }], { source: 'work', summary: totals }))
    .mockResolvedValueOnce(reply([], { source: 'verifier', summary: { ...summary, runs: 0, escaped: 0,
      verifierRequests: 0, coverage: { ...summary.coverage, complete: 1 }, accountability: justInternal } }));
  vi.stubGlobal('fetch', fetch);
  render(<QualityDetails Results={Results} crewRunId={crewRunId} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Next repairs' }));
  await screen.findByText('P8');
  expect(screen.getByText('10 verifier requests')).toBeTruthy();
  expect(screen.getByText('Escaped defect rate')).toBeTruthy();
  expect(screen.queryByText('Cost per verified outcome')).toBeNull();
  const url = base + 'crewRunId=' + crewRunId;
  expect(fetch.mock.calls[1][0]).toBe(url.replace('page=0', 'page=1'));
  const filter = screen.getByLabelText('Show evidence');
  fireEvent.change(filter, { target: { value: 'work' } });
  const originals = within(await screen.findByRole('table', { name: 'Original work' }));
  for (const text of ['1 Crew · 10 Verify', 'Original agent', 'Original team', 'P1', 'Builder · r5', 'North · r2'])
    expect(originals.getByText(text)).toBeTruthy();
  for (const id of [crewRunId, workflowRunId, origin.agentId, origin.teamId]) expect(originals.getByTitle(id)).toBeTruthy();
  expect(originals.getByText('T1')).toBeTruthy();
  expect(originals.getByTitle(work.commit).textContent).toContain('abababab');
  expect(originals.getByText(crewRunId + '/P1')).toBeTruthy();
  expect(fetch.mock.calls[2][0]).toBe(url + '&source=work');
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
  fireEvent.change(filter, { target: { value: 'verifier' } });
  await screen.findByText('No matching evidence.');
  expect(fetch.mock.calls[3][0]).toBe(url + '&source=verifier');
  expect(screen.getByText('6 / 7 without a linked repair')).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});

it('rejects malformed summaries, other runs and mismatched repair sources even on empty pages', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding], { summary: { ...summary, firstPass: 8 } }))
    .mockResolvedValueOnce(reply([repair, { ...finding, workflowRunId: crewRunId }]))
    .mockResolvedValueOnce(reply([], { source: 'verifier', summary: { ...summary, verifierRequests: 0,
      escaped: 0, coverage: { ...summary.coverage, complete: 1 }, accountability: justInternal } }))
    .mockResolvedValueOnce(reply([repair], { source: 'internal' }));
  vi.stubGlobal('fetch', fetch);
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
  expect((await screen.findByRole('alert')).textContent).toMatch(/firstPass/);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText(/Repair evidence belongs to a different run/);
  fireEvent.change(screen.getByLabelText('Show evidence'), { target: { value: 'internal' } });
  await screen.findByText(/Quality evidence has a different source/);
  expect(fetch.mock.calls[2][0]).toContain('source=internal');
  expect(screen.queryByRole('table', { name: 'Repair attribution' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('P8');
  expect(screen.getByText('1 verifier request')).toBeTruthy();
});

const foreign = { ...origin, crewRunId: workflowRunId };
const earlier = { ...origin, crewRunId: '55555555-5555-4555-8555-555555555555', pieceId: 'P5' };
const inherited = {
  ...repair, id: crewRunId + '/P10', original: earlier, repair: { ...repair.repair, pieceId: 'P10' },
};

it('keeps the whole board visible when local P10 repairs earlier P5, including in the internal filter', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply([inherited, finding]))
    .mockResolvedValueOnce(reply([inherited], { source: 'internal' })));
  render(<QualityDetails Results={Results} crewRunId={crewRunId} />);
  const rows = await table();
  expect(rows.getByText('AC-1')).toBeTruthy();
  expect(rows.getByText('P5')).toBeTruthy();
  expect(rows.getByText('P10')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Show evidence'), { target: { value: 'internal' } });
  expect((await table()).getByText('P10')).toBeTruthy();
});

it('shows a reviewed repair on an originating board named among multiple sources', async () => {
  const reviewed = { ...inherited, additionalOriginals: [origin], reviewed: true, version: 1 };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply([reviewed, { ...finding, original: earlier }], {
    summary: { ...summary, accountability: { ...accountability, assignments: 3, pinned: 3 } },
  })));
  render(<QualityDetails Results={Results} crewRunId={earlier.crewRunId} />);
  expect((await table()).getByText('P10')).toBeTruthy();
});

it.each([
  ['standalone internal repair with a foreign source', 'internal', { ...inherited, workflowRunId: null }],
  ['foreign internal repair without a review', 'internal', { ...inherited, original: origin,
    id: earlier.crewRunId + '/P10', repair: { ...inherited.repair, crewRunId: earlier.crewRunId } }],
  ['another board’s reviewed repair', 'internal', { ...inherited, reviewed: true, version: 1,
    id: workflowRunId + '/P10', repair: { ...inherited.repair, crewRunId: workflowRunId } }],
  ['internal repair with a mismatched key', 'internal', { ...inherited, id: earlier.crewRunId + '/P10' }],
  ['internal repair inferred across boards', 'internal', { ...inherited, link: 'path' }],
  ['original work', 'work', { ...work, original: foreign }],
  ['verifier origin', 'verifier', { ...finding, original: foreign }],
  ['additional verifier origin', 'verifier', { ...finding, additionalOriginals: [foreign] }],
])('rejects another Crew in %s', async (_, source, row) => {
  const totals = { ...summary, originals: 1, firstPass: 0, runs: 0 };
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding], { summary: totals }))
    .mockResolvedValueOnce(reply([row], { source, summary: totals }));
  vi.stubGlobal('fetch', fetch);
  render(<QualityDetails Results={Results} crewRunId={crewRunId} />);
  await table();
  fireEvent.change(screen.getByLabelText('Show evidence'), { target: { value: source } });
  expect((await screen.findByRole('alert')).textContent).toContain('Repair evidence belongs to a different run');
  expect(screen.queryByRole('table')).toBeNull();
});

function openReviewQueue(fetch) {
  vi.stubGlobal('fetch', fetch);
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
}

const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => screen.getByRole('button', { name: 'Save review' });

it('reports the six accountability checks, distinguishes inference and reviews the pending evidence', async () => {
  const updated = { ...summary, accountability: {
    ...accountability, confirmed: 2, inferred: 0, unresolved: 0, complete: true,
  } };
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding]))
    .mockResolvedValueOnce(reply([finding], { source: 'pending' }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1 })))
    .mockResolvedValueOnce(reply([], { source: 'pending', summary: updated }));
  openReviewQueue(fetch);
  const rows = (await table()).getAllByRole('row');
  expect(within(rows[1]).getByText('Confirmed')).toBeTruthy();
  expect(within(rows[1]).getByText('Integration')).toBeTruthy();
  expect(within(rows[2]).getByText('Inferred')).toBeTruthy();
  expect(within(rows[2]).getByText('Pending review')).toBeTruthy();
  const checks = within(screen.getByRole('region', { name: 'Accountability' }));
  expect(checks.getByText('Assessment incomplete')).toBeTruthy();
  for (const [metric, value] of [
    ['Captured', '2 / 2'], ['Classified', '2 / 2'], ['Linked originals', '2 / 2'],
    ['Pinned assignments', '2 / 2'], ['Pending review', '1'], ['Duplicate effort', '0 ms'],
  ]) expect(checks.getByText(metric).nextElementSibling.textContent).toBe(value);
  expect(checks.getByText('1 confirmed · 1 inferred')).toBeTruthy();
  change('Show evidence', 'pending');
  const queue = await table();
  expect(queue.getAllByRole('row')).toHaveLength(2);
  expect(fetch.mock.calls[1][0]).toContain('workflowRunId=' + workflowRunId + '&source=pending');
  fireEvent.click(queue.getByRole('button', { name: 'Review AC-1' }));
  expect(screen.getByLabelText('Original references').value).toBe(crewRunId + '/P1');
  expect(save().disabled).toBe(true);
  change('Reason', '  Reviewed both commits  ');
  change('Classification', 'missing');
  change('Original references', crewRunId + '/P1, ' + crewRunId + '/P2');
  fireEvent.click(save());
  expect(await screen.findByText('Review saved.')).toBeTruthy();
  expect(await screen.findByText('Assessment complete')).toBeTruthy();
  expect(screen.getByText('No matching evidence.')).toBeTruthy();
  const [url, options] = fetch.mock.calls[2];
  expect(url).toBe('/api/crew-performance/quality/review');
  expect(options.method).toBe('PUT');
  expect(new Headers(options.headers).get('Content-Type')).toBe('application/json');
  expect(JSON.parse(options.body)).toEqual({ workflowRunId, crewRunId: null, version: 0, repairId: finding.id,
    reason: 'Reviewed both commits', classification: 'missing', originals: [crewRunId + '/P1', crewRunId + '/P2'] });
  expect(fetch.mock.calls[3][0]).toBe(fetch.mock.calls[1][0]);
});

it('validates references and reasons, rejects a stale review and reloads the reviewed exception', async () => {
  const exception = { ...finding, classification: 'baseline', original: null, link: 'unknown',
    confidence: 'exception', needsReview: false, version: 2, reviewed: true };
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, { ...finding, reviewed: true, version: 1,
    confidence: 'unresolved', classification: 'unresolved', original: null, link: 'unknown' }], {
    summary: { ...summary, unknownOrigins: 1, escaped: 0,
      coverage: { ...summary.coverage, complete: 1, unresolved: 1 }, accountability: {
      ...accountability, classified: 1, linked: 1, assignments: 1, pinned: 1, inferred: 0,
    } },
  })).mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Outdated review' }), { status: 409 }))
    .mockResolvedValueOnce(reply([repair, exception], { summary: { ...summary, escaped: 0, unknownOrigins: 1,
      coverage: { ...summary.coverage, complete: 1, unresolved: 1 }, accountability: {
      ...accountability, applicable: 1, linked: 1, assignments: 1, pinned: 1, inferred: 0, unresolved: 0, complete: true,
    } } }));
  openReviewQueue(fetch);
  const rows = await table();
  expect(rows.getAllByText('Unresolved').length).toBeGreaterThan(0);
  fireEvent.click(rows.getByRole('button', { name: 'Review AC-1' }));
  change('Classification', 'specification');
  change('Reason', 'Examined the plan');
  for (const invalid of ['', 'P1', crewRunId + '/P0', crewRunId + '/P2, ' + crewRunId + '/P2', 'step/1/0', 'step/0/1, ' + crewRunId + '/P1']) {
    change('Original references', invalid);
    expect(save().disabled).toBe(true);
  }
  change('Original references', 'step/0/1');
  for (const invalid of ['  ', 'x'.repeat(1001)]) {
    change('Reason', invalid);
    expect(save().disabled).toBe(true);
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  change('Reason', 'Checked against approved plan');
  fireEvent.click(save());
  expect((await screen.findByRole('alert')).textContent).toMatch(/changed/i);
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ version: 1, originals: ['step/0/1'] });
  expect(save().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Reload evidence' }));
  expect(await screen.findByText('Exception')).toBeTruthy();
  expect(screen.getByText('Reviewed · v2')).toBeTruthy();
});

it('sends a standalone Crew exception without an original and requires a valid saved version', async () => {
  const local = { ...repair, workflowRunId: null };
  const fetch = vi.fn().mockResolvedValueOnce(reply([local], { summary: {
    ...summary, runs: 0, escaped: 0, verifierRequests: 0, coverage: { ...summary.coverage, complete: 1 }, accountability: justInternal,
  } })).mockResolvedValueOnce(new Response(JSON.stringify({ version: '1' })));
  vi.stubGlobal('fetch', fetch);
  render(<QualityDetails Results={Results} crewRunId={crewRunId} />);
  fireEvent.click((await table()).getByRole('button', { name: 'Review P8' }));
  change('Classification', 'infrastructure');
  expect(screen.queryByLabelText('Original references')).toBeNull();
  change('Reason', 'Runner unavailable');
  fireEvent.click(save());
  expect((await screen.findByRole('alert')).textContent).toMatch(/version/);
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ workflowRunId: null, crewRunId,
    version: 0, repairId: repair.id, reason: 'Runner unavailable', classification: 'infrastructure', originals: [] });
  expect(screen.queryByText('Review saved.')).toBeNull();
});

it('labels a reviewed step as confirmed and flags duplicate effort even when no reviews remain', async () => {
  const step = { ...origin, crewRunId: null, round: null, pieceId: null, memberId: null, provider: null, model: null };
  const reviewed = { ...finding, original: step, link: 'step', reviewed: true, version: 1,
    confidence: 'confirmed', needsReview: false };
  openReviewQueue(vi.fn().mockResolvedValueOnce(reply([repair, reviewed], { summary: { ...summary, escaped: 0,
    accountability: { ...accountability, confirmed: 2, inferred: 0, unresolved: 0, duplicateMs: 15000 } } })));
  const rows = await table();
  expect(rows.getByText('Confirmed step')).toBeTruthy();
  expect(rows.queryByText('Inferred from step')).toBeNull();
  expect(screen.getByText('Assessment incomplete')).toBeTruthy();
  expect(screen.getByText('Duplicate effort').nextElementSibling.textContent).toBe('15s');
});

it('identifies a matching covered unit as an inference distinct from a path match', async () => {
  openReviewQueue(vi.fn().mockResolvedValueOnce(reply([repair, { ...finding, link: 'unit' }])));
  const rows = await table();
  expect(rows.getByText('Inferred from covered unit')).toBeTruthy();
  expect(rows.queryByText('Inferred from path')).toBeNull();
});

it.each(['infrastructure', 'baseline'])('excludes %s exceptions from attribution and missing-origin warnings', async classification => {
  const exception = { ...finding, classification, confidence: 'exception', original: null, link: 'unknown',
    needsReview: false, reviewed: true, version: 1 };
  const totals = { ...summary, escaped: 0, unknownOrigins: 1,
    coverage: { ...summary.coverage, complete: 1, unresolved: 1 }, accountability: {
    ...accountability, applicable: 1, linked: 1, assignments: 1, pinned: 1, inferred: 0, unresolved: 0, complete: true,
  } };
  openReviewQueue(vi.fn().mockResolvedValueOnce(reply([repair, exception], { summary: totals })));
  await table();
  const attribution = within(screen.getByText('Repair attribution').parentElement);
  expect(attribution.getByText('1 / 1 linked to an original')).toBeTruthy();
  expect(attribution.getByText('100%')).toBeTruthy();
  expect(attribution.getByText('1 exception excluded')).toBeTruthy();
  expect(attribution.getByText('1 complete · 0 partial · 0 unresolved')).toBeTruthy();
  expect(screen.queryByText(/without a clear origin/)).toBeNull();
});

it('keeps a partially attributed repair pending and charges its effort once across findings', async () => {
  const attribution = { method: 'reviewed', coverage: 'partial', findings: [
    { category: 'policy', originalIds: [crewRunId + '/P1'] },
    { category: 'documentation', originalIds: [] },
  ] };
  const coverage = { complete: 0, partial: 1, unresolved: 0, inheritedOriginals: 1, findings: 2, linkedFindings: 1 };
  const partial = { ...repair, attribution, needsReview: true, repair: { ...repair.repair, pieceId: 'P39' } };
  const totals = { ...summary, verifierRequests: 0, escaped: 0, coverage,
    accountability: { ...justInternal, unresolved: 1, complete: false } };
  openReviewQueue(vi.fn().mockResolvedValueOnce(reply([partial], { summary: totals }))
    .mockResolvedValueOnce(reply([partial], { source: 'pending', summary: totals })));
  await table();
  change('Show evidence', 'pending');
  const rows = await table();
  const attributionTile = within(screen.getByText('Repair attribution').parentElement);
  expect(attributionTile.getByText('0%')).toBeTruthy();
  expect(attributionTile.getByText('0 complete · 1 partial · 0 unresolved')).toBeTruthy();
  expect(attributionTile.getByText('1 / 2 findings linked')).toBeTruthy();
  expect(screen.getByText('Linked originals').nextElementSibling.textContent).toBe('1 / 1');
  expect(screen.getByText('Assessment incomplete')).toBeTruthy();
  expect(screen.getByText(/earlier original.*reviewed handoffs/)).toBeTruthy();
  expect(screen.queryByText(/without a clear origin/)).toBeNull();
  expect(rows.getByText('Reviewed evidence · partial')).toBeTruthy();
  expect(rows.getByText(/Policy exception.*P1/).title).toBe(crewRunId + '/P1');
  expect(rows.getByText('Documentation · unassigned')).toBeTruthy();
  expect(rows.getByText('Pending review')).toBeTruthy();
  expect(rows.getByText('1m 42s')).toBeTruthy();
  expect(rows.getByRole('button', { name: 'Review P39' })).toBeTruthy();
});

it('distinguishes the planning decision from replaced source lines and lets reviewers retain the actual split', async () => {
  const omission = { ...repair, classification: 'missing', original: { ...assigned, pieceId: 'P0' }, originBasis: 'plan' };
  const fix = { ...finding, link: 'explicit', originBasis: 'delivery', confidence: 'confirmed', needsReview: false };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply([omission, fix])));
  render(<RunTable runs={[run]} />);
  fireEvent.click(quality());
  const list = await table();
  expect(list.getByText('Planning decision')).toBeTruthy();
  expect(list.getByText('Replaced source lines')).toBeTruthy();
  fireEvent.click(list.getByRole('button', { name: 'Review P8' }));
  expect(screen.getByDisplayValue(crewRunId + '/P0')).toBeTruthy();
  const reason = screen.getByLabelText(/reason|evidence for/i);
  fireEvent.change(reason, { target: { value: 'Initial split omitted the documented work' } });
  expect(screen.getByRole('button', { name: /save review/i }).disabled).toBe(false);
});

const measured = {
  crewMs: 300000, repairMs: 102000, implementationMs: 60000, repeatMs: 30000,
  linkedRepairMs: 102000, linkedRepeatMs: 30000,
};

it('shows the completed CodeDeck run with different denominators for repeat work and total repairs', () => {
  const metrics = { crewMs: 28084987, repairMs: 7238483, implementationMs: 2719231, repeatMs: 1718830,
    linkedRepairMs: 7238483, linkedRepeatMs: 1718830 };
  render(<QualityReport rows={[]} summary={{ ...summary, originals: 51, firstPass: 36, repairMs: metrics.repairMs, metrics }} />);
  expect(screen.getByText('70.6%')).toBeTruthy();
  expect(screen.getByText('36 / 51 without a linked repair')).toBeTruthy();
  const repeat = within(screen.getByText('Repeat implementation').parentElement);
  expect(repeat.getByText('63.2%')).toBeTruthy();
  expect(repeat.getByText('28m 39s / 45m 19s')).toBeTruthy();
  const repairs = within(screen.getByText('Repair share of Crew time').parentElement);
  expect(repairs.getByText('25.8%')).toBeTruthy();
  expect(repairs.getByText('2h 0m 38s / 7h 48m 5s')).toBeTruthy();
  expect(screen.getByText(/earlier repairs.*preventable/i)).toBeTruthy();
});

it.each([null, 0])('distinguishes unavailable ratios from zero work for %s Crew time', crewMs => {
  const metrics = { ...measured, crewMs, implementationMs: 0, repeatMs: 0, repairMs: 0, linkedRepeatMs: 0 };
  render(<QualityReport rows={[]} summary={{ ...summary, originals: 0, firstPass: 0, internalAffected: 0, escaped: 0, metrics }} />);
  expect(within(screen.getByText('First-pass yield').parentElement).getByText('N/A')).toBeTruthy();
  const repeat = within(screen.getByText('Repeat implementation').parentElement);
  expect(repeat.getByText('N/A')).toBeTruthy();
  const repairs = within(screen.getByText('Repair share of Crew time').parentElement);
  expect(repairs.getByText('N/A')).toBeTruthy();
  expect(repairs.getByText(crewMs === null ? '0 ms / Unavailable' : '0 ms / 0 ms')).toBeTruthy();
});

it.each([
  ['crew', 'Crew', { workflowRunId }],
  ['team', 'Executing team', { workflowId: workflowRunId, revision: 5, purpose: 'production' }],
  ['agent', 'Workflow agent', { crewRunId }],
  ['member', 'Crew member', { crewRunId }],
  ['model', 'Model', { workflowRunId }],
])('keeps %s breakdowns in scope and separates repairs performed from repairs linked to originals', async (source, label, scope) => {
  const totals = { ...summary, metrics: measured, prevention: { ...summary.prevention, repeatMs: 30000 } };
  const group = { id: source + ':1', label: 'North', source, createdAt: null, originals: 2, firstPass: 1,
    prevention: { ...prevention, firstRepairs: 3, reopened: 1, executions: 4, repeatMs: 30000, testMs: 3000 },
    metrics: { ...measured, linkedRepairMs: 45000, linkedRepeatMs: 15000 } };
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding], { summary: totals }))
    .mockResolvedValueOnce(reply([group], { source, summary: totals }));
  vi.stubGlobal('fetch', fetch);
  render(<QualityDetails Results={Results} {...scope} />);
  await table();
  fireEvent.change(screen.getByLabelText('Show evidence'), { target: { value: source } });
  const groups = within(await screen.findByRole('table', { name: 'Quality by ' + label }));
  expect(fetch.mock.calls[1][0]).toBe(base + new URLSearchParams({ ...scope, source }));
  expect(groups.getByRole('rowheader', { name: 'North' })).toBeTruthy();
  expect(groups.getByText('1 / 2')).toBeTruthy();
  expect(groups.getByText('30s / 1m 0s')).toBeTruthy();
  expect(groups.getByText('34%')).toBeTruthy();
  expect(groups.getByText('1m 42s / 5m 0s')).toBeTruthy();
  expect(groups.getByText('45s linked')).toBeTruthy();
  expect(groups.getByText('15s repeat')).toBeTruthy();
  expect(groups.getByText('1 / 3 reopened')).toBeTruthy();
  expect(groups.getByText('3s focused tests')).toBeTruthy();
});

it('pages agent groups and avoids assigning a perfect yield to a repair-only agent', async () => {
  const totals = { ...summary, metrics: measured, prevention: { ...summary.prevention, repeatMs: 30000 } };
  const source = 'agent';
  const metrics = { ...measured, linkedRepairMs: 0, linkedRepeatMs: 0 };
  const groups = Array.from({ length: 11 }, (_, i) => ({
    id: 'agent:' + i, label: 'Developer ' + i, source, createdAt: null, originals: 0, firstPass: 0, metrics, prevention,
  }));
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding], { summary: totals }))
    .mockResolvedValueOnce(reply(groups.slice(0, 10), { source, summary: totals }, 0, 11))
    .mockResolvedValueOnce(reply(groups.slice(10), { source, summary: totals }, 1, 11));
  vi.stubGlobal('fetch', fetch);
  render(<QualityDetails Results={Results} workflowRunId={workflowRunId} />);
  await table();
  fireEvent.change(screen.getByLabelText('Show evidence'), { target: { value: source } });
  fireEvent.click(await screen.findByRole('button', { name: 'Next groups' }));
  await screen.findByRole('rowheader', { name: 'Developer 10' });
  expect(screen.getByRole('rowheader', { name: 'Developer 10' }).nextElementSibling.textContent).toContain('N/A');
  expect(fetch.mock.calls[2][0]).toBe(base.replace('page=0', 'page=1') + 'workflowRunId=' + workflowRunId + '&source=agent');
});

it('keeps the CodeDeck repeat time visible when older runs lack accepted rule proofs', () => {
  render(<QualityReport rows={[]} summary={{ ...summary, originals: 51, firstPass: 36, verified: 1, runs: 1,
    prevention: { ...summary.prevention, repeatMs: 1718830 } }} />);
  expect(within(screen.getByText('Repeat time per verified delivery').parentElement).getByText('28m 39s')).toBeTruthy();
  expect(within(screen.getByText('First repairs reopened').parentElement).getByText('N/A')).toBeTruthy();
  expect(within(screen.getByText('Unnecessary design pauses').parentElement).getByText('N/A')).toBeTruthy();
});

it('includes unsuccessful runs in effort without counting them as deliveries', () => {
  render(<QualityReport rows={[]} summary={{ ...summary, verified: 2, runs: 5,
    prevention: { firstRepairs: 4, reopened: 1, executions: 6, testMs: 2000, repeatMs: 150000,
      failed: 1, stopped: 2, untimed: 1, assessedPauses: 0, unnecessaryPauses: 0 } }} />);
  expect(within(screen.getByText('Repeat time per verified delivery').parentElement).getByText('1m 15s')).toBeTruthy();
  expect(screen.getByText(/2 verified · 1 failed · 2 stopped/)).toBeTruthy();
  expect(within(screen.getByText('First repairs reopened').parentElement).getByText('25%')).toBeTruthy();
  expect(screen.getByText(/6 accepted proofs · 2s/)).toBeTruthy();
  expect(screen.getByText(/1 untimed repeat/)).toBeTruthy();
});

it('does not invent delivery rates without verified outcomes', () => {
  render(<QualityReport rows={[]} summary={{ ...summary, verified: 0, runs: 1,
    prevention: { ...summary.prevention, repeatMs: 45000 } }} />);
  expect(within(screen.getByText('Repeat time per verified delivery').parentElement).getByText('N/A')).toBeTruthy();
});

it('does not turn absent implementation and rule evidence into zero repeat time', () => {
  render(<QualityReport rows={[]} summary={{ ...summary, verified: 1, runs: 1 }} />);
  expect(within(screen.getByText('Repeat time per verified delivery').parentElement).getByText('N/A')).toBeTruthy();
});

it('asks only on verifier reviews and preserves an explicit owner assessment on reload', async () => {
  const changed = { ...finding, version: 1, reviewed: true, designPause: 'unnecessary', confidence: 'confirmed',
    needsReview: false };
  const updated = { ...summary, prevention: { ...summary.prevention, assessedPauses: 1, unnecessaryPauses: 1 } };
  const fetch = vi.fn().mockResolvedValueOnce(reply([repair, finding]))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1 })))
    .mockResolvedValueOnce(reply([repair, changed], { summary: updated }));
  openReviewQueue(fetch);
  const rows = await table();
  fireEvent.click(rows.getByRole('button', { name: 'Review P8' }));
  expect(screen.queryByLabelText('Design pause (optional)')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(rows.getByRole('button', { name: 'Review AC-1' }));
  expect(screen.getByLabelText('Design pause (optional)').value).toBe('');
  change('Design pause (optional)', 'unnecessary');
  change('Reason', 'New scope caused this repair');
  fireEvent.click(save());
  expect(await screen.findByText('Design pause · Unnecessary')).toBeTruthy();
  expect(JSON.parse(fetch.mock.calls[1][1].body).designPause).toBe('unnecessary');
  const pauses = within(screen.getByText('Unnecessary design pauses').parentElement);
  expect(pauses.getByText('100%')).toBeTruthy();
  expect(pauses.getByText('1 / 1 owner-assessed repairs')).toBeTruthy();
  fireEvent.click((await table()).getByRole('button', { name: 'Review AC-1' }));
  expect(screen.getByLabelText('Design pause (optional)').value).toBe('unnecessary');
});
