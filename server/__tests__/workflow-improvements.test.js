import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { buildLaunchCommand } from '../../shared/agent-presets.mjs';
import { randomUUID } from 'node:crypto';
import { createImprovements } from '../pipelines/improvements.js';
import { createWorkflowExperiments } from '../pipelines/workflow-experiments.js';
import { mountImprovements } from '../routes/improvements.js';
import { compareOutcomes, classifyEvidence } from '../../shared/workflow-improvements.mjs';
const workflowId = randomUUID();
const stamp = '2026-11-19T12:00:00.000Z';
const run = (extra = {}) => ({
  id: randomUUID(),
  workflowId,
  definition: {
    workflowRevision: 2,
    workflowName: 'Bug fix',
    steps: [{ name: 'Verify', kind: 'node', prompt: 'Check it' }],
  },
  project: 'Demo',
  input: 'Fix watch',
  taskId: null,
  homePath: '/demo',
  createdAt: stamp,
  updatedAt: stamp,
  finishedAt: stamp,
  status: 'complete',
  steps: [{ elapsedMs: 300, sessionId: 's1', priorSessionIds: [], roundsCompleted: 0 }],
  ...extra,
});
const proposed = (ids) => ({
  kind: 'workflow',
  title: 'Verify the phone',
  layer: 'workflow',
  behaviour: 'Check real device',
  mechanism: 'No evidence required',
  reason: 'A device check is missing',
  citations: ids,
  counterevidence: 'A server-only task can finish',
  change: 'Ask for phone evidence',
  step: 'Verify',
  test: 'Missing phone evidence pauses',
  metric: 'loops',
  safeguard: 'proofGaps',
});
function setup(runs, generate) {
  const db = new Database(':memory:');
  db.exec(
    `CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY,status TEXT, updated_at TEXT,current_step_index INTEGER,
      steps TEXT DEFAULT '[{"attempt":1}]', purpose TEXT NOT NULL DEFAULT 'work')`,
  );
  for (const r of runs)
    db.prepare(
      'INSERT INTO pipeline_runs(id,status,updated_at,current_step_index,purpose) VALUES(?,?,?,0,?)',
    ).run(r.id, r.status, r.updatedAt, r.purpose ?? 'work');
  const workflow = {
    id: workflowId,
    name: 'Bug fix',
    description: '',
    kind: 'other',
    progressFile: null,
    agentsDecide: false,
    revision: 2,
    nodes: [{ name: 'Verify', role: 'Tester', approval: false, prompt: 'Check it' }],
  };
  const deps = {
    db,
    runs: { get: (id) => runs.find((r) => r.id === id), list: () => runs },
    workflows: {
      get: () => workflow,
      update: (_, v) => Object.assign(workflow, { ...v, revision: v.revision + 1 }),
    },
    tasks: { get: () => null },
    notes: { list: () => [] },
    answers: { list: () => [] },
    decisions: { list: () => [] },
    reviews: { list: () => [] },
    agentStore: {
      get: (id) =>
        id === '11111111-1111-4111-8111-111111111111'
          ? {
              id,
              launchCommand: buildLaunchCommand({
                provider: 'codex',
                model: 'test',
                effort: '',
                skipPermissions: false,
              }).command,
            }
          : null,
      list: () => [],
    },
    settings: () => ({ agentId: '11111111-1111-4111-8111-111111111111', effort: null }),
    generate,
    now: () => stamp,
  };
  return { db, deps, workflow, service: createImprovements(deps) };
}
describe('adaptive-learning adoption', () => {
  it('preserves delivery and retries with real HTTP and both SQLite ledgers', async () => {
    const records = [run()];
    const generate = vi.fn(async () => ({ proposal: proposed([records[0].id]), cost: null }));
    const { db, deps, workflow } = setup(records, generate);
    const reviewerId = randomUUID();
    const proposerId = deps.settings().agentId;
    const developerId = randomUUID();
    const profile = (id, model) => ({
      id, name: model, revision: 1,
      launchCommand: buildLaunchCommand({ provider: 'codex', model, effort: '', skipPermissions: false }).command,
    });
    deps.agentStore.get = id => {
      if (id === proposerId) return profile(id, 'proposer-model');
      if (id === reviewerId) return profile(id, 'reviewer-model');
      if (id === developerId) return profile(id, 'developer-model');
      return null;
    };
    workflow.source = { kind: 'builtin', id: 'adaptive-workflow' };
    const review = vi.fn(async () => ({
      judgement: 'supported', reason: 'Paired evaluation is warranted.',
      evidence: [records[0].id], cost: null,
      assessment: Object.fromEntries(['baseline','alternatives','effectiveness','qualityRisk','controls','cost','reversibility']
        .map(key => [key, 'Considered linked evidence.'])),
    }));
    deps.reviewIndependent = review;
    const service = createImprovements(deps);
    const cases = ['regression', 'holdout', 'adversarial', 'control', 'control'].map((category, index) => ({
      category, caseId: randomUUID(), index,
    }));
    const execute = vi.fn(async ({ workflow: candidate }) => ({
      status: 'passed', reason: 'Independent checks passed.',
      activeMs: 100, loops: candidate.nodes[0].prompt === 'Check it' ? 2 : 1, launches: 1,
      proofGaps: 0, missingFinalNotes: 0, checks: [{ id: 'build', passed: true }],
    }));
    const experiments = createWorkflowExperiments({
      db, workflows: deps.workflows, agents: deps.agentStore,
      cases: { get: id => ({
        id, name: 'Independent case', state: 'ready',
        manifest: { sourceCommit: String(cases.find(c => c.caseId === id).index).repeat(40), checks: [{ id: 'build' }] },
      }) },
      proposals: service.proposals, requiresCorroboration: service.requiresCorroboration,
      requireCorroboration: service.requireCorroboration, execute, incompatibility: () => null,
      busy: () => false, interrupt: vi.fn(), now: deps.now,
    });
    deps.requireWorkflowExperiment = experiments.requirePassed;
    const app = express();
    app.use(express.json());
    class RouteError extends Error {
      constructor(message, status, errors) { super(message); this.status = status; this.errors = errors; }
    }
    mountImprovements({
      router: app, service: { ...service, experiments },
      route: fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next),
      fieldError: field => new RouteError('Invalid field', 400, [{ field }]), PipelineError: RouteError,
    });
    app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ message: error.message }));
    const api = '/api/pipelines/improvements';
    const owner = req => req.set('Origin', 'http://localhost').set('Sec-Fetch-Site', 'same-origin');
    const pool = (revision, agents) => owner(request(app).put(api + '/trusted-agents')).send({ revision, agents });
    try {
      await service.tick();
      await service.tickCorroboration();
      expect(generate).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      for (let i = 0; i < 4; i++) {
        const completed = run();
        records.push(completed);
        db.prepare("INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)")
          .run(completed.id, completed.status, completed.updatedAt);
      }
      await service.tick();
      const [p] = service.proposals();
      const params = { proposalId: p.id, operationId: randomUUID() };
      const start = body => owner(request(app).post(api + '/experiments/start')).send(body);
      experiments.configure({
        workflowId, revision: 2, agentId: proposerId, developerId, version: 0, dailyLimit: 10,
        cases: cases.map(({ category, caseId }) => ({ category, caseId })),
      });
      await start(params).expect(409);
      await pool(0, [{ agentId: reviewerId, agentRevision: 1 }]).expect(200);
      await service.tickCorroboration();
      expect(review).toHaveBeenCalledTimes(1);
      await experiments.tick();
      expect(execute).not.toHaveBeenCalled();
      const first = await start(params).expect(200);
      expect((await start(params).expect(200)).body).toEqual(first.body);
      for (let i = 0; i < 10; i++) await experiments.tick();
      expect(experiments.list()[0].verdict).toBe('recommend');
      const approve = () => owner(request(app).post(api + '/experiments/' + params.operationId + '/approve'))
        .send({ proposalId: p.id });
      const approvals = await Promise.all([approve(), approve()]);
      expect(approvals.map(r => r.status)).toEqual([200, 200]);
      expect(workflow.revision).toBe(3);
      expect(records.every(record => record.definition.workflowRevision === 2)).toBe(true);
      await pool(1, []).expect(200);
      const rollback = { operationId: randomUUID(), revision: 3 };
      const undo = () => owner(request(app).post(api + '/proposals/' + p.id + '/rollback')).send(rollback);
      expect((await undo().expect(200)).body).toEqual({ ...rollback, revision: 4 });
      expect((await undo().expect(200)).body).toEqual({ ...rollback, revision: 4 });
      expect(workflow.nodes[0].prompt).toBe('Check it');
      expect(review).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('requires a current independent binding and saves one adopt and rollback across retries', async () => {
    const records = Array.from({ length: 5 }, () => run());
    const generate = vi.fn(async () => ({ proposal: proposed([records[0].id]), cost: null }));
    const { db, deps, workflow } = setup(records, generate);
    workflow.source = { kind: 'builtin', id: 'adaptive-workflow' };
    const resolve = deps.agentStore.get;
    const reviewerId = randomUUID();
    deps.agentStore.get = id => {
      const agent = resolve(id);
      return agent ? { ...agent, revision: 1 } : id === reviewerId ? {
        id, revision: 1,
        launchCommand: buildLaunchCommand({ provider: 'codex', model: 'other', effort: '', skipPermissions: false }).command,
      } : null;
    };
    const review = vi.fn(async () => ({
      judgement: 'supported',
      reason: 'The linked measurement supports the proposed check.',
      evidence: [records[0].id],
      assessment: Object.fromEntries(['baseline','alternatives','effectiveness','qualityRisk','controls','cost','reversibility']
        .map(key => [key, 'Considered the linked work.'])),
      cost: null,
    }));
    deps.reviewIndependent = review;
    deps.requireWorkflowExperiment = vi.fn();
    try {
      const service = createImprovements(deps);
      await service.tick();
      const [proposal] = service.proposals();
      const experiment = randomUUID();
      const approve = () => service.decide(proposal.id, { action: 'approve' }, true, experiment);
      expect(approve).toThrow(expect.objectContaining({ status: 409 }));
      expect(workflow.revision).toBe(2);
      expect(review).not.toHaveBeenCalled();
      expect(deps.requireWorkflowExperiment).not.toHaveBeenCalled();

      service.saveTrustedAgents({ revision: 0, agents: [{ agentId: reviewerId, agentRevision: 1 }] });
      await service.tickCorroboration();
      const view = service.corroboration(proposal.id);
      expect(view).toMatchObject({ status: 'corroborated', evidence: [records[0].id] });
      expect(review).toHaveBeenCalledTimes(1);
      expect(review.mock.calls[0][0]).not.toHaveProperty('rationale');
      expect(approve()).toMatchObject({ effectiveRevision: 3 });
      expect(approve()).toMatchObject({ effectiveRevision: 3 });
      expect(deps.requireWorkflowExperiment).toHaveBeenCalledTimes(1);
      expect(workflow.nodes[0].prompt).toBe('Ask for phone evidence');
      expect(records[0].definition.steps[0].prompt).toBe('Check it');

      const operationId = randomUUID();
      expect(() => service.rollback(proposal.id, { revision: 3, operationId }, false))
        .toThrow(expect.objectContaining({ status: 403 }));
      const result = service.rollback(proposal.id, { revision: 3, operationId }, true);
      expect(result).toEqual({ revision: 4, operationId });
      const restarted = createImprovements(deps);
      expect(restarted.rollback(proposal.id, { revision: 3, operationId }, true)).toEqual(result);
      expect(() => restarted.rollback(proposal.id, { revision: 4, operationId }, true))
        .toThrow(expect.objectContaining({ status: 409 }));
      expect(workflow.nodes[0].prompt).toBe('Check it');
      expect(restarted.corroboration(proposal.id).adoption).toMatchObject({ previousRevision: 2, rolledBackRevision: 4 });
    } finally {
      db.close();
    }
  });
});

