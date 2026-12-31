import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { createCrewSettings } from '../crew-settings.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';
import { validateCrewActivityPage } from '../../shared/crew-performance.mjs';

const url = '/api/crew-performance';
const asOf = '2026-01-03T00:00:00.000Z';
const run = {
  id: '771de605-479e-4f8c-a836-392495423401', phase: 'Build', status: 'working', staffing: 'self',
  createdAt: '2026-01-01T00:00:00.000Z', rounds: 1, pieces: 3, merged: 2, repairs: 1,
  releases: 0, conflicts: 0, checkFailures: 1, reopenings: 0, finishRefusals: 1,
  closed: 4, unresolved: 1, failed: 1, timedOut: 0, stopped: 0, limited: 1,
  activeMs: 100, effortMs: 150, errorMs: 20, parallelMs: 50, peak: 2,
  tokens: 20, tokenTurns: 2, costUsd: 0.25, costTurns: 1,
};
const query = { page: 0, size: 20, direction: 'desc', status: null };
function snapshot(data = [run], currentPage = 0, size = 20, totalElements = data.length) {
  const totalPages = Math.ceil(totalElements / size);
  return { asOf, data, page: { currentPage, size, totalElements, totalPages, hasNextPage: currentPage + 1 < totalPages } };
}

function bridge(answer, pipelineRunStore) {
  const execFile = vi.fn((_file, args, _options, callback) => {
    const reply = answer(JSON.parse(args[2]));
    if (reply instanceof Error) callback(reply, '', 'private detail');
    else callback(null, JSON.stringify(reply), '');
    return { stdin: { on() {}, end() {} } };
  });
  const service = createCrewSettings({ execFile });
  return { service, execFile, api: supertest(express().use(createCrewSettingsRouter({ service, pipelineRunStore }))) };
}

