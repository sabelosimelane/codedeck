import { afterEach, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEvalRunStore } from '../evals/run-store.js';
import { createEvalBatchService } from '../evals/batch-service.js';
import { createEvalsRouter } from '../routes/evals.js';
import { permissionsDenyReads } from './helpers/file-permissions.js';

const base = '/api/evals';
const roles = ['Developer', 'Reviewer', 'Tester'];
const cleanups = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'eval-batches-api-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = new Database(':memory:');
  cleanups.push(() => db.close());
  const runStore = createEvalRunStore(db, { now: () => '2026-11-28T12:00:00.000Z' });
  const cases = roles.flatMap((role) => [1, 2, 3].map((n) => ({
    id: randomUUID(), name: role + n, project: 'shop', repository: 'api', revision: 1, role, state: 'ready',
    manifest: { referenceSec: n * 60 },
  })));
  const casesRoot = path.join(root, 'cases');
  for (const row of cases) mkdirSync(path.join(casesRoot, row.id), { recursive: true });
  const caseStore = { list: () => cases, get: (id) => cases.find((row) => row.id === id), create() {} };
  const agent = { id: randomUUID(), name: 'Fast', revision: 2, launchCommand: 'command codex --model example', resetCommand: '/new' };
  const custom = { ...agent, id: randomUUID(), name: 'Custom', launchCommand: 'my-agent' };
  const agents = [agent, custom];
  const agentStore = { list: () => agents, get: (id) => agents.find((item) => item.id === id) ?? null };
  const batches = createEvalBatchService({ caseStore, runStore, agentStore, casesRoot, workRoot: root });
  const app = express().use(createEvalsRouter({ caseStore, runStore, batches, resolveCheckout: () => root, casesRoot, workRoot: root }));
  const body = { agentId: agent.id, roles, effort: 'high' };
  return { app, runStore, cases, casesRoot, workRoot: root, body, agent, custom, agents };
}

function problem(response, status, fields = []) {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(response.body).toMatchObject({
    timestamp: expect.any(String), status, error: expect.any(String), message: expect.any(String),
    path: expect.any(String), traceId: response.headers['x-trace-id'],
  });
  if (fields.length) expect(response.body.errors.map(({ field }) => field)).toEqual(fields);
}

it('creates three batches in request order, each with nine frozen slots and the estimate', async () => {
  const { app, runStore, cases, body } = setup();
  const response = await request(app).post(base + '/batches').send(body);
  expect(response.status).toBe(201);
  expect(response.body.data.map((batch) => batch.role)).toEqual(roles);
  for (const batch of response.body.data) {
    expect(batch).toMatchObject({ agentId: body.agentId, agentName: 'Fast', agentRevision: 2, state: 'queued',
      runsPerCase: 3, estimatedSec: 1080, profile: { provider: 'codex', model: 'example', effort: 'high' },
      createdAt: expect.any(String), finishedAt: null });
    expect(batch.cases.map((row) => row.caseId)).toEqual(cases.filter((row) => row.role === batch.role).map((row) => row.id));
    expect(batch.cases[0]).toMatchObject({ revision: 1, result: 'pending', passedRuns: 0, failedRuns: 0, errorRuns: 0, medianActiveMs: null });
    for (const row of batch.cases) expect(runStore.listRuns({ batchId: batch.id }).filter((run) => run.caseId === row.caseId)
      .map(({ ordinal, state }) => [ordinal, state])).toEqual([[1, 'queued'], [2, 'queued'], [3, 'queued']]);
    expect((await request(app).get(base + '/batches/' + batch.id).expect(200)).body).toEqual(batch);
  }
});

it('starts the maximum of eight ready roles in the exact request order', async () => {
  const { app, runStore, cases, casesRoot, body } = setup();
  const additional = ['Auditor', 'Planner', 'Researcher', 'Analyst', 'Designer'];
  for (const role of additional) {
    for (const original of cases.slice(0, 3)) {
      const id = randomUUID();
      cases.push({ ...original, id, role });
      mkdirSync(path.join(casesRoot, id));
    }
  }
  const requested = [...roles, ...additional].reverse();
  const response = await request(app).post(base + '/batches').send({ ...body, roles: requested }).expect(201);
  expect(response.body.data.map(({ role }) => role)).toEqual(requested);
  expect(runStore.listBatches().map(({ role }) => role)).toEqual(requested);
  expect(runStore.listRuns()).toHaveLength(8 * 9);
});

