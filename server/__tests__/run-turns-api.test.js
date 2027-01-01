import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunTurnsRouter } from '../routes/run-turns.js';

const WORKFLOW_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_A = '22222222-2222-4222-8222-222222222222';
const AGENT_B = '33333333-3333-4333-8333-333333333333';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const phase = (position, title = `Part ${position}`) => ({ position, number: position, title });
const agent = { id: AGENT_A, name: 'Agent A', launchCommand: 'codex', resetCommand: '/clear' };
const node = (name, repeat) => ({ kind: 'node', role: '', askOwner: false, readOnly: false, approval: false, name, prompt: `${name} it`, repeat, agent });
const step = () => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0,
  extraRounds: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0, phaseBudget: null, limit: null });
const runRecord = requestId => ({ requestId, workflowId: WORKFLOW_ID, project: 'Demo', input: 'ship it', status: 'pending',
  stopReason: null, currentStepIndex: 0, error: null,
  definition: { workflowId: WORKFLOW_ID, workflowName: 'Feature', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null,
    checks: { everyPhases: 3, verifyRepairs: true },
    steps: [node('Develop', { mode: 'until_complete', max: 8 }), node('Verify', { mode: 'loop_back', toStepIndex: 0, max: 9 })] },
  steps: [step(), step()], homePath: '/srv/home', worktreePath: '/srv/home/run', worktreeBranch: 'codedeck/run-abcd', baseCommit: null,
  worktreeState: 'not_created', worktreeDetail: null, inputRequest: null, taskId: null, finishedAt: null });

let db; let store; let id; let other; let app;
const turn = (runId, { built = [], end, ...over } = {}) => {
  store.turns.open(runId, { stepIndex: 0, kind: 'build', reason: 'next_phase', phase: phase(1), agentId: AGENT_A, agentName: 'Agent A',
    agentRevision: 2, agentEffort: 'medium', rotationSize: 2, finishedBefore: [phase(9)], ...over });
  if (end) store.turns.end(runId, { builtPhases: built, endReason: end });
};
const check = (runId, attempt, over = {}) => store.turns.appendCheck(runId, { stepIndex: 1, attempt, kind: 'planned', result: 'passed',
  covered: [{ ...phase(1), turn: 1 }], reopened: [], ...over });
beforeEach(async () => {
  db = new Database(':memory:');
  store = createRunStore(db);
  id = store.create(runRecord('req-1')).id;
  other = store.create(runRecord('req-2')).id;
  const server = express();
  server.use(createRunTurnsRouter({ runStore: store }));
  server.use('/api/pipelines', (req, res) => res.status(418).json({ passedOn: req.originalUrl }));
  app = await loopbackTestServer(server);
});
afterEach(() => { vi.restoreAllMocks(); db.close(); });

const path = (list, runId = id) => `/api/pipelines/runs/${runId}/${list}`;
const get = (list, query = {}, runId = id) => request(app).get(path(list, runId)).query(query);
const ids = res => res.body.data.map(row => row.id);

