import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { createWorkflowExperiments } from '../pipelines/workflow-experiments.js';
import { createPipelinesRouter } from '../routes/pipelines.js';
import { loopbackTestServer } from './helpers/loopback-test-server.js';

function setup() {
  const db = new Database(':memory:');
  const workflow = {
    id: randomUUID(),
    revision: 2,
    nodes: [{ name: 'Verify', role: 'Tester', approval: false, prompt: 'original' }],
  };
  const agent = { id: randomUUID(), name: 'Test', launchCommand: 'PRIVATE', revision: 3 };
  const cases = ['regression', 'control', 'holdout', 'adversarial', 'regression'].map((category, i) => ({
    id: randomUUID(),
    category,
    state: 'ready',
    name: 'Case ' + i,
    revision: 1,
    manifest: { sourceCommit: String(i).repeat(40), checks: [{ id: 'proof', command: 'PRIVATE' }] },
  }));
  const config = {
    workflowId: workflow.id,
    revision: 2,
    version: 0,
    agentId: agent.id,
    dailyLimit: 20,
    cases: cases.map(({ id, category }) => ({ caseId: id, category })),
  };
  const source = randomUUID();
  const p = {
    id: randomUUID(),
    workflowId: workflow.id,
    revision: 2,
    status: 'pending',
    reviewerRevision: 1,
    sourceRevisions: { [source]: 1 },
    at: '2026-12-19T00:00:00.000Z',
    draft: {
      kind: 'workflow',
      step: 'Verify',
      change: 'candidate',
      title: 'More efficient',
      reason: 'Slow',
      citations: [source],
      counterevidence: 'No',
      test: 'Pair',
      metric: 'activeMs',
      safeguard: 'proofGaps',
    },
    evaluation: null,
    reason: null,
    effectiveAt: null,
    effectiveRevision: null,
    result: null,
  };
  const proposals = [p];
  const result = ({ workflow }) => ({
    status: 'passed',
    reason: 'Checks passed',
    activeMs: workflow.nodes[0].prompt === 'original' ? 10000 : 7000,
    loops: 0,
    proofGaps: 0,
    missingFinalNotes: 0,
    launches: 1,
    checks: [{ id: 'proof', passed: true }],
  });
  const deps = {
    db,
    workflows: { get: (id) => (workflow.id === id ? workflow : null) },
    agents: { get: (id) => (agent.id === id ? agent : null) },
    cases: { get: (id) => cases.find((c) => c.id === id) ?? null },
    proposals: () => proposals,
    now: vi.fn(() => p.at),
    busy: vi.fn(() => false),
    interrupt: vi.fn(),
    execute: vi.fn(result),
    incompatibility: vi.fn(() => null),
  };
  const service = createWorkflowExperiments(deps);
  const run = async (n = 10) => {
    for (let i = 0; i < n; i++) await service.tick();
    return service.list()[0];
  };
  return { service, deps, run, p, config, workflow, agent, cases, proposals, result };
}
describe('workflow experiments', () => {
  it('requires compatible pinned inputs and owner configuration with version checks', async () => {
    const { service, deps, run, config, cases } = setup();
    expect(service.plan(config.workflowId)).toBeNull();
    expect(await run(1)).toBeUndefined();
    expect(() => service.configure({ ...config, revision: 1 })).toThrow(/revision/i);
    expect(() => service.configure({ ...config, dailyLimit: -1 })).toThrow();
    deps.incompatibility.mockReturnValueOnce('Unsupported role');
    expect(() => service.configure(config)).toThrow(/Unsupported role/);
    expect(service.configure(config)).toEqual({ ...config, version: 1 });
    expect(() => service.configure(config)).toThrow(/version/i);
    deps.busy.mockReturnValueOnce(true);
    await run(1);
    cases[0].revision++;
    expect(service.planIssue(config.workflowId)).toMatch(/changed/i);
    await run(1);
    expect(deps.execute).not.toHaveBeenCalled();
    expect(service.configure({ ...config, version: 1, dailyLimit: 0 }).dailyLimit).toBe(0);
  });
  it('alternates paired arms, keeps commands private, fences approval and replay', async () => {
    const { service, deps, run, config, workflow, p } = setup();
    service.configure(config);
    const e = await run(12);
    expect(deps.execute).toHaveBeenCalledTimes(10);
    expect(deps.execute.mock.calls.slice(0, 4).map(([a]) => a.workflow.nodes[0].prompt)).toEqual([
      'original',
      'candidate',
      'candidate',
      'original',
    ]);
    expect(workflow.nodes[0].prompt).toBe('original');
    expect(e).toMatchObject({
      status: 'complete',
      verdict: 'recommend',
      before: 'original',
      after: 'candidate',
    });
    expect(JSON.stringify(service.list())).not.toContain('PRIVATE');
    expect(() => service.requirePassed(p.id, e.id)).not.toThrow();
    expect(() => service.requirePassed(p.id, randomUUID())).toThrow();
    expect(() => service.retry(p.id, e.id)).toThrow();
    p.status = 'applied';
    expect(() => service.requirePassed(p.id, e.id)).toThrow();
  });
  it.each(['agent', 'workflow', 'case', 'proposal', 'source', 'plan', 'dismissed'])(
    'invalidates evidence after %s changes',
    async (key) => {
      const { service, run, config, p, workflow, cases, agent } = setup();
      const saved = service.configure(config);
      const e = await run();
      if (key === 'agent') agent.launchCommand = 'changed';
      if (key === 'workflow') workflow.nodes[0].prompt = 'changed';
      if (key === 'case') cases[2].manifest.checks[0].command = 'changed';
      if (key === 'proposal') p.draft.change = 'changed';
      if (key === 'source') p.sourceRevisions[p.draft.citations[0]]++;
      if (key === 'plan') service.configure(saved);
      if (key === 'dismissed') p.status = 'dismissed';
      expect(() => service.requirePassed(p.id, e.id)).toThrow();
      expect(service.list()[0].status).toBe('stale');
    },
  );
  it('retains UTC debits across errors, retries, config saves and restarts', async () => {
    const { service, deps, run, config, p } = setup();
    const saved = service.configure({ ...config, dailyLimit: 1 });
    deps.execute.mockRejectedValueOnce(new Error('PRIVATE'));
    const e = await run(1);
    expect(e).toMatchObject({ status: 'error', verdict: 'inconclusive' });
    expect(JSON.stringify(e)).not.toContain('PRIVATE');
    const next = service.retry(p.id, e.id);
    expect(next.status).toBe('queued');
    expect(() => service.retry(p.id, e.id)).toThrow();
    expect(service.list()).toHaveLength(2);
    const restart = createWorkflowExperiments(deps);
    await restart.tick();
    expect(deps.execute).toHaveBeenCalledTimes(1);
    deps.now.mockReturnValue('2026-12-20T00:00:00.000Z');
    await restart.tick();
    restart.configure(saved);
    await restart.tick();
    expect(deps.execute).toHaveBeenCalledTimes(2);
  });
  it('serializes claims and interrupts orphan runs on startup', async () => {
    const { service, deps, config } = setup();
    service.configure(config);
    let resolve;
    deps.execute.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const first = service.tick();
    expect(service.isWorking()).toBe(true);
    await service.tick();
    const restart = createWorkflowExperiments(deps);
    await restart.tick();
    expect(deps.execute).toHaveBeenCalledTimes(1);
    await restart.recover();
    expect(deps.interrupt).toHaveBeenCalledWith(deps.execute.mock.calls[0][0].runId);
    resolve({});
    await first;
    expect(service.list()[0].status).toBe('error');
  });
  it('aborts work on disable', async () => {
    const { service, deps, config } = setup();
    const saved = service.configure(config);
    deps.execute.mockImplementationOnce(
      ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error()))),
    );
    const first = service.tick();
    expect(service.isWorking()).toBe(true);
    service.configure({ ...saved, dailyLimit: 0 });
    await first;
    expect(service.list()[0].status).toBe('stale');
  });
  it.each([
    ['lost pass', { status: 'failed' }, 'reject'],
    ['lost proof', { checks: [{ id: 'proof', passed: false }] }, 'reject'],
    ['overhead', { launches: 2 }, 'reject'],
    ['loops', { loops: 1 }, 'reject'],
    ['proof gaps', { proofGaps: 1 }, 'reject'],
    ['missing notes', { missingFinalNotes: 1 }, 'reject'],
    ['noise', { activeMs: 9900 }, 'inconclusive'],
    ['execution error', { status: 'error' }, 'inconclusive'],
  ])('withholds %s and suppresses duplicate hypotheses', async (_, overrides, verdict) => {
    const { service, deps, run, config, p, result, proposals } = setup();
    service.configure(config);
    deps.execute.mockImplementation((a) => ({
      ...result(a),
      ...(a.workflow.nodes[0].prompt === 'candidate' ? overrides : {}),
    }));
    const e = await run();
    expect(e.verdict).toBe(verdict);
    expect(() => service.requirePassed(p.id, e.id)).toThrow();
    proposals.push({ ...p, id: randomUUID() });
    await run(3);
    expect(service.list()).toHaveLength(1);
  });
  it('rejects tampered persisted evidence even when it still looks like an improvement', async () => {
    const { service, deps, run, config, p } = setup();
    service.configure(config);
    const e = await run();
    e.pairs.pop();
    deps.db.prepare('UPDATE workflow_experiments SET body=?').run(JSON.stringify(e));
    expect(() => service.requirePassed(p.id, e.id)).toThrow();
  });
  it('fails closed on malformed inputs, clock, result and storage', async () => {
    const { service, deps, run, config } = setup();
    expect(() => createWorkflowExperiments({ ...deps, execute: null })).toThrow();
    expect(() => service.plan('bad')).toThrow();
    service.configure(config);
    deps.now.mockReturnValueOnce('not a date');
    await expect(service.tick()).rejects.toThrow();
    deps.execute.mockResolvedValueOnce({ status: 'passed' });
    await expect(run(1)).rejects.toThrow();
    expect(service.list()[0].status).toBe('error');
    deps.db.exec("UPDATE workflow_experiments SET body='{}'");
    expect(() => service.list()).toThrow();
  });
});

