import React from 'react';
import { it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import ImprovementProposal from '../ImprovementProposal';
import { validateBenchmark, validateBenchmarkPage } from '../../../../utils/benchmarkResponse';

vi.mock('../../../ToastContext', () => ({ useToast: () => ({ showToast() {} }) }));

const metrics = {
  total: 2,
  correct: 2,
  falseAlarms: 0,
  missed: 0,
  falsePasses: 0,
  abstentions: 0,
  precision: 1,
  recall: 1,
  tp: 1,
  fp: 0,
  fn: 0,
};
const lane = {
  passed: true,
  reason: 'Improved on the original failure',
  current: { ...metrics, correct: 1, tp: 0, fn: 1, missed: 1, falsePasses: 1, precision: null, recall: 0 },
  candidate: metrics,
};
const evaluation = {
  id: '6d079853-3e6a-474e-a094-2ff23cf81ea3',
  key: 'a'.repeat(64),
  count: 2,
  passed: true,
  stale: false,
  workflow: lane,
  delivery: lane,
};
const row = {
  id: '1',
  class: 'A04',
  checkId: 'contract',
  evidence: 'Consumer rejected report',
  workflow: { expected: 'proofGap', current: 'ordinary', candidate: 'proofGap' },
  delivery: { expected: 'missed', current: 'met', candidate: 'missed' },
  rubricVersion: 1,
  candidateVersion: 2,
};
const page = {
  data: [row],
  page: { size: 20, currentPage: 0, totalElements: 1, totalPages: 1, hasNextPage: false },
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function omissions(obj, check) {
  for (const key of Object.keys(obj)) {
    const copy = { ...obj };
    delete copy[key];
    expect(() => check(copy), key).toThrow(/benchmark/i);
    if (obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key]))
      omissions(obj[key], (v) => check({ ...obj, [key]: v }));
  }
}
it('rejects missing fields and inconsistent recommendation or corrupt comparisons', () => {
  validateBenchmark(evaluation);
  validateBenchmarkPage(page, 0, 'A04');
  omissions(evaluation, validateBenchmark);
  omissions(page, (p) => validateBenchmarkPage(p, 0, 'A04'));
  omissions(row, (r) => validateBenchmarkPage({ ...page, data: [r] }, 0, 'A04'));
  for (const patch of [
    { stale: true },
    { id: 'bad' },
    { count: 0 },
    { key: '' },
    { passed: false },
    { workflow: { ...lane, reason: ' ' } },
    { delivery: { ...lane, candidate: { ...metrics, precision: 2 } } },
  ])
    expect(() => validateBenchmark({ ...evaluation, ...patch })).toThrow(/benchmark/i);
  for (const patch of [
    { class: 'A07' },
    { candidateVersion: -1 },
    { delivery: row.workflow },
    { workflow: row.delivery },
    { checkId: ' ' },
  ])
    expect(() => validateBenchmarkPage({ ...page, data: [{ ...row, ...patch }] }, 0, 'A04')).toThrow(
      /benchmark/i,
    );
});
function show(value) {
  const action = vi.fn();
  render(
    <ImprovementProposal
      action={action}
      proposal={{
        draft: { kind: 'reviewer', citations: [] },
        revision: 1,
        status: 'pending',
        evaluation: value,
      }}
    />,
  );
  return action;
}
it('shows both lanes and opens paginated comparisons with class filters and retry', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ message: 'Try later' }) })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ...page,
        data: Array.from({ length: 20 }, (_, i) => ({ ...row, id: String(i) })),
        page: { ...page.page, totalElements: 21, totalPages: 2, hasNextPage: true },
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ...page,
        data: [{ ...row, evidence: 'Second page' }],
        page: { ...page.page, currentPage: 1, totalElements: 21, totalPages: 2 },
      }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ...page, data: [], page: { ...page.page, totalElements: 0, totalPages: 0 } }),
    });
  vi.stubGlobal('fetch', fetch);
  const action = show(evaluation);
  expect(screen.getByText('Workflow reviewer')).toBeTruthy();
  expect(screen.getByText('Delivery reviewer')).toBeTruthy();
  expect(screen.getAllByText(/Precision unavailable/)).toHaveLength(2);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Compare cases'));
  expect(await screen.findByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByText('Retry'));
  await screen.findAllByText('Consumer rejected report');
  expect(fetch.mock.calls[1][0]).toContain('/improvements/quality/benchmarks?evaluation=' + evaluation.id);
  fireEvent.click(screen.getByText('Next cases'));
  await screen.findByText('Second page');
  expect(fetch.mock.calls[2][0]).toContain('page=1');
  fireEvent.change(screen.getByLabelText('Case class'), { target: { value: 'A05' } });
  await screen.findByText('No matching cases.');
  expect(fetch.mock.calls[3][0]).toContain('class=A05');
  expect(fetch.mock.calls[3][0]).toContain('page=0');
  expect(action).not.toHaveBeenCalled();
});
it('requires owner confirmation to adopt both rubrics and starts evaluation only on request', () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  const action = show(evaluation);
  const approve = screen.getByText('Adopt both rubrics');
  fireEvent.click(approve);
  expect(action).not.toHaveBeenCalled();
  expect(confirm.mock.calls[0][0]).toMatch(/workflow and delivery/i);
  fireEvent.click(approve);
  expect(action).toHaveBeenCalledWith('decision', { action: 'approve' });
  fireEvent.click(screen.getByText(/Evaluate candidate/));
  expect(action).toHaveBeenLastCalledWith('evaluation', {});
});
it.each([
  [{ ...evaluation, stale: true, passed: false }, /outdated/i],
  [{ passed: true, count: 2, key: evaluation.key }, /legacy/i],
  [{ ...evaluation, passed: false, workflow: { ...lane, passed: false, reason: 'Tie' } }, /Tie/],
])('blocks adoption when unqualified', (value, msg) => {
  show(value);
  expect(screen.getByText(msg)).toBeTruthy();
  expect(screen.getByText('Adopt both rubrics').disabled).toBe(true);
});
it('rejects inconsistent precision and recall or scores exceeding their denominator', () => {
  for (const patch of [{ precision: null }, { recall: 0.4 }, { tp: 2, fn: 1 }, { fp: 1 }, { missed: 2 }]) {
    expect(() =>
      validateBenchmark({ ...evaluation, workflow: { ...lane, candidate: { ...metrics, ...patch } } }),
    ).toThrow(/benchmark/);
  }
});
