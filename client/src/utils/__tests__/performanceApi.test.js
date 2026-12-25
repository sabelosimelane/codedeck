import { afterEach, expect, it, vi } from 'vitest';
import { performanceCards, performanceRuns } from '../performanceApi';
import {
  validatePerformanceCard,
  validatePerformanceRun,
  validatePerformancePage,
} from '../../../../shared/workflow-performance.mjs';

const asOf = '2026-10-12T12:00:00.000Z';
const cohort = { workflowId: '11111111-1111-4111-8111-111111111111', revision: 2, purpose: 'eval' };
const card = {
  mode: 'delivery',
  findings: 0,
  openExceptions: 0,
  resolvedExceptions: 0,
  currentRevision: true,
  incidents: [],
  ...cohort,
  kaizen: {
    previousRevision: 1,
    escapes: 1,
    loopRounds: 4,
    bottleneck: 'Quality',
    hypothesis: 'Review earlier',
    target: 'Zero risks',
    verdict: 'mixed',
    assessment: 'One risk',
    followUp: 'Awaiting evidence',
  },
  name: 'Delivery',
  total: 30,
  active: 1,
  waiting: 1,
  interrupted: 2,
  userStops: 1,
  settled: 10,
  completed: 9,
  verified: 6,
  risks: 1,
  unknown: 2,
  timed: 8,
  looped: 3,
  medianActiveMs: 10.5,
  medianWaitMs: 0,
  baselineMs: null,
  level: 'action',
  reason: 'One risk',
  action: 'Check evidence',
};
const run = {
  findings: 0,
  exceptions: [],
  reportDelivered: false,
  id: '22222222-2222-4222-8222-222222222222',
  status: 'complete',
  stopReason: null,
  updatedAt: asOf,
  quality: 'verified',
  activeMs: 23,
  waitMs: 0,
  loops: 1,
  window: 'current',
  timingWindow: 'current',
  issue: null,
};
const page = { currentPage: 0, size: 1, totalElements: 2, totalPages: 2, hasNextPage: true };
const cards = { data: [card], page, asOf };
const runs = { data: [run], page, asOf };
const query = { page: 0, size: 1 };
const base = '/api/pipelines/improvements/performance';
afterEach(() => vi.unstubAllGlobals());

it('fetches only the requested workflow and evidence pages with abort signals', async () => {
  const { signal } = new AbortController();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => cards })
      .mockResolvedValueOnce({ ok: true, json: async () => runs }),
  );
  await expect(performanceCards({ ...query, signal })).resolves.toBe(cards);
  await expect(performanceRuns({ ...query, ...cohort, signal })).resolves.toBe(runs);
  expect(fetch).toHaveBeenCalledWith(base + '?page=0&size=1', { signal });
  expect(fetch).toHaveBeenCalledWith(
    base + '/runs?workflowId=' + cohort.workflowId + '&revision=2&purpose=eval&page=0&size=1',
    { signal },
  );
});

it('validates each response before displaying evidence and surfaces request errors', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => runs })
      .mockResolvedValueOnce({ ok: true, json: async () => cards })
      .mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ message: 'Invalid query' }) }),
  );
  await expect(performanceCards(query)).rejects.toThrow(/workflowId/);
  await expect(performanceRuns({ ...query, ...cohort })).rejects.toThrow(/id/);
  await expect(performanceCards(query)).rejects.toMatchObject({ status: 400, message: 'Invalid query' });
});

it('accepts untimed cohorts, stopped runs, and empty pages', () => {
  const untimed = { ...card, medianActiveMs: null, medianWaitMs: null, timed: 0, baselineMs: null };
  expect(validatePerformanceCard(untimed)).toBe(untimed);
  const stop = {
    ...run,
    status: 'stopped',
    stopReason: 'user',
    window: 'other',
    timingWindow: 'other',
    issue: 'Owner stop',
    activeMs: null,
    waitMs: null,
    quality: 'open',
  };
  expect(validatePerformanceRun(stop)).toBe(stop);
  const empty = {
    asOf,
    data: [],
    page: { ...page, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false },
  };
  expect(validatePerformancePage(empty, 'runs')).toBe(empty);
});

for (const [label, sample, validate] of [
  ['card', card, validatePerformanceCard],
  ['run', run, validatePerformanceRun],
  ['page', page, (value) => validatePerformancePage({ ...cards, page: value }, 'cards')],
  ['response', cards, (value) => validatePerformancePage(value, 'cards')],
]) {
  it('requires every field in the ' + label + ' even where null is permitted', () => {
    expect(() => validate(null)).toThrow(TypeError);
    for (const key of Object.keys(sample)) {
      const incomplete = { ...sample, [key]: undefined };
      expect(() => validate(incomplete)).toThrow(key);
      if (sample[key] !== null) expect(() => validate({ ...sample, [key]: null })).toThrow(key);
    }
  });
}

