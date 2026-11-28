import { afterEach, expect, it, vi } from 'vitest';
import { cancelEvalBatch, getEvalBatch, listEvalBatches, listEvalQualifications, startEvalBatches } from '../evalsApi';

const date = '2026-11-28T08:00:00Z';
const id = 'aa000000-0000-4000-8000-000000000001';
const batch = {
  id, role: 'Developer', agentId: 'agent-1', agentName: 'Code agent', agentRevision: 1,
  state: 'queued', profile: { provider: 'claude', model: null, effort: null }, runsPerCase: 3,
  estimatedSec: 500, createdAt: date, finishedAt: null,
  cases: [{ caseId: id, revision: 2, name: 'A case', result: 'pending', passedRuns: 0, failedRuns: 0, errorRuns: 0, medianActiveMs: null }],
};
const qualification = {
  role: 'Developer', agentId: 'agent-1', agentName: 'Code agent', effort: null,
  qualification: 'not_evaluated', batchId: null, at: null, casesPassed: 0, casesTotal: 3,
  totalMedianActiveMs: 0, readyCases: 3, estimatedSec: 500, canEvaluate: true, cannotEvaluateReason: null,
};
const respond = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const page = (row, hasNextPage = false) => ({ data: [row], page: { hasNextPage } });
afterEach(() => vi.unstubAllGlobals());

it('reads batch pages and detail with the requested filters and refuses malformed case summaries', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(respond(page(batch, true))).mockResolvedValueOnce(respond(page(batch)))
    .mockResolvedValueOnce(respond(batch)).mockResolvedValueOnce(respond({ ...batch, cases: [{ ...batch.cases[0], failedRuns: null }] }));
  vi.stubGlobal('fetch', fetch);
  expect(await listEvalBatches({ role: 'Developer', agentId: 'agent-1', state: 'queued' })).toEqual([batch, batch]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/evals/batches?size=100&role=Developer&agentId=agent-1&state=queued&page=0',
    '/api/evals/batches?size=100&role=Developer&agentId=agent-1&state=queued&page=1',
  ]);
  expect(await getEvalBatch(id)).toEqual(batch);
  expect(fetch.mock.calls[2][0]).toBe(`/api/evals/batches/${id}`);
  await expect(getEvalBatch(id)).rejects.toThrow('failedRuns');
});

it('reads qualification rows with evaluation estimates and validates eligibility fields', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(respond(page(qualification)))
    .mockResolvedValueOnce(respond(page({ ...qualification, cannotEvaluateReason: undefined })));
  vi.stubGlobal('fetch', fetch);
  expect(await listEvalQualifications({ role: 'Developer', agentId: 'agent-1' })).toEqual([qualification]);
  expect(fetch.mock.calls[0][0]).toBe('/api/evals/qualifications?size=100&role=Developer&agentId=agent-1&page=0');
  await expect(listEvalQualifications()).rejects.toThrow('cannotEvaluateReason');
});

it('submits exact start and cancel requests and carries refusal details to the caller', async () => {
  const errors = [{ field: 'roles[1]', message: 'Three ready cases required' }];
  const fetch = vi.fn().mockResolvedValueOnce(respond({ message: 'Evaluation refused', errors }, 409))
    .mockResolvedValueOnce(respond({ data: [batch] }, 201))
    .mockResolvedValueOnce(respond({ ...batch, state: 'cancelled', finishedAt: date }));
  vi.stubGlobal('fetch', fetch);
  const request = { agentId: 'agent-1', effort: null, roles: ['Developer', 'Reviewer'] };
  await expect(startEvalBatches(request)).rejects.toMatchObject({ message: 'Evaluation refused', status: 409, errors });
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/evals/batches', expect.objectContaining({ method: 'POST', body: JSON.stringify(request) }));
  expect(await startEvalBatches(request)).toEqual([batch]);
  expect(await cancelEvalBatch(id)).toMatchObject({ state: 'cancelled' });
  expect(fetch).toHaveBeenLastCalledWith(`/api/evals/batches/${id}/cancellation`, expect.objectContaining({ method: 'POST' }));
});
