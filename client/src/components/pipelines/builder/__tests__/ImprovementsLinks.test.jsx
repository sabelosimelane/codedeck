import React from 'react';
import { afterEach, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import ImprovementsLinks, { validateMatch, validateMetrics } from '../ImprovementsLinks';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const originRun = '6d079853-3e6a-474e-a094-2ff23cf81ea3',
  sourceRun = 'ba1de771-ae74-404e-bffd-25fd03daefc5';
const match = { originRun, candidateDigest: 'a'.repeat(64), reason: 'Task reference', checks: ['A12'] };
const metrics = {
  windowDays: 30,
  asOf: '2026-12-16T12:00:00.000Z',
  deliveries: 2,
  immature: 0,
  affected: 1,
  escapes: 1,
  rate: 0.5,
  severity: { critical: 0, high: 1, medium: 0, low: 0 },
  meanDelayMs: 30000,
  repeatCauses: 0,
  falseAlarms: 0,
  covered: 2,
  elapsedMs: 600000,
  cost: 2,
};
it('validates matches and the maturity report before rendering', () => {
  for (const [guard, obj] of [
    [validateMatch, match],
    [validateMetrics, metrics],
  ]) {
    expect(guard(obj)).toEqual(obj);
    for (const k of Object.keys(obj)) expect(() => guard({ ...obj, [k]: undefined }), k).toThrow();
  }
  for (const k of Object.keys(metrics.severity))
    expect(() => validateMetrics({ ...metrics, severity: { ...metrics.severity, [k]: -1 } })).toThrow();
  expect(() => validateMatch({ ...match, checks: [null] })).toThrow();
  expect(() => validateMatch({ ...match, candidateDigest: 'bad' })).toThrow();
  expect(() => validateMetrics({ ...metrics, rate: 2 })).toThrow();
});
function fixture() {
  const history = [];
  const fetch = vi.fn(async (url, opt) => {
    const link = url.includes('/links'),
      source = url.includes('sourceRun=');
    if (opt.method === 'POST') {
      const b = JSON.parse(opt.body);
      const row = {
        ...b,
        id: b.operationId,
        status: { propose: 'proposed', confirm: 'confirmed', retract: 'retracted', reject: 'rejected' }[
          b.action
        ],
        revision: b.expectedRevision + 1,
        createdAt: metrics.asOf,
      };
      history.unshift(row);
      return { ok: true, json: async () => row };
    }
    return {
      ok: true,
      json: async () => ({
        data: link ? (source ? history : []) : source ? [{ id: originRun, match }] : [],
        page: { hasNextPage: false },
        metrics,
      }),
    };
  });
  vi.stubGlobal('fetch', fetch);
  render(<ImprovementsLinks id={sourceRun} onSaved={vi.fn()} />);
  fireEvent.click(screen.getByText('Linked findings'));
  return { history, fetch };
}
const fill = (key, value) => fireEvent.change(screen.getByLabelText(key), { target: { value } });
async function propose() {
  await screen.findByText('Task reference', { exact: false });
  expect(screen.getByLabelText('Original delivery').value).toBe('');
  fill('Original delivery', originRun);
  fill('Affected check', 'A12');
  fill('Severity', 'high');
  fill('Defect key', 'bad-contract');
  fill('What failed', 'Rejected report');
  fill('Reason', 'Reproduced');
  fill('Proof reference', 'Test A12 at original commit');
  fireEvent.click(screen.getByText('Propose link'));
}
it('requires explicit owner confirmation, preserves history and supports retraction', async () => {
  const { history } = fixture();
  await propose();
  await screen.findByText('Confirm link');
  expect(history[0]).toMatchObject({
    originRun,
    sourceRun,
    expectedRevision: 0,
    status: 'proposed',
    cause: null,
  });
  expect(screen.getByText('Confirm link').disabled).toBe(true);
  fill('Reason', 'Owner confirmed');
  fill('Proof reference', 'Replay on original');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Confirm link'));
  await screen.findByText('Retract link');
  expect(history[0]).toMatchObject({ status: 'confirmed', expectedRevision: 1 });
  fill('Reason', 'Intervening regression');
  fill('Proof reference', 'Replay on newer commit');
  fireEvent.click(screen.getByText('Retract link'));
  await screen.findByText('Re-propose link');
  expect(history.map((r) => r.status)).toEqual(['retracted', 'confirmed', 'proposed']);
  expect(screen.getByText(/2 mature deliveries/)).toBeTruthy();
});
it('reports a stale decision and keeps the proposal pending', async () => {
  const { history, fetch } = fixture();
  await propose();
  await screen.findByText('Reject link');
  fill('Reason', 'Wrong origin');
  fill('Proof reference', 'Replay');
  fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ message: 'Stale version' }) });
  fireEvent.click(screen.getByText('Reject link'));
  expect((await screen.findByRole('alert')).textContent).toContain('Stale version');
  expect(history.length).toBe(1);
});

it('keeps both corroborating sources and reports an expired original proof on the relevant record', async () => {
  const second = '88c09e87-e36c-4e50-9f39-461b9b15783a';
  const records = [sourceRun, second].map((id) => ({
    id,
    operationId: id,
    originRun,
    sourceRun: id,
    action: 'propose',
    status: 'proposed',
    revision: 1,
    expectedRevision: 0,
    createdAt: metrics.asOf,
    candidateDigest: match.candidateDigest,
    checkId: 'A12',
    findingKey: 'bad-contract',
    severity: 'high',
    reason: 'Review',
    proof: 'Reproduce',
    failure: 'Rejected report',
    phase: null,
    risk: null,
    cause: null,
    prevention: null,
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      const incoming = url.includes('originRun='),
        later = url.includes('page=1&');
      return {
        ok: true,
        json: async () => ({
          metrics,
          data: incoming ? [records[later ? 1 : 0]] : [],
          page: { hasNextPage: incoming && !later },
          gaps: incoming && later ? [second] : [],
        }),
      };
    }),
  );
  render(<ImprovementsLinks id={originRun} onSaved={vi.fn()} />);
  fireEvent.click(screen.getByText('Linked findings'));
  expect(await screen.findByText(/bad-contract.*ba1de771/)).toBeTruthy();
  fireEvent.click(screen.getByText(/bad-contract.*88c09e87/));
  expect(screen.getByText(/Original evidence unavailable/)).toBeTruthy();
  expect(screen.queryByText('Confirm link')).toBeNull();
});
