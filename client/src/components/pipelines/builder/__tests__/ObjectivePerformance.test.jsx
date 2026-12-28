import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { performanceCards } from '../../../../utils/performanceApi';
import { objectiveCohort } from '../../../../utils/objectiveCohortApi';
import WorkflowPerformance from '../WorkflowPerformance';

vi.mock('../../../../utils/performanceApi', async (original) => ({
  ...(await original()),
  performanceCards: vi.fn(),
}));

const asOf = '2026-12-27T08:00:00.000Z';
const registeredAt = '2026-11-12T08:00:00.000Z';
const firstRun = '11111111-1111-4111-8111-111111111111';
const secondRun = '22222222-2222-4222-8222-222222222222';
const coverage = (observed, eligible) => ({ observed, eligible });
const objective = {
  objectiveId: firstRun,
  runId: firstRun,
  runIds: [firstRun],
  project: 'example',
  purpose: 'work',
  registeredAt,
  asOf,
  scope: 'phase',
  scopeRevision: 1,
  state: 'complete',
  required: 1,
  verified: 1,
  missed: 0,
  unverified: 0,
  ready: null,
  held: null,
  activeMs: 480000,
  agentMs: 720000,
  wallMs: 480000,
  ownerWaitMs: 0,
  roles: { implementation: 600000, verification: 120000, diagnosis: 0, coordination: 0, setup: 0 },
  timingCoverage: coverage(3, 3),
  tokenCoverage: coverage(2, 3),
  totalTokens: 1200,
  costs: [{ currency: 'USD', amount: 0.21 }],
  costCoverage: coverage(1, 3),
  complete: true,
  outcome: {
    verification: { id: 'verification-1', status: 'verified', at: registeredAt, candidateDigest: 'a'.repeat(64) },
    owner: { decision: 'accepted', at: registeredAt, reason: null },
    reopenings: [],
  },
};
const failedObjective = {
  ...objective,
  objectiveId: secondRun,
  runId: secondRun,
  runIds: [secondRun],
  state: 'failed',
  verified: 0,
  unverified: 1,
  activeMs: 180000,
  agentMs: 180000,
  wallMs: null,
  roles: { implementation: 180000, verification: 0, diagnosis: 0, coordination: 0, setup: 0 },
  timingCoverage: coverage(1, 1),
  tokenCoverage: coverage(0, 1),
  totalTokens: null,
  costs: [],
  costCoverage: coverage(0, 1),
  outcome: {
    verification: { id: null, status: 'none', at: null, candidateDigest: null },
    owner: { decision: 'unknown', at: null, reason: null },
    reopenings: [],
  },
};
const summary = {
  eligible: 2,
  verified: 1,
  ownerAccepted: 1,
  ownerWithdrawn: 0,
  ownerUnknown: 1,
  reopened: 0,
  unfinished: 0,
  unsuccessful: 1,
  items: { met: 1, missed: 0, unverified: 1 },
  agentMs: 900000,
  activeMs: 660000,
  timingCoverage: coverage(4, 4),
  tokenCoverage: coverage(2, 4),
  totalTokens: 1200,
  ratio: {
    status: 'complete',
    agentMsPerAccepted: 900000,
    numeratorMs: 900000,
    denominator: 1,
    eligible: 2,
    mature: 2,
  },
};
const page = (currentPage, size, totalElements) => ({
  currentPage,
  size,
  totalElements,
  totalPages: Math.ceil(totalElements / size),
  hasNextPage: currentPage + 1 < Math.ceil(totalElements / size),
});
const cohort = { asOf, windowDays: 30, summary, data: [objective, failedObjective], page: page(0, 10, 2) };

