import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { performanceCards, performanceRuns } from '../../../../utils/performanceApi';
import WorkflowsScreen from '../WorkflowsScreen';
import WorkflowPerformance from '../WorkflowPerformance';

vi.mock('../../../../utils/performanceApi', async (original) => ({
  ...(await original()),
  performanceCards: vi.fn(),
  performanceRuns: vi.fn(),
}));
vi.mock('../../../../utils/pipelineRecords', async (original) => ({
  ...(await original()),
  loadDefinitions: async () => ({
    settings: { roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 } },
    workflows: [],
    roles: [],
    templates: [],
    stepPresets: [],
  }),
}));
const showToast = vi.fn();
vi.mock('../../../ToastContext', () => ({ useToast: () => ({ showToast }) }));

const asOf = '2026-11-12T08:00:00.000Z';
const card = {
  mode: 'delivery',
  findings: 0,
  openExceptions: 0,
  resolvedExceptions: 0,
  currentRevision: true,
  incidents: [],
  workflowId: '11111111-1111-4111-8111-111111111111',
  kaizen: {
    assessment: 'Faster with quality risk.',
    verdict: 'mixed',
    hypothesis: 'Verify the missing check.',
    target: 'Verify each completion.',
    followUp: 'Pending measurement.',
  },
  name: 'Delivery',
  revision: 3,
  purpose: 'work',
  total: 14,
  active: 1,
  waiting: 1,
  interrupted: 1,
  userStops: 1,
  settled: 10,
  completed: 8,
  verified: 6,
  risks: 1,
  unknown: 1,
  timed: 7,
  medianActiveMs: 300000,
  baselineMs: null,
  medianWaitMs: 0,
  looped: 3,
  level: 'action',
  reason: 'A completion has a proof gap.',
  action: 'Review the closing evidence.',
};
const run = {
  findings: 0,
  exceptions: [],
  reportDelivered: false,
  id: '22222222-2222-4222-8222-222222222222',
  status: 'complete',
  stopReason: null,
  updatedAt: asOf,
  quality: 'risk',
  activeMs: null,
  waitMs: null,
  loops: 2,
  window: 'current',
  timingWindow: 'other',
  issue: 'Proof gap',
};
const response = (data, currentPage = 0, totalPages = data.length ? 1 : 0) => ({
  data,
  asOf,
  page: {
    currentPage,
    totalPages,
    size: 10,
    totalElements: data.length,
    hasNextPage: currentPage + 1 < totalPages,
  },
});
function open() {
  render(<WorkflowsScreen />);
  fireEvent.click(screen.getByRole('button', { name: 'Performance' }));
}
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('separates completed, verified and timed samples and shows the decision and next step', async () => {
  performanceCards.mockResolvedValue(response([card]));
  open();
  expect(screen.getByRole('status').textContent).toMatch(/Loading/);
  expect(await screen.findByText(card.reason)).toBeTruthy();
  expect(screen.getByText('Action needed', { selector: 'strong' })).toBeTruthy();
  expect(screen.getByText(card.action)).toBeTruthy();
  fireEvent.click(screen.getByText(/Revision comparison/));
  for (const text of [
    card.kaizen.assessment,
    card.kaizen.target,
    card.kaizen.hypothesis,
    card.kaizen.followUp,
  ])
    expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByText('8 / 10')).toBeTruthy();
  expect(screen.getByText('6 / 8')).toBeTruthy();
  expect(screen.getByText('7 of 8 timed')).toBeTruthy();
  expect(screen.getByText(/latest 5 timed completions/i)).toBeTruthy();
  expect(screen.getByText('5m 0s')).toBeTruthy();
  expect(screen.getByText('0 ms')).toBeTruthy();
  expect(screen.getByText('Prior median · Unavailable')).toBeTruthy();
  expect(performanceRuns).not.toHaveBeenCalled();
});

it('labels and filters accepted deferrals without counting them as verified', async () => {
  const label = 'Completed with deferred verification';
  performanceCards.mockResolvedValue(
    response([
      {
        ...card,
        level: 'deferred',
        settled: 8,
        verified: 7,
        unknown: 0,
        reason: 'The owner deferred checks.',
        action: 'Review the deferred checks.',
      },
    ]),
  );
  open();
  await screen.findByText('The owner deferred checks.');
  expect(screen.getByText(label, { selector: 'strong' })).toBeTruthy();
  expect(screen.getByText('7 / 8')).toBeTruthy();
  expect(screen.getByRole('option', { name: label }).value).toBe('deferred');
  fireEvent.change(screen.getByLabelText('Attention'), { target: { value: 'deferred' } });
  expect(performanceCards).toHaveBeenLastCalledWith(expect.objectContaining({ page: 0, level: 'deferred' }));
  fireEvent.click(screen.getByText('How the signals work'));
  expect(screen.getByText(/checks left for you are the only issue/i)).toBeTruthy();
  expect(screen.getByText(/accepted limits with only/i)).toBeTruthy();
  expect(screen.getByText(/evaluation rubric/i)).toBeTruthy();
});

