import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRunObjective, listObjectiveRecords, recordAcceptance } from '../objectiveApi';
import { objectiveFixture } from './objectiveFixture.js';

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const OP = 'b2b2b2b2-2222-4222-8222-222222222222';
const reply = (body, status = 200) => vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: status < 400, status, json: async () => body });
const records = () => ({
  data: [{ id: 'e1', seq: 1, kind: 'measurement', createdAt: '2030-01-01T10:00:00.000Z' }],
  page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false }, throughSeq: 1,
});
const request = (over = {}) => ({ operationId: OP, verificationId: 'v4', revision: 3, decision: 'accepted', ...over });

afterEach(() => vi.restoreAllMocks());

describe('adaptive-accounting objective API', () => {
  it('reads one run objective', async () => {
    const fetch = reply(objectiveFixture());
    await expect(getRunObjective(RUN)).resolves.toEqual(objectiveFixture());
    expect(fetch.mock.calls[0][0]).toBe(`/api/pipelines/runs/${RUN}/adaptive`);
  });

  it('accepts unknown totals as null', async () => {
    const body = objectiveFixture({ totalTokens: null, wallMs: null, scope: null, scopeRevision: null, costs: [{ currency: 'USD', amount: 0.5 }],
      gaps: [{ sourceId: 's1', field: 'usage', reason: 'not_reported' }] });
    reply(body);
    await expect(getRunObjective(RUN)).resolves.toEqual(body);
  });

  const broken = [
    ['objectiveId', b => { b.objectiveId = ''; }],
    ['runId', b => { delete b.runId; }],
    ['runIds', b => { b.runIds = []; }],
    ['project', b => { b.project = ' '; }],
    ['purpose', b => { b.purpose = 'other'; }],
    ['revision', b => { b.revision = 0; }],
    ['registeredAt', b => { b.registeredAt = 'yesterday'; }],
    ['asOf', b => { b.asOf = null; }],
    ['scope', b => { b.scope = 'all'; }],
    ['scopeRevision', b => { b.scopeRevision = -1; }],
    ['state', b => { b.state = 'done'; }],
    ['required', b => { b.required = null; }],
    ['verified', b => { b.verified = -1; }],
    ['missed', b => { delete b.missed; }],
    ['unverified', b => { b.unverified = 1.5; }],
    ['ready', b => { delete b.ready; }],
    ['held', b => { b.held = 'no'; }],
    ['activeMs', b => { b.activeMs = null; }],
    ['agentMs', b => { b.agentMs = -1; }],
    ['wallMs', b => { delete b.wallMs; }],
    ['ownerWaitMs', b => { b.ownerWaitMs = null; }],
    ['roles.setup', b => { delete b.roles.setup; }],
    ['timingCoverage.observed', b => { b.timingCoverage.observed = 9; }],
    ['tokenCoverage.eligible', b => { delete b.tokenCoverage.eligible; }],
    ['totalTokens', b => { b.totalTokens = '10'; }],
    ['costs[0].amount', b => { b.costs = [{ currency: 'USD', amount: null }]; }],
    ['costs[0].currency', b => { b.costs = [{ currency: '', amount: 1 }]; }],
    ['costCoverage', b => { delete b.costCoverage; }],
    ['complete', b => { b.complete = 'yes'; }],
    ['gaps[0].reason', b => { b.gaps = [{ sourceId: 's1', field: 'usage' }]; }],
    ['outcome.verification.id', b => { delete b.outcome.verification.id; }],
    ['outcome.verification.status', b => { b.outcome.verification.status = 'passed'; }],
    ['outcome.verification.at', b => { b.outcome.verification.at = 1; }],
    ['outcome.verification.candidateDigest', b => { b.outcome.verification.candidateDigest = 1; }],
    ['outcome.owner.decision', b => { b.outcome.owner.decision = null; }],
    ['outcome.owner.at', b => { delete b.outcome.owner.at; }],
    ['outcome.owner.reason', b => { delete b.outcome.owner.reason; }],
    ['outcome.reopenings[0].severity', b => { b.outcome.reopenings = [{ id: 'x', sourceRun: RUN, at: '2030-01-02T00:00:00.000Z' }]; }],
  ];
  it.each(broken)('refuses a response with a broken %s', async (field, damage) => {
    const body = objectiveFixture();
    damage(body);
    reply(body);
    await expect(getRunObjective(RUN)).rejects.toThrow(`Invalid objective response: ${field}`);
  });

  it('refuses a blank run id without a request', async () => {
    const fetch = reply(objectiveFixture());
    await expect(getRunObjective('')).rejects.toThrow('runId');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('lists records with their filter and snapshot', async () => {
    const fetch = reply(records());
    await expect(listObjectiveRecords(RUN, { kind: 'measurement', throughSeq: 1 })).resolves.toEqual(records());
    expect(fetch.mock.calls[0][0]).toBe(`/api/pipelines/runs/${RUN}/adaptive/records?page=0&size=20&sort=seq%2Casc&kind=measurement&throughSeq=1`);
  });

  it.each([
    ['data', b => { b.data = null; }],
    ['data[0].id', b => { b.data[0].id = ''; }],
    ['data[0].seq', b => { b.data[0].seq = 0; }],
    ['data[0].kind', b => { delete b.data[0].kind; }],
    ['data[0].createdAt', b => { b.data[0].createdAt = 'x'; }],
    ['page.currentPage', b => { delete b.page.currentPage; }],
    ['page.size', b => { b.page.size = 0; }],
    ['page.totalElements', b => { b.page.totalElements = -1; }],
    ['page.totalPages', b => { b.page.totalPages = null; }],
    ['page.hasNextPage', b => { b.page.hasNextPage = 'no'; }],
    ['throughSeq', b => { delete b.throughSeq; }],
  ])('refuses records with a broken %s', async (field, damage) => {
    const body = records();
    damage(body);
    reply(body);
    await expect(listObjectiveRecords(RUN)).rejects.toThrow(`Invalid objective response: ${field}`);
  });

  it('posts an acceptance and reads a replay the same way', async () => {
    const fetch = reply({ verificationId: 'v4', revision: 4, decision: 'accepted' }, 201);
    await expect(recordAcceptance(RUN, request())).resolves.toEqual({ verificationId: 'v4', revision: 4, decision: 'accepted' });
    expect(fetch.mock.calls[0][0]).toBe(`/api/pipelines/runs/${RUN}/adaptive/acceptance`);
    expect(fetch.mock.calls[0][1].method).toBe('POST');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(request());
    fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ verificationId: 'v4', revision: 4, decision: 'accepted' }) });
    await expect(recordAcceptance(RUN, request())).resolves.toMatchObject({ revision: 4 });
  });

  it.each([
    ['operationId', { operationId: 'one' }],
    ['verificationId', { verificationId: '' }],
    ['revision', { revision: 0 }],
    ['decision', { decision: 'maybe' }],
    ['reason', { decision: 'withdrawn' }],
    ['reason', { decision: 'withdrawn', reason: '   ' }],
    ['reason', { decision: 'withdrawn', reason: 'x'.repeat(1001) }],
  ])('refuses to send a bad %s', async (field, over) => {
    const fetch = reply({});
    await expect(recordAcceptance(RUN, request(over))).rejects.toThrow(field);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['verificationId', { verificationId: 'v5' }],
    ['revision', { revision: null }],
    ['decision', { decision: 'withdrawn' }],
  ])('refuses an acceptance response with a wrong %s', async (field, over) => {
    reply({ verificationId: 'v4', revision: 4, decision: 'accepted', ...over });
    await expect(recordAcceptance(RUN, request())).rejects.toThrow(`Invalid objective response: ${field}`);
  });

  it('keeps the status of a refusal', async () => {
    reply({ detail: 'Stale revision', message: 'Stale revision' }, 409);
    await expect(recordAcceptance(RUN, request())).rejects.toMatchObject({ status: 409, message: 'Stale revision' });
  });
});