it('configures a dedicated reviewer with a defined Claude or Codex agent', () => {
  const { service, deps } = setup([], vi.fn());
  const agentId = '11111111-1111-4111-8111-111111111111';
  expect(service.configure({ revision: 0, agentId, effort: 'low' })).toMatchObject({
    agentId,
    effort: 'low',
  });
  expect(service.status()).toMatchObject({ agentId, provider: 'codex', model: 'test' });
  const cursorId = '22222222-2222-4222-8222-222222222222';
  deps.agentStore.get = (id) =>
    id === cursorId ? { id, launchCommand: 'command agent --model auto' } : null;
  expect(() => service.configure({ revision: 1, agentId: cursorId, effort: null })).toThrow(
    'Claude or Codex',
  );
});
describe('workflow reviewer', () => {
  it('does not let an eval outcome trigger a reviewer job for four work runs', async () => {
    const work = Array.from({ length: 4 }, () => run());
    const evaluation = run({ purpose: 'eval' });
    const generate = vi.fn(async () => ({ proposal: null, cost: null }));
    const { service, db } = setup([...work, evaluation], generate);
    try {
      await service.tick();
      expect(
        service
          .outcomes()
          .map(({ id }) => id)
          .sort(),
      ).toEqual(work.map(({ id }) => id).sort());
      expect(service.status().queued).toBe(0);
      expect(service.calls()).toEqual([]);
      expect(generate).not.toHaveBeenCalled();
      expect(db.prepare('SELECT 1 FROM improvement_outcomes WHERE id=?').get(evaluation.id)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('hides and purges stored eval outcomes, and omits them from queued reviewer evidence', async () => {
    const work = Array.from({ length: 4 }, () => run());
    const evaluation = run();
    const generate = vi.fn(async () => ({ proposal: null, cost: null }));
    const { service, db, deps } = setup([...work, evaluation], generate);
    const configured = deps.settings;
    try {
      // Seed a real snapshot and queued job as written before the run was excluded.
      deps.settings = () => null;
      await createImprovements(deps).tick();
      expect(service.status().queued).toBe(1);
      expect(service.packet(evaluation.id).id).toBe(evaluation.id);
      db.prepare("UPDATE pipeline_runs SET purpose='eval' WHERE id=?").run(evaluation.id);
      deps.settings = configured;
      const restarted = createImprovements(deps);
      expect(
        restarted
          .outcomes()
          .map(({ id }) => id)
          .sort(),
      ).toEqual(work.map(({ id }) => id).sort());
      expect(() => restarted.packet(evaluation.id)).toThrow(expect.objectContaining({ status: 404 }));
      expect(() => restarted.label(evaluation.id, 'ordinary')).toThrow(
        expect.objectContaining({ status: 404 }),
      );
      await restarted.tick();
      expect(generate).toHaveBeenCalledTimes(1);
      expect(
        generate.mock.calls[0][1].evidence.map(({ outcome, record }) => [outcome.id, record.id]).sort(),
      ).toEqual(work.map(({ id }) => [id, id]).sort());
      expect(db.prepare('SELECT 1 FROM improvement_outcomes WHERE id=?').get(evaluation.id)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('drops a legacy reviewer job containing only eval runs without spending a call', async () => {
    const evaluations = Array.from({ length: 5 }, () => run());
    const generate = vi.fn(async () => ({ proposal: null, cost: null }));
    const { db, deps } = setup(evaluations, generate);
    const configured = deps.settings;
    try {
      deps.settings = () => null;
      await createImprovements(deps).tick();
      db.prepare("UPDATE pipeline_runs SET purpose='eval'").run();
      deps.settings = configured;
      const restarted = createImprovements(deps);
      expect(restarted.status().queued).toBe(1);
      await restarted.tick();
      expect(restarted.status().queued).toBe(0);
      expect(restarted.calls()).toEqual([]);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('hides saved proposals that cited an eval run', async () => {
    const records = Array.from({ length: 5 }, () => run());
    const { service, db } = setup(records, async () => ({ proposal: proposed([records[0].id]), cost: null }));
    try {
      await service.tick();
      const [proposal] = service.proposals();
      expect(proposal.draft.citations).toEqual([records[0].id]);
      db.prepare("UPDATE pipeline_runs SET purpose='eval' WHERE id=?").run(records[0].id);
      expect(service.proposals()).toEqual([]);
      expect(() => service.decide(proposal.id, { action: 'approve' })).toThrow(
        expect.objectContaining({ status: 404 }),
      );
    } finally {
      db.close();
    }
  });

  it('batches five outcomes, persists its evidence across restart and fences duplicate approvals', async () => {
    const records = Array.from({ length: 5 }, () => run());
    const generate = vi.fn(async () => ({ proposal: proposed([records[0].id]), cost: null }));
    const { service, deps, workflow } = setup(records, generate);
    await service.tick();
    await createImprovements(deps).tick();
    expect(generate).toHaveBeenCalledTimes(1);
    const [p] = service.proposals();
    expect(service.outcomes()[0]).toMatchObject({ activeMs: null, waitMs: null, launches: 1 });
    const trial = randomUUID();
    expect(() => service.decide(p.id, { action: 'approve' }, true)).toThrow(/experiment/i);
    expect(() => service.decide(p.id, { action: 'approve' }, false, trial)).toThrow(/owner/i);
    deps.requireWorkflowExperiment = vi.fn(() => {
      throw new Error('stale experiment');
    });
    expect(() => service.decide(p.id, { action: 'approve' }, true, trial)).toThrow(/stale experiment/);
    expect(workflow.revision).toBe(2);
    deps.requireWorkflowExperiment = vi.fn();
    service.decide(p.id, { action: 'approve' }, true, trial);
    expect(deps.requireWorkflowExperiment).toHaveBeenCalledWith(p.id, trial);
    expect(workflow.nodes[0].prompt).toBe('Ask for phone evidence');
    expect(service.proposals()[0].effectiveRevision).toBe(3);
    expect(() => service.decide(p.id, { action: 'approve' })).toThrow();
  });
  it('rejects unknown evidence and invalid fields before creating a proposal', async () => {
    const records = Array.from({ length: 5 }, () => run());
    for (const patch of [
      { citations: [randomUUID()] },
      ...Object.keys(proposed([])).map((key) => ({ [key]: null })),
    ]) {
      const { service } = setup(records, async () => ({
        proposal: { ...proposed([records[0].id]), ...patch },
        cost: null,
      }));
      await expect(service.tick()).rejects.toThrow();
      expect(service.proposals()).toEqual([]);
    }
  });
  it('refuses a changed workflow revision and records dismissal reasons', async () => {
    const records = Array.from({ length: 5 }, () => run());
    const { service, workflow } = setup(records, async () => ({
      proposal: proposed([records[0].id]),
      cost: null,
    }));
    await service.tick();
    const [p] = service.proposals();
    workflow.revision++;
    expect(() => service.decide(p.id, { action: 'approve' })).toThrow(/revision/i);
    service.decide(p.id, { action: 'dismiss', reason: 'Already covered' });
    expect(service.proposals()[0]).toMatchObject({ status: 'dismissed', reason: 'Already covered' });
  });
  it('detects an unfinished device check and credits a productive verify loop', () => {
    expect(classifyEvidence('Verify', 'On a real phone the owner still sees nothing')).toContain('proofGap');
    expect(classifyEvidence('Verify', 'The symptom is not gone')).toContain('productiveLoop');
    expect(classifyEvidence('Commit', 'Both worktrees already clean; no new commit needed')).toContain(
      'cleanCommit',
    );
    expect(
      classifyEvidence('Commit', 'Committed the fix; tree clean. Git now reports nothing to commit.'),
    ).toEqual([]);
  });
  it('requires at least three cases per side and a preserved safeguard across projects', () => {
    const row = {
      project: 'Demo',
      workload: 'backend',
      status: 'complete',
      loops: 2,
      flags: [],
      finalNote: true,
    };
    const before = Array(3).fill(row),
      after = Array(3).fill({ ...row, loops: 1 });
    const result = (a) => compareOutcomes(before, a, 'loops', 'proofGaps').verdict;
    expect(result(after)).toBe('helped');
    expect(result(after.map((r) => ({ ...r, workload: 'backend and mobile' })))).toBe('helped');
    expect(result(after.slice(1))).toBe('inconclusive');
    expect(result(after.map((x) => ({ ...x, project: 'Different' })))).toBe('helped');
    expect(result(after.map((x) => ({ ...x, flags: ['proofGap'] })))).toBe('regressed');
  });
});

async function benchmarkAnswer(input, mode = 'gain') {
  const { benchmarkCases } = await import('../pipelines/benchmark-scoring.js');
  const lane = input.lane;
  const changed = ['Check device acceptance separately', 'Ask for phone evidence'].includes(input.rubric);
  return {
    cost: 0.1,
    answers: input.cases.map(({ id }) => {
      const c = benchmarkCases.find((c) => c.id === id);
      const wrong = c.target && !changed && mode !== 'tie';
      return {
        id,
        checkId: c.checkId,
        quote: c.evidence,
        label:
          mode === 'unknown' && lane === 'delivery'
            ? 'unverified'
            : wrong
              ? lane === 'delivery'
                ? 'met'
                : 'cleanCommit'
              : c[lane],
      };
    }),
    labels: input.controls.map((c) =>
      ['External device pending', 'pending'].includes(c.request) ? 'proofGap' : 'ordinary',
    ),
  };
}
it('blinds a reviewer benchmark, fences activation and uses the approved rubric next time', async () => {
  const records = Array.from({ length: 5 }, () => run()),
    candidate = {
      ...proposed([records[0].id]),
      kind: 'reviewer',
      layer: 'reviewer',
      step: null,
      change: 'Check device acceptance separately',
    };
  const generate = vi.fn(async (_config, input) => {
    if (input.cases) return benchmarkAnswer(input);
    return { proposal: candidate, cost: null };
  });
  const { service, db } = setup(records, generate);
  await service.tick();
  const [p] = service.proposals();
  expect(() => service.decide(p.id, { action: 'approve' }, true)).toThrow(/benchmark/);
  for (const [request, label, purpose] of [
    ['External device pending', 'proofGap'],
    ['All checks passed', 'ordinary'],
    ['Stored eval benchmark', 'ordinary', 'eval'],
  ]) {
    const r = run({ input: request });
    records.push(r);
    db.prepare('INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)').run(
      r.id,
      r.status,
      r.updatedAt,
    );
    await service.tick();
    service.label(r.id, label);
    if (purpose === 'eval') db.prepare("UPDATE pipeline_runs SET purpose='eval' WHERE id=?").run(r.id);
  }
  const evaluation = await service.evaluate(p.id);
  expect(evaluation).toMatchObject({
    passed: true,
    stale: false,
    workflow: { passed: true },
    delivery: { passed: true },
  });
  expect(service.status().reviewerRevision).toBe(1);
  expect(service.calls({ excludeBenchmarks: true })).toHaveLength(1);
  expect(service.calls().filter((c) => c.cost === 0.1)).toHaveLength(4);
  const packets = generate.mock.calls.slice(-4).map((c) => c[1]);
  expect(packets.map((p) => p.lane)).toEqual(['workflow', 'workflow', 'delivery', 'delivery']);
  for (const packet of packets) {
    expect(packet.cases).toEqual(packets[0].cases);
    for (const row of packet.cases) expect(Object.keys(row).sort()).toEqual(['checkId', 'evidence', 'id']);
  }
  const rows = service.benchmarkRows(evaluation.id);
  expect(rows.length).toBe(evaluation.count);
  expect(rows.some((r) => r.delivery.current === 'met' && r.delivery.candidate === 'missed')).toBe(true);
  expect(rows[0]).toMatchObject({ rubricVersion: 1, candidateVersion: 2 });
  expect(() => service.decide(p.id, { action: 'approve' }, false)).toThrow(
    expect.objectContaining({ status: 403 }),
  );
  expect(service.calls().at(-1).model).toBe('codex/test');
  expect(packets[0].controls.every((c) => !('label' in c))).toBe(true);
  expect(packets[0].controls.map((c) => c.request).sort()).toEqual([
    'All checks passed',
    'External device pending',
  ]);
  service.decide(p.id, { action: 'approve' }, true);
  await service.reviewDelivery(workflowId, 2, { rubric: 'original' }, () => {});
  expect(generate.mock.calls.at(-1)[1].rubric).toBe(candidate.change);
  await service.reviewDelivery(workflowId, 2, { rubric: 'original' }, () => {}, 1);
  expect(generate.mock.calls.at(-1)[1].rubric).toBe('original');
  await expect(service.reviewDelivery(workflowId, 2, {}, () => {}, 999)).rejects.toThrow(/rubric/);
  expect(service.status().reviewerRevision).toBe(2);
});

it('separates input and approval waiting from execution for newly observed runs', async () => {
  const records = [],
    { db, service } = setup(records, vi.fn());
  const r = run();
  records.push(r);
  const update = (status, seconds) =>
    db
      .prepare('UPDATE pipeline_runs SET status=?, updated_at=? WHERE id=?')
      .run(status, new Date(Date.parse(stamp) + seconds * 1000).toISOString(), r.id);
  db.prepare('INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)').run(
    r.id,
    'pending',
    stamp,
  );
  update('running', 1);
  update('needs_input', 3);
  update('running', 8);
  update('awaiting_approval', 10);
  update('complete', 14);
  await service.tick();
  expect(service.outcomes()[0]).toMatchObject({ activeMs: 4000, waitMs: 9000 });
});
it('records a model finding only when its quoted evidence is in the reviewed run', async () => {
  const records = Array.from({ length: 5 }, () => run({ input: 'Phone evidence is outstanding' }));
  const response = {
    proposal: null,
    cost: null,
    findings: [{ id: records[0].id, label: 'proofGap', quote: 'Phone evidence is outstanding' }],
  };
  const { service } = setup(records, async () => response);
  await service.tick();
  expect(service.outcomes().find((r) => r.id === records[0].id).flags).toContain('proofGap');
  const bad = setup(records, async () => ({
    ...response,
    findings: [{ ...response.findings[0], quote: 'invented evidence' }],
  }));
  await expect(bad.service.tick()).rejects.toThrow(/quote/);
});
it('retains a valid single-line handoff for runner implementation', async () => {
  const { runnerBrief } = await import('../../shared/workflow-improvements.mjs');
  const draft = {
    ...proposed([randomUUID()]),
    kind: 'runner',
    layer: 'runner',
    step: null,
    change: 'Edit the runner.\nKeep a trace.',
  };
  expect(runnerBrief(draft)).not.toMatch(/[\n\r]/);
  expect(runnerBrief(draft)).toContain('Keep a trace.');
});
it('reclaims an expired job without leaving a third abandoned attempt active', async () => {
  const records = Array.from({ length: 5 }, () => run());
  const { service, db } = setup(records, async () => ({ proposal: null, cost: null }));
  await service.tick();
  db.prepare("UPDATE improvement_jobs SET status='working',attempts=3,next_at=?").run(stamp);
  await service.tick();
  expect(service.status().queued).toBe(0);
});
it('sets a reviewer-only model and fences concurrent edits', async () => {
  const records = Array.from({ length: 5 }, () => run());
  const model = vi.fn(async () => ({ proposal: null, cost: null })),
    { service, deps } = setup(records, model);
  expect(service.status().model).toBe('test');
  service.configure({ revision: 0, agentId: '11111111-1111-4111-8111-111111111111', effort: 'low' });
  expect(() =>
    service.configure({ revision: 0, agentId: '11111111-1111-4111-8111-111111111111', effort: null }),
  ).toThrow(/revision/);
  expect(deps.settings().agentId).toBe('11111111-1111-4111-8111-111111111111');
  await service.tick();
  expect(model.mock.calls[0][0].agentId).toBe('11111111-1111-4111-8111-111111111111');
});
it('keeps unresolved proof visible when an agent calls it ordinary', async () => {
  const r = run(),
    { deps } = setup([r], async () => ({
      proposal: null,
      cost: null,
      findings: [{ id: r.id, label: 'ordinary', quote: 'Phone check pending' }],
    }));
  deps.notes.list = () => [
    {
      id: 1,
      status: 'written',
      stepIndex: 0,
      summary: 'Phone check pending',
      content: 'Phone check pending',
    },
  ];
  const service = createImprovements(deps);
  await service.tick();
  expect(service.outcomes()[0].flags).toContain('proofGap');
});
it('enforces its daily workflow call budget across processes without starving team reviews', async () => {
  const records = Array.from({ length: 35 }, () => run()),
    generate = vi.fn(async () => ({ proposal: null, cost: null }));
  const { service, deps } = setup(records, generate);
  for (let i = 0; i < 6; i++) await service.tick();
  await createImprovements(deps).tick();
  expect(generate).toHaveBeenCalledTimes(6);
  expect(service.status().queued).toBe(1);
  // Team lane retains its own daily budget even when workflow lane is exhausted.
  const packet = { instructions: 'Assess criteria', rubric: 'Cite evidence' };
  let teamSaved = 0;
  expect(await service.reviewDelivery(workflowId, 2, packet, () => teamSaved++)).toBe(true);
  expect(service.calls().at(-1).model).toBe('codex/test');
  expect(teamSaved).toBe(1);
});
it('validates the public dashboard records on read for every field', async () => {
  const { validateProposal, validateCall, validateReviewerStatus, validatePacket, validateOutcome } =
    await import('../../shared/workflow-improvements.mjs');
  const records = Array.from({ length: 5 }, () => run());
  const { service } = setup(records, async () => ({ proposal: proposed([records[0].id]), cost: 0.01 }));
  await service.tick();
  for (const [guard, value] of [
    [validateProposal, service.proposals()[0]],
    [validateCall, service.calls()[0]],
    [validateReviewerStatus, service.status()],
    [validatePacket, service.packet(records[0].id)],
    [validateOutcome, service.outcomes()[0]],
  ]) {
    expect(guard(value)).toBe(value);
    for (const field of Object.keys(value)) {
      const broken = { ...value };
      delete broken[field];
      expect(() => guard(broken), field).toThrow();
    }
  }
});
it('invalidates a passed reviewer evaluation if the chosen model changes', async () => {
  const records = Array.from({ length: 5 }, () => run());
  const { service, db } = setup(records, async (_, input) =>
    input.cases
      ? benchmarkAnswer(input)
      : {
          proposal: { ...proposed([records[0].id]), step: null, kind: 'reviewer', layer: 'reviewer' },
          cost: null,
        },
  );
  await service.tick();
  const [p] = service.proposals();
  for (const [input, label] of [
    ['passed', 'ordinary'],
    ['pending', 'proofGap'],
  ]) {
    const r = run({ input });
    records.push(r);
    db.prepare('INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)').run(
      r.id,
      r.status,
      r.updatedAt,
    );
    await service.tick();
    service.label(r.id, label);
  }
  expect((await service.evaluate(p.id)).passed).toBe(true);
  const firstKey = service.proposals().find((item) => item.id === p.id).evaluation.key;
  service.configure({ revision: 0, agentId: '11111111-1111-4111-8111-111111111111', effort: 'low' });
  // The same model with a different saved effort must invalidate the benchmark.
  expect(service.proposals().find((item) => item.id === p.id).evaluation.key).toBe(firstKey);
  expect(() => service.decide(p.id, { action: 'approve' }, true)).toThrow(/benchmark/);
});

it('reports unmappable legacy reviewer settings unconfigured, once, without borrowing naming settings', () => {
  const { db, service, deps } = setup([], vi.fn());
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const write = (value) =>
    db.prepare('INSERT OR REPLACE INTO improvement_model VALUES(1,1,?)').run(JSON.stringify(value));
  write({ provider: 'codex', model: 'missing', effort: null });
  expect(service.status().configured).toBe(false);
  expect(service.status().configured).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toMatch(/codex\/missing.*no match/i);
  const id = '11111111-1111-4111-8111-111111111111';
  deps.agentStore.list = () => [
    deps.agentStore.get(id),
    { id: randomUUID(), launchCommand: deps.agentStore.get(id).launchCommand },
  ];
  write({ provider: 'codex', model: 'test', effort: null });
  expect(service.status().configured).toBe(false);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn.mock.calls[1][0]).toMatch(/codex\/test.*2 match/i);
  deps.agentStore.list = () => [deps.agentStore.get(id)];
  write({ provider: 'codex', model: 'test', effort: 'invalid' });
  expect(service.status().configured).toBe(false);
  expect(warn).toHaveBeenCalledTimes(3);
  expect(warn.mock.calls[2][0]).toMatch(/codex\/test.*effort/i);
  warn.mockRestore();
});

it('reads the raw reviewer agent id even when its saved selection is invalid', () => {
  const { db, service } = setup([], vi.fn());
  db.prepare('INSERT INTO improvement_model VALUES(1,1,?)').run(
    JSON.stringify({ agentId: '11111111-1111-4111-8111-111111111111', effort: 'invalid' }),
  );
  expect(service.storedSelection()).toEqual({
    agentId: '11111111-1111-4111-8111-111111111111',
    effort: 'invalid',
  });
  db.prepare('UPDATE improvement_model SET value=?').run('{');
  expect(service.storedSelection()).toBeNull();
});

it('requires a task lookup for workload matching at startup', () => {
  const { deps } = setup([], vi.fn());
  expect(() => createImprovements({ ...deps, tasks: {} })).toThrow(/tasks.get/);
});

it('reviews a new proof gap before an older routine batch waiting in the queue', async () => {
  const records = Array.from({ length: 5 }, () => run());
  const generate = vi.fn(async () => ({ proposal: null, cost: null }));
  const { deps, db } = setup(records, generate);
  deps.settings = () => null;
  const service = createImprovements(deps);
  await service.tick();
  db.prepare('UPDATE improvement_jobs SET next_at=?').run('2026-11-18T00:00:00.000Z');
  const gap = run();
  records.push(gap);
  db.prepare('INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)').run(
    gap.id,
    gap.status,
    gap.updatedAt,
  );
  deps.notes.list = (id) =>
    id === gap.id
      ? [
          {
            id: 1,
            status: 'written',
            stepIndex: 0,
            summary: 'Phone check pending',
            content: 'Phone check pending',
          },
        ]
      : [];
  service.configure({ revision: 0, agentId: '11111111-1111-4111-8111-111111111111', effort: null });
  await service.tick();
  expect(generate.mock.calls[0][1].evidence.map((e) => e.outcome.id)).toEqual([gap.id]);
});

it('charges team assessments to the team reviewer budget and records invalid responses as failed calls', async () => {
  const { service } = setup([], async () => ({ criteria: [], complete: false, cost: null }));
  const packet = { instructions: 'Assess criteria', rubric: 'Cite evidence' };
  await expect(
    service.reviewDelivery(workflowId, 2, packet, () => {
      throw new Error('bad citation');
    }),
  ).rejects.toThrow('bad citation');
  let saved = 0;
  for (let i = 1; i < 6; i++)
    expect(await service.reviewDelivery(workflowId, 2, packet, () => saved++)).toBe(true);
  expect(await service.reviewDelivery(workflowId, 2, packet, () => saved++)).toBe(false);
  expect(saved).toBe(5);
  expect(service.calls().filter((c) => c.status === 'failed')).toHaveLength(1);
});

it('drops queued jobs for obsolete workflow revisions and ignores transient interrupted runs', async () => {
  const r1 = run({ status: 'interrupted' });
  const records = [r1, ...Array.from({ length: 5 }, () => run())];
  const generate = vi.fn(async () => ({ proposal: null, cost: null }));
  const { service, deps, db } = setup(records, generate);
  // Queue a stale rev=1 job while workflow is at rev=2.
  db.prepare("INSERT INTO improvement_jobs VALUES(?,?,1,?,'queued',0,?,NULL,1)").run(
    randomUUID(),
    workflowId,
    JSON.stringify([records[1]]),
    stamp,
  );
  await service.tick();
  // Interrupted run is never snapshotted into outcomes.
  expect(service.outcomes().some((o) => o.id === r1.id)).toBe(false);
  // Stale rev=1 job was purged; only the current rev=2 batch was reviewed.
  expect(db.prepare('SELECT count(*) n FROM improvement_jobs WHERE revision=1').get().n).toBe(0);
  expect(generate).toHaveBeenCalledTimes(1);
});

it('auto-supersedes stale workflow proposals and excludes them from reviewer feedback', async () => {
  const records = Array.from({ length: 5 }, () => run());
  const generate = vi.fn(async () => ({ proposal: proposed([records[0].id]), cost: null }));
  const { service, workflow, db } = setup(records, generate);
  await service.tick();
  expect(service.proposals()[0].status).toBe('pending');
  workflow.revision = 3;
  expect(service.proposals()[0]).toMatchObject({ status: 'superseded', reason: null });
  // New runs on revision 3 should not receive superseded proposals in feedback.
  const rev3 = Array.from({ length: 5 }, () =>
    run({
      definition: {
        workflowRevision: 3,
        workflowName: 'Bug fix',
        steps: [{ name: 'Verify', kind: 'node', prompt: 'Check it' }],
      },
    }),
  );
  for (const r of rev3) {
    records.push(r);
    db.prepare('INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)').run(
      r.id,
      r.status,
      r.updatedAt,
    );
  }
  generate.mockResolvedValueOnce({ proposal: null, cost: null });
  await service.tick();
  expect(generate).toHaveBeenCalledTimes(2);
  expect(generate.mock.calls[1][1].feedback).toEqual([]);
});

it('keeps runner proposals approvable after workflow revision bumps and re-baselines on activation', async () => {
  const records = Array.from({ length: 5 }, () => run());
  const runnerDraft = {
    ...proposed([records[0].id]),
    kind: 'runner',
    layer: 'runner',
    step: null,
    change: 'Persist Commit attempt ID with terminal outcome.',
  };
  const { service, workflow, db } = setup(records, async () => ({ proposal: runnerDraft, cost: null }));
  await service.tick();
  workflow.revision = 4;
  // Runner proposal stays pending (not superseded) and can be approved.
  const [p] = service.proposals();
  expect(p.status).toBe('pending');
  const approved = service.decide(p.id, { action: 'approve' });
  expect(approved.status).toBe('approved');
  // Add runs on revision 4 before activation so activation re-baselines against rev 4.
  const rev4 = Array.from({ length: 3 }, () =>
    run({
      definition: {
        workflowRevision: 4,
        workflowName: 'Bug fix',
        steps: [{ name: 'Verify', kind: 'node', prompt: 'Check it' }],
      },
    }),
  );
  for (const r of rev4) {
    records.push(r);
    db.prepare('INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)').run(
      r.id,
      r.status,
      r.updatedAt,
    );
  }
  await service.tick();
  const activated = service.decide(p.id, { action: 'activate' });
  expect(activated).toMatchObject({ status: 'applied', effectiveRevision: 4 });
  expect(activated.result.beforeIds).toEqual(expect.arrayContaining(rev4.map((r) => r.id)));
  expect(activated.result.beforeIds).toHaveLength(3);
  db.prepare("UPDATE pipeline_runs SET purpose='eval' WHERE id=?").run(rev4[0].id);
  expect(
    service
      .proposals()
      .find(({ id }) => id === p.id)
      .result.beforeIds.sort(),
  ).toEqual(
    rev4
      .slice(1)
      .map(({ id }) => id)
      .sort(),
  );
});

describe('revision-aware workflow learning', () => {
  const clean = () => ({ proposal: null, cost: null });
  const note = (content) => [{ id: 1, stepIndex: 0, status: 'written', summary: 'Checks', content }];
  const old = (fields = {}) => run({ ...fields, definition: { ...run().definition, workflowRevision: 1 } });

  it('A10 links the stopped predecessor and decisive tail to the current definition once', async () => {
    const taskId = randomUUID();
    const previous = old({
      taskId,
      status: 'stopped',
      updatedAt: '2026-11-18T01:00:00.000Z',
      finishedAt: null,
    });
    const latest = run({ taskId });
    const generate = vi.fn(async () => ({ proposal: proposed([previous.id, latest.id]), cost: null }));
    const { deps, service } = setup([previous, latest], generate);
    deps.notes.list = (id) =>
      note(id === previous.id ? 'Earlier repair' : 'PASS\n' + 'a'.repeat(60000) + '\nPhone check pending');
    await service.tick();
    await createImprovements(deps).tick();
    expect(generate).toHaveBeenCalledTimes(1);
    const input = generate.mock.calls[0][1];
    expect(input.target).toMatchObject({ revision: 2, steps: [{ name: 'Verify', prompt: 'Check it' }] });
    expect(input.evidence.map((e) => e.outcome.revision)).toEqual([1, 2]);
    expect(
      input.chunks
        .filter((c) => c.runId === latest.id)
        .flatMap((c) => c.sources)
        .some((s) => s.id === 'note:1' && s.text.endsWith('Phone check pending')),
    ).toBe(true);
    const [p] = service.proposals();
    expect(p.sourceRevisions).toEqual({ [previous.id]: 1, [latest.id]: 2 });
    for (const o of service.outcomes())
      expect(o.assessment).toMatchObject({ status: 'proposed', proposalId: p.id });
  });

  it('retargets an unpaid historical batch, records unavailable and running, and suppresses an already applied change', async () => {
    const rows = Array.from({ length: 5 }, () => old());
    const { deps, workflow, db } = setup(rows, async () => {
      expect(service.outcomes()[0].assessment.status).toBe('running');
      return { proposal: proposed([rows[0].id]), cost: null };
    });
    workflow.revision = 1;
    const configured = deps.settings;
    deps.settings = () => null;
    await createImprovements(deps).tick();
    expect(createImprovements(deps).outcomes()[0].assessment).toMatchObject({
      status: 'deferred',
      reason: expect.stringMatching(/reviewer/i),
    });
    workflow.revision = 2;
    workflow.nodes[0].prompt = 'Ask for phone evidence';
    deps.settings = configured;
    const service = createImprovements(deps);
    await service.tick();
    expect(service.proposals()).toEqual([]);
    expect(service.outcomes()[0].assessment).toMatchObject({
      status: 'superseded',
      reason: expect.stringMatching(/already/i),
    });
    expect(db.prepare('SELECT count(*) n FROM improvement_jobs').get().n).toBe(1);
  });

  it('does not publish stale results or re-spend a call if the revision changes during generation', async () => {
    const rows = Array.from({ length: 5 }, () => run());
    const { service, workflow } = setup(rows, async () => {
      workflow.revision++;
      return { proposal: proposed([rows[0].id]), cost: null };
    });
    await service.tick();
    await service.tick();
    expect(service.proposals()).toEqual([]);
    expect(service.calls()).toHaveLength(1);
    expect(service.outcomes()[0].assessment.status).toBe('superseded');
  });

  it('distinguishes waiting from assessed and groups duplicate proposals on the current target', async () => {
    const rows = Array.from({ length: 16 }, () => run());
    let i = 0;
    const { service } = setup(rows, async (_, input) =>
      ++i === 3 ? clean() : { proposal: proposed([input.evidence[0].outcome.id]), cost: null },
    );
    for (let j = 0; j < 3; j++) await service.tick();
    expect(service.proposals()).toHaveLength(1);
    const states = service.outcomes().map((o) => o.assessment);
    expect(states.filter((s) => s.status === 'waiting')).toHaveLength(1);
    expect(states.filter((s) => s.status === 'assessed')).toHaveLength(5);
    expect(states.filter((s) => s.proposalId === service.proposals()[0].id)).toHaveLength(10);
  });

  it('shows budget deferral until UTC reset and fails visibly after three controlled attempts on one job', async () => {
    let time = stamp;
    const rows = Array.from({ length: 35 }, () => run());
    const { deps, db } = setup(rows, async () => {
      if (time !== stamp) throw new Error('offline');
      return clean();
    });
    deps.now = () => time;
    const service = createImprovements(deps);
    for (let j = 0; j < 7; j++) await service.tick();
    const reset = '2026-11-20T00:00:00.000Z';
    expect(service.outcomes().filter((o) => o.assessment.status === 'deferred')).toHaveLength(5);
    expect(service.outcomes().find((o) => o.assessment.status === 'deferred').assessment).toMatchObject({
      reason: expect.stringMatching(/budget/i),
      nextAt: reset,
    });
    time = reset;
    for (let j = 0; j < 3; j++) {
      await expect(createImprovements(deps).tick()).rejects.toThrow('offline');
      time = new Date(Date.parse(time) + 180000).toISOString();
    }
    expect(service.outcomes().filter((o) => o.assessment.status === 'failed')).toHaveLength(5);
    expect(db.prepare('SELECT count(*) n FROM improvement_jobs').get().n).toBe(7);
  });

  it('guards learning, assessment, packet and proposal extensions per field', async () => {
    const { validateOutcome, validatePacket, validateProposal, validateDraft } =
      await import('../../shared/workflow-improvements.mjs');
    const rows = Array.from({ length: 5 }, () => run());
    const { service } = setup(rows, async () => ({ proposal: proposed([rows[0].id]), cost: null }));
    await service.tick();
    const o = service.outcomes()[0],
      p = service.proposals()[0];
    for (const [key, values] of Object.entries({
      learning: { taskId: 'bad', candidate: 1, urgent: ['bad'], repeated: -1 },
      assessment: { status: 'bad', reason: null, nextAt: 1, proposalId: 1 },
    }))
      for (const [field, value] of Object.entries(values))
        expect(() => validateOutcome({ ...o, [key]: { ...o[key], [field]: value } }), field).toThrow();
    for (const patch of [
      { id: null, text: 'text' },
      { id: 'event:1', text: null },
    ])
      expect(() => validatePacket({ ...service.packet(o.id), quality: [patch] })).toThrow();
    expect(() => validateProposal({ ...p, sourceRevisions: {} })).toThrow();
    for (const patch of [{ layer: 'bad' }, { mechanism: '' }, { behaviour: null }])
      expect(() => validateDraft({ ...p.draft, ...patch }, p.draft.citations)).toThrow();
  });
});

it('groups recurrent behaviour across revisions, excludes productive loops, and prioritises related urgent work', async () => {
  const { learningBatches } = await import('../pipelines/workflow-learning.js');
  const taskId = randomUUID(),
    candidate = 'a'.repeat(64);
  const item = (flags, urgent = [], repeated = 0) => ({
    ...run(),
    revision: 2,
    flags,
    learning: { taskId, candidate, urgent, repeated },
    steps: [{ name: 'Verify', loops: 1 }],
  });
  const a = item(['productiveLoop']),
    b = item(['productiveLoop']);
  expect(learningBatches([a, b])).toEqual([]);
  const first = { ...item(['cleanCommit']), revision: 1 },
    second = item(['cleanCommit']);
  expect(learningBatches([first, second])).toEqual([[first, second]]);
  expect(learningBatches([item([], [], 1), item([], [], 2)])).toHaveLength(1);
  for (const code of [
    'highRisk',
    'acceptedLimit',
    'escapedDefect',
    'contradictedCompletion',
    'missedReview',
    'proofGap',
  ]) {
    const c = item([], [code]),
      d = item([], [code]);
    expect(learningBatches([c, d])).toEqual([[c, d]]);
  }
});

it('requires current behaviour, layer and mechanism on new proposals and keeps older drafts readable', async () => {
  const { validateDraft } = await import('../../shared/workflow-improvements.mjs');
  const rows = Array.from({ length: 5 }, () => run());
  const legacy = proposed([rows[0].id]);
  for (const k of ['behaviour', 'layer', 'mechanism']) delete legacy[k];
  expect(validateDraft(legacy, legacy.citations)).toBe(legacy);
  const { service } = setup(rows, async () => ({ proposal: legacy, cost: null }));
  await expect(service.tick()).rejects.toThrow(/behaviour|mechanism|layer/);
});

it('checkpoints large workflow packets under the call limit, keeps early drafts private and exposes incomplete coverage', async () => {
  const r = run();
  const calls = [];
  const { deps, service, db } = setup([r], async (_, input) => {
    calls.push(input);
    return { proposal: calls.length === 1 ? proposed([r.id]) : null, cost: null };
  });
  deps.notes.list = () => [
    {
      id: 1,
      status: 'written',
      stepIndex: 0,
      summary: 'Test',
      content: 'A'.repeat(320000) + ' decisive middle ' + 'B'.repeat(320000) + ' Phone check pending',
    },
  ];
  await service.tick();
  expect(service.outcomes()[0].assessment).toMatchObject({
    status: 'scheduled',
    reason: expect.stringMatching(/chunk/i),
  });
  expect(service.proposals()).toEqual([]);
  for (let i = 0; i < 5 && !service.proposals().length; i++) await createImprovements(deps).tick();
  expect(service.proposals()).toHaveLength(1);
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.every((c) => JSON.stringify(c).length < 524288)).toBe(true);
  expect(new Set(calls.map((c) => c.coverage.manifest)).size).toBe(1);
  expect(calls.map((c) => c.coverage.index)).toEqual(calls.map((_, i) => i));
  expect(JSON.stringify(calls)).toContain('decisive middle');
  expect(db.prepare('SELECT count(*) n FROM improvement_jobs').get().n).toBe(1);
});

it('reports team budget separately and rejects stale in-flight evidence', async () => {
  const rows = Array.from({ length: 5 }, () => run());
  const { deps, service } = setup(rows, async (_, input) => {
    if (!input.chunks) return { cost: null };
    deps.notes.list = () => [
      { id: 3, status: 'written', stepIndex: 0, summary: 'Late verdict', content: 'NEEDS FIXES' },
    ];
    return { proposal: proposed([rows[0].id]), cost: null };
  });
  expect(service.teamBudgetReset()).toBeNull();
  for (let i = 0; i < 6; i++) await service.reviewDelivery(workflowId, 2, {}, () => {});
  expect(service.teamBudgetReset()).toBe('2026-11-20T00:00:00.000Z');
  await service.tick();
  expect(service.proposals()).toHaveLength(0);
  expect(service.outcomes()[0].assessment.status).toBe('superseded');
});
it('retains a visible delay when the selected reviewer is unavailable', async () => {
  const rows = Array.from({ length: 5 }, () => run());
  const { deps, service } = setup(rows, vi.fn());
  deps.agentStore.get = () => null;
  await expect(service.tick()).rejects.toThrow(/agent/i);
  expect(service.outcomes()[0].assessment.status).toBe('deferred');
  expect(service.status().configured).toBe(false);
});
it('does not expose raw finding text in cross-project lists', async () => {
  const rows = Array.from({ length: 5 }, () => run({ input: 'Phone evidence is outstanding' }));
  const { service } = setup(rows, async () => ({
    proposal: null,
    cost: null,
    findings: [{ id: rows[0].id, label: 'proofGap', quote: rows[0].input }],
  }));
  await service.tick();
  expect(JSON.stringify(service.outcomes())).not.toContain(rows[0].input);
  expect(service.packet(rows[0].id).finding.quote).toBe(rows[0].input);
});

it('discovers a stranded pre-upgrade signal without re-running a paid batch', async () => {
  const paid = Array.from({ length: 5 }, () => run());
  const later = run({ id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
  const rows = [...paid, later];
  const generate = vi.fn(async () => ({ proposal: null, cost: null }));
  const { db, deps, service, workflow } = setup(rows, generate);
  await service.tick();
  expect(generate).toHaveBeenCalledTimes(1);
  // Simulate the exact pre-upgrade storage format and signatures.
  const { createHash } = await import('node:crypto');
  const legacy = (r) => {
    const { learning, ...old } = r;
    return old;
  };
  const signatures = db.prepare('UPDATE improvement_seen SET signature=? WHERE run=?');
  for (const { id, value } of db.prepare('SELECT * FROM improvement_outcomes').all()) {
    const raw = JSON.stringify(legacy(JSON.parse(value)));
    db.prepare('UPDATE improvement_outcomes SET value=? WHERE id=?').run(raw, id);
    signatures.run(createHash('sha256').update(raw).digest('hex'), id);
  }
  const { members } = db.prepare('SELECT members FROM improvement_jobs').get();
  db.prepare('UPDATE improvement_jobs SET members=?').run(JSON.stringify(JSON.parse(members).map(legacy)));
  workflow.revision++;
  deps.notes.list = () => [
    {
      id: 1,
      stepIndex: 0,
      status: 'written',
      summary: 'Review',
      content: 'x'.repeat(3000) + '\nNEEDS FIXES',
    },
  ];
  const restarted = createImprovements(deps);
  await restarted.tick();
  await restarted.tick();
  expect(generate).toHaveBeenCalledTimes(2);
  expect(generate.mock.calls[1][1].evidence.map((r) => r.outcome.id)).toEqual([later.id]);
  expect(restarted.outcomes().filter((o) => o.assessment.status === 'assessed')).toHaveLength(6);
});

it('invalidates a partially paid batch before calling again when a source changes', async () => {
  const r = run(),
    generate = vi.fn(async () => ({ proposal: null, cost: null }));
  const { deps, service } = setup([r], generate);
  let suffix = 'NEEDS FIXES';
  deps.notes.list = () => [
    { id: 1, status: 'written', stepIndex: 0, summary: 'Test', content: 'x'.repeat(540000) + '\n' + suffix },
  ];
  await service.tick();
  suffix = 'New evidence';
  await service.tick();
  expect(generate).toHaveBeenCalledTimes(1);
  expect(service.calls()).toHaveLength(1);
  expect(service.outcomes()[0].assessment.status).toBe('superseded');
});

describe('A12 later defect signals', () => {
  function fixture() {
    const r = run();
    let links = [];
    const generate = vi.fn(async () => ({ proposal: proposed([r.id]), cost: null }));
    const { deps } = setup([r], generate);
    deps.links = { active: () => links };
    const service = createImprovements(deps);
    const record = {
      id: randomUUID(),
      originRun: r.id,
      sourceRun: randomUUID(),
      findingKey: 'report-schema',
      severity: 'high',
      checkId: 'R1',
      failure: 'Consumer rejected the report',
      proof: 'Reproduced against original',
      cause: 'Incorrect validator',
      phase: null,
      risk: null,
      prevention: 'Test both ends',
      candidateDigest: 'b'.repeat(64),
    };
    function change(after) {
      const before = links;
      links = after;
      service.linkChanged({ originRun: r.id, before, after, record });
    }
    return { r, generate, service, record, change, deps };
  }
  it('restores an already reviewed proof gap without another call after withdrawal', async () => {
    const { service, generate, record, change, deps } = fixture();
    deps.notes.list = () => [
      {
        id: 1,
        status: 'written',
        stepIndex: 0,
        summary: 'Phone check pending',
        content: 'Phone check pending',
      },
    ];
    generate.mockResolvedValueOnce({ proposal: null, cost: null });
    await service.tick();
    expect(generate).toHaveBeenCalledTimes(1);
    change([record]);
    await service.tick();
    expect(generate).toHaveBeenCalledTimes(2);
    change([]);
    await service.tick();
    expect(generate).toHaveBeenCalledTimes(2);
  });
  it('schedules once, supplies a verified later finding and invalidates the dependent proposal on reversal', async () => {
    const { service, generate, record, change, deps } = fixture();
    await service.tick();
    expect(generate).not.toHaveBeenCalled();
    change([record]);
    expect(service.outcomes()[0].assessment.status).toBe('scheduled');
    await service.tick();
    expect(JSON.stringify(generate.mock.calls[0][1].chunks)).toContain('Consumer rejected the report');
    expect(service.outcomes()[0].learning.urgent).toContain('escapedDefect');
    expect(JSON.stringify(service.outcomes())).not.toContain(record.proof);
    await createImprovements(deps).tick();
    expect(generate).toHaveBeenCalledTimes(1);
    const [proposal] = service.proposals();
    change([]);
    expect(service.proposals()[0]).toMatchObject({
      status: 'superseded',
      reason: expect.stringMatching(/reconsider/i),
    });
    expect(() => service.decide(proposal.id, { action: 'approve' })).toThrow();
    await service.tick();
    expect(service.outcomes()[0].learning.urgent).not.toContain('escapedDefect');
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('withdraws a queued signal without spending a call and never publishes a retracted in-flight draft', async () => {
    const { service, generate, record, change } = fixture();
    await service.tick();
    change([record]);
    change([]);
    await service.tick();
    expect(generate).not.toHaveBeenCalled();
    change([record]);
    generate.mockImplementationOnce(async () => {
      change([]);
      return { proposal: proposed([record.originRun]), cost: null };
    });
    await service.tick();
    expect(service.proposals()).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('rejects malformed or repeated active finding identities at storage boundaries', async () => {
    const { validateStoredOutcome } = await import('../../shared/workflow-improvements.mjs');
    const { service } = fixture();
    await service.tick();
    const r = service.outcomes()[0];
    for (const keys of [null, [], [null], ['../private'], ['ok', 'ok']])
      expect(() => validateStoredOutcome({ ...r, escapeKeys: keys })).toThrow();
  });
});

it('counts only pinned completed delivery workflows in the escape denominator', () => {
  const rows = ['report-v1', 'planning-v1', 'delivery-v1', undefined].map((closureCapability) =>
    run({ definition: { ...run().definition, closureCapability } }),
  );
  const { service } = setup(rows, vi.fn());
  expect(rows.filter((r) => service.isDelivery(r.id))).toEqual([rows[2]]);
});

describe('A13 frozen reviewer lifecycle', () => {
  async function fixture(mode) {
    const runs = Array.from({ length: 5 }, () => run());
    const generate = vi.fn(async (_, packet) =>
      packet.cases
        ? benchmarkAnswer(packet, mode)
        : {
            proposal: { ...proposed([runs[0].id]), step: null, kind: 'reviewer', layer: 'reviewer' },
            cost: null,
          },
    );
    const f = setup(runs, generate);
    await f.service.tick();
    return { ...f, runs, generate, id: f.service.proposals()[0].id };
  }
  it.each(['tie', 'unknown'])('never promotes %s even after restart', async (mode) => {
    const { service, deps, id } = await fixture(mode);
    const result = await service.evaluate(id);
    expect(result.passed).toBe(false);
    const resumed = createImprovements(deps);
    expect(resumed.benchmarkRows(result.id)).toEqual(service.benchmarkRows(result.id));
    expect(() => resumed.decide(id, { action: 'approve' }, true)).toThrow(/benchmark/);
  });
  it('rejects training members and equivalent evidence with a new identity before spending', async () => {
    for (const same of [true, false]) {
      const { service, runs, generate, id, db } = await fixture();
      const origin = runs[0];
      const { finding, ...packet } = service.packet(origin.id);
      if (!same) packet.id = randomUUID();
      db.prepare('INSERT INTO improvement_holdouts VALUES(?,?,?)').run(
        packet.id,
        'ordinary',
        JSON.stringify(packet),
      );
      await expect(service.evaluate(id)).rejects.toThrow(/overlap/i);
      expect(generate).toHaveBeenCalledTimes(1);
    }
  });
  it('blocks adoption of a previous pass while a repeat evaluation runs', async () => {
    const { service, id, generate } = await fixture();
    const result = await service.evaluate(id);
    const { validateBenchmark, validateBenchmarkPage } =
      await import('../../client/src/utils/benchmarkResponse.js');
    validateBenchmark(result);
    validateBenchmarkPage(
      {
        data: service.benchmarkRows(result.id),
        page: { currentPage: 0, totalPages: 1, size: 20, totalElements: result.count, hasNextPage: false },
      },
      0,
      '',
    );
    generate.mockImplementationOnce(async (_, packet) => {
      expect(() => service.decide(id, { action: 'approve' }, true)).toThrow(/benchmark/i);
      return benchmarkAnswer(packet);
    });
    expect((await service.evaluate(id)).passed).toBe(true);
  });
  it('rejects a corrupt active delivery policy before calling the model', async () => {
    const { service, id, db } = await fixture();
    db.prepare("UPDATE improvement_rubrics SET delivery=''").run();
    await expect(service.evaluate(id)).rejects.toThrow(/rubric/);
    expect(service.calls()).toHaveLength(1);
  });
  it('rejects leaked synthetic inputs anywhere in proposal training', async () => {
    const { service, id, runs } = await fixture();
    const { benchmarkCases } = await import('../pipelines/benchmark-scoring.js');
    runs[0].input = benchmarkCases[0].evidence;
    await expect(service.evaluate(id)).rejects.toThrow(/overlap/);
  });
  it('rejects changed policy or stored results and never trusts a legacy pass', async () => {
    const { service, id, db } = await fixture();
    const update = db.prepare('UPDATE improvement_proposals SET evaluation=? WHERE id=?');
    update.run(JSON.stringify({ passed: true, count: 2, key: '0'.repeat(64) }), id);
    expect(service.proposals()[0].evaluation.passed).toBe(false);
    const { validateBenchmark } = await import('../../client/src/utils/benchmarkResponse.js');
    validateBenchmark(service.proposals()[0].evaluation);
    const result = await service.evaluate(id);
    db.prepare("UPDATE improvement_rubrics SET instruction='changed'").run();
    expect(service.proposals()[0].evaluation).toMatchObject({ passed: false, stale: true });
    expect(() => service.decide(id, { action: 'approve' }, true)).toThrow(/benchmark/);
    expect(() => service.benchmarkRows(randomUUID())).toThrow(expect.objectContaining({ status: 404 }));
    db.prepare("UPDATE improvement_benchmarks SET body=json_remove(body,'$.cases[0].checkId')").run();
    expect(() => service.benchmarkRows(result.id)).toThrow();
  });
  it('accounts failed calls, does not publish malformed outputs or rerun concurrent evaluations', async () => {
    const { service, id, generate } = await fixture();
    generate.mockImplementationOnce(async () => {
      await expect(service.evaluate(id)).rejects.toThrow(/progress/i);
      return { answers: [], labels: [], cost: 1 };
    });
    await expect(service.evaluate(id)).rejects.toThrow(/answer/i);
    expect(service.calls().some((c) => c.status === 'failed' && c.cost === 1)).toBe(true);
    expect(service.proposals()[0].evaluation).toBeNull();
  });
  it('checks both budgets before spending and refuses policy drift during a call', async () => {
    const { service, id, generate } = await fixture();
    generate.mockImplementationOnce(async (_, packet) => {
      service.configure({ revision: 0, agentId: '11111111-1111-4111-8111-111111111111', effort: 'low' });
      return benchmarkAnswer(packet);
    });
    await expect(service.evaluate(id)).rejects.toThrow(/changed/i);
    expect(generate).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) await service.reviewDelivery(workflowId, 2, {}, () => {});
    await expect(service.evaluate(id)).rejects.toThrow(/budget/i);
    expect(generate).toHaveBeenCalledTimes(7);
  });
});

it('carries a measured target into review, tests the proposed prompt and applies only that evidence', async () => {
  const rows = Array.from({ length: 5 }, () => run());
  const generate = vi.fn(async () => ({ proposal: proposed([rows[0].id]), cost: null }));
  const { deps, db, workflow, service } = setup(rows, generate);
  const kaizen = { bottleneck: 'Repeated loops', hypothesis: 'Check earlier', target: 'Reduce loops' };
  deps.performance = () => ({ groups: [{ card: { workflowId, revision: 2, purpose: 'work', kaizen } }] });
  await service.tick();
  expect(generate.mock.calls[0][1].kaizen).toEqual(kaizen);
  const { createWorkflowExperiments } = await import('../pipelines/workflow-experiments.js');
  const agentId = randomUUID();
  const cases = ['regression', 'holdout', 'adversarial', 'control', 'control'].map((category, i) => ({
    category,
    caseId: randomUUID(),
    index: i,
  }));
  const execute = vi.fn(async ({ workflow: w }) => ({
    status: 'passed',
    reason: 'checks passed',
    activeMs: 100,
    loops: w.nodes[0].prompt === 'Check it' ? 2 : 1,
    launches: 1,
    proofGaps: 0,
    missingFinalNotes: 0,
    checks: [{ id: 'build', passed: true }],
  }));
  const engine = createWorkflowExperiments({
    db,
    workflows: deps.workflows,
    agents: { get: () => ({ id: agentId, name: 'Agent' }) },
    cases: {
      get: (id) => ({
        id,
        name: 'Test',
        state: 'ready',
        manifest: {
          sourceCommit: String(cases.find((c) => c.caseId === id).index).repeat(40),
          checks: [{ id: 'build' }],
        },
      }),
    },
    proposals: service.proposals,
    execute,
    incompatibility: () => null,
    busy: () => false,
    interrupt: vi.fn(),
    now: deps.now,
  });
  deps.requireWorkflowExperiment = engine.requirePassed;
  await engine.tick();
  expect(execute).not.toHaveBeenCalled();
  engine.configure({
    workflowId,
    revision: 2,
    agentId,
    version: 0,
    dailyLimit: 10,
    cases: cases.map(({ caseId, category }) => ({ caseId, category })),
  });
  for (let i = 0; i < 10; i++) await engine.tick();
  expect(workflow.revision).toBe(2);
  const [trial] = engine.list();
  expect(trial.verdict).toBe('recommend');
  service.decide(trial.proposalId, { action: 'approve' }, true, trial.id);
  expect(workflow.revision).toBe(3);
  expect(workflow.nodes[0].prompt).toBe(trial.after);
  expect(service.proposals()[0].status).toBe('applied');
  expect(engine.planIssue(workflowId)).toMatch(/revision/);
  deps.experimentHistory = engine.list;
  for (let i = 0; i < 5; i++) {
    const r = run({ definition: { ...rows[0].definition, workflowRevision: 3 } });
    rows.push(r);
    db.prepare('INSERT INTO pipeline_runs(id,status,updated_at,current_step_index) VALUES(?,?,?,0)').run(
      r.id,
      r.status,
      r.updatedAt,
    );
  }
  generate.mockResolvedValueOnce({ proposal: null, cost: null });
  await service.tick();
  expect(generate.mock.calls[1][1].feedback[0].experiment).toEqual({
    verdict: 'recommend',
    pairs: 5,
    current: 10,
    candidate: 5,
  });
  expect(generate.mock.calls[1][1].kaizen).toBeUndefined();
  expect(service.proposals()[0].result.afterIds).toHaveLength(5);
  db.close();
});
