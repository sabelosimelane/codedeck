import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { validateComponentPage } from '../../shared/component-performance.mjs';
import { createPipelinesRouter } from '../routes/pipelines.js';

const url = '/api/pipelines/improvements/performance/components';
const identity = { workflowId: '555d3ca7-c600-4860-bc41-f7dd0cbc0f0e', revision: 2, purpose: 'work' };
const asOf = '2026-02-02T01:00:00.000Z';
const row = {
  id: 'agent/a', kind: 'agent', name: 'Builder', settled: 2, completed: 1, verified: 1, risks: 0,
  unknown: 0, errors: 1, repeated: 0, timed: 2, medianActiveMs: 20.5, medianWaitMs: 0,
  runIds: ['6509fae0-8d50-43f8-a91e-b68d7ed5c4f1', '63c01e48-31f0-4542-86a5-a89776aff424'],
};
const page = {
  currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false,
};

function setup(snapshot = { asOf, data: [row] }) {
  const components = vi.fn(() => snapshot);
  const catalog = { list() {} };
  const router = createPipelinesRouter({
    phaseRoundStore: {}, agentStore: {}, workflowStore: {}, settingsStore: {}, runStore: {}, decisionStore: {}, noteStore: {},
    reviewStore: catalog, answerStore: catalog, teamStore: catalog, templateStore: catalog,
    stepPresetStore: catalog, roleStore: catalog, taskStore: { get() {} },
    taskService: { plan() {}, createPlanned() {} }, findProject() {}, closeRunTerminals() {},
    requestStore: {
      get() {}, reserve() {}, setTaskId() {}, release() {}, assertMatchingParams() {},
      assignRunId() {}, setPlacement() {}, transition() {}, getByRunId() {}, listUnpublished() {},
    },
    improvements: { performanceMonitor: { components } },
  });
  const api = request(express().use(router));
  return { components, api, read: (query = {}) => api.get(url).query({ ...identity, ...query }) };
}

function problem(response, status, path = url) {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toContain('application/problem+json');
  expect(response.headers['x-trace-id']).toBeTruthy();
  expect(response.body).toMatchObject({
    type: 'about:blank', title: expect.any(String), detail: expect.any(String), message: expect.any(String),
    error: expect.any(String), timestamp: expect.any(String), traceId: response.headers['x-trace-id'], path, status,
  });
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('component performance', () => {
  it('scopes reads to an exact workflow, revision and purpose and only returns public fields', async () => {
    const { components, read } = setup({ asOf, data: [{ ...row, privateField: true }] });
    const result = await read({ purpose: 'eval' }).expect(200);
    expect(components).toHaveBeenCalledWith({ ...identity, purpose: 'eval' });
    expect(result.body).toEqual({ asOf, data: [row], page });
  });

  it('passes an optional workflow instance filter to the scorer', async () => {
    const { components, read } = setup();
    await read({ runId: row.runIds[0] }).expect(200);
    expect(components).toHaveBeenCalledWith({ ...identity, runId: row.runIds[0] });
    await read({ runId: 'wrong' }).expect(400);
    expect(components).toHaveBeenCalledTimes(1);
  });

  it('filters before paging, breaks name ties by ID and supports concurrent consistent reads', async () => {
    const other = { ...row, id: 'agent/b' };
    const first = { ...row, kind: 'executor', id: '0', name: 'Z' };
    const { read } = setup({ asOf, data: [other, first, row] });
    expect((await read()).body.data.map(r => r.id)).toEqual(['0', 'agent/a', 'agent/b']);
    const pages = await Promise.all([0, 1, 0].map(current =>
      read({ page: current, size: 1, kind: 'agent', sort: 'name,desc' }).expect(200)));
    expect(pages.map(result => result.body.data)).toEqual([[row], [other], [row]]);
    expect(pages[1].body.page).toEqual({ currentPage: 1, size: 1, totalElements: 2, totalPages: 2, hasNextPage: false });
    expect((await read({ sort: 'name,desc' })).body.data[0].id).toBe('0');
    expect((await read({ sort: 'id,desc' })).body.data[0].id).toBe('agent/b');
  });

  it('accepts maximum page and size and a valid large revision with no matching data', async () => {
    const { read, components } = setup({ asOf, data: [] });
    const result = await read({ revision: Number.MAX_SAFE_INTEGER, page: 100000, size: 100 }).expect(200);
    expect(components).toHaveBeenCalledWith({ ...identity, revision: Number.MAX_SAFE_INTEGER });
    expect(result.body).toEqual({ asOf, data: [], page: {
      currentPage: 100000, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false,
    } });
  });

  it('traces all missing and invalid fields together and never queries the monitor', async () => {
    const { components, api } = setup();
    const result = await api.get(url).query({ size: 0, page: -1, kind: 'private', sort: 'name' });
    problem(result, 400);
    expect(result.body.errors.map(e => e.field).sort()).toEqual(['kind', 'page', 'purpose', 'revision', 'size', 'sort', 'workflowId']);
    expect(components).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn.mock.calls[0][0]).toContain(result.body.traceId);
    expect(console.warn.mock.calls[0][0]).not.toContain('private');
  });

  it.each([
    ['workflowId', 'bad'], ['purpose', ''], ['revision', '0'], ['revision', '9007199254740992'],
    ['revision', '1e2'], ['kind', ''], ['kind', '<script>'], ['kind', ['run', 'step']], ['sort', 'id,DROP'],
    ['size', '101'], ['page', '100001'], ['page', ''], ['from', asOf], ['<script>', 'x'],
  ])('refuses malformed %s filters', async (key, value) => {
    const { read, components } = setup();
    const result = await read({ [key]: value });
    problem(result, 400);
    expect(result.body.errors).toEqual([{ field: expect.any(String), message: expect.any(String) }]);
    expect(JSON.stringify(result.body)).not.toMatch(/script|DROP/);
    expect(components).not.toHaveBeenCalled();
  });

  it('returns traced errors for malformed JSON, huge payloads and unknown paths', async () => {
    const { read, api } = setup();
    const malformed = await read().type('json').send('{');
    problem(malformed, 400);
    expect(malformed.body.errors[0].field).toBe('body');
    problem(await read().type('json').send({ value: 'x'.repeat(530000) }), 413);
    problem(await api.get(url + '/missing'), 404, url + '/missing');
  });

  it('reports unavailable monitoring as 503', async () => {
    problem(await setup(null).read(), 503);
  });

  it.each([{ asOf: 'bad', data: [] }, { asOf, data: null }, { asOf, data: [row, row] },
    { asOf, data: [{ ...row, kind: 'private' }] }])('fails on invalid evidence even if filtered out', async snapshot => {
    const result = await setup(snapshot).read({ kind: 'step' });
    problem(result, 500);
    expect(JSON.stringify(result.body)).not.toContain('private');
  });
});