describe('GET /api/pipelines/runs/:id/turns', () => {
  it('answers each turn as the contract has it, without what only the engine needs', async () => {
    turn(id, { reason: 'start', built: [phase(1), phase(2)], end: 'check' });
    turn(id, { kind: 'repair', reason: 'repair', phase: null, agentId: AGENT_B, agentName: 'Agent B', agentEffort: null });
    turn(other);
    const res = await get('turns');
    expect(res.status).toBe(200);
    expect(res.headers['x-trace-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).toEqual({
      data: [
        { id: 1, turn: 1, stepIndex: 0, kind: 'build', reason: 'start', phase: phase(1), agent: { id: AGENT_A, name: 'Agent A', revision: 2, effort: 'medium' },
          builtPhases: [phase(1), phase(2)], startedAt: expect.any(String), endedAt: expect.any(String), endReason: 'check' },
        { id: 2, turn: 2, stepIndex: 0, kind: 'repair', reason: 'repair', phase: null, agent: { id: AGENT_B, name: 'Agent B', revision: 2, effort: null },
          builtPhases: [], startedAt: expect.any(String), endedAt: null, endReason: null },
      ],
      page: { currentPage: 0, size: 20, totalElements: 2, totalPages: 1, hasNextPage: false },
    });
  });

  it('pages through the turns in the order of their numbers, both ways', async () => {
    for (let n = 0; n < 11; n += 1) turn(id, { end: 'finished' });
    const pages = await Promise.all([0, 1, 2].map(page => get('turns', { size: 4, page })));
    expect(pages.flatMap(res => res.body.data.map(row => row.turn))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(pages.map(res => res.body.page.hasNextPage)).toEqual([true, true, false]);
    expect(pages[2].body.page).toEqual({ currentPage: 2, size: 4, totalElements: 11, totalPages: 3, hasNextPage: false });
    expect((await get('turns', { sort: 'turn,desc', size: 2 })).body.data.map(row => row.turn)).toEqual([11, 10]);
    expect((await get('turns', { page: 3, size: 4 })).body).toMatchObject({ data: [], page: { currentPage: 3, hasNextPage: false } });
  });

  it('filters by kind and agent, alone and together', async () => {
    turn(id, { end: 'check' });
    turn(id, { kind: 'repair', reason: 'repair', phase: null, end: 'check' });
    turn(id, { kind: 'repair_and_build', reason: 'repair', agentId: AGENT_B, agentName: 'Agent B', end: 'check' });
    turn(id, { agentId: AGENT_B, agentName: 'Agent B' });
    expect(ids(await get('turns', { kind: 'build' }))).toEqual([1, 4]);
    expect(ids(await get('turns', { kind: 'repair_and_build' }))).toEqual([3]);
    expect(ids(await get('turns', { agentId: AGENT_B }))).toEqual([3, 4]);
    const both = await get('turns', { agentId: AGENT_B, kind: 'build' });
    expect(ids(both)).toEqual([4]);
    expect(both.body.page.totalElements).toBe(1);
    expect(ids(await get('turns', { agentId: UNKNOWN }))).toEqual([]);
  });
});

describe('GET /api/pipelines/runs/:id/checks', () => {
  it('answers each check as the contract has it, also for a phase from before the run', async () => {
    const covered = [{ ...phase(1), turn: 1 }, { ...phase(2), turn: null }];
    const reopened = [{ ...phase(2), turn: null, tasks: 3 }];
    check(id, 1, { result: 'repairs', covered, reopened });
    check(other, 1);
    const res = await get('checks');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ id: 1, stepIndex: 1, attempt: 1, kind: 'planned', result: 'repairs', covered, reopened, createdAt: expect.any(String) }],
      page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false },
    });
  });

  it('sorts by time, the id breaking ties across pages, both ways', async () => {
    for (let attempt = 1; attempt <= 11; attempt += 1) check(id, attempt);
    db.prepare("UPDATE pipeline_run_checks SET created_at = '2027-01-02T08:00:00.000Z'").run();
    db.prepare("UPDATE pipeline_run_checks SET created_at = '2027-01-02T07:00:00.000Z' WHERE id = 11").run();
    // The same moment as 06:30 UTC, written in another zone: times are compared, not text.
    db.prepare("UPDATE pipeline_run_checks SET created_at = '2027-01-02T08:30:00.000+02:00' WHERE id = 5").run();
    const all = async sort => (await Promise.all([0, 1, 2].map(page => get('checks', { size: 4, page, ...(sort && { sort }) })))).flatMap(ids);
    expect(await all()).toEqual([5, 11, 1, 2, 3, 4, 6, 7, 8, 9, 10]);
    expect(await all('createdAt,asc')).toEqual(await all());
    expect(await all('createdAt,desc')).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 5]);
  });

  it('filters by kind and result, alone and together', async () => {
    check(id, 1);
    check(id, 2, { result: 'repairs' });
    check(id, 3, { kind: 'recheck' });
    check(id, 4, { kind: 'final' });
    expect(ids(await get('checks', { kind: 'planned' }))).toEqual([1, 2]);
    expect(ids(await get('checks', { result: 'passed' }))).toEqual([1, 3, 4]);
    expect(ids(await get('checks', { kind: 'final', result: 'passed' }))).toEqual([4]);
    expect(ids(await get('checks', { kind: 'final', result: 'repairs' }))).toEqual([]);
  });
});