it('returns all refused indices and creates none for two roles with too few ready cases', async () => {
  const { app, runStore, cases, body } = setup();
  cases[3].state = 'draft';
  problem(await request(app).post(base + '/batches').send(body), 409, ['roles[1]']);
  expect(runStore.listBatches()).toEqual([]);
  expect(runStore.listRuns()).toEqual([]);
  cases[7].state = 'draft';
  const response = await request(app).post(base + '/batches').send(body);
  problem(response, 409, ['roles[1]', 'roles[2]']);
  expect(response.body.errors.every(({ message }) => /three ready/i.test(message))).toBe(true);
  expect(runStore.listBatches()).toEqual([]);
  expect(runStore.listRuns()).toEqual([]);
});

it('refuses a custom agent and fences concurrent submissions for a working key', async () => {
  const { app, body, custom, runStore } = setup();
  const refused = await request(app).post(base + '/batches').send({ ...body, agentId: custom.id });
  problem(refused, 409, ['roles[0]', 'roles[1]', 'roles[2]']);
  expect(refused.body.errors[0].message).toMatch(/custom command/i);
  const single = { ...body, roles: ['Developer'] };
  const pair = await Promise.all(Array.from({ length: 2 }, () => request(app).post(base + '/batches').send(single)));
  expect(pair.map(({ status }) => status).sort()).toEqual([201, 409]);
  const duplicate = pair.find(({ status }) => status === 409);
  problem(duplicate, 409, ['roles[0]']);
  expect(duplicate.body.errors[0].message).toMatch(/already evaluating/i);
  expect(runStore.listBatches()).toHaveLength(1);
  expect(runStore.listRuns()).toHaveLength(9);
});

it('returns validation and missing-resource problem details without echoing injected data', async () => {
  const { app, body } = setup();
  for (const invalid of [null, '', [], {}]) {
    problem(await request(app).post(base + '/batches').type('json').send(JSON.stringify(invalid)), 400);
  }
  const response = await request(app).post(base + '/batches').send({ agentId: '<script>alert(1)</script>', roles: ['', 'x'.repeat(33)], effort: 7, unknown: true });
  problem(response, 400, ['unknown', 'agentId', 'effort', 'roles[0]', 'roles[1]']);
  expect(response.text).not.toContain('<script>');
  for (const over of [[], Array.from({ length: 9 }, (_, i) => 'Role' + i)]) {
    problem(await request(app).post(base + '/batches').send({ ...body, roles: over }), 400, ['roles']);
  }
  const acceptedNames = await request(app).post(base + '/batches').send({
    ...body, roles: ['A', 'b'.repeat(32), 'C', 'D', 'E', 'F', 'G', 'H'],
  });
  problem(acceptedNames, 409, Array.from({ length: 8 }, (_, i) => 'roles[' + i + ']'));
  problem(await request(app).post(base + '/batches').send({ ...body, roles: ['Developer', 'Developer'] }), 400, ['roles[1]']);
  problem(await request(app).post(base + '/batches').send({ ...body, effort: 'unsupported' }), 400, ['effort']);
  problem(await request(app).post(base + '/batches').type('json').send('{'), 400, ['body']);
  await request(app).post(base + '/batches').send({ ...body, roles: ['<img src=x onerror=x>'] }).expect(400);
  problem(await request(app).post(base + '/batches').send({ ...body, agentId: randomUUID() }), 404);
  problem(await request(app).get(base + '/batches/' + randomUUID()), 404);
  problem(await request(app).post(base + '/batches/' + randomUUID() + '/cancellation'), 404);
});

it('refuses a batch atomically when a ready case folder cannot be copied', async () => {
  // The rollback of the test below, with a fault that needs no permissions (root reads a folder
  // of mode 000): a link is neither a file nor a folder, so the copy of the second role's case stops.
  const { app, body, runStore, cases, casesRoot, workRoot } = setup();
  const victim = cases.find((row) => row.role === 'Reviewer');
  symlinkSync('elsewhere', path.join(casesRoot, victim.id, 'link'));

  problem(await request(app).post(base + '/batches').send(body), 500);
  expect(runStore.listBatches()).toEqual([]);
  expect(runStore.listRuns()).toEqual([]);
  const batchesDir = path.join(workRoot, 'batches');
  expect(existsSync(batchesDir) ? readdirSync(batchesDir) : []).toEqual([]);
});

