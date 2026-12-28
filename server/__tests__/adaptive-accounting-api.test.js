import { beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunClock } from '../pipelines/run-clock.js';
import { createRequestStore, serializeStartParams } from '../pipelines/request-store.js';
import { randomUUID } from 'node:crypto';
import { createObjectiveProjection } from '../pipelines/objective-projection.js';
import { createObjectivesRouter } from '../routes/objectives.js';

const BASE = '/api/pipelines';
const at = minute => `2030-01-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const NOW = '2030-03-01T00:00:00.000Z';
const digest = 'c'.repeat(64);

/** In-memory stores with the shape of contract 2: run store, objective journal, reservations, links and clock. */
function world() {
  const runs = new Map();
  const events = new Map(); // runId -> [{id,seq,kind,actor,body,createdAt,snapshotId}]
  const snapshots = new Map();
  const failed = [];
  const links = [];
  const clock = new Map();
  const appended = [];
  let refusal = null;
  const push = (runId, kind, body, createdAt, extra = {}) => {
    const list = events.get(runId) ?? events.set(runId, []).get(runId);
    const event = { id: randomUUID(), seq: list.length + 1, kind, actor: 'server', body, createdAt, ...extra };
    list.push(event);
    return event;
  };
  const OWN = ['objective', 'measurement', 'acceptance'];
  const objectiveOf = runId => events.get(runId)?.find(event => event.kind === 'objective')?.body.objectiveId;
  const revisionOf = runId => 1 + (events.get(runId) ?? []).filter(e => ['objective', 'closure', 'acceptance'].includes(e.kind)).length;
  const objectives = {
    read: runId => (objectiveOf(runId) ? {
      objectiveId: objectiveOf(runId), records: events.get(runId).filter(e => OWN.includes(e.kind)), revision: revisionOf(runId),
    } : null),
    runsOf: objectiveId => [...events.keys()].filter(runId => objectiveOf(runId) === objectiveId),
    runIds: () => [...events.keys()].filter(objectiveOf),
    appendAcceptance(runId, body) {
      if (refusal) throw refusal;
      appended.push(body);
      const event = push(runId, 'acceptance', body, at(50), { actor: 'owner' });
      return { replayed: false, event, revision: revisionOf(runId) };
    },
  };
  const runStore = {
    get: id => runs.get(id) ?? null,
    list: () => [...runs.values()],
    quality: {
      objectives,
      listEvents: runId => (events.get(runId) ?? []).filter(e => !OWN.includes(e.kind)),
      listSnapshots: runId => snapshots.get(runId) ?? [],
    },
  };

  function run({ objectiveId, project = 'Demo', status = 'complete', criteria = ['R1', 'R2'], open = [], closure = 'verified',
    receipts = true, account = true, predecessor = null, registered = at(0), purpose = 'work', begin = 1, unlisted = false } = {}) {
    const id = randomUUID();
    const root = objectiveId ?? id;
    // A run finishes, and is verified, after its own intake.
    const late = registered > at(20);
    const finished = late ? at(46) : at(30);
    runs.set(id, { id, project, status, purpose, createdAt: registered, updatedAt: finished, finishedAt: status === 'complete' ? finished : null });
    events.set(id, []);
    if (!account) return id;
    push(id, 'objective', {
      version: 1, objectiveId: root, relation: predecessor ? 'continuation' : 'intake', predecessorRunId: predecessor, purpose,
      workflowId: 'a0000000-0000-4000-8000-000000000001', workflowRevision: 1, sourceDigest: digest, policyDigest: digest,
      scopeRevision: 1, intent: 'deliver', criteria: criteria.map(c => ({ id: c, risk: null })), registeredAt: registered,
    }, registered);
    if (receipts) {
      for (const phase of ['opened', 'closed']) {
        push(id, 'measurement', {
          version: 1, objectiveId: root, sourceId: `turn-${id}`, sourceSeq: 1, source: 'member', phase, container: false,
          role: 'implementation', stepIndex: 0, attempt: 1, boardId: null, round: 1, memberId: 'm1', turn: 1, sessionKey: null,
          startedAt: at(begin), endedAt: phase === 'closed' ? at(begin + 15) : null, outcome: phase === 'closed' ? 'completed' : null,
          usage: phase === 'closed' ? { basis: 'delta', shared: false, input: 100, output: 20, cacheRead: 10, reasoning: 5 } : null,
          cost: null,
          missing: [{ field: 'cost', reason: 'not_reported' }, ...(phase === 'opened'
            ? [{ field: 'endedAt', reason: 'running' }, { field: 'usage', reason: 'running' }] : [])],
          supersedes: null,
        }, at(phase === 'closed' ? begin + 15 : begin));
      }
    }
    if (closure) {
      const snapshotId = randomUUID();
      snapshots.set(id, [{ id: snapshotId, body: { requirements: unlisted ? [] : criteria.map(c => ({ id: c })) } }]);
      push(id, 'closure', {
        version: 1, stage: 'completion', status: closure, stepIndex: 0, attempt: 1, candidateDigest: digest, route: null,
        reasons: closure === 'blocked' ? ['A check failed'] : [], deferrals: open,
      }, late ? at(45) : at(20), { snapshotId });
    }
    return id;
  }

  const projection = createObjectiveProjection({
    runStore,
    requestStore: { listObjectiveIntake: () => failed },
    links: { active: originRun => links.filter(link => link.originRun === originRun) },
    readRunClock: runId => clock.get(runId) ?? [],
    now: () => NOW,
  });
  const app = express();
  // The application skips its global JSON parser for pipeline routes.
  app.use(createObjectivesRouter({ runStore, projection }));
  return { refuse: error => { refusal = error; }, app, run, runs, events, links, failed, clock, appended, push,
    link: (originRun, sourceRun) => links.push({ id: randomUUID(), originRun, sourceRun, severity: 'high', createdAt: at(40) }) };
}

const closureId = (w, runId) => w.events.get(runId).findLast(e => e.kind === 'closure').id;
const owner = test => test.set('Origin', 'http://127.0.0.1').set('Sec-Fetch-Site', 'same-origin');
const revision = async (w, runId) => (await request(w.app).get(`${BASE}/runs/${runId}/adaptive`)).body.revision;
const acceptance = async (w, runId, over = {}) => ({
  operationId: randomUUID(), verificationId: over.verificationId ?? closureId(w, runId), revision: await revision(w, runId), decision: 'accepted', ...over,
});
const post = (w, runId, body) => owner(request(w.app).post(`${BASE}/runs/${runId}/adaptive/acceptance`)).send(body);
const problem = (response, status) => {
  expect(response.status).toBe(status);
  expect(response.type).toBe('application/problem+json');
  expect(response.body.status).toBe(status);
  expect(response.body.traceId).toBe(response.headers['x-trace-id']);
};
const fields = response => response.body.errors.map(error => error.field).sort();

let w;
beforeEach(() => { w = world(); });

describe('adaptive-accounting objective view', () => {
  it('answers the contract fields of one verified run', async () => {
    const id = w.run();
    w.clock.set(id, [{ status: 'needs_input', at: at(2) }, { status: 'running', at: at(5) }]);
    const response = await request(w.app).get(`${BASE}/runs/${id}/adaptive`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      objectiveId: id, runId: id, runIds: [id], project: 'Demo', purpose: 'work', revision: 3, state: 'complete',
      registeredAt: at(0), asOf: NOW, scope: null, scopeRevision: 1, ready: null, held: null,
      required: 2, verified: 2, missed: 0, unverified: 0, agentMs: 15 * 60000, ownerWaitMs: 3 * 60000, totalTokens: 120,
      outcome: { verification: { id: closureId(w, id), status: 'verified', at: at(20), candidateDigest: digest },
        owner: { decision: 'unknown', at: null, reason: null }, reopenings: [] },
    });
    expect(Object.keys(response.body).sort()).toEqual(['activeMs', 'agentMs', 'asOf', 'complete', 'costCoverage', 'costs', 'gaps', 'held', 'missed',
      'objectiveId', 'outcome', 'ownerWaitMs', 'project', 'purpose', 'ready', 'registeredAt', 'required', 'revision', 'roles', 'runId', 'runIds',
      'scope', 'scopeRevision', 'state', 'timingCoverage', 'tokenCoverage', 'totalTokens', 'unverified', 'verified', 'wallMs'].sort());
  });

  it('takes the latest review scope and marks open and unlisted criteria unverified', async () => {
    const id = w.run({ criteria: ['R1', 'R2', 'R3'], closure: 'deferred', open: ['R2'] });
    w.push(id, 'scope', { scope: 'whole_change' }, at(10));
    const snapshot = await request(w.app).get(`${BASE}/runs/${id}/adaptive`);
    expect(snapshot.body).toMatchObject({ scope: 'whole_change', verified: 2, unverified: 1, outcome: { verification: { status: 'deferred' } } });
  });

  it('counts a continuation in the same objective', async () => {
    const first = w.run({ closure: null, status: 'error' });
    const second = w.run({ objectiveId: first, predecessor: first, registered: at(25), begin: 26 });
    const response = await request(w.app).get(`${BASE}/runs/${second}/adaptive`);
    expect(response.body).toMatchObject({ objectiveId: first, runId: second, runIds: [first, second], state: 'complete', agentMs: 30 * 60000 });
  });

  it('reopens at a confirmed link, counts the fix run there and undoes both on retraction', async () => {
    const origin = w.run();
    const fix = w.run({ registered: at(31) });
    w.link(origin, fix);
    let response = await request(w.app).get(`${BASE}/runs/${origin}/adaptive`);
    expect(response.body.runIds).toEqual([origin, fix]);
    expect(response.body.outcome.reopenings).toEqual([{ id: w.links[0].id, sourceRun: fix, at: at(40), severity: 'high' }]);
    expect(response.body.outcome.verification.id).toBe(closureId(w, origin));
    let cohort = (await request(w.app).get(`${BASE}/improvements/objectives`)).body;
    expect(cohort.summary).toMatchObject({ eligible: 1, reopened: 1 });
    w.links.length = 0;
    response = await request(w.app).get(`${BASE}/runs/${origin}/adaptive`);
    expect(response.body.runIds).toEqual([origin]);
    expect(response.body.outcome.reopenings).toEqual([]);
    cohort = (await request(w.app).get(`${BASE}/improvements/objectives`)).body;
    expect(cohort.summary).toMatchObject({ eligible: 2, reopened: 0 });
  });

  it('reports the effort of a linked run that was never measured as a gap', async () => {
    const origin = w.run();
    const fix = w.run({ account: false });
    w.link(origin, fix);
    const response = await request(w.app).get(`${BASE}/runs/${origin}/adaptive`);
    expect(response.body.complete).toBe(false);
    expect(response.body.gaps.length).toBeGreaterThan(0);
  });

  it.each([['unknown', randomUUID()], ['hostile', '..%2F..%2Fetc'], ['unaccounted', null]])('answers 404 for an %s run', async (_name, id) => {
    const target = id ?? w.run({ account: false });
    for (const path of [`${BASE}/runs/${target}/adaptive`, `${BASE}/runs/${target}/adaptive/records`]) problem(await request(w.app).get(path), 404);
    problem(await post(w, target, { operationId: randomUUID(), verificationId: randomUUID(), revision: 1, decision: 'accepted' }), 404);
  });

  it('refuses query fields and methods it does not have', async () => {
    const id = w.run();
    const response = await request(w.app).get(`${BASE}/runs/${id}/adaptive?size=1`);
    problem(response, 400);
    expect(fields(response)).toEqual(['size']);
    problem(await request(w.app).delete(`${BASE}/runs/${id}/adaptive`), 405);
  });
});

describe('adaptive-accounting records', () => {
  it('pages records by sequence inside one snapshot', async () => {
    const id = w.run();
    const first = (await request(w.app).get(`${BASE}/runs/${id}/adaptive/records?size=2`)).body;
    expect(first.page).toEqual({ currentPage: 0, size: 2, totalElements: 4, totalPages: 2, hasNextPage: true });
    expect(first.throughSeq).toBe(4);
    expect(first.data.map(r => [r.seq, r.kind])).toEqual([[1, 'progress'], [2, 'measurement']]);
    expect(first.data[0]).toMatchObject({ id: w.events.get(id)[0].id, createdAt: at(0) });
    w.push(id, 'acceptance', { decision: 'accepted' }, at(45));
    const next = (await request(w.app).get(`${BASE}/runs/${id}/adaptive/records?size=2&page=1&throughSeq=4`)).body;
    expect(next.data.map(r => r.kind)).toEqual(['measurement', 'proof']);
    expect(next.page.totalElements).toBe(4);
    const newest = (await request(w.app).get(`${BASE}/runs/${id}/adaptive/records?sort=seq,desc&size=1`)).body;
    expect(newest.data[0].kind).toBe('decision');
  });

  it('filters by kind, answering empty for kinds nothing records yet, and leaks no session key', async () => {
    const id = w.run();
    const measured = (await request(w.app).get(`${BASE}/runs/${id}/adaptive/records?kind=measurement`)).body;
    expect(measured.data).toHaveLength(2);
    expect(JSON.stringify(measured)).not.toContain('sessionKey');
    for (const kind of ['work', 'hold', 'hypothesis']) {
      const response = await request(w.app).get(`${BASE}/runs/${id}/adaptive/records?kind=${kind}`);
      expect(response.body.data).toEqual([]);
    }
  });

  it('reports every bad query field at once', async () => {
    const id = w.run();
    const response = await request(w.app).get(`${BASE}/runs/${id}/adaptive/records?kind=x&page=-1&size=101&sort=id,asc&throughSeq=a&extra=1`);
    problem(response, 400);
    expect(fields(response)).toEqual(['extra', 'kind', 'page', 'size', 'sort', 'throughSeq']);
  });

  it.each(['page=100001', 'page=1.5', 'size=0', 'sort=seq', 'sort=seq,asc,x', 'kind=a&kind=b', 'throughSeq=-1'])('refuses %s', async query => {
    const id = w.run();
    problem(await request(w.app).get(`${BASE}/runs/${id}/adaptive/records?${query}`), 400);
  });
});

describe('adaptive-accounting acceptance', () => {
  it('accepts, replays, withdraws and accepts again without touching the run or the verdict', async () => {
    const id = w.run();
    const before = structuredClone(w.runs.get(id));
    const body = await acceptance(w, id);
    const created = await post(w, id, body);
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ verificationId: body.verificationId, revision: body.revision + 1, decision: 'accepted' });
    expect(w.appended[0]).toEqual({ version: 1, objectiveId: id, operationId: body.operationId, verificationId: body.verificationId,
      candidateDigest: digest, revision: body.revision, decision: 'accepted', reason: null });
    const replay = await post(w, id, body);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(created.body);

    const withdrawn = await post(w, id, await acceptance(w, id, { decision: 'withdrawn', reason: 'Export is empty' }));
    expect(withdrawn.status).toBe(201);
    let view = (await request(w.app).get(`${BASE}/runs/${id}/adaptive`)).body;
    expect(view.outcome.owner).toEqual({ decision: 'withdrawn', at: at(50), reason: 'Export is empty' });
    expect((await post(w, id, await acceptance(w, id))).status).toBe(201);
    view = (await request(w.app).get(`${BASE}/runs/${id}/adaptive`)).body;
    expect(view.outcome.owner.decision).toBe('accepted');
    expect(view.outcome.verification.status).toBe('verified');
    expect(w.runs.get(id)).toEqual(before);
    expect(w.appended).toHaveLength(3);
  });

  it('forgets a decision about a candidate that was superseded', async () => {
    const id = w.run();
    await post(w, id, await acceptance(w, id));
    const stale = await acceptance(w, id);
    w.push(id, 'closure', { ...w.events.get(id).find(e => e.kind === 'closure').body, candidateDigest: 'd'.repeat(64) }, at(55), { snapshotId: 'x' });
    const view = (await request(w.app).get(`${BASE}/runs/${id}/adaptive`)).body;
    expect(view.outcome.owner.decision).toBe('unknown');
    problem(await post(w, id, { ...stale, revision: view.revision }), 409);
  });

  it('refuses a request that is not from the owner browser', async () => {
    const id = w.run();
    const body = await acceptance(w, id);
    for (const headers of [{}, { Origin: 'http://127.0.0.1' }, { 'Sec-Fetch-Site': 'same-origin' }, { Origin: 'http://x.invalid', 'Sec-Fetch-Site': 'cross-site' }]) {
      problem(await request(w.app).post(`${BASE}/runs/${id}/adaptive/acceptance`).set(headers).send(body), 403);
    }
    expect(w.appended).toEqual([]);
  });

  it('answers a replay before looking at current state, and refuses a changed one', async () => {
    const id = w.run();
    const body = await acceptance(w, id);
    await post(w, id, body);
    w.push(id, 'closure', { ...w.events.get(id).find(e => e.kind === 'closure').body, status: 'blocked' }, at(55));
    expect((await post(w, id, body)).status).toBe(200);
    problem(await post(w, id, { ...body, decision: 'withdrawn', reason: 'Other' }), 409);
    expect(w.appended).toHaveLength(1);
  });

  it('lets only one of two acceptances of the same revision through', async () => {
    const id = w.run();
    const one = await acceptance(w, id);
    const [a, b] = await Promise.all([post(w, id, one), post(w, id, { ...one, operationId: randomUUID() })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(w.appended).toHaveLength(1);
  });

  it.each([
    ['a stale revision', body => ({ ...body, revision: body.revision - 1 })],
    ['another verification', body => ({ ...body, verificationId: randomUUID() })],
    ['withdrawing what was never accepted', body => ({ ...body, decision: 'withdrawn', reason: 'No' })],
  ])('answers 409 for %s', async (_name, change) => {
    const id = w.run();
    problem(await post(w, id, change(await acceptance(w, id))), 409);
    expect(w.appended).toEqual([]);
  });

  it.each(['blocked', 'deferred'])('answers 409 while the verification is %s', async closure => {
    const id = w.run({ closure });
    problem(await post(w, id, await acceptance(w, id)), 409);
  });

  it.each([
    ['operationId', 'one'], ['operationId', undefined], ['verificationId', 'v4'], ['verificationId', null], ['revision', 0], ['revision', 1.5],
    ['revision', '3'], ['decision', 'ACCEPTED'], ['decision', undefined], ['reason', ''], ['reason', '   '], ['reason', 7], ['reason', 'x'.repeat(1001)],
    ['extra', true], ['__proto__x', 1],
  ])('answers 400 for %s = %j', async (field, value) => {
    const id = w.run();
    const response = await post(w, id, { ...(await acceptance(w, id)), [field]: value });
    problem(response, 400);
    expect(fields(response)).toEqual([field]);
    expect(w.appended).toEqual([]);
  });

  it('names every missing field, requires a reason to withdraw, and refuses bodies that are no object', async () => {
    const id = w.run();
    expect(fields(await post(w, id, {}))).toEqual(['decision', 'operationId', 'revision', 'verificationId']);
    expect(fields(await post(w, id, await acceptance(w, id, { decision: 'withdrawn' })))).toEqual(['reason']);
    expect(fields(await post(w, id, []))).toEqual(['body']);
  });

  it.each([
    ['malformed', '{', 400, 'Malformed JSON body'],
    ['oversized', JSON.stringify({ reason: 'x'.repeat(513 * 1024) }), 413, 'Request body too large'],
  ])('reports a %s acceptance body only after the owner check', async (_kind, body, status, detail) => {
    const id = w.run();
    const rawPost = () => request(w.app).post(`${BASE}/runs/${id}/adaptive/acceptance`).set('Content-Type', 'application/json');
    problem(await rawPost().send(body), 403);
    const response = await owner(rawPost()).send(body);
    problem(response, status);
    expect(response.body.detail).toBe(detail);
    if (status === 400) expect(fields(response)).toEqual(['body']);
    expect(w.appended).toEqual([]);
  });
});

describe('adaptive-accounting wiring with the journal', () => {
  it('records a decision on the run that holds the verification, whichever run is shown', async () => {
    const first = w.run({ closure: null, status: 'error' });
    const second = w.run({ objectiveId: first, predecessor: first, registered: at(25), begin: 26 });
    const body = await acceptance(w, first, { verificationId: closureId(w, second) });
    expect(body.revision).toBe(await revision(w, second));
    expect((await post(w, first, body)).status).toBe(201);
    expect(w.events.get(second).at(-1).kind).toBe('acceptance');
    expect((await post(w, first, body)).status).toBe(200);
  });

  it.each([[400, 'reason'], [404, 'runId'], [409, 'revision']])('passes on a journal refusal with status %i', async (status, field) => {
    const id = w.run();
    const body = await acceptance(w, id);
    w.refuse(Object.assign(new Error('Refused by the journal'), { status, field }));
    const response = await post(w, id, body);
    problem(response, status);
    expect(response.body.detail).toBe('Refused by the journal');
    expect(fields(response)).toEqual([field]);
  });

  it.each([['verified', 1, 0], ['deferred', 0, 1], ['blocked', 0, 1]])('judges a request without criteria by a %s closure', async (closure, verified, unverified) => {
    const id = w.run({ criteria: ['request'], closure, unlisted: true });
    const view = (await request(w.app).get(`${BASE}/runs/${id}/adaptive`)).body;
    expect(view).toMatchObject({ required: 1, verified, unverified });
  });

  it('lists refused intake with no run and revision 0 of its scope', async () => {
    const requestId = randomUUID();
    w.failed.push({ requestId, runId: null, project: 'Demo', workflowId: 'a0000000-0000-4000-8000-000000000001', state: 'closed', createdAt: at(8) });
    const [row] = (await request(w.app).get(`${BASE}/improvements/objectives`)).body.data;
    expect(row).toMatchObject({ objectiveId: requestId, runId: null, runIds: [], scope: null, scopeRevision: 0, state: 'refused' });
  });
});

describe('adaptive-accounting cohort', () => {
  it('counts a refused reservation that was assigned a run but never recorded one', async () => {
    const requestId = randomUUID();
    w.failed.push({ requestId, runId: randomUUID(), project: 'Demo', workflowId: 'a0000000-0000-4000-8000-000000000001', state: 'failed', createdAt: at(8) });
    const response = await request(w.app).get(`${BASE}/improvements/objectives`);
    expect(response.status).toBe(200);
    expect(response.body.data[0]).toMatchObject({ runId: null, runIds: [], state: 'failed' });
  });

  it('summarises the whole cohort and pages its objectives', async () => {
    const early = w.run({ registered: at(0) });
    const late = w.run({ registered: at(5), closure: null, status: 'error' });
    w.run({ purpose: 'eval' });
    w.failed.push({ requestId: randomUUID(), runId: null, project: 'Demo', workflowId: 'a0000000-0000-4000-8000-000000000001', state: 'failed', createdAt: at(8) });
    const response = await request(w.app).get(`${BASE}/improvements/objectives?size=1&project=Demo`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ asOf: NOW, windowDays: 30,
      page: { currentPage: 0, size: 1, totalElements: 3, totalPages: 3, hasNextPage: true } });
    expect(response.body.summary).toMatchObject({ eligible: 3, verified: 1, unsuccessful: 2 });
    expect(Object.keys(response.body.summary).sort()).toEqual(['activeMs', 'agentMs', 'eligible', 'items', 'ownerAccepted', 'ownerUnknown',
      'ownerWithdrawn', 'ratio', 'reopened', 'timingCoverage', 'tokenCoverage', 'totalTokens', 'unfinished', 'unsuccessful', 'verified']);
    expect(response.body.data[0]).not.toHaveProperty('gaps');
    expect(response.body.data[0]).not.toHaveProperty('revision');
    const ascending = (await request(w.app).get(`${BASE}/improvements/objectives?sort=registeredAt,asc&project=Demo`)).body;
    expect(ascending.data.map(o => o.objectiveId).slice(0, 2)).toEqual([early, late]);
  });

  it('filters by workflow and by the intake window', async () => {
    w.run({ registered: at(0) });
    const inside = w.run({ registered: at(5) });
    const window = (await request(w.app).get(`${BASE}/improvements/objectives?from=${at(5)}&to=${at(6)}`)).body;
    expect(window.data.map(o => o.objectiveId)).toEqual([inside]);
    const other = (await request(w.app).get(`${BASE}/improvements/objectives?workflowId=b0000000-0000-4000-8000-000000000002`)).body;
    expect(other.summary.eligible).toBe(0);
  });

  it('reports every bad query field at once', async () => {
    const response = await request(w.app).get(`${BASE}/improvements/objectives?project=&workflowId=x&purpose=all&from=soon&to=2030&windowDays=366&page=x&size=0&sort=agentMs,asc&extra=1`);
    problem(response, 400);
    expect(fields(response)).toEqual(['extra', 'from', 'page', 'project', 'purpose', 'size', 'sort', 'to', 'windowDays', 'workflowId']);
  });

  it('refuses a period that ends before it starts', async () => {
    const response = await request(w.app).get(`${BASE}/improvements/objectives?from=${at(6)}&to=${at(5)}`);
    problem(response, 400);
    expect(fields(response)).toEqual(['to']);
  });
});

describe('adaptive-accounting routes over the real stores', () => {
  const START = '2026-03-01T10:00:00.000Z';
  const END = '2026-03-01T10:15:00.000Z';

  function real() {
    const db = new Database(':memory:');
    const now = () => START;
    const runStore = createRunStore(db, { now, interruptOnStart: false });
    const requestStore = createRequestStore(db, { now });
    const projection = createObjectiveProjection({
      runStore, requestStore, links: { active: () => [] }, readRunClock: createRunClock(db), now: () => NOW,
    });
    const app = express();
    app.use(express.json());
    app.use(createObjectivesRouter({ runStore, projection }));
    const workflowId = randomUUID();
    const run = runStore.create({
      requestId: 'req-ops', workflowId, project: 'Demo', host: 'local', input: 'Show the total', status: 'pending', stopReason: null,
      currentStepIndex: 0, error: null,
      definition: {
        workflowId, workflowName: 'Build', workflowRevision: 1, agentsDecide: false, progressFile: null, notesDir: null, inputMode: 'descriptive', team: null,
        steps: [{ kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build', repeat: { mode: 'once' }, readOnly: false, approval: false,
          askOwner: false, agent: { id: randomUUID(), name: 'Agent', launchCommand: 'cmd', resetCommand: 'reset' } }],
      },
      steps: [{ status: 'pending', attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, sessionId: null, priorSessionIds: [], startedAt: null,
        finishedAt: null, elapsedMs: 0 }],
      homePath: '/srv/app', worktreePath: '/srv/worktrees/app', worktreeBranch: 'feature/x', baseCommit: '1'.repeat(40), worktreeState: 'present',
      worktreeDetail: null, inputRequest: null, taskId: null, attachments: [], finishedAt: null,
      qualitySnapshot: { digest, body: { version: 1, requirements: [{ id: 'R1', excerpt: 'Shows the total', applicability: 'required', critical: false }],
        dependencies: [], decisions: [] } },
      objective: { version: 'objective-v1', continuesRunId: null },
    });
    for (const phase of ['opened', 'closed']) {
      runStore.quality.objectives.appendReceipt(run.id, {
        version: 1, objectiveId: run.id, sourceId: 'turn-1', sourceSeq: 1, source: 'member', phase, container: false, role: 'implementation',
        stepIndex: 0, attempt: 1, boardId: 'board-1', round: 1, memberId: 'm1', turn: 1, sessionKey: null, startedAt: START,
        endedAt: phase === 'closed' ? END : null, outcome: phase === 'closed' ? 'completed' : null,
        usage: phase === 'closed' ? { basis: 'delta', shared: false, input: 100, output: 20, cacheRead: 60, reasoning: 5 } : null,
        cost: phase === 'closed' ? { amount: 0.5, currency: 'USD' } : null,
        missing: phase === 'closed' ? [] : ['endedAt', 'usage', 'cost'].map(field => ({ field, reason: 'turn_open' })), supersedes: null,
      });
    }
    const { event } = runStore.quality.appendEvent({
      runId: run.id, snapshotId: runStore.quality.latestSnapshot(run.id).id, kind: 'closure', actor: 'server', dedupeKey: 'closure:ops',
      body: { version: 1, stepIndex: 0, attempt: 1, stage: 'completion', status: 'verified', candidateDigest: digest, route: null, reasons: [], deferrals: [] },
    });
    return { db, app, run, requestStore, closure: event };
  }

  it('views, pages, accepts, replays and withdraws one stored objective', async () => {
    const { db, app, run, closure } = real();
    const view = await request(app).get(`${BASE}/runs/${run.id}/adaptive`);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ objectiveId: run.id, revision: 3, required: 1, verified: 1, agentMs: 15 * 60000, totalTokens: 120,
      complete: true, outcome: { verification: { id: closure.id, status: 'verified' }, owner: { decision: 'unknown' } } });
    const records = await request(app).get(`${BASE}/runs/${run.id}/adaptive/records`);
    expect(records.body.data.map(record => record.kind)).toEqual(['progress', 'measurement', 'measurement', 'proof']);

    const body = { operationId: randomUUID(), verificationId: closure.id, revision: 3, decision: 'accepted' };
    const send = payload => owner(request(app).post(`${BASE}/runs/${run.id}/adaptive/acceptance`)).send(payload);
    expect((await send(body)).body).toEqual({ verificationId: closure.id, revision: 4, decision: 'accepted' });
    expect((await send(body)).status).toBe(200);
    expect((await send({ ...body, operationId: randomUUID() })).status).toBe(409);
    expect((await send({ ...body, operationId: randomUUID(), revision: 4, decision: 'withdrawn', reason: 'Export is empty' })).status).toBe(201);
    expect((await request(app).get(`${BASE}/runs/${run.id}/adaptive`)).body.outcome.owner).toMatchObject({ decision: 'withdrawn', reason: 'Export is empty' });
    db.close();
  });

  it('keeps a failed reservation in the cohort and answers 404 for an id that is no run', async () => {
    const { db, app, requestStore } = real();
    requestStore.reserve('req-refused', serializeStartParams({ requestId: 'req-refused', workflowId: randomUUID(), project: 'Demo',
      input: 'Show the total', newTask: {}, objective: { version: 'objective-v1', continuesRunId: null } }));
    requestStore.transition('req-refused', { from: 'reserved', to: 'failed' });
    const cohort = await request(app).get(`${BASE}/improvements/objectives?project=Demo`);
    expect(cohort.status).toBe(200);
    expect(cohort.body.summary.eligible).toBe(2);
    problem(await request(app).get(`${BASE}/runs/not-a-run/adaptive`), 404);
    db.close();
  });
});