it('preserves expanded run evidence and page during refresh and cancels when hidden', async () => {
  vi.useFakeTimers();
  performanceCards.mockResolvedValue(response([{ ...card, purpose: 'eval' }]));
  performanceRuns.mockResolvedValueOnce(response([run], 0, 2)).mockResolvedValue(
    response(
      [
        {
          ...run,
          status: 'stopped',
          stopReason: 'no_progress',
          issue: null,
          window: 'other',
          quality: 'open',
        },
      ],
      1,
      2,
    ),
  );
  open();
  await act(async () => vi.advanceTimersByTimeAsync(0));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Show runs/ })));
  expect(performanceRuns).toHaveBeenCalledWith(
    expect.objectContaining({ workflowId: card.workflowId, revision: 3, purpose: 'eval', page: 0 }),
  );
  expect(screen.getByText(run.id)).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'Timing window' })).toBeTruthy();
  expect(screen.getByText(run.issue)).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Next runs' })));
  expect(screen.getByText('no progress', { selector: 'td small' })).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(performanceCards).toHaveBeenCalledTimes(2);
  expect(performanceRuns).toHaveBeenCalledTimes(3);
  expect(performanceRuns).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
  fireEvent.click(screen.getByRole('button', { name: 'Workflow builder' }));
  expect(performanceRuns.mock.calls.at(-1)[0].signal.aborted).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(performanceCards).toHaveBeenCalledTimes(2);
});

it('pages through workflows and keeps evidence failures local', async () => {
  performanceCards
    .mockResolvedValueOnce(response([card], 0, 2))
    .mockResolvedValue(response([{ ...card, name: 'Review' }], 1, 2));
  performanceRuns.mockRejectedValue(new Error('Evidence unavailable'));
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Next workflows' }));
  expect(await screen.findByText('Review')).toBeTruthy();
  expect(performanceCards).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
  fireEvent.click(screen.getByRole('button', { name: /Show runs/ }));
  expect((await screen.findByRole('alert')).textContent).toContain('Evidence unavailable');
  expect(screen.getByText('Review')).toBeTruthy();
});

it('offers a retry after a failed read and distinguishes empty history', async () => {
  performanceCards.mockRejectedValueOnce(new Error('Service unavailable')).mockResolvedValue(response([]));
  open();
  expect((await screen.findByRole('alert')).textContent).toContain('Service unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/No workflow runs/)).toBeTruthy();
});

it('filters across all pages by workflow, attention and purpose and explains the decision thresholds', async () => {
  performanceCards.mockResolvedValue(response([card]));
  render(<WorkflowsScreen />);
  fireEvent.click(screen.getByRole('button', { name: 'Performance' }));
  await screen.findByText(card.reason);
  fireEvent.change(screen.getByLabelText('Attention'), { target: { value: 'action' } });
  fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'work' } });
  expect(performanceCards).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 0, level: 'action', purpose: 'work' }),
  );
  expect(screen.getByLabelText('Workflow').value).toBe('');
  fireEvent.click(screen.getByText('How the signals work'));
  expect(screen.getByText(/80%/)).toBeTruthy();
  expect(screen.getByText(/50%/)).toBeTruthy();
});

it('starts on current revisions including live issues from older revisions and can browse history', async () => {
  const incident = {
    cause: 'infrastructure',
    runId: run.id,
    step: 'Verify',
    reason: 'No progress',
    action: 'Inspect the terminal.',
    live: true,
  };
  performanceCards.mockResolvedValue(response([{ ...card, currentRevision: false, incidents: [incident] }]));
  open();
  await screen.findByText(card.reason);
  expect(performanceCards).toHaveBeenCalledWith(expect.objectContaining({ scope: 'current', page: 0 }));
  expect(screen.getByText('Historical')).toBeTruthy();
  const incidents = screen.getByRole('list', { name: 'Run issues' });
  for (const part of [
    'Live',
    'Infrastructure',
    incident.step,
    incident.runId,
    incident.reason,
    incident.action,
  ]) {
    expect(incidents.textContent).toContain(part);
  }
  for (const scope of ['history', '']) {
    await act(async () => fireEvent.change(screen.getByLabelText('Revisions'), { target: { value: scope } }));
    expect(performanceCards).toHaveBeenLastCalledWith(expect.objectContaining({ scope, page: 0 }));
  }
});