describe.each([
  ['turns', { kind: 'planned', agentId: 'builder', sort: 'createdAt,asc', result: 'passed' }, ['agentId', 'kind', 'page', 'result', 'size', 'sort']],
  ['checks', { kind: 'build', result: 'failed', sort: 'turn,asc', agentId: AGENT_A }, ['agentId', 'kind', 'page', 'result', 'size', 'sort']],
])('the contract of /runs/:id/%s', (list, bad, fields) => {
  it('is empty for a run that has none yet', async () => {
    const res = await get(list);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false } });
  });

  it('accepts the limits themselves', async () => {
    for (const query of [{ size: '1' }, { size: '100' }, { page: '0' }, { page: '100000' }]) expect((await get(list, query)).status).toBe(200);
  });

  it('names every bad and unknown field at once in a traced problem document, without their values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A 13-digit value cannot occur in any segment of the UUID logged with this request.
    const res = await get(list, { ...bad, page: '-1234567890123', size: '101' });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body).toMatchObject({ status: 400, error: 'Validation Error', message: expect.any(String), path: path(list) });
    expect(Number.isFinite(Date.parse(res.body.timestamp))).toBe(true);
    expect(res.body.traceId).toBe(res.headers['x-trace-id']);
    expect(res.body.errors.map(error => error.field).sort()).toEqual(fields);
    expect(warn.mock.calls.flat().join(' ')).toContain(res.body.traceId);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('-1234567890123');
  });

  it('rejects the page just below zero without logging its value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await get(list, { page: '-1' });
    expect(res.status).toBe(400);
    expect(res.body.errors.map(error => error.field)).toEqual(['page']);
    const log = warn.mock.calls.flat().join(' ');
    expect(log).toContain(res.body.traceId);
    expect(log.replace(res.body.traceId, '')).not.toContain('-1');
  });

  const hostile = ["' OR 1=1 --", '<script>alert(1)</script>', '\u0000', 'x'.repeat(3000), '__proto__', 'constructor'];
  it.each([
    { size: '0' }, { size: '' }, { size: '1.5' }, { size: '1e1' }, { size: 'null' }, { size: ['1', '2'] }, { page: '100001' }, { page: '' },
    { page: ['0', '1'] }, { kind: '' }, { kind: 'null' }, { kind: ['final', 'build'] }, { sort: '' }, { sort: 'id,asc' }, { sort: ['turn,asc', 'createdAt,asc'] },
    { 'kind[gte]': 'a' }, { search: '' }, ...hostile.flatMap(text => [{ kind: text }, { sort: text }, { size: text }]),
  ])('refuses %j', async query => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await get(list, query);
    expect(res.status).toBe(400);
    expect(res.body.errors).toHaveLength(1);
    expect(res.text).not.toContain('<script>');
  });

  it('refuses a sort without a direction, with another one or with more', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const field = list === 'turns' ? 'turn' : 'createdAt';
    for (const sort of [field, `${field},up`, `${field},asc,id`, `-${field}`]) expect((await get(list, { sort })).status).toBe(400);
  });

  it('answers 404 for a run that is not there and for an id that is none', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const runId of [UNKNOWN, 'abc', '%27%20OR%201%3D1', '%3Cscript%3E']) {
      const res = await get(list, {}, runId);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ status: 404, message: 'Run not found', path: path(list, runId), traceId: res.headers['x-trace-id'] });
      expect(res.body.errors).toBeUndefined();
    }
  });

  it('answers the same twice, also at once, and changes nothing', async () => {
    turn(id, { end: 'check' });
    check(id, 1);
    const before = db.serialize();
    const [first, second] = await Promise.all([get(list), get(list)]);
    expect(first.body).toEqual(second.body);
    expect(first.body.data).toHaveLength(1);
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('only reads', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const method of ['post', 'put', 'delete']) {
      const res = await request(app)[method](path(list));
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('GET');
    }
  });

  it('fails on a damaged row without showing what it holds', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    turn(id, { end: 'check' });
    check(id, 1);
    db.prepare("UPDATE pipeline_run_turns SET agent_name = 'secret' || char(10)").run();
    db.prepare("UPDATE pipeline_run_checks SET covered = '[\"secret\"]'").run();
    const res = await get(list);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ status: 500, traceId: res.headers['x-trace-id'] });
    expect(res.text).not.toMatch(/secret|pipeline_run_|stack/);
    const logged = error.mock.calls.flat().map(String).join(' ');
    expect(logged).toContain(res.body.traceId);
    expect(logged).toMatch(/pipeline_run_(turns|checks) row 1 field/);
    expect(logged).not.toContain('secret');
  });
});

it('leaves every other path of a run to the pipelines router, which it is mounted before', async () => {
  for (const url of [`/api/pipelines/runs/${id}`, path('notes'), '/api/pipelines/runs', `${path('turns')}/1`]) {
    const res = await request(app).get(url);
    expect(res.status).toBe(418);
    expect(res.headers['x-trace-id']).toBeUndefined();
  }
  const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const mounted = index.indexOf('app.use(createRunTurnsRouter({ runStore: pipelineRunStore }))');
  expect(mounted).toBeGreaterThan(-1);
  expect(mounted).toBeLessThan(index.indexOf('app.use(pipelinesRouter)'));
});

it('needs a run store that holds the turns', () => {
  for (const runStore of [undefined, {}, { get() {} }, { get() {}, turns: { list() {} } }]) expect(() => createRunTurnsRouter({ runStore })).toThrow(/run store/);
});
