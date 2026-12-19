import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createWorkflowExperiments } from '../pipelines/workflow-experiments.js';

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
  for (const start of ['setImmediate(reviewTick)', 'setInterval(reviewTick', 'const experimentInterval =']) {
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