it('identifies recorded issues and explains the checks that work without a baseline', async () => {
  const issue = {
    cause: 'infrastructure',
    runId: run.id,
    step: 'Build',
    reason: 'Repeated failures',
    action: 'Review the logs.',
    live: false,
  };
  performanceCards.mockResolvedValue(response([{ ...card, incidents: [issue] }]));
  open();
  expect((await screen.findByRole('list', { name: 'Run issues' })).textContent).toContain('Recorded');
  fireEvent.click(screen.getByText('How the signals work'));
  expect(screen.getByText(/2 hours/).textContent).toMatch(/3 consecutive attempts/);
  expect(screen.getByText(/2 errors on the same step/)).toBeTruthy();
});

it('shows high findings separately from report verification and defaults to Work', async () => {
  performanceCards.mockResolvedValue(response([{ ...card, mode: 'report', findings: 59 }]));
  performanceRuns.mockResolvedValue(response([{ ...run, reportDelivered: true, findings: 4 }]));
  open();
  await screen.findByText(card.reason);
  expect(screen.getByLabelText('Purpose').value).toBe('work');
  expect(performanceCards).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'work' }));
  expect(screen.getByText('Verified reports')).toBeTruthy();
  expect(screen.getByText(/59 high or critical/).textContent).toMatch(/repeat/);
  fireEvent.click(screen.getByRole('button', { name: /Show runs/ }));
  expect(await screen.findByText('4 high or critical findings')).toBeTruthy();
});

it('retains the recorded stop while crediting replay reports', async () => {
  performanceCards.mockResolvedValue(response([{ ...card, mode: 'replay', purpose: 'eval' }]));
  performanceRuns.mockResolvedValue(
    response([{ ...run, status: 'stopped', stopReason: 'user', reportDelivered: true }]),
  );
  open();
  fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'eval' } });
  expect(performanceCards).toHaveBeenLastCalledWith(expect.objectContaining({ purpose: 'eval' }));
  expect(await screen.findByText('Replay reports')).toBeTruthy();
  expect(screen.queryByText(/high or critical findings across reports/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Show runs/ }));
  expect((await screen.findByText('Report delivered')).closest('td').textContent).toContain('stopped');
});

it('tracks exception status and kind on the supporting run', async () => {
  performanceCards.mockResolvedValue(response([{ ...card, openExceptions: 1, resolvedExceptions: 1 }]));
  performanceRuns.mockResolvedValue(
    response([
      {
        ...run,
        exceptions: [
          { id: 'owner.1', label: 'Live test', kind: 'owner', state: 'open' },
          { id: 'base.1', label: 'Manifest check', kind: 'baseline', state: 'resolved' },
        ],
      },
    ]),
  );
  open();
  expect(await screen.findByText(/Exceptions · 1 open · 1 resolved/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Show runs/ }));
  expect(await screen.findByText('Open · Owner · Live test')).toBeTruthy();
  expect(screen.getByText('Resolved · Baseline · Manifest check')).toBeTruthy();
});

