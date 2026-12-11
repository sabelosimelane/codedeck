import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createAgentReliabilityRouter } from '../routes/agent-reliability.js';

const base = '/api/pipelines/agent-reliability';
const id = n => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const row = (n, name, rate, extra = {}) => ({
  agentId: id(n), agentName: name, agentRevision: 1, windowDays: 14, passes: rate === null ? 0 : 20,
  lostPrompts: rate === null ? 0 : Math.round(rate * 20), lostPromptRate: rate, unsentDrafts: 0, restarts: 0,
  runs: rate === null ? 0 : 2, lastActiveAt: rate === null ? null : '2026-06-14T10:00:00.000Z',
  verdict: rate === null ? 'no_runs' : rate >= 0.1 ? 'unreliable' : 'reliable', ...extra,
});

async function setup(rows = [], { fail } = {}) {
  const calls = [];
  const service = {
    list(query) {
      calls.push(query);
      if (fail) throw fail;
      return rows.filter(r => query.agentId === undefined || r.agentId === query.agentId);
    },
  };
  const app = express();
  app.use(createAgentReliabilityRouter({ service }));
  app.use('/api/pipelines', (_req, res) => res.status(404).json({ error: 'pipelines catch-all' }));
  return { app: await loopbackTestServer(app), calls };
}

describe('agent reliability API', () => {
  it('returns every agent in the page envelope, by name, over 14 days by default', async () => {
    const { app, calls } = await setup([row(2, 'Checker', 0), row(1, 'Builder', 0.15)]);
    const res = await request(app).get(base);
    expect(res.status).toBe(200);
    expect(res.body.data.map(r => r.agentName)).toEqual(['Builder', 'Checker']);
    expect(res.body.data[0]).toEqual(row(1, 'Builder', 0.15));
    expect(res.body.page).toEqual({ currentPage: 0, size: 20, totalElements: 2, totalPages: 1, hasNextPage: false });
    expect(calls).toEqual([{ days: 14, agentId: undefined }]);
  });

  it('sorts by rate as a number, with no rate lowest, the agent id breaking ties across pages', async () => {
    const rows = [row(1, 'A', 0.05), row(2, 'B', 0.1), row(3, 'C', null), row(4, 'D', 0.5), row(5, 'E', 0.1)];
    const { app } = await setup(rows);
    const first = await request(app).get(base).query({ sort: 'lostPromptRate,desc', size: 2 });
    const second = await request(app).get(base).query({ sort: 'lostPromptRate,desc', size: 2, page: 1 });
    const third = await request(app).get(base).query({ sort: 'lostPromptRate,desc', size: 2, page: 2 });
    expect([...first.body.data, ...second.body.data, ...third.body.data].map(r => r.agentName))
      .toEqual(['D', 'B', 'E', 'A', 'C']);
    expect(first.body.page).toMatchObject({ totalElements: 5, totalPages: 3, hasNextPage: true });
    expect(third.body.page.hasNextPage).toBe(false);
    const ascending = await request(app).get(base).query({ sort: 'lostPromptRate,asc' });
    expect(ascending.body.data.map(r => r.agentName)).toEqual(['C', 'A', 'B', 'E', 'D']);
  });

  it('passes the window and one agent to the service', async () => {
    const { app, calls } = await setup([row(1, 'Builder', 0)]);
    const res = await request(app).get(base).query({ days: '90', agentId: id(1) });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(calls).toEqual([{ days: 90, agentId: id(1) }]);
    expect((await request(app).get(base).query({ days: '1' })).status).toBe(200);
  });

  it('refuses every bad field at once with a traced problem document', async () => {
    const { app, calls } = await setup();
    const res = await request(app).get(base).query({ days: '91', agentId: 'nope', size: '0', page: '-1', sort: 'passes,asc' });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body).toMatchObject({ status: 400, error: 'Validation Error', path: base });
    expect(res.body.traceId).toBe(res.headers['x-trace-id']);
    expect(typeof res.body.timestamp).toBe('string');
    expect(res.body.errors.map(e => e.field).sort()).toEqual(['agentId', 'days', 'page', 'size', 'sort']);
    expect(calls).toEqual([]);
  });

  it('refuses out-of-range, fractional, empty and repeated values, and unknown fields', async () => {
    const { app } = await setup();
    for (const query of [{ days: '0' }, { days: '1.5' }, { days: '' }, { days: 'abc' }, { agentId: '' },
      { size: '101' }, { sort: 'agentName' }, { sort: 'agentName,up' }, { days: ['7', '14'] }]) {
      const res = await request(app).get(base).query(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body.errors).toHaveLength(1);
    }
    const unknown = await request(app).get(base).query({ verdict: 'unreliable' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.errors).toEqual([{ field: 'verdict', message: 'Unknown query field' }]);
  });

  it('never echoes an injected value back', async () => {
    const { app } = await setup();
    const res = await request(app).get(base).query({ agentId: "<script>alert(1)</script>' OR 1=1 --" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('<script>');
    expect(JSON.stringify(res.body)).not.toContain('OR 1=1');
  });

  it('answers an empty page when there are no agents', async () => {
    const { app } = await setup([]);
    const res = await request(app).get(base);
    expect(res.body).toEqual({ data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false } });
  });

  it('is 500 without detail when stored data is invalid, and 404 for paths below it', async () => {
    const { app } = await setup([], { fail: new TypeError('agent reliability: audit row 7 has an invalid runId') });
    const res = await request(app).get(base);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Agent reliability could not be read');
    expect(JSON.stringify(res.body)).not.toContain('audit row');
    const below = await request(app).get(`${base}/${id(1)}`);
    expect(below.status).toBe(404);
    expect(below.body.traceId).toBe(below.headers['x-trace-id']);
  });

  it('refuses other methods', async () => {
    const { app } = await setup();
    const res = await request(app).post(base).send({});
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('GET');
  });
});
