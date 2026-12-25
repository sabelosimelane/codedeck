import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunAudit } from '../pipelines/run-audit.js';
import { createResumeCauses } from '../pipelines/resume-causes.js';
import { formatResumeCause } from '../../shared/resume-cause.mjs';
import { createResumeCausesRouter } from '../routes/resume-causes.js';

const base = '/api/pipelines/resume-causes';
const row = (kind, resumes) => ({
  kind, windowDays: 14, resumes, runs: resumes === 0 ? 0 : 1,
  lastResumedAt: resumes === 0 ? null : '2026-06-14T10:00:00.000Z',
});
const ROWS = [row('error', 9), row('limit_reached', 0), row('needs_input', 10), row('interrupted', 2), row('stop', 2), row('unrecorded', 0)];
afterEach(() => vi.restoreAllMocks());

async function setup(rows = ROWS, { fail } = {}) {
  const calls = [];
  const service = {
    list(query) {
      calls.push(query);
      if (fail) throw fail;
      return rows.filter(r => query.kind === undefined || r.kind === query.kind);
    },
  };
  const app = express();
  app.use(createResumeCausesRouter({ service }));
  app.use('/api/pipelines', (_req, res) => res.status(404).json({ error: 'pipelines catch-all' }));
  return { app: await loopbackTestServer(app), calls };
}
const kinds = res => res.body.data.map(r => r.kind);