function problem(response, status, path = url) {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toContain('application/problem+json');
  expect(response.headers['x-trace-id']).toBeTruthy();
  expect(response.body).toMatchObject({
    type: 'about:blank', status, title: expect.any(String), error: expect.any(String),
    message: expect.any(String), detail: expect.any(String), timestamp: expect.any(String),
    path, traceId: response.headers['x-trace-id'],
  });
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('GET /api/crew-performance', () => {
  it('reads only performance with the default bounded page and a timeout', async () => {
    const { api, execFile } = bridge(() => snapshot());
    const read = await api.get(url).expect(200);
    expect(read.body).toEqual(snapshot());
    expect(read.headers['cache-control']).toContain('no-store');
    expect(execFile.mock.calls[0][1].slice(1)).toEqual(['performance', JSON.stringify(query)]);
    expect(execFile.mock.calls[0][2].timeout).toBeGreaterThan(0);
  });

  it('forwards filters and sort to the program and keeps concurrent tied pages separate', async () => {
    const second = { ...run, id: '771de605-479e-4f8c-a836-392495423402' };
    const { api, execFile } = bridge(({ page }) => snapshot([[run, second][page]], page, 1, 2));
    const reads = await Promise.all([0, 1, 0].map(page => api.get(url)
      .query({ page, size: 1, sort: 'createdAt,asc', status: 'working' }).expect(200)));
    expect(reads.map(r => r.body)).toEqual([snapshot([run], 0, 1, 2), snapshot([second], 1, 1, 2), snapshot([run], 0, 1, 2)]);
    for (const call of execFile.mock.calls) expect(JSON.parse(call[1][2])).toMatchObject({ direction: 'asc', size: 1, status: 'working' });
  });

  it.each([[0, 1], [1, 99], [99999, 100], [100000, 100]])('accepts an empty page %i size %i', async (page, size) => {
    const { api } = bridge(() => snapshot([], page, size));
    expect((await api.get(url).query({ page, size }).expect(200)).body).toEqual(snapshot([], page, size));
  });

  it.each(['page=', 'page=-1', 'page=1.5', 'page=100001', 'page=1&page=1', 'size=0', 'size=101',
    'size=1e1', 'size=null', 'sort=id,desc', 'sort=createdAt,none', 'status=', 'status=working&status=failed',
    'status=DROP%20TABLE', 'status=<script>', 'extra=1', '<script>=bad'])('refuses %s before starting a program', async invalid => {
    const { api, execFile } = bridge(() => snapshot());
    const refused = await api.get(url + '?' + invalid);
    problem(refused, 400);
    expect(refused.body.errors).toEqual([{ field: expect.any(String), message: expect.any(String) }]);
    expect(JSON.stringify(refused.body)).not.toMatch(/DROP|script/);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('traces all bad fields in one safe response and one log', async () => {
    const { api } = bridge(() => snapshot());
    const refused = await api.get(url + '?size=0&page=-1&sort=no&status=private');
    problem(refused, 400);
    expect(refused.body.errors.map(e => e.field).sort()).toEqual(['page', 'size', 'sort', 'status']);
    expect(console.warn).toHaveBeenCalledTimes(1);
    const log = console.warn.mock.calls[0][0];
    for (const value of [url, refused.body.traceId, 'page', 'size', 'sort', 'status']) expect(log).toContain(value);
    expect(log).not.toContain('private');
  });

  it.each(['{', '{}', 'x'.repeat(300000)])('rejects request bodies without running the command', async body => {
    const { api, execFile } = bridge(() => snapshot());
    const refused = await api.get(url).type('json').send(body);
    problem(refused, 400);
    expect(refused.body.errors[0].field).toBe('body');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('traces unknown paths and rejects writes', async () => {
    const { api } = bridge(() => snapshot());
    problem(await api.get(url + '/missing'), 404, url + '/missing');
    const posted = await api.post(url);
    problem(posted, 405);
    expect(posted.headers.allow).toBe('GET');
  });

  it.each([new Error('private detail'), snapshot([{ ...run, phase: 5 }]), snapshot([], 1), snapshot([], 0, 2)])(
    'fails safely on program errors, invalid evidence or mismatched pages', async reply => {
      const { api } = bridge(() => reply);
      const rejected = await api.get(url);
      problem(rejected, 500);
      expect(rejected.body.message).toMatch(/performance/i);
      expect(JSON.stringify([rejected.body, console.error.mock.calls])).not.toContain('private detail');
    });

  it('refuses inconsistent filtered results', async () => {
    const { api } = bridge(() => snapshot());
    problem(await api.get(url + '?status=finished'), 500);
  });

  it('requires a performance service', () => {
    expect(() => createCrewSettingsRouter({ service: { read() {}, save() {}, models() {} } })).toThrow(/performance/);
  });

  it.each([null, {}, { ...query, page: -1 }, { ...query, size: 101 }, { ...query, direction: 'no' },
    { ...query, status: 'bad' }])('validates the program request before launch', async invalid => {
    const { service, execFile } = bridge(() => snapshot());
    await expect(service.performance(invalid)).rejects.toThrow(/performance/);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('Crew performance DTO', () => {
  it('preserves null reporting separately from reported zero and strips private fields', async () => {
    const { service } = bridge(() => ({
      ...snapshot([{ ...run, phase: null, tokens: 0, costUsd: null, costTurns: 0, private: true }]),
      private: true,
    }));
    expect(await service.performance(query)).toEqual(snapshot([{ ...run, phase: null, tokens: 0, costUsd: null, costTurns: 0 }]));
  });

  it('accepts the maximum heading, fixed staffing, zero dollars and missing tokens', async () => {
    const value = snapshot([{ ...run, phase: 'x'.repeat(2000), staffing: 'fixed', costUsd: 0, tokens: null, tokenTurns: 0 }]);
    expect(await bridge(() => value).service.performance(query)).toEqual(value);
  });

  it.each(Object.keys(run))('rejects a missing %s by name', async key => {
    const { service } = bridge(() => snapshot([{ ...run, [key]: undefined }]));
    await expect(service.performance(query)).rejects.toThrow(key);
  });

  it.each([
    ['id', 'x'], ['phase', ''], ['phase', 'a\nb'], ['phase', 'x'.repeat(2001)], ['createdAt', '2026-02-31T00:00:00.000Z'],
    ['staffing', 'other'], ['status', 'other'], ['rounds', 0], ['pieces', -1], ['repairs', 4], ['merged', 4],
    ['releases', 0.1], ['closed', Number.MAX_SAFE_INTEGER + 1], ['unresolved', null], ['timedOut', 3],
    ['errorMs', 151], ['activeMs', 151], ['parallelMs', 101], ['peak', 5], ['tokens', 0.5], ['tokens', null],
    ['tokenTurns', 0], ['tokenTurns', 5], ['costTurns', 5], ['costTurns', 0], ['costUsd', -1], ['costUsd', null],
  ])('rejects invalid %s', async (key, value) => {
    const { service } = bridge(() => snapshot([{ ...run, [key]: value }]));
    await expect(service.performance(query)).rejects.toThrow(/performance/);
  });

  it.each([null, {}, { ...snapshot(), asOf: null }, { ...snapshot(), data: null }, snapshot([null]),
    snapshot([], 0, 20, 3), snapshot([run, run]), { ...snapshot(), page: null },
    ...Object.keys(snapshot().page).map(field => ({ ...snapshot(), page: { ...snapshot().page, [field]: null } })),
    { ...snapshot(), page: { ...snapshot().page, totalPages: 4 } },
    { ...snapshot(), page: { ...snapshot().page, hasNextPage: true } },
  ])('refuses inconsistent page metadata or contents', async reply => {
    await expect(bridge(() => reply).service.performance(query)).rejects.toThrow(/performance/);
  });
});

const effortUrl = url + '/effort';
const crewRunId = run.id;
const workflowRunId = 'a43729bc-4220-4f30-8b7b-2002114f0360';
const agentId = '737fa89f-479e-4f8c-a836-392495423401';
const teamId = '91e89517-479e-4f8c-a836-392495423401';
const member = {
  crewRunId, workflowRunId, stepIndex: 0, attempt: 2, round: 1, memberId: 'm1',
  provider: 'codex', model: 'demo/model-v1', effort: 'high', closed: 2, unresolved: 1,
  failed: 0, timedOut: 1, stopped: 0, limited: 0, effortMs: 150, errorMs: 50,
  tokens: 100, tokenTurns: 1, costUsd: null, costTurns: 0,
};
const historical = {
  ...member, workflowRunId: null, stepIndex: null, attempt: null, provider: null, model: null, effort: null,
};
const origin = { originTeamId: teamId, originTeamRevision: 4, originTeamName: 'Review' };
const unassigned = { originTeamId: null, originTeamRevision: null, originTeamName: null, agentId: null, agentRevision: null, agentName: null, teamId: null, teamRevision: null, teamName: null };
const assigned = { ...origin, agentId, agentRevision: 2, agentName: 'Builder', teamId, teamRevision: 4, teamName: 'Review' };
const journal = { stepIndex: 0, attempt: 2, agentId, agentRevision: 2, teamId, teamRevision: 4 };
const effortQuery = { page: 0, size: 20, direction: 'desc', crewRunId, workflowRunId: null };
function store(attempts = [journal]) {
  return {
    participation: vi.fn(() => ({ teamId, teamRevision: 4, teamName: 'Review', attempts })),
    get: vi.fn(() => ({ id: workflowRunId, definition: { steps: [
      { agent: { id: agentId, name: 'Builder', assignment: { agentRevision: 2 }, launchCommand: 'private' } },
    ] } })),
  };
}

describe('GET /api/crew-performance/effort', () => {
  it('reads matching attempts once, keeps mid-round changes distinct and projects only public fields', async () => {
    const history = store([{ ...journal, attempt: 1, agentRevision: 1, teamRevision: 2 }, journal]);
    const other = { ...member, attempt: 1 };
    const changed = { ...member, model: 'new' };
    const { api, execFile } = bridge(() => snapshot([other, { ...member, private: true }, changed]), history);
    const result = await api.get(effortUrl).query({ crewRunId }).expect(200);
    expect(execFile.mock.calls[0][1].slice(1)).toEqual(['effort', JSON.stringify(effortQuery)]);
    expect(result.headers['cache-control']).toContain('no-store');
    expect(result.body).toEqual(snapshot([
      { ...other, ...assigned, agentRevision: 1, agentName: null, teamRevision: 2, teamName: null },
      { ...member, ...assigned }, { ...changed, ...assigned },
    ]));
    expect(history.participation).toHaveBeenCalledExactlyOnceWith(workflowRunId);
    expect(history.get).toHaveBeenCalledExactlyOnceWith(workflowRunId);
  });

  it('passes a workflow filter and error time sort, keeping tied pages separate', async () => {
    const other = { ...member, memberId: 'reporter', effort: null };
    const { api, execFile } = bridge(({ page }) => snapshot([[member, other][page]], page, 1, 2), store());
    const results = await Promise.all([0, 1, 0].map(page => api.get(effortUrl)
      .query({ workflowRunId, sort: 'errorMs,asc', page, size: 1 }).expect(200)));
    expect(results.map(r => r.body.data[0].memberId)).toEqual(['m1', 'reporter', 'm1']);
    for (const call of execFile.mock.calls) expect(JSON.parse(call[1][2])).toMatchObject({
      workflowRunId, direction: 'asc', crewRunId: null, size: 1,
    });
  });

  it('keeps legacy metadata unknown and never asks the journal for a standalone row', async () => {
    const history = store();
    const { api } = bridge(() => snapshot([{ ...historical, ...assigned }]), history);
    const result = await api.get(effortUrl).query({ crewRunId }).expect(200);
    expect(result.body).toEqual(snapshot([{ ...historical, ...unassigned }]));
    expect(history.participation).not.toHaveBeenCalled();
    expect(history.get).not.toHaveBeenCalled();
  });

  it('does not infer attribution for an unmatched step, attempt or missing run', async () => {
    const history = store([{ ...journal, stepIndex: 1 }, { ...journal, attempt: 3 }]);
    history.get.mockReturnValue(null);
    const { api } = bridge(() => snapshot([member]), history);
    const result = await api.get(effortUrl).query({ workflowRunId }).expect(200);
    expect(result.body.data).toEqual([{ ...member, ...unassigned, ...origin }]);
  });

  it('keeps an individual attempt separate from the origin team and current agent', async () => {
    const history = store([{ ...journal, agentId: teamId, teamId: null, teamRevision: null }]);
    const { api } = bridge(() => snapshot([member]), history);
    const result = await api.get(effortUrl).query({ workflowRunId }).expect(200);
    expect(result.body.data).toEqual([{ ...member, ...unassigned, ...origin, agentId: teamId, agentRevision: 2 }]);
  });

  it('returns a valid empty page at the maximum bounds', async () => {
    const { api } = bridge(() => snapshot([], 100000, 100), store());
    const result = await api.get(effortUrl).query({ workflowRunId, page: 100000, size: 100 }).expect(200);
    expect(result.body).toEqual(snapshot([], 100000, 100));
  });

  it.each([{}, { workflowRunId, crewRunId }, { workflowRunId: '' }, { crewRunId: 'x' },
    { crewRunId: [crewRunId, crewRunId] }, { workflowRunId: 'DROP TABLE' }, { crewRunId, status: 'working' },
    { crewRunId, sort: 'createdAt,asc' }, { crewRunId, page: 100001 }, { crewRunId, size: 0 },
  ])('rejects invalid effort filters before launch', async filters => {
    const { api, execFile } = bridge(() => snapshot([]), store());
    const result = await api.get(effortUrl).query(filters);
    problem(result, 400, effortUrl);
    expect(result.body.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.body)).not.toContain('DROP');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('traces invalid paths, writes and malformed bodies', async () => {
    const { api } = bridge(() => snapshot([]), store());
    problem(await api.get(effortUrl + '/unknown'), 404, effortUrl + '/unknown');
    problem(await api.post(effortUrl), 405, effortUrl);
    problem(await api.get(effortUrl).query({ crewRunId }).type('json').send('{'), 400, effortUrl);
  });

  it.each([snapshot([historical]), snapshot([member, member]), snapshot([], 0, 1), snapshot([], 1),
    snapshot([{ ...member, workflowRunId: teamId }])])('refuses invalid or unrelated program data', async reply => {
    const { api } = bridge(() => reply, store());
    problem(await api.get(effortUrl).query({ workflowRunId }), 500, effortUrl);
  });

  it.each([null, {}, { ...effortQuery, size: 0 }, { ...effortQuery, page: -1 }, { ...effortQuery, direction: null },
    { ...effortQuery, workflowRunId }, { ...effortQuery, crewRunId: null }, { ...effortQuery, crewRunId: 'bad' },
    { ...effortQuery, workflowRunId: 'bad', crewRunId: null }])('guards program input', async invalid => {
    const { service, execFile } = bridge(() => snapshot([]));
    await expect(service.effort(invalid)).rejects.toThrow(/performance/);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(Object.keys(member))('fails loudly on missing CLI %s', async key => {
    const { service } = bridge(() => snapshot([{ ...member, [key]: undefined }]));
    await expect(service.effort(effortQuery)).rejects.toThrow(key);
  });
});

describe('enriched effort page contract', () => {
  const check = async changes => {
    const { validateCrewEffortPage } = await import('../../shared/crew-performance.mjs');
    return validateCrewEffortPage(snapshot([{ ...member, ...assigned, ...changes }]));
  };
  it.each([['agy', 'none'], ['grok', 'high'], ['cursor', null]])('includes %s in per-member effort', async (provider, effort) => {
    const row = { ...member, ...assigned, provider, effort };
    expect(await check({ provider, effort })).toEqual(snapshot([row]));
    await expect(check({ provider, effort: 'bogus' })).rejects.toThrow('effort');
  });
  it.each(Object.keys(assigned))('requires nullable identity field %s', async key => {
    await expect(check({ [key]: undefined })).rejects.toThrow(key);
  });
  it.each([
    { crewRunId: 'bad' }, { workflowRunId: 'bad' }, { stepIndex: 33 }, { stepIndex: -1 }, { attempt: 0 },
    { round: 0 }, { memberId: 'm0' }, { memberId: 'bad' }, { provider: 'bad' }, { model: 'x'.repeat(129) },
    { model: '<script>' }, { effort: 'bad' }, { provider: null }, { model: null }, { provider: null, model: null },
    { workflowRunId: null }, { stepIndex: null }, { attempt: null }, { ...historical },
    { originTeamId: 'bad' }, { originTeamRevision: 0 }, { originTeamName: '' }, { originTeamId: null },
    { agentId: 'bad' }, { agentRevision: 0 }, { agentName: ' ' }, { agentName: 'x'.repeat(65) },
    { teamId: 'bad' }, { teamRevision: 0 }, { teamName: ' ' }, { teamName: 'x'.repeat(65) },
    { agentId: null, agentRevision: null, agentName: null }, { teamId: null }, { teamId: null, teamRevision: null },
    { errorMs: 151 }, { failed: 2 }, { tokens: null }, { costTurns: 1 },
  ])('refuses inconsistent metadata or counts', async changes => {
    await expect(check(changes)).rejects.toThrow(/performance/);
  });
  it('accepts boundary step indexes, labels and model lengths', async () => {
    const fields = { stepIndex: 32, agentName: 'x'.repeat(64), teamName: 'x'.repeat(64), model: 'x'.repeat(128) };
    expect(await check(fields)).toEqual(snapshot([{ ...member, ...assigned, ...fields }]));
  });
});

describe('member activity (adaptive-accounting)', () => {
  const workflowRunId = '771de605-479e-4f8c-a836-392495423401';
  const request = { workflowRunId, afterSeq: 4, size: 2 };
  const opened = {
    seq: 5, phase: 'opened', crewRunId: run.id, workflowRunId, stepIndex: 1, attempt: 1, round: 1, memberId: 'm1', turn: 1,
    provider: 'claude', model: 'opus', effort: null, work: 'piece', sessionKey: 'a'.repeat(64), startedAt: asOf,
    endedAt: null, outcome: null, inputTokens: null, outputTokens: null, costUsd: null, shared: 'none',
  };
  const closed = { ...opened, seq: 7, phase: 'closed', endedAt: asOf, outcome: 'ok', inputTokens: 10, outputTokens: 5, costUsd: 0.5 };
  const page = (data = [opened, closed], extra = {}) => ({ asOf, afterSeq: 4, throughSeq: 9, hasMore: false, data, ...extra });

  it.each([['agy', 'medium'], ['grok', 'max'], ['cursor', null]])('accepts %s workflow activity', (provider, effort) => {
    const row = { ...closed, provider, effort };
    expect(validateCrewActivityPage(page([row]), request).data[0]).toMatchObject({ provider, effort });
    expect(() => validateCrewActivityPage(page([{ ...row, effort: 'bogus' }]), request)).toThrow('effort');
  });

  it('asks the program for one page and returns only the public fields', async () => {
    const execFile = vi.fn((_file, _args, _options, callback) => {
      callback(null, JSON.stringify(page([{ ...opened, secret: 'x' }, closed], { extra: 1 })), '');
      return { stdin: { on() {}, end() {} } };
    });
    const read = await createCrewSettings({ execFile }).activity(request);
    const { crewRunId: firstId, ...first } = opened;
    const { crewRunId: secondId, ...second } = closed;
    expect(read).toEqual(page([{ ...first, boardId: firstId }, { ...second, boardId: secondId }]));
    expect(execFile.mock.calls[0][1].slice(1)).toEqual(['activity', JSON.stringify(request)]);
  });

  it.each([
    [{ ...request, workflowRunId: 'x' }], [{ ...request, afterSeq: -1 }], [{ ...request, afterSeq: 1.5 }],
    [{ ...request, size: 0 }], [{ ...request, size: 101 }], [null],
  ])('refuses the query %j before starting a program', async query => {
    const execFile = vi.fn();
    await expect(createCrewSettings({ execFile }).activity(query)).rejects.toThrow(/activity/);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([
    ['asOf', { asOf: 'now' }], ['afterSeq', { afterSeq: 3 }], ['throughSeq', { throughSeq: 3 }],
    ['hasMore', { hasMore: 'no' }], ['data', { data: null }], ['data', { data: [], hasMore: true }],
    ['data', { data: [opened, closed, closed] }],
  ])('rejects a page with a bad %s', (field, extra) => {
    expect(() => validateCrewActivityPage(page(undefined, extra), request)).toThrow(field);
  });

  it.each([
    ['seq', { seq: 4 }], ['seq', { seq: 10 }], ['phase', { phase: 'x' }], ['crewRunId', { crewRunId: 'x' }],
    ['workflowRunId', { workflowRunId: run.id.replace(/1$/, '9') }], ['stepIndex', { stepIndex: null }],
    ['attempt', { attempt: 0 }], ['round', { round: 0 }], ['memberId', { memberId: 'x' }], ['turn', { turn: 0 }],
    ['provider', { provider: 'other' }], ['model', { model: null }], ['effort', { effort: 'huge' }], ['work', { work: 'x' }],
    ['sessionKey', { sessionKey: 'abc' }], ['startedAt', { startedAt: null }], ['endedAt', { endedAt: null }],
    ['endedAt', { endedAt: '2020-01-01T00:00:00.000Z' }], ['outcome', { outcome: 'x' }], ['inputTokens', { inputTokens: -1 }],
    ['outputTokens', { outputTokens: 1.5 }], ['costUsd', { costUsd: -1 }], ['shared', { shared: null }],
  ])('rejects a closed row with a bad %s', (field, change) => {
    expect(() => validateCrewActivityPage(page([{ ...closed, ...change }]), request)).toThrow(field);
  });

  it.each(['endedAt', 'outcome', 'inputTokens', 'outputTokens', 'costUsd'])('rejects an opened row with %s', field => {
    const value = { endedAt: asOf, outcome: 'ok', inputTokens: 1, outputTokens: 1, costUsd: 1 }[field];
    expect(() => validateCrewActivityPage(page([{ ...opened, [field]: value }]), request)).toThrow(field);
  });

  it('requires ascending sequence numbers', () => {
    expect(() => validateCrewActivityPage(page([closed, opened]), request)).toThrow('seq');
  });
});
