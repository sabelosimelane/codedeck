import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createEvalCaseStore } from '../evals/case-store.js';
import { createEvalRunStore } from '../evals/run-store.js';
import { createEvalsRouter } from '../routes/evals.js';

const cleanups = [];
const databases = [];
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
  cleanups.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codedeck-eval-runs-api-'));
  cleanups.push(dir);
  return dir;
};

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function projectFixture() {
  const repo = temp();
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.email', 'eval@test.local');
  git(repo, 'config', 'user.name', 'Eval Test');
  const { mkdirSync, writeFileSync } = process.getBuiltinModule('node:fs');
  writeFileSync(path.join(repo, 'value.txt'), '1\n');
  git(repo, 'add', 'value.txt');
  git(repo, 'commit', '-qm', 'source');
  const source = git(repo, 'rev-parse', 'HEAD');
  mkdirSync(path.dirname(path.join(repo, 'value.txt')), { recursive: true });
  writeFileSync(path.join(repo, 'value.txt'), '2\n');
  git(repo, 'add', 'value.txt');
  git(repo, 'commit', '-qm', 'solution');
  const solution = git(repo, 'rev-parse', 'HEAD');
  void mkdirSync;
  return { repo, source, solution };
}

const soundCheck = () => ({
  id: 'value-check', label: 'value is two', command: 'test "$(cat value.txt)" = 2',
  patch: false, expect: 'pass', before: 'fail', required: true, timeoutSec: 60,
});

function setup({ now } = {}) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const db = new Database(':memory:');
  databases.push(db);
  const caseStore = createEvalCaseStore(db, { now: now ?? (() => new Date().toISOString()) });
  const runStore = createEvalRunStore(db, { now: now ?? (() => new Date().toISOString()) });
  const fixture = projectFixture();
  const casesRoot = temp();
  const app = express();
  app.use(createEvalsRouter({
    caseStore,
    runStore,
    findProject: (name) => (name === 'shop' ? { name: 'shop' } : null),
    resolveCheckout: ({ project, repository }) => {
      if (project !== 'shop' || repository !== 'api') throw Object.assign(new Error('not found'), { status: 404 });
      return fixture.repo;
    },
    casesRoot,
    workRoot: temp(),
  }));
  const batchFor = (role = 'Developer') => runStore.createBatch({
    role, agentId: randomUUID(), agentRevision: 1,
    profile: { provider: 'codex', model: null, effort: 'medium' },
    cases: [{ caseId: randomUUID(), revision: 1 }], runsPerCase: 3,
  });
  return { app, caseStore, runStore, fixture, batchFor };
}