it.skipIf(!permissionsDenyReads)('refuses a batch atomically when a ready case folder cannot be read, without taking the process down', async () => {
  const { app, body, runStore, cases, casesRoot, workRoot } = setup();
  const victim = cases.find((row) => row.role === 'Reviewer');
  const unreadable = path.join(casesRoot, victim.id, 'notes');
  mkdirSync(unreadable);
  chmodSync(unreadable, 0o000);
  try {
    // fs.cpSync aborted the whole process here, so a permission fault could kill the backend.
    problem(await request(app).post(base + '/batches').send(body), 500);
  } finally {
    chmodSync(unreadable, 0o755);
  }
  expect(runStore.listBatches()).toEqual([]);
  expect(runStore.listRuns()).toEqual([]);
  const batchesDir = path.join(workRoot, 'batches');
  expect(existsSync(batchesDir) ? readdirSync(batchesDir) : []).toEqual([]);
});

it('paginates both lists, bounds size, rejects unknown filters and sorts and breaks ties across pages', async () => {
  const { app, body, agent, agents } = setup();
  for (let index = 0; index < 7; index++) {
    const next = { ...agent, id: randomUUID() };
    agents.push(next);
    await request(app).post(base + '/batches').send({ ...body, agentId: next.id }).expect(201);
  }
  for (const endpoint of ['batches', 'qualifications']) {
    const all = await request(app).get(base + '/' + endpoint).expect(200);
    const totalElements = endpoint === 'batches' ? 21 : 27;
    expect(all.body.page).toEqual({ currentPage: 0, size: 20, hasNextPage: true, totalElements, totalPages: 2 });
    expect(all.body.data).toHaveLength(20);
    expect((await request(app).get(base + '/' + endpoint).query({ size: 100 }).expect(200)).body.data).toHaveLength(totalElements);
    for (const [field, invalid] of [['size', 101], ['size', 0], ['size', 'one'], ['page', -1],
      ['page', 100001], ['page', 0.5], ['sort', 'other,asc'], ['unknown', 'x'], ['role', '']]) {
      problem(await request(app).get(base + '/' + endpoint).query({ [field]: invalid }), 400, [field]);
    }
    const first = await request(app).get(base + '/' + endpoint).query({ size: 1, page: 0 }).expect(200);
    const second = await request(app).get(base + '/' + endpoint).query({ size: 1, page: 1 }).expect(200);
    const id = (entry) => endpoint === 'batches' ? entry.id : entry.agentId;
    if (endpoint === 'batches') {
      expect(id(first.body.data[0]).localeCompare(id(second.body.data[0]))).toBeLessThan(0);
    } else {
      expect(all.body.data.slice(0, 3).map(({ role, agentName }) => [role, agentName]))
        .toEqual([['Developer', 'Custom'], ['Developer', 'Fast'], ['Developer', 'Fast']]);
      expect(id(all.body.data[1]).localeCompare(id(all.body.data[2]))).toBeLessThan(0);
      const third = await request(app).get(base + '/qualifications').query({ size: 1, page: 2 }).expect(200);
      expect(third.body.data[0]).toEqual(all.body.data[2]);
    }
    expect(first.body.data[0]).toEqual(all.body.data[0]);
    expect(second.body.data[0]).toEqual(all.body.data[1]);
    expect((await request(app).get(base + '/' + endpoint).query({ page: 100000 }).expect(200)).body.data).toEqual([]);
  }
  const sorted = await request(app).get(base + '/qualifications').query({ sort: 'role,desc' }).expect(200);
  expect(sorted.body.data.slice(0, 3).map(({ role, agentName }) => [role, agentName]))
    .toEqual([['Tester', 'Custom'], ['Tester', 'Fast'], ['Tester', 'Fast']]);
  const distinctBatchOrder = await request(app).get(base + '/batches').query({ sort: 'createdAt,asc' }).expect(200);
  expect(distinctBatchOrder.body.data[0].id).toBe((await request(app).get(base + '/batches').expect(200)).body.data[0].id);
  problem(await request(app).get(base + '/batches').query({ state: 'unsupported' }), 400, ['state']);
  problem(await request(app).get(base + '/qualifications').query({ agentId: 'invalid' }), 400, ['agentId']);
  const filtered = await request(app).get(base + '/batches').query({ role: 'Tester', state: 'queued', agentId: agents.at(-1).id }).expect(200);
  expect(filtered.body.data).toHaveLength(1);
  expect(filtered.body.data[0]).toMatchObject({ role: 'Tester', state: 'queued', agentId: agents.at(-1).id });
  const neutralized = await request(app).get(base + '/qualifications').query({ role: "' OR 1=1 --" }).expect(200);
  expect(neutralized.body.data).toEqual([]);
});