const prevention = { firstRepairs: 0, reopened: 0, executions: 0, repeatMs: 0, testMs: 0, untimed: 0 };
const summary = {
  prevention: { ...prevention, failed: 0, stopped: 0, assessedPauses: 0, unnecessaryPauses: 0 },
  metrics: { crewMs: null, repairMs: 0, linkedRepairMs: 0, implementationMs: 0, repeatMs: 0, linkedRepeatMs: 0 },
  accountability: { captured: 1, classified: 1, applicable: 1, linked: 1, assignments: 1, pinned: 0,
    unresolved: 1, duplicateMs: 0, confirmed: 0, inferred: 1, complete: false },
  originals: 4, firstPass: 3, internalAffected: 0, escaped: 1, internalRepairs: 0, verifierRequests: 1,
  coverage: { complete: 1, partial: 0, unresolved: 0, inheritedOriginals: 0, findings: 0, linkedFindings: 0 },
  unknownOrigins: 0, repairMs: 0, measuredRepairs: 0, repairPieces: 0, verified: 2, runs: 4,
  costUsd: 7, costTurns: 10, closed: 10, unresolved: 0, costPerVerifiedUsd: 3.5,
};
const original = {
  crewRunId: '44444444-4444-4444-8444-444444444444', round: 1, pieceId: 'P1', memberId: 'm1',
  provider: 'codex', model: 'example', stepIndex: 0, attempt: 1, agentId: run.id, agentRevision: 1,
  agentName: null, teamId: null, teamName: null, teamRevision: null,
};
const request = {
  id: 'verifier-1', source: 'verifier', workflowRunId: run.id, createdAt: asOf,
  checkId: 'AC-1', impact: 'product', link: 'path', original, additionalOriginals: [], repair: null,
  classification: 'implementation', confidence: 'inferred', needsReview: true, reviewed: false, version: 0,
  requestedBy: { ...original, crewRunId: null, round: null, pieceId: null, memberId: null, provider: null,
    model: null, agentId: card.workflowId, agentName: 'Reviewer', stepIndex: 1, attempt: 3 },
  effortMs: null,
};
it('distinguishes verifier requests from confirmed attribution and reports cost per verified outcome by revision', async () => {
  performanceCards.mockResolvedValue(response([card]));
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ source: null, ...response([request]), summary })));
  vi.stubGlobal('fetch', fetch);
  render(<WorkflowPerformance workflows={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: 'First-pass quality' }));
  await screen.findByRole('table', { name: 'Repair attribution' });
  const url = new URL(fetch.mock.calls[0][0], 'https://example.test');
  expect(Object.fromEntries(url.searchParams)).toEqual({ workflowId: card.workflowId, revision: '3',
    purpose: 'work', page: '0', size: '10', sort: 'createdAt,desc' });
  for (const text of ['First-pass yield', 'Internal repair rate', 'Escaped defect rate', 'Rework effort',
    'Cost per verified outcome', '$3.50', '2 / 4 verified', '25%', '1 verifier request',
    'Repair attribution', '100%', '1 / 1 linked to an original', 'Includes inferred matches',
    'Agent 22222222 · r1', 'No team recorded', 'Reviewer · r1', 'Step 2 · attempt 3', 'Inferred from path', 'AC-1'])
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
});

it('preserves coverage and unavailable rates for one live run with no repair rows', async () => {
  performanceCards.mockResolvedValue(response([card]));
  performanceRuns.mockResolvedValue(response([run]));
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ source: null, ...response([]),
    summary: { ...summary, originals: 0, firstPass: 0, escaped: 0, verifierRequests: 0,
      coverage: { ...summary.coverage, complete: 0 },
      accountability: { captured: 0, classified: 0, applicable: 0, linked: 0, assignments: 0, pinned: 0,
        unresolved: 0, duplicateMs: 0, confirmed: 0, inferred: 0, complete: true },
      runs: 1, verified: 0, costTurns: 2, unresolved: 3, costPerVerifiedUsd: null } })));
  vi.stubGlobal('fetch', fetch);
  render(<WorkflowPerformance workflows={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show runs' }));
  fireEvent.click(await screen.findByRole('button', { name: 'First-pass quality for ' + run.id }));
  expect(await screen.findByText('No recorded repairs.')).toBeTruthy();
  expect(fetch.mock.calls[0][0]).toContain('workflowRunId=' + run.id);
  expect(screen.getByText('No original pieces measured.')).toBeTruthy();
  expect(screen.getByText('2 / 10 turns priced · 3 unresolved')).toBeTruthy();
  expect(screen.getByText('Repair attribution').parentElement.querySelector('dd').textContent).toBe('Unavailable');
  expect(screen.queryByText('0%')).toBeNull();
  expect(screen.queryByText('$0.00')).toBeNull();
});

it('identifies inferred step attribution without treating it as a piece match', async () => {
  performanceCards.mockResolvedValue(response([card]));
  const step = { ...request.requestedBy, stepIndex: 0, attempt: null, agentId: run.id, agentName: 'Builder',
    teamId: card.workflowId, teamName: 'Delivery team', teamRevision: 2 };
  const body = { source: null, ...response([{ ...request, original: step, link: 'step' }]),
    summary: { ...summary, originals: 0, firstPass: 0, escaped: 0 } };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body))));
  render(<WorkflowPerformance workflows={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: 'First-pass quality' }));
  expect(await screen.findByText('Inferred from step')).toBeTruthy();
  expect(screen.getByText('Builder · r1')).toBeTruthy();
  expect(screen.getByText('Step 1 · multiple attempts')).toBeTruthy();
  expect(screen.getByText('Delivery team · r2')).toBeTruthy();
  expect(screen.getByText(/Step matches are excluded from piece rates/)).toBeTruthy();
  expect(screen.getByText('No original pieces measured.')).toBeTruthy();
});