it('never spends on a disabled target step or reads the review queue without an enabled plan', async () => {
  const { service, deps, workflow, config } = setup();
  const busy = deps.busy;
  await service.tick();
  expect(busy).not.toHaveBeenCalled();
  workflow.nodes[0].enabled = false;
  service.configure(config);
  await service.tick();
  expect(deps.execute).not.toHaveBeenCalled();
});

it('records the exact tested prefix and refuses proposals after a delivery boundary', async () => {
  const { service, deps, workflow, config, p, run } = setup();
  workflow.nodes.push(
    { name: 'Deploy', role: 'Developer', approval: false, prompt: 'Release' },
    { name: 'Notify', role: 'Developer', approval: false, prompt: 'Notify' },
  );
  service.configure(config);
  const result = await run();
  expect(result.scope).toEqual({ tested: ['Verify'], excluded: ['Deploy', 'Notify'] });
  p.draft.step = 'Notify';
  expect(() => service.requirePassed(p.id, result.id)).toThrow();
  deps.proposals().push({ ...p, id: randomUUID() });
  await service.tick();
  expect(deps.execute).toHaveBeenCalledTimes(10);
});

it('finishes experiment recovery before scheduling autonomous reviews or testing', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const recovered = source.indexOf('await workflowExperiments.recover()');
  expect(recovered).toBeGreaterThan(source.indexOf('workflowExperiments = createWorkflowExperiments('));
  for (const start of ['setImmediate(improvementTick)', 'setInterval(improvementTick', 'const experimentInterval =']) {
    expect(source.indexOf(start)).toBeGreaterThan(recovered);
  }
});