it('refuses malformed or inconsistent workflow counts and durations', () => {
  for (const bad of [
    { workflowId: 'abc' },
    { revision: 0 },
    { name: ' ' },
    { name: 'x'.repeat(65) },
    { purpose: 'sandbox' },
    { total: 14 },
    { active: -1 },
    { waiting: 0.5 },
    { interrupted: '1' },
    { userStops: NaN },
    { settled: 11 },
    { completed: 11 },
    { verified: 7 },
    { risks: -1 },
    { unknown: 1 },
    { timed: 10 },
    { timed: 0 },
    { looped: 11 },
    { medianActiveMs: -1 },
    { medianWaitMs: Infinity },
    { baselineMs: -1 },
    { timed: 4, baselineMs: 10 },
    { level: 'invalid' },
    { reason: ' ' },
    { action: '' },
  ])
    expect(() => validatePerformanceCard({ ...card, ...bad })).toThrow(TypeError);
});

it('refuses inconsistent statuses and malformed run evidence', () => {
  for (const bad of [
    { id: 'test' },
    { status: 'done' },
    { status: 'stopped', stopReason: 'closed', quality: 'open' },
    { stopReason: 'user' },
    { status: 'running' },
    { quality: 'open' },
    { quality: 'pass' },
    { updatedAt: '2026' },
    { activeMs: -1 },
    { activeMs: null },
    { waitMs: '1' },
    { loops: 0.5 },
    { window: 'pending' },
    { timingWindow: 'future' },
    { activeMs: null, waitMs: null, timingWindow: 'current' },
    { issue: ' ' },
  ])
    expect(() => validatePerformanceRun({ ...run, ...bad })).toThrow(TypeError);
});

it('refuses inconsistent pages, kinds, timestamps or a bad row anywhere on the page', () => {
  for (const bad of [
    { currentPage: -1 },
    { currentPage: 100001 },
    { size: 0 },
    { size: 101 },
    { size: 1.1 },
    { totalElements: -1 },
    { totalPages: 3 },
    { hasNextPage: false },
    { hasNextPage: 1 },
  ])
    expect(() => validatePerformancePage({ ...cards, page: { ...page, ...bad } }, 'cards')).toThrow(
      TypeError,
    );
  expect(() => validatePerformancePage(cards, 'other')).toThrow('kind');
  expect(() => validatePerformancePage({ ...cards, asOf: 'yesterday' }, 'cards')).toThrow('asOf');
  expect(() => validatePerformancePage({ ...cards, data: [] }, 'cards')).toThrow('data');
  const both = {
    ...cards,
    data: [card, { ...card, revision: 0 }],
    page: { ...page, size: 2, totalPages: 1, hasNextPage: false },
  };
  expect(() => validatePerformancePage(both, 'cards')).toThrow('revision');
});

it('sends only selected scorecard filters and keeps pagination', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => cards }));
  await performanceCards({
    ...query,
    workflowId: cohort.workflowId,
    runId: run.id,
    purpose: 'work',
    level: 'action',
  });
  const params = new URL(fetch.mock.calls[0][0], 'http://example.test').searchParams;
  expect(Object.fromEntries(params)).toEqual({
    page: '0',
    size: '1',
    workflowId: cohort.workflowId,
    purpose: 'work',
    level: 'action',
    runId: run.id,
  });
});

it('rejects missing or inconsistent revision analysis fields', () => {
  for (const key of Object.keys(card.kaizen)) {
    expect(() => validatePerformanceCard({ ...card, kaizen: { ...card.kaizen, [key]: undefined } })).toThrow(
      key,
    );
  }
  for (const bad of [
    { previousRevision: 2 },
    { previousRevision: 0 },
    { previousRevision: null },
    { escapes: 31 },
    { escapes: -1 },
    { loopRounds: 2.5 },
    { loopRounds: 2 },
    { bottleneck: ' ' },
    { hypothesis: null },
    { target: 0 },
    { verdict: 'best' },
    { verdict: 'baseline' },
    { assessment: '' },
  ]) {
    expect(() => validatePerformanceCard({ ...card, kaizen: { ...card.kaizen, ...bad } })).toThrow(TypeError);
  }
});

it('passes revision scope through to the paginated query and omits it for all revisions', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => cards }));
  for (const scope of ['current', 'history', '']) {
    await performanceCards({ ...query, scope });
    expect(fetch.mock.calls.at(-1)[0]).toBe(base + '?page=0&size=1' + (scope ? '&scope=' + scope : ''));
  }
});

it('sends period sides and refuses a response for a different period', async () => {
  const period = { from: '2026-10-01T00:00:00.000Z', to: null };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...cards, period }) }));
  await performanceCards({ ...query, period });
  expect(fetch.mock.calls[0][0]).toContain('from=2026-10-01T00%3A00%3A00.000Z');
  expect(fetch.mock.calls[0][0]).not.toContain('&to=');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ...runs, period: { from: null, to: null } }) }));
  await expect(performanceRuns({ ...query, ...cohort, period })).rejects.toThrow('period.from');
});