function mockFetch(read) {
  const fetch = vi.fn(async (path) => {
    const url = new URL(path, 'http://localhost');
    expect(url.pathname).toBe('/api/pipelines/improvements/objectives');
    return read(url.searchParams);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const ok = (body) => ({ ok: true, json: async () => body });
function open(workflows = []) {
  performanceCards.mockResolvedValue({ asOf, data: [], page: page(0, 10, 0) });
  render(<WorkflowPerformance workflows={workflows} />);
  fireEvent.click(screen.getByRole('button', { name: 'Objectives' }));
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('adaptive-accounting objective performance', () => {
  it('shows 15 agent-minutes per accepted objective and keeps the outcomes and coverage distinct', async () => {
    mockFetch((params) => {
      expect(params.get('purpose')).toBe('work');
      expect(params.get('sort')).toBe('registeredAt,desc');
      return ok(cohort);
    });
    open();
    const ratio = await screen.findByTestId('objective-ratio');
    expect(ratio.textContent).toMatch(/15 agent-minutes per accepted objective/);
    expect(ratio.textContent).toMatch(/15 agent-minutes ÷ 1 qualifying objective/);
    expect(screen.getByTestId('objective-eligible').textContent).toBe('2');
    const metrics = {
      Verified: '1', 'Owner accepted': '1', 'Owner withdrawn': '0', 'Owner acceptance not recorded': '1',
      Reopened: '0', Unsuccessful: '1', Unfinished: '0', 'Items met': '1', 'Items missed': '0', 'Items unverified': '1',
      'Timing coverage': '4 / 4', 'Token coverage': '2 / 4', 'Follow-up coverage': '2 / 2',
    };
    for (const [label, value] of Object.entries(metrics)) {
      expect(screen.getByText(label, { selector: 'dt' }).nextElementSibling.textContent).toBe(value);
    }
    expect(screen.getByText(firstRun)).toBeTruthy();
    expect(screen.getByText(secondRun)).toBeTruthy();
  });

  it('preserves the whole-cohort summary when the accepted objective is on another page', async () => {
    const moreFailedObjectives = Array.from({ length: 10 }, (_, index) => ({
      ...failedObjective,
      objectiveId: 'failed-request-' + (index + 1),
      runId: null,
      runIds: [],
      scope: null,
      scopeRevision: 0,
      activeMs: 0,
      agentMs: 0,
      roles: { ...failedObjective.roles, implementation: 0 },
      timingCoverage: coverage(0, 0),
      tokenCoverage: coverage(0, 0),
      costCoverage: coverage(0, 0),
    }));
    const all = [objective, ...moreFailedObjectives, failedObjective];
    mockFetch((params) => {
      const currentPage = Number(params.get('page'));
      return ok({
        ...cohort,
        summary: {
          ...summary,
          eligible: 12,
          ownerUnknown: 11,
          unsuccessful: 11,
          items: { ...summary.items, unverified: 11 },
          ratio: { ...summary.ratio, eligible: 12, mature: 12 },
        },
        data: all.slice(currentPage * 10, (currentPage + 1) * 10),
        page: page(currentPage, 10, all.length),
      });
    });
    open();
    const ratio = await screen.findByTestId('objective-ratio');
    expect(screen.getByText(firstRun)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next objectives' }));
    expect(await screen.findByText(secondRun)).toBeTruthy();
    expect(screen.queryByText(firstRun)).toBeNull();
    expect(screen.getByTestId('objective-ratio').textContent).toBe(ratio.textContent);
    expect(screen.getByTestId('objective-eligible').textContent).toBe('12');
  });

  it.each([
    ['undefined', 'Undefined', 0, 2, coverage(4, 4)],
    ['incomplete', 'Incomplete', 1, 2, coverage(3, 4)],
    ['immature', 'Immature', 1, 1, coverage(4, 4)],
  ])('shows %s without reporting a numeric ratio', async (status, label, denominator, mature, timingCoverage) => {
    mockFetch(() => ok({
      ...cohort,
      summary: {
        ...summary,
        timingCoverage,
        ratio: { ...summary.ratio, status, agentMsPerAccepted: null, denominator, mature },
      },
    }));
    open();
    const ratio = await screen.findByTestId('objective-ratio');
    expect(ratio.textContent).toContain(label);
    expect(ratio.textContent).not.toContain('15 agent-minutes per accepted objective');
    expect(ratio.textContent).toContain('15 agent-minutes');
  });

  it('shows read failures, retries, and distinguishes an empty cohort', async () => {
    const empty = {
      ...cohort,
      data: [],
      page: page(0, 10, 0),
      summary: {
        ...summary,
        eligible: 0, verified: 0, ownerAccepted: 0, ownerUnknown: 0, unsuccessful: 0,
        items: { met: 0, missed: 0, unverified: 0 },
        agentMs: 0, activeMs: 0, timingCoverage: coverage(0, 0), tokenCoverage: coverage(0, 0),
        totalTokens: null,
        ratio: { status: 'undefined', agentMsPerAccepted: null, numeratorMs: 0, denominator: 0, eligible: 0, mature: 0 },
      },
    };
    mockFetch(() => ok(empty)).mockImplementationOnce(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ detail: 'Objective evidence unavailable.' }),
    }));
    open();
    expect((await screen.findByRole('alert')).textContent).toContain('Objective evidence unavailable.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No objectives in this cohort.')).toBeTruthy();
    expect(screen.getByTestId('objective-eligible').textContent).toBe('0');
  });

  it('polls the cohort and keeps evaluation separate from work when the filters change', async () => {
    vi.useFakeTimers();
    const fetch = mockFetch(() => ok(cohort));
    open([{ id: firstRun, name: 'Delivery' }]);
    await act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(10000); });
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByLabelText('Workflow'), { target: { value: firstRun } });
    fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'eval' } });
    await act(async () => {});
    const url = new URL(fetch.mock.calls.at(-1)[0], 'http://localhost');
    expect(url.searchParams.get('workflowId')).toBe(firstRun);
    expect(url.searchParams.get('purpose')).toBe('eval');
    const { signal } = fetch.mock.calls.at(-1)[1];
    fireEvent.click(screen.getByRole('button', { name: 'Objectives' }));
    expect(signal.aborted).toBe(true);
    const calls = fetch.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(10000); });
    expect(fetch).toHaveBeenCalledTimes(calls);
  });

  it('rejects each missing field in the cohort envelope, summary and nested objectives', async () => {
    const example = {
      ...cohort,
      data: [{
        ...objective,
        outcome: {
          ...objective.outcome,
          reopenings: [{ id: 'reopening-1', sourceRun: secondRun, at: asOf, severity: 'high' }],
        },
      }],
    };
    const fetch = mockFetch(() => ok(example));
    const fields = (value, prefix = []) => Object.entries(value).flatMap(([key, child]) => {
      const path = [...prefix, key];
      return [
        ...(Array.isArray(value) ? [] : [path]),
        ...(child && typeof child === 'object' ? fields(child, path) : []),
      ];
    });
    for (const path of fields(example)) {
      const invalid = JSON.parse(JSON.stringify(example));
      const parent = path.slice(0, -1).reduce((value, key) => value[key], invalid);
      delete parent[path.at(-1)];
      fetch.mockResolvedValueOnce(ok(invalid));
      const field = path.reduce((name, key) => /^\d+$/.test(key) ? name + '[' + key + ']' : [name, key].filter(Boolean).join('.'), '');
      await expect(objectiveCohort({ page: 0, size: 10 }), field).rejects.toThrow('field ' + field);
    }
    await expect(objectiveCohort({ page: 0, size: 10 })).resolves.toEqual(example);
  });

  it('rejects a numeric ratio paired with a zero denominator', async () => {
    mockFetch(() => ok({
      ...cohort,
      summary: { ...summary, ratio: { ...summary.ratio, denominator: 0 } },
    }));
    await expect(objectiveCohort({ page: 0, size: 10 })).rejects.toThrow('field summary.ratio.denominator');
  });
});