function benchmark() {
  const t = setup();
  const other = { ...t.agent, id: randomUUID(), name: 'Alternative', launchCommand: 'OTHER' };
  const baseline = t.deps.agents.get;
  t.deps.agents.get = (id) => (id === other.id ? other : baseline(id));
  t.config.challengerId = other.id;
  t.workflow.nodes[0].role = 'Developer';
  t.deps.execute.mockImplementation((args) => ({
    ...t.result(args),
    activeMs: args.developer ? 1000 : 2000,
  }));
  return { ...t, other };
}

it('persists an authorized agent comparison independently of prompt proposals, with no approval path', async () => {
  const { service, config, run, other, agent, deps, proposals, p } = benchmark();
  proposals.length = 0;
  service.configure(config);
  const e = await run(12);
  expect(e).toMatchObject({
    status: 'complete',
    verdict: 'recommend',
    proposalId: null,
    step: 'Developer',
    before: agent.name,
    after: other.name,
    challengerId: other.id,
  });
  expect(deps.execute).toHaveBeenCalledTimes(10);
  expect(deps.execute.mock.calls.slice(0, 4).map(([a]) => a.developer?.id)).toEqual([
    undefined,
    other.id,
    other.id,
    undefined,
  ]);
  for (const [args] of deps.execute.mock.calls) {
    expect(args.agent.id).toBe(agent.id);
    expect(args.workflow.nodes[0].prompt).toBe('original');
  }
  expect(() => service.requirePassed(p.id, e.id)).toThrow();
  expect(() => service.retry(null, e.id)).toThrow();
  const restarted = createWorkflowExperiments(deps);
  expect(restarted.list()).toEqual([e]);
  other.revision++;
  expect(restarted.list()[0].status).toBe('stale');
});