describe('resume causes API', () => {
  it('returns every cause in the page envelope, the most frequent first, over 14 days by default', async () => {
    const { app, calls } = await setup();
    const res = await request(app).get(base);
    expect(res.status).toBe(200);
    // 10 is more than 9: counts are compared as numbers.
    expect(kinds(res)).toEqual(['needs_input', 'error', 'interrupted', 'stop', 'limit_reached', 'unrecorded']);
    expect(res.body.data[0]).toEqual(row('needs_input', 10));
    expect(res.body.page).toEqual({ currentPage: 0, size: 20, totalElements: 6, totalPages: 1, hasNextPage: false });
    expect(res.headers['x-trace-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls).toEqual([{ days: 14, kind: undefined }]);
  });

  it('sorts both ways, the kind breaking ties across pages', async () => {
    const { app } = await setup();
    const pages = [];
    for (const page of [0, 1, 2]) pages.push(await request(app).get(base).query({ sort: 'resumes,asc', size: 2, page }));
    expect(pages.flatMap(kinds)).toEqual(['limit_reached', 'unrecorded', 'interrupted', 'stop', 'error', 'needs_input']);
    expect(pages.map(res => res.body.page.hasNextPage)).toEqual([true, true, false]);
    expect(pages[0].body.page).toMatchObject({ totalElements: 6, totalPages: 3 });
    const beyond = await request(app).get(base).query({ size: 2, page: 3 });
    expect(beyond.body).toMatchObject({ data: [], page: { currentPage: 3, hasNextPage: false } });
    const byKind = ['error', 'interrupted', 'limit_reached', 'needs_input', 'stop', 'unrecorded'];
    expect(kinds(await request(app).get(base).query({ sort: 'kind,asc' }))).toEqual(byKind);
    expect(kinds(await request(app).get(base).query({ sort: 'kind,desc' }))).toEqual([...byKind].reverse());
  });

  it('passes the window and one cause to the service, at the edges of what is allowed', async () => {
    const { app, calls } = await setup();
    const res = await request(app).get(base).query({ days: '90', kind: 'unrecorded', size: '100' });
    expect(res.status).toBe(200);
    expect(kinds(res)).toEqual(['unrecorded']);
    expect((await request(app).get(base).query({ days: '1', size: '1', page: '100000' })).status).toBe(200);
    expect(calls).toEqual([{ days: 90, kind: 'unrecorded' }, { days: 1, kind: undefined }]);
  });

  it('refuses every bad and unknown field at once with a traced problem document', async () => {
    const { app, calls } = await setup();
    const res = await request(app).get(base).query({ days: '91', kind: 'approve', size: '0', page: '-1', sort: 'runs,asc', project: 'demo' });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body).toMatchObject({ status: 400, title: 'Validation Error', error: 'Validation Error', path: base });
    expect(res.body.traceId).toBe(res.headers['x-trace-id']);
    expect(Number.isFinite(Date.parse(res.body.timestamp))).toBe(true);
    expect(res.body.errors.map(e => e.field).sort()).toEqual(['days', 'kind', 'page', 'project', 'size', 'sort']);
    expect(calls).toEqual([]);
  });

  it.each([
    { days: '0' }, { days: '1.5' }, { days: '' }, { days: 'abc' }, { days: ['7', '14'] },
    { kind: '' }, { kind: 'Error' }, { kind: ['error', 'stop'] }, { size: '101' }, { size: '' }, { page: '100001' }, { page: '' },
    { sort: '' }, { sort: 'resumes' }, { sort: 'resumes,up' }, { sort: 'resumes,asc,kind' }, { sort: ['kind,asc', 'kind,desc'] },
  ])('refuses %j', async query => {
    const { app } = await setup();
    const res = await request(app).get(base).query(query);
    expect(res.status).toBe(400);
    expect(res.body.errors.map(e => e.field)).toEqual(Object.keys(query));
  });

  it('never echoes an injected value back', async () => {
    const { app } = await setup();
    const res = await request(app).get(base).query({ kind: "<script>alert(1)</script>' OR 1=1 --" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/<script>|OR 1=1/);
  });

  it('is 500 without detail when stored data is invalid, with the trace in the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app } = await setup([], { fail: new TypeError('resume causes: audit row 7 has an invalid detail') });
    const res = await request(app).get(base);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Resume causes could not be read');
    expect(JSON.stringify(res.body)).not.toContain('audit row');
    expect(log.mock.calls[0][0]).toContain(res.body.traceId);
  });

  describe('resume.window.unreadable, read from the stored audit', () => {
    async function stored(at) {
      const db = new Database(':memory:');
      onTestFinished(() => db.close());
      createRunStore(db, { interruptOnStart: false });
      createRunAudit(db);
      const runId = 'aaaaaaaa-0000-4000-8000-000000000001';
      const day = '2026-06-10T00:00:00.000Z';
      db.prepare(`INSERT INTO pipeline_runs
        (id,request_id,workflow_id,purpose,project,input,status,current_step_index,definition,steps,home_path,
         worktree_path,worktree_branch,worktree_state,created_at,updated_at)
        VALUES (?,'req-1','wf','work','demo','x','complete',0,'{}','[]','/srv/app','/srv/app','feature/demo','external',?,?)`).run(runId, day, day);
      db.prepare(`INSERT INTO pipeline_run_audit(runId,stepIndex,attempt,pass,host,worktreePath,agentName,kind,detail,createdAt)
        VALUES (?,0,1,1,'local','/srv/app','Builder','resume',?,?)`)
        .run(runId, formatResumeCause({ kind: 'error', status: 'error', stopReason: null, step: 'Develop', detail: null }), at);
      const app = express();
      app.use(createResumeCausesRouter({ service: createResumeCauses(db, { now: () => new Date('2026-06-15T12:00:00.000Z') }) }));
      return request(await loopbackTestServer(app)).get(base).query({ kind: 'error' });
    }

    it.each(['12:00:00', 'now', '2451545', 'yesterday', ''])('is a traced 500 without detail for %j', async at => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await stored(at);
      expect(res.status).toBe(500);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(res.body).toMatchObject({ status: 500, path: base, message: 'Resume causes could not be read', traceId: res.headers['x-trace-id'] });
      expect(JSON.stringify(res.body)).not.toContain('audit row');
      expect(log.mock.calls[0][0]).toContain(res.body.traceId);
      expect(log.mock.calls[0][1].message).toBe('resume causes: audit row 1 has an invalid createdAt');
    });

    it('is 200 for a readable time', async () => {
      const res = await stored('2026-06-15T12:00:00.000Z');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([{ kind: 'error', windowDays: 14, resumes: 1, runs: 1, lastResumedAt: '2026-06-15T12:00:00.000Z' }]);
    });
  });

  describe('resume.methods', () => {
    it('allows GET to query the summary', async () => {
      const { app, calls } = await setup();
      const res = await request(app).get(base);
      expect(res.status).toBe(200);
      expect(calls).toEqual([{ days: 14, kind: undefined }]);
    });

    it.each(['head', 'post', 'put', 'patch', 'delete'])('rejects %s before querying the summary', async method => {
      const { app, calls } = await setup();
      const res = await request(app)[method](base);
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('GET');
      expect(res.headers['x-trace-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(calls).toEqual([]);
    });

    it('rejects HEAD before validating the query', async () => {
      const { app, calls } = await setup();
      const res = await request(app).head(base).query({ days: '0' });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('GET');
      expect(calls).toEqual([]);
    });
  });

  it.each([
    { method: 'get', path: `${base}/error`, query: {}, status: 404 },
    { method: 'get', path: base, query: { days: '0' }, status: 400 },
    { method: 'post', path: base, query: {}, status: 405 },
    { method: 'get', path: `${base}/error`, query: { size: '2' }, status: 404 },
    { method: 'get', path: `${base}/unknown/step`, query: {}, status: 404 },
    { method: 'get', path: `${base}/`, query: { size: '0' }, status: 400 },
  ])('resume.problem.path gives $method $path with $query a traced $status problem', async ({ method, path, query, status }) => {
    const { app, calls } = await setup();
    const res = await request(app)[method](path).query(query);
    const traceId = res.headers['x-trace-id'];
    expect(res.status).toBe(status);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body).toMatchObject({ path, status, traceId });
    expect(calls).toEqual([]);
  });

  it('leaves paths that only begin alike to the pipelines router', async () => {
    const { app } = await setup();
    const res = await request(app).get(`${base}-other`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('pipelines catch-all');
  });

  it('needs a service', () => {
    expect(() => createResumeCausesRouter({})).toThrow(/service/);
  });
});
