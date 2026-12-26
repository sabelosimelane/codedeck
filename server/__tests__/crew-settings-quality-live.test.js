import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validatePerformanceRun } from '../../shared/workflow-performance.mjs';
import { scorePerformance } from '../pipelines/workflow-performance.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';

const url = '/api/crew-performance/quality';
const workflow = { id: '11111111-1111-4111-8111-111111111111', revision: 3, name: 'Delivery' };
const card = { workflowId: workflow.id, revision: workflow.revision, purpose: 'work' };
const runId = '22222222-2222-4222-8222-222222222222';
const otherId = '33333333-3333-4333-8333-333333333333';
const time = seconds => new Date(Date.UTC(2025, 8, 2, 12, 0, seconds)).toISOString();
const asOf = time(2);
const source = { pieces: [], costUsd: 2.5, closed: 1, costTurns: 1, unresolved: 0 };

function observation(status, id = runId) {
  return {
    ...card, id, name: workflow.name, stepName: 'Develop', mode: 'delivery', updatedAt: time(1),
    reportDelivered: false, exceptions: [], findings: 0, status, stopReason: status === 'stopped' ? 'terminal' : null,
    quality: status === 'complete' ? 'verified' : 'open', activeMs: 100, waitMs: 0, loops: 0, issue: null,
  };
}

function scenario(observed, refreshed) {
  const groups = scorePerformance(observed, [workflow]);
  for (const group of groups) group.runs.forEach(validatePerformanceRun);
  const snapshot = { asOf, groups };
  const monitor = { read: vi.fn(() => snapshot) };
  let current = observed;
  const service = {
    read() {}, save() {}, models() {}, performance() {}, effort() {},
    quality: vi.fn(async query => {
      // The workflow may advance while the Crew process is reading its evidence.
      current = refreshed;
      return Array.isArray(query) ? query.map(() => source) : source;
    }),
  };
  const store = {
    get(id) {
      const row = current.find(item => item.id === id);
      if (!row) return null;
      return {
        id, status: row.status, updatedAt: row.updatedAt, stopReason: row.stopReason,
        definition: { steps: [{ kind: 'node', role: 'Developer', name: 'Develop', prompt: 'Build' }] },
      };
    },
    participation: () => ({ attempts: [] }),
  };
  const api = supertest(express().use(createCrewSettingsRouter({
    service, performanceMonitor: monitor, pipelineRunStore: store, noteStore: { list: () => [] },
  })));
  return { read: (query = { workflowRunId: runId }) => api.get(url).query(query), service, monitor, snapshot };
}

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

it.each(['running', 'pending'])('reads newer %s evidence for one open run without waiting for the next monitor tick', async status => {
  const run = observation(status);
  const { read, service, monitor, snapshot } = scenario([run], [{ ...run, updatedAt: time(3) }]);
  const before = Date.now();
  const { body, status: code } = await read();
  expect(code).toBe(200);
  expect(Date.parse(body.asOf)).toBeGreaterThanOrEqual(before);
  expect(body).toMatchObject({
    data: [], page: { currentPage: 0, totalElements: 0, totalPages: 0, hasNextPage: false },
    summary: { runs: 1, verified: 0, costUsd: 2.5, costPerVerifiedUsd: null },
  });
  expect(service.quality).toHaveBeenCalledTimes(1);
  expect(monitor.read).toHaveBeenCalledTimes(1);
  expect(snapshot.asOf).toBe(asOf);
  expect(snapshot.groups[0].runs[0].updatedAt).toBe(time(1));
});

it.each([
  ['running', 'complete', 3], ['running', 'needs_input', 3], ['running', 'pending', 3],
  ['complete', 'running', 1], ['running', 'complete', 1], ['running', 'running', 0],
  ...['complete', 'error', 'stopped', 'interrupted', 'needs_input', 'limit_paused', 'awaiting_approval']
    .map(status => [status, status, 3]),
])('rejects stale or changed workflow outcomes (%s to %s at t=%i)', async (before, after, at) => {
  const { read } = scenario([observation(before)], [{ ...observation(after), updatedAt: time(at) }]);
  const result = await read().expect(503);
  expect(result.headers['content-type']).toMatch(/application\/problem\+json/);
  expect(result.body).toMatchObject({ path: url, status: 503, traceId: result.headers['x-trace-id'] });
  expect(result.body).not.toHaveProperty('summary');
});

it('rejects the whole revision when one settled run changes during the Crew read', async () => {
  const runs = [observation('complete'), observation('complete', otherId)];
  const { read, service } = scenario(runs, [runs[0], { ...runs[1], updatedAt: time(3) }]);
  const response = await read(card).expect(503);
  expect(response.body).not.toHaveProperty('summary');
  expect(service.quality).toHaveBeenCalledTimes(1);
  expect(service.quality.mock.calls[0][0]).toHaveLength(2);
});

it('rejects a changed stop reason even when status and timestamp stay the same', async () => {
  const stopped = observation('stopped');
  const { read } = scenario([stopped], [{ ...stopped, stopReason: 'user' }]);
  await read(card).expect(503);
});

it('preserves the monitor time and verified outcome for unchanged settled evidence', async () => {
  const runs = [observation('complete')];
  const { read } = scenario(runs, runs);
  const { body, status: code } = await read();
  expect(code).toBe(200);
  expect(body).toMatchObject({ asOf, summary: { runs: 1, verified: 1, costPerVerifiedUsd: 2.5 } });
});

it('keeps a newly created workflow visible before its first monitor sample', async () => {
  const { read } = scenario([], [observation('running')]);
  const { body, status: code } = await read();
  expect(code).toBe(200);
  expect(body.summary).toMatchObject({ runs: 1, verified: 0 });
});