it('shares debits with prompt trials and leaves prompt comparisons on the baseline', async () => {
  const { service, run, config, deps } = benchmark();
  service.configure({ ...config, dailyLimit: 11 });
  await run(14);
  expect(deps.execute).toHaveBeenCalledTimes(11);
  expect(service.list()).toHaveLength(2);
  deps.now.mockReturnValue('2026-12-20T01:00:00.000Z');
  await run(1);
  const next = deps.execute.mock.calls[11][0];
  expect(next.developer).toBeUndefined();
  expect(next.workflow.nodes[0].prompt).toBe('candidate');
});

it('rejects unavailable, equivalent or out-of-scope challengers, with no spend on paused plans', async () => {
  const { service, config, workflow, other, agent, deps } = benchmark();
  expect(() => service.configure({ ...config, challengerId: randomUUID() })).toThrow(/missing/i);
  const command = other.launchCommand;
  other.launchCommand = agent.launchCommand;
  expect(() => service.configure(config)).toThrow(/different/i);
  other.launchCommand = command;
  workflow.nodes[0].approval = true;
  expect(() => service.configure(config)).toThrow(/Developer/);
  service.configure({ ...config, dailyLimit: 0 });
  await service.tick();
  expect(deps.execute).not.toHaveBeenCalled();
  expect(service.list()).toEqual([]);
});

function adaptiveTrial() {
  const t = setup();
  const corroboration = vi.fn(() => 'a'.repeat(64));
  t.workflow.source = { kind: 'builtin', id: 'adaptive-workflow' };
  const developer = { id: randomUUID(), name: 'Builder', launchCommand: 'PRIVATE BUILDER', revision: 1 };
  const verifierOf = t.deps.agents.get;
  t.deps.agents = { get: (id) => (id === developer.id ? developer : verifierOf(id)) };
  t.config.developerId = developer.id;
  const service = createWorkflowExperiments({
    ...t.deps,
    requiresCorroboration: () => true,
    requireCorroboration: corroboration,
  });
  service.configure(t.config);
  const run = async (n) => {
    for (let i = 0; i < n; i++) await service.tick();
    return service.list()[0];
  };
  return { ...t, service, run, corroboration };
}