describe('GET /api/evals/runs', () => {
  it('lists runs in the data/page envelope with the shape of §7.5', async () => {
    const { app, runStore, batchFor } = setup();
    const batch = batchFor();
    const caseId = randomUUID();
    const run = runStore.createRun({ batchId: batch.id, caseId, caseRevision: 1, ordinal: 2 });
    const response = await request(app).get('/api/evals/runs');
    expect(response.status).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(['data', 'page']);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0]).toEqual({
      id: run.id, batchId: batch.id, caseId, caseRevision: 1, ordinal: 2, retryOf: null,
      state: 'queued', reason: null, pipelineRunId: null, activeMs: null, results: null,
      startedAt: null, finishedAt: null,
    });
  });

  it('filters by batchId, caseId and state, and refuses an unknown state', async () => {
    const { app, runStore, batchFor } = setup();
    const first = batchFor();
    const second = batchFor('Reviewer');
    const caseId = randomUUID();
    const failed = runStore.createRun({ batchId: first.id, caseId, caseRevision: 1, ordinal: 1 });
    runStore.updateRun(failed.id, {
      state: 'failed', reason: 'check_failed',
      results: { signal: 'COMPLETE', checks: [], ticks: [] },
    });
    runStore.createRun({ batchId: second.id, caseId: randomUUID(), caseRevision: 1, ordinal: 1 });
    const byBatch = await request(app).get(`/api/evals/runs?batchId=${first.id}`);
    expect(byBatch.body.data.map((run) => run.id)).toEqual([failed.id]);
    const byCase = await request(app).get(`/api/evals/runs?caseId=${caseId}`);
    expect(byCase.body.data.map((run) => run.id)).toEqual([failed.id]);
    const byState = await request(app).get('/api/evals/runs?state=failed');
    expect(byState.body.data.map((run) => run.id)).toEqual([failed.id]);
    const bad = await request(app).get('/api/evals/runs?state=nope');
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toEqual([expect.objectContaining({ field: 'state' })]);
  });

  it('sorts by ordinal and breaks createdAt ties by id', async () => {
    const fixed = '2026-11-28T12:00:00.000Z';
    const { app, runStore, batchFor } = setup({ now: () => fixed });
    const batch = batchFor();
    const caseId = randomUUID();
    const second = runStore.createRun({ id: 'c0000002-0000-4000-8000-000000000000', batchId: batch.id, caseId, caseRevision: 1, ordinal: 2 });
    const first = runStore.createRun({ id: 'c0000001-0000-4000-8000-000000000000', batchId: batch.id, caseId, caseRevision: 1, ordinal: 1 });
    const byOrdinal = await request(app).get('/api/evals/runs?sort=ordinal,asc');
    expect(byOrdinal.body.data.map((run) => run.id)).toEqual([first.id, second.id]);
    const def = await request(app).get('/api/evals/runs');
    expect(def.body.data.map((run) => run.id)).toEqual([first.id, second.id]);
    const bad = await request(app).get('/api/evals/runs?sort=name');
    expect(bad.status).toBe(400);
  });

  it('sorts the default createdAt order by when each run started, queued runs last', async () => {
    const { app, runStore, batchFor } = setup({ now: () => '2026-11-28T12:00:00.000Z' });
    const batch = batchFor();
    const caseId = randomUUID();
    const earlier = runStore.createRun({ id: 'c0000001-0000-4000-8000-000000000000', batchId: batch.id, caseId, caseRevision: 1, ordinal: 1 });
    runStore.updateRun(earlier.id, { state: 'passed', startedAt: '2026-11-28T10:00:00.000Z', finishedAt: '2026-11-28T10:01:00.000Z', results: { signal: 'COMPLETE', checks: [], ticks: [] } });
    const later = runStore.createRun({ id: 'c0000002-0000-4000-8000-000000000000', batchId: batch.id, caseId, caseRevision: 1, ordinal: 2 });
    runStore.updateRun(later.id, { state: 'failed', reason: 'check_failed', startedAt: '2026-11-28T11:00:00.000Z', finishedAt: '2026-11-28T11:01:00.000Z', results: { signal: 'COMPLETE', checks: [], ticks: [] } });
    const queued = runStore.createRun({ id: 'c0000003-0000-4000-8000-000000000000', batchId: batch.id, caseId, caseRevision: 1, ordinal: 3 });
    const newestFirst = await request(app).get('/api/evals/runs');
    expect(newestFirst.body.data.map((run) => run.id)).toEqual([later.id, earlier.id, queued.id]);
    const oldestFirst = await request(app).get('/api/evals/runs?sort=createdAt,asc');
    expect(oldestFirst.body.data.map((run) => run.id)).toEqual([queued.id, earlier.id, later.id]);
  });

  it('pages with the API standard envelope', async () => {
    const { app, runStore, batchFor } = setup();
    const batch = batchFor();
    for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
      runStore.createRun({ batchId: batch.id, caseId: randomUUID(), caseRevision: 1, ordinal });
    }
    const page = await request(app).get('/api/evals/runs?size=2&page=1');
    expect(page.body.data).toHaveLength(1);
    expect(page.body.page).toMatchObject({ size: 2 });
  });
});

describe('GET /api/evals/runs/:id', () => {
  it('returns one run with its results', async () => {
    const { app, runStore, batchFor } = setup();
    const batch = batchFor();
    const run = runStore.createRun({ batchId: batch.id, caseId: randomUUID(), caseRevision: 1, ordinal: 1 });
    const scored = runStore.updateRun(run.id, {
      state: 'passed', activeMs: 61000,
      results: {
        signal: 'COMPLETE',
        checks: [{ checkId: 'value-check', expected: 'pass', observed: 'pass', exitCode: 0, ms: 12, timedOut: false, tail: '' }],
        ticks: [],
      },
    });
    const response = await request(app).get(`/api/evals/runs/${run.id}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      id: run.id, batchId: batch.id, caseId: scored.caseId, caseRevision: 1, ordinal: 1, retryOf: null,
      state: 'passed', reason: null, pipelineRunId: null, activeMs: 61000, results: scored.results,
      startedAt: scored.startedAt, finishedAt: scored.finishedAt,
    });
  });

  it('answers 404 for an unknown run and a non-UUID id', async () => {
    const { app } = setup();
    expect((await request(app).get(`/api/evals/runs/${randomUUID()}`)).status).toBe(404);
    expect((await request(app).get('/api/evals/runs/nope')).status).toBe(404);
  });
});

describe('DELETE /api/evals/cases/:id with eval runs', () => {
  const createBody = (fixture, overrides = {}) => ({
    name: 'Value case', role: 'Developer', kind: 'developer', project: 'shop', repository: 'api',
    sourceCommit: fixture.source, seed: null, seedCommitted: false,
    solution: { from: fixture.source, to: fixture.solution },
    hidden: { commit: fixture.solution, paths: [] },
    prompt: 'Set the value to two.', readOnly: false, progressFile: null, notes: [], setup: false,
    checks: [soundCheck()], checkPatches: {}, ticks: [], signal: null, referenceSec: 60, timeLimitSec: 120,
    ...overrides,
  });

  it('refuses 409 when the case has eval runs', async () => {
    const { app, runStore, fixture, batchFor } = setup();
    const created = await request(app).post('/api/evals/cases').send(createBody(fixture));
    expect(created.status).toBe(201);
    const batch = batchFor();
    runStore.createRun({ batchId: batch.id, caseId: created.body.id, caseRevision: 1, ordinal: 1 });
    const response = await request(app).delete(`/api/evals/cases/${created.body.id}`);
    expect(response.status).toBe(409);
  });
});
