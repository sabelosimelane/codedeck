import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createAgentPluginsRouter } from '../routes/agent-plugins.js';

const base = '/api/pipelines/agent-plugins';
const plugin = (id, enabled = true, switchable = true) => ({ id, enabled, switchable });

async function setup(rows = [], { fail } = {}) {
  let calls = 0;
  const service = {
    list() {
      calls += 1;
      if (fail) throw fail;
      return rows;
    },
  };
  const app = express();
  app.use(createAgentPluginsRouter({ service }));
  app.use('/api/pipelines', (_req, res) => res.status(404).json({ error: 'pipelines catch-all' }));
  return { app: await loopbackTestServer(app), calls: () => calls };
}

describe('agent plugins API', () => {
  it('refuses to be created without a service that lists plugins', () => {
    expect(() => createAgentPluginsRouter({})).toThrow('agent plugins router: a service with list() is required');
    expect(() => createAgentPluginsRouter({ service: {} })).toThrow('agent plugins router: a service with list() is required');
  });

  it('returns the installed plugins in the page envelope, by id', async () => {
    const { app } = await setup([plugin('spell-check@example-market', null), plugin('notes@example-market'), plugin('browser.tools@example_market-2', false)]);
    const res = await request(app).get(base);
    expect(res.status).toBe(200);
    expect(res.headers['x-trace-id']).toEqual(expect.any(String));
    expect(res.body).toEqual({
      data: [plugin('browser.tools@example_market-2', false), plugin('notes@example-market'), plugin('spell-check@example-market', null)],
      page: { currentPage: 0, size: 20, totalElements: 3, totalPages: 1, hasNextPage: false },
    });
    const descending = await request(app).get(base).query({ sort: 'id,desc' });
    expect(descending.body.data.map(row => row.id)).toEqual(['spell-check@example-market', 'notes@example-market', 'browser.tools@example_market-2']);
  });

  it('pages through more plugins than one page holds, without repeating or dropping one', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => plugin(`plugin-${index}@example-market`));
    const { app } = await setup(rows);
    const pages = [];
    for (const page of [0, 1, 2]) pages.push((await request(app).get(base).query({ size: 2, page })).body);
    expect(pages.flatMap(body => body.data.map(row => row.id))).toEqual(rows.map(row => row.id));
    expect(pages.map(body => body.page.hasNextPage)).toEqual([true, true, false]);
    expect(pages[0].page).toEqual({ currentPage: 0, size: 2, totalElements: 5, totalPages: 3, hasNextPage: true });
    const beyond = await request(app).get(base).query({ size: 2, page: 9 });
    expect(beyond.body).toMatchObject({ data: [], page: { currentPage: 9, totalElements: 5, hasNextPage: false } });
    expect((await request(app).get(base).query({ size: 100 })).body.data).toHaveLength(5);
    expect((await request(app).get(base).query({ size: 1 })).body.data).toHaveLength(1);
  });

  it('answers an empty page when Claude Code has no plugins installed', async () => {
    const { app } = await setup([]);
    expect((await request(app).get(base)).body).toEqual({ data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false } });
  });

  it('refuses a bad page, size, sort or unknown field with a traced problem document', async () => {
    const { app, calls } = await setup([plugin('notes@example-market')]);
    for (const [query, field] of [[{ page: '-1' }, 'page'], [{ page: 'abc' }, 'page'], [{ page: '1.5' }, 'page'], [{ size: '0' }, 'size'],
      [{ size: '101' }, 'size'], [{ size: '' }, 'size'], [{ sort: 'id' }, 'sort'], [{ sort: 'enabled,asc' }, 'sort'], [{ sort: 'id,up' }, 'sort'],
      [{ sort: ['id,asc', 'id,desc'] }, 'sort'], [{ enabled: 'true' }, 'enabled'], [{ "<script>alert(1)</script>' OR 1=1 --": '1' }, 'query']]) {
      const res = await request(app).get(base).query(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(res.body).toMatchObject({ status: 400, error: 'Validation Error', path: base, traceId: res.headers['x-trace-id'] });
      expect(res.body.errors).toHaveLength(1);
      expect(res.body.errors[0].field).toBe(field);
      expect(JSON.stringify(res.body)).not.toContain('<script>');
      expect(JSON.stringify(res.body)).not.toContain('OR 1=1');
    }
    expect(calls()).toBe(0);
  });

  it('is 500 without the reason when Claude Code’s files cannot be read', async () => {
    const { app } = await setup([], { fail: new Error('claude plugins: settings.json enabledPlugins notes@example-market must be true or false') });
    const res = await request(app).get(base);
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body).toMatchObject({ status: 500, message: 'The plugins installed in Claude Code could not be read', traceId: res.headers['x-trace-id'] });
    expect(JSON.stringify(res.body)).not.toContain('enabledPlugins');
  });

  it('only reads: another method is 405 and a path below it 404, before the pipelines catch-all', async () => {
    const { app, calls } = await setup([plugin('notes@example-market')]);
    for (const method of ['post', 'put', 'delete', 'patch']) {
      const res = await request(app)[method](base).set('Content-Length', '0');
      expect(res.status, method).toBe(405);
      expect(res.headers.allow).toBe('GET');
      expect(res.body.traceId).toEqual(expect.any(String));
    }
    const below = await request(app).get(`${base}/notes@example-market`);
    expect(below.status).toBe(404);
    expect(below.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(calls()).toBe(0);
  });

  it('gives the same answer to the same request made twice at once', async () => {
    const { app } = await setup([plugin('notes@example-market'), plugin('spell-check@example-market', false)]);
    const [first, second] = await Promise.all([request(app).get(base), request(app).get(base)]);
    expect(first.body).toEqual(second.body);
  });
});