describe('adaptive learning trial', () => {
  it('spends no evaluation until an explicitly started, corroborated trial', async () => {
    const { service, run, deps, p, corroboration } = adaptiveTrial();
    await run(2);
    expect(deps.execute).not.toHaveBeenCalled();
    expect(corroboration).not.toHaveBeenCalled();
    expect(service.list()).toEqual([]);
    const operation = randomUUID();
    corroboration.mockImplementationOnce(() => {
      throw Object.assign(new Error('Independent assessment is pending.'), { status: 409 });
    });
    expect(() => service.start(p.id, operation)).toThrow(/assessment is pending/);
    expect(service.list()).toEqual([]);
    const started = service.start(p.id, operation);
    expect(started).toMatchObject({ id: operation, proposalId: p.id, status: 'queued' });
    expect(() => service.start(p.id, randomUUID())).toThrow(/already started/);
    expect(() => service.start(randomUUID(), operation)).toThrow(/operation/i);
    await run(10);
    expect(deps.execute).toHaveBeenCalledTimes(10);
    expect(deps.execute.mock.calls.slice(0, 4).map(([a]) => a.workflow.nodes[0].prompt)).toEqual([
      'original', 'candidate', 'candidate', 'original',
    ]);
    expect(service.list()[0]).toMatchObject({ status: 'complete', verdict: 'recommend' });
    expect(() => service.requirePassed(p.id, operation)).not.toThrow();
    corroboration.mockReturnValue('b'.repeat(64));
    expect(service.start(p.id, operation)).toEqual(started);
    expect(() => service.requirePassed(p.id, operation)).toThrow(/current passing/i);
    expect(service.list()[0].status).toBe('stale');
    expect(() => service.start(p.id, randomUUID())).toThrow(/fresh holdout/i);
  });

  it('stops spending after the first paired loss and keeps the proposal unapplied', async () => {
    const { service, run, deps, p, result } = adaptiveTrial();
    deps.execute.mockImplementation((args) => args.workflow.nodes[0].prompt === 'candidate'
      ? { ...result(args), status: 'failed', checks: [{ id: 'proof', passed: false }] }
      : result(args));
    const operation = randomUUID();
    service.start(p.id, operation);
    await run(10);
    expect(deps.execute).toHaveBeenCalledTimes(2);
    expect(service.list()[0]).toMatchObject({ status: 'complete', verdict: 'reject' });
    expect(() => service.requirePassed(p.id, operation)).toThrow();
    expect(() => service.retry(p.id, operation)).toThrow(/explicit/i);
  });

  it('withholds a full inconclusive comparison and refuses another trial on those holdouts', async () => {
    const { service, run, deps, p, result } = adaptiveTrial();
    deps.execute.mockImplementation((args) => ({ ...result(args), activeMs: 10000 }));
    const operation = randomUUID();
    service.start(p.id, operation);
    expect(await run(10)).toMatchObject({ status: 'complete', verdict: 'inconclusive' });
    expect(() => service.requirePassed(p.id, operation)).toThrow();
    expect(() => service.retry(p.id, operation)).toThrow(/explicit/i);
    expect(() => service.start(p.id, randomUUID())).toThrow(/already started/);
  });

  it('does not launch another arm after the plan review window expires', async () => {
    const { service, run, deps, p } = adaptiveTrial();
    const operation = randomUUID();
    service.start(p.id, operation);
    await run(1);
    deps.now.mockReturnValue('2026-12-30T00:00:00.000Z');
    expect(await run(1)).toMatchObject({ status: 'stale' });
    expect(deps.execute).toHaveBeenCalledTimes(1);
    expect(() => service.requirePassed(p.id, operation)).toThrow();
  });

  it('rejects preset comparison plans that would automatically start Adaptive evaluation', async () => {
    const { deps, workflow, config } = benchmark();
    workflow.source = { kind: 'builtin', id: 'adaptive-workflow' };
    const service = createWorkflowExperiments(deps);
    expect(() => service.configure(config)).toThrow(/owner-started/i);
    expect(service.plan(workflow.id)).toBeNull();
    await service.tick();
    expect(deps.execute).not.toHaveBeenCalled();
  });

  async function http(service) {
    const app = express();
    const readable = { list() {}, get() {} };
    app.use(createPipelinesRouter({
      agentStore: readable, workflowStore: readable, settingsStore: readable,
      runStore: readable, decisionStore: readable, noteStore: readable, phaseRoundStore: readable,
      reviewStore: readable, answerStore: readable, roleStore: readable, teamStore: readable,
      templateStore: readable, stepPresetStore: readable, taskStore: readable,
      taskService: { plan() {}, createPlanned() {} },
      closeRunTerminals() {},
      findProject() {},
      requestStore: Object.fromEntries([
        'get', 'reserve', 'setTaskId', 'release', 'assertMatchingParams', 'assignRunId',
        'setPlacement', 'transition', 'getByRunId', 'listUnpublished',
      ].map((name) => [name, () => {}])),
      improvements: { experiments: service },
    }));
    const server = await loopbackTestServer(app);
    const base = '/api/pipelines/improvements/experiments/start';
    return {
      anonymous: () => request(server).post(base),
      owner: () => request(server).post(base).set('Origin', 'http://localhost').set('Sec-Fetch-Site', 'same-origin'),
    };
  }

  it('exposes the owner-only start and replays the same queued acknowledgement across requests', async () => {
    const { service, p, run } = adaptiveTrial();
    const { anonymous, owner } = await http(service);
    const operationId = randomUUID();
    const body = { proposalId: p.id, operationId };
    await anonymous().send(body).expect(403);
    const [original, duplicate] = await Promise.all([
      owner().send(body).expect(200),
      owner().send(body).expect(200),
    ]);
    expect(original.body.experiment).toMatchObject({ id: operationId, proposalId: p.id, status: 'queued' });
    expect(original.body).toEqual(duplicate.body);
    expect(service.list()).toHaveLength(1);
    await run(2);
    expect((await owner().send(body).expect(200)).body).toEqual(original.body);
    await owner().send({ ...body, operationId: randomUUID() }).expect(409);
    await owner().send({ ...body, proposalId: randomUUID() }).expect(409);
    await owner().send({ proposalId: randomUUID(), operationId: randomUUID() }).expect(404);
  });

  it('returns safe traced validation errors for empty, malformed and injected start input', async () => {
    const { service, p } = adaptiveTrial();
    const { owner } = await http(service);
    const injection = '<script> PRIVATE';
    for (const body of [null, [], '', {}, { proposalId: injection, operationId: 3, [injection]: true }]) {
      const invalid = await owner().type('json').send(JSON.stringify(body)).expect(400);
      expect(invalid.headers['content-type']).toContain('application/problem+json');
      expect(invalid.body.traceId).toBe(invalid.headers['x-trace-id']);
      expect(invalid.body.errors.length).toBeGreaterThan(0);
      expect(invalid.text).not.toContain(injection);
      if (body && Object.hasOwn(body, 'proposalId'))
        expect(invalid.body.errors.map(({ field }) => field)).toEqual(['proposalId', 'operationId', 'body']);
    }
    await owner().type('json').send('{broken').expect(400);
    await owner().send({ proposalId: p.id, operationId: 'a'.repeat(37) }).expect(400);
    await owner().send({ proposalId: p.id, operationId: 'a'.repeat(512 * 1024) }).expect(413);
    expect(service.list()).toEqual([]);
  });

  it.each([
    ['version', null],
    ['binding', 'corrupt'],
    ['reviewAt', '2026-12-18T00:00:00.000Z'],
  ])('fails loudly when persisted trial metadata has an invalid %s', (field, invalid) => {
    const { service, deps, p } = adaptiveTrial();
    const id = randomUUID();
    service.start(p.id, id);
    deps.db.prepare('UPDATE workflow_experiments SET body=json_set(body, ?, ?) WHERE id=?')
      .run('$.adaptiveTrial.' + field, invalid, id);
    expect(() => service.list()).toThrow('adaptive trial ' + id + '.' + field);
  });
});