it('reports ready count, estimate and reasons per agent and effort, including custom commands', async () => {
  const { app, body, custom, cases } = setup();
  cases[3].state = 'draft';
  const before = await request(app).get(base + '/qualifications').query({ agentId: body.agentId }).expect(200);
  expect(before.body.data).toMatchObject([
    { role: 'Developer', effort: null, readyCases: 3, estimatedSec: 1080, canEvaluate: true, cannotEvaluateReason: null, qualification: 'not_evaluated' },
    { role: 'Reviewer', effort: null, readyCases: 2, estimatedSec: 900, canEvaluate: false, cannotEvaluateReason: expect.stringMatching(/three ready/i), qualification: 'too_few_cases' },
    { role: 'Tester', effort: null, readyCases: 3 },
  ]);
  const customRows = await request(app).get(base + '/qualifications').query({ agentId: custom.id }).expect(200);
  expect(customRows.body.data).toHaveLength(3);
  for (const row of customRows.body.data) expect(row).toMatchObject({
    effort: null, canEvaluate: false, qualification: 'not_evaluated', batchId: null, at: null,
    readyCases: row.role === 'Reviewer' ? 2 : 3, estimatedSec: row.role === 'Reviewer' ? 900 : 1080,
    cannotEvaluateReason: expect.stringMatching(/custom command/i),
  });
  const start = await request(app).post(base + '/batches').send({ ...body, roles: ['Developer'] }).expect(201);
  const working = await request(app).get(base + '/qualifications').query({ role: 'Developer', agentId: body.agentId }).expect(200);
  expect(working.body.data).toMatchObject([{ effort: 'high', batchId: start.body.data[0].id, qualification: 'evaluating',
    canEvaluate: false, cannotEvaluateReason: expect.stringMatching(/already evaluating/i) }]);
  await request(app).post(base + '/batches').send({ ...body, roles: ['Developer'], effort: null }).expect(201);
  const distinct = await request(app).get(base + '/qualifications').query({ role: 'Developer', agentId: body.agentId }).expect(200);
  expect(distinct.body.data.map((row) => row.effort)).toEqual([null, 'high']);
});

it('cancels queued work idempotently, preserving finished results, and refuses a done batch', async () => {
  const { app, body, runStore } = setup();
  const created = await request(app).post(base + '/batches').send(body).expect(201);
  const [first, second] = created.body.data;
  const [finished] = runStore.listRuns({ batchId: first.id });
  runStore.updateRun(finished.id, { state: 'passed', activeMs: 12 });
  const pair = await Promise.all(Array.from({ length: 2 }, () => request(app).post(base + '/batches/' + first.id + '/cancellation')));
  for (const response of pair) {
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ state: 'cancelled', finishedAt: expect.any(String) });
  }
  expect(pair[0].body).toEqual(pair[1].body);
  expect(runStore.getRun(finished.id)).toMatchObject({ state: 'passed', activeMs: 12 });
  expect(runStore.listRuns({ batchId: first.id }).filter((run) => run.id !== finished.id).every((run) =>
    run.state === 'cancelled' && run.reason === 'cancelled' && run.startedAt === null)).toBe(true);
  runStore.updateBatch(second.id, 'done');
  problem(await request(app).post(base + '/batches/' + second.id + '/cancellation'), 409);
});