describe('component page contract', () => {
  const read = updates => validateComponentPage({ asOf, data: [{ ...row, ...updates }], page });
  it.each(['workflow', 'run', 'step', 'agent', 'crew', 'team', 'unattributed', 'executor'])(
    'accepts %s with no timing', kind => {
      const value = { ...row, kind, timed: 0, medianActiveMs: null, medianWaitMs: null };
      expect(read(value)).toEqual({ asOf, page, data: [value] });
    });
  it('accepts the largest settled window and names', () => {
    const value = { ...row, name: 'x'.repeat(200), id: 'a'.repeat(200), settled: 10,
      runIds: Array.from({ length: 10 }, (_, i) => row.runIds[0].slice(0, -1) + i) };
    expect(read(value)).toEqual({ asOf, page, data: [value] });
  });
  it.each(Object.keys(row))('refuses missing %s', field => {
    expect(() => read({ [field]: undefined })).toThrow(field);
  });
  it.each([
    ['id', ' '], ['id', 'a'.repeat(201)], ['name', ' '], ['name', 'a'.repeat(201)], ['kind', 'other'],
    ['settled', 0], ['settled', 11], ['completed', 2], ['verified', -1], ['unknown', 1], ['risks', 0.5],
    ['errors', 3], ['repeated', 3], ['timed', 3], ['timed', 0], ['medianActiveMs', null],
    ['medianActiveMs', Infinity], ['medianWaitMs', -1], ['runIds', ['bad', row.runIds[1]]],
    ['runIds', [row.runIds[0], row.runIds[0]]], ['runIds', [row.runIds[0]]],
  ])('refuses invalid %s', (field, value) => {
    expect(() => read({ [field]: value })).toThrow(/component/);
  });
  it.each([null, {}, { asOf: null, data: [row], page }, { asOf, data: [], page },
    { asOf, data: [null], page }, { asOf, data: [row], page: null },
    ...Object.keys(page).map(key => ({ asOf, data: [row], page: { ...page, [key]: null } })),
    ...[{ currentPage: 100001 }, { size: 0 }, { size: 101 }, { totalElements: -1 }, { totalPages: 2 }, { hasNextPage: true }]
      .map(fields => ({ asOf, data: [row], page: { ...page, ...fields } })),
  ])('refuses malformed envelope', value => {
    expect(() => validateComponentPage(value)).toThrow(/component/);
  });
});
