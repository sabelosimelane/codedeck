import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { createSettingsStore } from '../pipelines/settings-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createRequestStore } from '../pipelines/request-store.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import {
  createRoleStore,
  createTeamStore,
  createTemplateStore,
  createStepPresetStore,
} from '../pipelines/library-store.js';
import { BUILT_IN_ROLES } from '../../shared/workflow-templates.mjs';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createImprovements } from '../pipelines/improvements.js';
import { createPipelinesRouter } from '../routes/pipelines.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { OWN_REPOSITORY } from './helpers/task-state.js';

const TIMEOUTS = {
  agentReadySeconds: 120,
  resetSettleSeconds: 15,
  finalSignalIdleSeconds: 24,
  lostPromptSeconds: 30,
  stallWarningMinutes: 15,
};

const base = '/api/pipelines';
const cleanup = [];
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn());
});
const PROJECT = {
  name: 'Demo',
  path: '/tmp/demo-git',
  host: 'local',
  repositories: [],
};

function agentBody() {
  return {
    name: 'codex-sol-high',
    launchCommand: 'codex --model gpt-5',
    resetCommand: '/clear',
  };
}

function node() {
  return {
    name: 'Develop',
    role: 'Developer',
    prompt: 'Implement {input}',
    repeat: { mode: 'once' },
  };
}

async function setup(runClock, performanceMonitor, extra = {}) {
  const db = new Database(':memory:');
  cleanup.push(() => db.close());

  const agentStore = createAgentStore(db);
  const workflowStore = createWorkflowStore(db);
  const settingsStore = createSettingsStore(db);
  const runStore = createRunStore(db, { now: runClock });
  const decisionStore = createDecisionStore(db);
  const noteStore = createNoteStore(db);
  const reviewStore = createReviewStore(db);
  const answerStore = createAnswerStore(db);
  const templateStore = createTemplateStore(db);
  const stepPresetStore = createStepPresetStore(db);
  const taskStore = createTaskStore(db);
  const taskService = {
    async plan({ project, title, titleSource }) {
      const id = randomUUID();
      const worktreePath = '/tmp/worktrees/codedeck-task';
      const branch = 'task/test';
      return {
        id,
        project,
        projectPath: PROJECT.path,
        title: title.trim(),
        titleSource,
        folder: null,
        homePath: '/tmp/codedeck',
        worktreePath,
        branch,
        baseBranch: 'main',
        worktrees: [
          {
            repository: 'codedeck',
            repositoryPath: null,
            checkoutPath: PROJECT.path,
            homePath: '/tmp/codedeck',
            worktreePath,
            branch,
            baseBranch: 'main',
          },
        ],
      };
    },
    createPlanned: vi.fn(async (planned) =>
      taskStore.create({
        ...OWN_REPOSITORY,
        id: planned.id,
        project: planned.project,
        title: planned.title,
        titleSource: planned.titleSource,
        worktreePath: planned.worktreePath,
        branch: planned.branch,
        baseBranch: planned.baseBranch,
        baseCommit: 'c'.repeat(40),
      }),
    ),
  };

  const app = express();
  const roleStore = createRoleStore(db);
  for (const role of BUILT_IN_ROLES) roleStore.ensureRole(role.name, role.description);
  const router = createPipelinesRouter({
    db,
    phaseRoundStore: createPhaseRoundStore(db),
    agentStore,
    roleStore,
    workflowStore,
    settingsStore,
    runStore,
    requestStore: createRequestStore(db),
    decisionStore,
    noteStore,
    reviewStore,
    answerStore,
    teamStore: createTeamStore(db),
    templateStore,
    stepPresetStore,
    taskStore,
    taskService,
    findProject: (name) => (name === PROJECT.name ? PROJECT : null),
    engine: { start: vi.fn() },
    closeRunTerminals: vi.fn(),
    preflight: async () => ({
      eligible: true,
      reasons: [],
      branch: 'main',
      head: 'a'.repeat(40),
      dirty: false,
    }),
    sourceIdentity: async () => ({ head: 'a'.repeat(40), changes: 'b'.repeat(64) }),
    dependencyFs: {
      async lstat(file) {
        if (file.endsWith('.json')) throw Object.assign(new Error('Missing manifest'), { code: 'ENOENT' });
        return { isSymbolicLink: () => false, isFile: () => true, nlink: 1, size: 4 };
      },
      async realpath(file) {
        return file;
      },
      async readFile() {
        return Buffer.from('demo');
      },
    },

    resolveHomeRepoPath: async () => '/tmp/codedeck',
    scheduleStart: vi.fn(),
    improvements: { performanceMonitor, ...extra },
  });
  app.use(router);
  return {
    app: await loopbackTestServer(app),
    db,
    agentStore,
    workflowStore,
    settingsStore,
    runStore,
    decisionStore,
    noteStore,
    reviewStore,
    answerStore,
    taskStore,
  };
}
async function seedReady(ctx) {
  const agent = ctx.agentStore.create(agentBody());
  ctx.settingsStore.update({
    setupAgentId: agent.id,
    setupEffort: null,
    defaultBaseBranch: null,
    timeouts: TIMEOUTS,
    revision: 1,
  });
  const workflow = ctx.workflowStore.create({
    name: 'Feature',
    agentsDecide: false,
    nodes: [node()],
  });
  const team = createTeamStore(ctx.db).create({
    name: 'Feature team',
    members: BUILT_IN_ROLES.map((role) => ({ role: role.name, agentId: agent.id })),
  });
  return { agent, workflow, team };
}

describe('workflow performance', () => {
  const path = base + '/improvements/performance';
  it('requires canonical UTC period filters and echoes a period on both resources', async () => {
    const ctx = await monitorFixture();
    const { app, performanceMonitor: monitor } = ctx;
    const { workflow } = await seedReady(ctx);
    const urls = [path, path + '/runs?workflowId=' + workflow.id + '&revision=1&purpose=work'];
    for (const url of urls) await request(app).get(url).query({ from: '2026-01-01T00:00:00.000Z' }).expect(503);
    monitor.refresh();
    for (const url of urls) {
      const plain = await request(app).get(url).expect(200);
      expect(plain.body).not.toHaveProperty('period');
      const dated = await request(app).get(url).query({ from: '2026-01-01T00:00:00.000Z' }).expect(200);
      expect(dated.body.period).toEqual({ from: '2026-01-01T00:00:00.000Z', to: null });
      if (url.includes('/runs')) expect(dated.body.data).toEqual([]);
      else expect(dated.body.data.every((card) => card.total === 0)).toBe(true);
      for (const from of ['', 'null', '2026-02-31T00:00:00.000Z', '2026-01-01', '2026-01-01T02:00:00.000+02:00']) {
        const bad = await request(app).get(url).query({ from }).expect(400);
        expect(bad.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'from' })]));
        expect(bad.body.traceId).toBe(bad.headers['x-trace-id']);
        expect(bad.text).not.toContain(from || 'impossible value');
      }
      for (const to of ['', 'null', '2026-02-31T00:00:00.000Z', '2026-01-01', '2026-01-01T02:00:00.000+02:00']) {
        const bad = await request(app).get(url).query({ to }).expect(400);
        expect(bad.body.errors.map((error) => error.field)).toContain('to');
        expect(bad.body.traceId).toBe(bad.headers['x-trace-id']);
        expect(bad.text).not.toContain(to || 'impossible value');
      }
      const array = await request(app).get(url).query({ from: ['a', 'b'] }).expect(400);
      expect(array.body.errors.map((error) => error.field)).toContain('from');
      const toArray = await request(app).get(url).query({ to: ['a', 'b'] }).expect(400);
      expect(toArray.body.errors.map((error) => error.field)).toContain('to');
      const multiple = await request(app).get(url).query({ from: 'invalid', to: 'invalid', page: '-1' }).expect(400);
      expect(multiple.body.errors.map((error) => error.field).sort()).toEqual(['from', 'page', 'to']);
      const same = await request(app).get(url).query({ from: '2026-01-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' }).expect(400);
      expect(same.body.errors.map((error) => error.field)).toContain('to');
      await request(app).get(url).query({ from: '9999-01-01T00:00:00.000Z', to: '+010000-01-01T00:00:00.000Z' }).expect(200);
    }
  });

  it('returns the runs last updated in the period, with its start included and its end not', async () => {
    const ctx = await monitorFixture();
    const { app, performanceMonitor: monitor, advance, runStore } = ctx;
    const { workflow, team } = await seedReady(ctx);
    const body = { requestId: randomUUID(), teamId: team.id, workflowId: workflow.id, project: 'Demo', input: 'Sample' };
    const { id } = (await request(app).post(base + '/runs').send(body).expect(201)).body;
    const at = runStore.get(id).updatedAt;
    const later = new Date(Date.parse(at) + 1).toISOString();
    advance(60000);
    monitor.refresh();
    const runs = path + '/runs?workflowId=' + workflow.id + '&revision=1&purpose=work';
    for (const [query, expected] of [
      [{ from: at }, 1],
      [{ from: at, to: later }, 1],
      [{ from: later }, 0],
      [{ to: at }, 0],
      [{ to: later }, 1],
    ]) {
      const period = { from: null, to: null, ...query };
      const listed = (await request(app).get(runs).query(query).expect(200)).body;
      expect(listed).toMatchObject({ period, page: { totalElements: expected } });
      expect(listed.data.map((run) => run.id)).toEqual(expected ? [id] : []);
      const { body: cards } = await request(app).get(path).query({ ...query, workflowId: workflow.id }).expect(200);
      expect(cards).toMatchObject({ period, data: [{ revision: 1, total: expected }] });
    }
  });
  async function monitorFixture() {
    const { createPerformanceMonitor } = await import('../pipelines/performance-monitor.js');
    const { createQualityLinks } = await import('../pipelines/quality-links.js');
    let time = Date.parse('2026-01-01T00:00:00Z');
    const now = () => new Date(time).toISOString();
    const performanceMonitor = {};
    const ctx = await setup(now, performanceMonitor);
    const deps = { db: ctx.db, runs: ctx.runStore, workflows: ctx.workflowStore, now };
    const links = createQualityLinks(deps);
    const improvements = createImprovements({
      ...deps,
      links,
      notes: ctx.noteStore,
      answers: ctx.answerStore,
      reviews: ctx.reviewStore,
      tasks: ctx.taskStore,
      decisions: ctx.decisionStore,
      settings: () => null,
      agentStore: ctx.agentStore,
      generate: vi.fn(),
    });
    const health = vi.fn(() => ({ stalled: false, noProgress: false }));
    Object.assign(performanceMonitor, createPerformanceMonitor({ ...deps, links, health }));
    return {
      ...ctx,
      health,
      performanceMonitor,
      improvements,
      advance: (ms) => {
        time += ms;
      },
      now,
    };
  }

  it('compares settled workflow instances with the recorded participants of that revision only', async () => {
    const ctx = await monitorFixture();
    const { app, performanceMonitor: monitor, runStore, advance, now } = ctx;
    const { workflow, team } = await seedReady(ctx);
    const query = { workflowId: workflow.id, revision: 1, purpose: 'work' };
    const { body } = await request(app).post(base + '/runs').send({
      requestId: randomUUID(), teamId: team.id, workflowId: workflow.id, project: 'Demo', input: 'Private text',
    }).expect(201);
    const run = runStore.get(body.id);
    const steps = run.steps.map(step => ({ ...step, status: 'running', attempt: 1 }));
    advance(1000);
    const current = runStore.update(run.id, { currentStepIndex: steps.length - 1, status: 'running', steps });
    runStore.recordAttempt(current);
    monitor.refresh();
    expect(monitor.components(query).data).toEqual([]);
    advance(3000);
    runStore.update(run.id, { status: 'error', error: 'Private text', finishedAt: now() });
    monitor.refresh();
    const result = monitor.components(query);
    expect(result.asOf).toBe(now());
    expect(result.data.map(row => row.kind).sort()).toEqual(['agent', 'run', 'step', 'team', 'workflow']);
    for (const row of result.data) {
      expect(row).toMatchObject({ settled: 1, errors: 1, completed: 0, medianActiveMs: 3000, runIds: [run.id] });
    }
    expect(JSON.stringify(result)).not.toContain('Private text');
    const response = await request(app).get(path + '/components')
      .query({ ...query, runId: run.id, kind: 'team' }).expect(200);
    expect(response.body.data).toEqual(result.data.filter(row => row.kind === 'team'));
    expect(response.body.page.totalElements).toBe(1);
    expect(monitor.components({ ...query, runId: randomUUID() }).data).toEqual([]);
    expect(monitor.components({ ...query, runId: run.id }).data).toEqual(result.data);
    expect(monitor.components({ ...query, purpose: 'eval' }).data).toEqual([]);
    expect(monitor.components({ ...query, revision: 2 }).data).toEqual([]);
    advance(500);
    runStore.update(run.id, { status: 'running', error: null, finishedAt: null });
    expect(monitor.components(query)).toBeNull();
  });

  it('observes without a page open, refreshes a resumed run in place and joins current evidence', async () => {
    const ctx = await monitorFixture();
    const { app, performanceMonitor: monitor, runStore, advance, now, improvements } = ctx;
    const { workflow, team } = await seedReady(ctx);
    const query = { workflowId: workflow.id, revision: 1, purpose: 'work' };
    const posted = await request(app)
      .post(base + '/runs')
      .send({
        requestId: randomUUID(),
        teamId: team.id,
        workflowId: workflow.id,
        project: 'Demo',
        input: 'Private test description',
      })
      .expect(201);
    const id = posted.body.id;
    advance(1000);
    runStore.update(id, { status: 'running' });
    advance(5000);
    monitor.refresh();
    const pinned = await request(app).get(path).query({ runId: id }).expect(200);
    expect(pinned.body.data).toMatchObject([
      { ...query, kaizen: { verdict: 'baseline', previousRevision: null, escapes: 0, loopRounds: 0 } },
    ]);
    expect((await request(app).get(path).query({ runId: randomUUID() }).expect(200)).body.data).toEqual([]);
    expect(
      (await request(app).get(path).query({ runId: id, purpose: 'eval' }).expect(200)).body.data,
    ).toEqual([]);
    for (const scope of ['', 'null', '<script>', '1 OR 1=1', 'x'.repeat(500)]) {
      const bad = await request(app).get(path).query({ scope }).expect(400);
      expect(bad.body).toMatchObject({ traceId: expect.any(String), errors: [{ field: 'scope' }] });
    }
    const current = await request(app).get(path).query({ scope: 'current' }).expect(200);
    expect(current.body).toMatchObject({
      page: { totalElements: 1 },
      data: [{ currentRevision: true, incidents: [] }],
    });
    expect((await request(app).get(path).query({ scope: 'history' }).expect(200)).body.data).toEqual([]);
    for (const key of ['stalled', 'noProgress']) {
      ctx.health.mockReturnValueOnce({ stalled: false, noProgress: false, [key]: null });
      expect(() => monitor.refresh()).toThrow(key);
      await request(app).get(path).expect(503);
    }
    ctx.health.mockReturnValueOnce({ stalled: true, noProgress: false });
    monitor.refresh();
    const alert = await request(app).get(path).query({ scope: 'current' }).expect(200);
    expect(alert.body.data[0].incidents).toMatchObject([
      { runId: id, step: expect.any(String), reason: expect.stringContaining('screen'), live: true },
    ]);
    monitor.refresh();
    expect(monitor.read().groups[0].card.incidents).toEqual([]);
    const initial = monitor.read();
    expect(initial.groups[0].runs[0]).toMatchObject({ id, activeMs: 5000, quality: 'open', window: 'other' });
    runStore.update(id, { status: 'stopped', stopReason: 'user', finishedAt: now() });
    monitor.refresh();
    expect(monitor.read().groups[0].card).toMatchObject({ userStops: 1, settled: 0 });
    advance(4000);
    runStore.update(id, { status: 'running', stopReason: null, finishedAt: null });
    advance(1000);
    runStore.update(id, {
      status: 'complete',
      finishedAt: now(),
      steps: runStore.get(id).steps.map((step) => ({ ...step, status: 'complete' })),
    });
    await improvements.tick();
    monitor.refresh();
    const page = await request(app).get(path).query(query).expect(200);
    expect(page.body).toMatchObject({
      asOf: now(),
      page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false },
      data: [
        {
          ...query,
          total: 1,
          completed: 1,
          timed: 1,
          medianActiveMs: 6000,
          medianWaitMs: 0,
          unknown: 1,
          verified: 0,
        },
      ],
    });
    const evidence = await request(app)
      .get(path + '/runs')
      .query(query)
      .expect(200);
    expect(evidence.body.data).toMatchObject([{ id, quality: 'unknown', window: 'current', activeMs: 6000 }]);
    expect(evidence.text).not.toContain('Private test description');
    const value = JSON.parse(
      ctx.db.prepare('SELECT value FROM improvement_outcomes WHERE id=?').get(id).value,
    );
    value.learning.urgent = ['escapedDefect'];
    ctx.db
      .prepare('INSERT OR REPLACE INTO improvement_outcomes VALUES(?,?,?)')
      .run(id, now(), JSON.stringify(value));
    monitor.refresh();
    expect(monitor.read().groups[0].card).toMatchObject({ risks: 1, level: 'action' });
    expect(initial.groups[0].runs[0].quality).toBe('open');
    const replace = ctx.db.prepare('INSERT OR REPLACE INTO improvement_outcomes VALUES(?,?,?)');
    replace.run(id, now(), JSON.stringify({ ...value, id: randomUUID() }));
    expect(() => monitor.refresh()).toThrow(/outcome identity/);
    expect(monitor.read()).toBeNull();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const unavailable = await request(app).get(path).expect(503);
      expect(unavailable.body.traceId).toBe(unavailable.headers['x-trace-id']);
      expect(unavailable.body.message).not.toContain(id);
    } finally {
      errorLog.mockRestore();
    }
    replace.run(id, now(), JSON.stringify(value));
    monitor.refresh();
    expect(monitor.read().groups[0].card.risks).toBe(1);
  });

  it('serves stable pages, filters and empty results for both resources', async () => {
    const ctx = await monitorFixture();
    const { app, performanceMonitor: monitor } = ctx;
    const { workflow } = await seedReady(ctx);
    ctx.workflowStore.create({ name: 'Alpha', agentsDecide: false, nodes: [node()] });
    monitor.refresh();
    const first = await request(app)
      .get(path + '?sort=name,asc&size=1')
      .expect(200);
    expect(first.body.page).toEqual({
      currentPage: 0,
      size: 1,
      totalElements: 2,
      totalPages: 2,
      hasNextPage: true,
    });
    expect(first.body.data[0]).toMatchObject({ name: 'Alpha', total: 0 });
    const second = await request(app)
      .get(path + '?sort=name,asc&size=1&page=1')
      .expect(200);
    expect(second.body.data[0].workflowId).toBe(workflow.id);
    for (const url of [path, path + '/runs']) {
      const empty = await request(app)
        .get(url)
        .query({
          page: 100000,
          size: 100,
          workflowId: workflow.id,
          revision: Number.MAX_SAFE_INTEGER,
          purpose: 'eval',
        })
        .expect(200);
      expect(empty.body).toMatchObject({ data: [], page: { totalElements: 0, hasNextPage: false } });
    }
    expect(
      (
        await request(app)
          .get(path + '?level=action')
          .expect(200)
      ).body.data,
    ).toEqual([]);
  });

  it('filters deferred completions separately from action items on repeated reads', async () => {
    const { app, performanceMonitor } = await monitorFixture();
    const groups = ['deferred', 'action'].map((level, i) => ({
      card: { workflowId: randomUUID(), revision: 1, purpose: 'work', name: 'Build ' + i, level },
      runs: [],
    }));
    vi.spyOn(performanceMonitor, 'read').mockReturnValue({ asOf: new Date().toISOString(), groups });
    const get = () => request(app).get(path).query({ level: 'deferred' }).expect(200);
    const [first, second] = await Promise.all([get(), get()]);
    expect(first.body).toMatchObject({
      data: [groups[0].card],
      page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false },
    });
    expect(second.body).toEqual(first.body);
    expect((await request(app).get(path).expect(200)).body.data.map((c) => c.level)).toEqual([
      'action',
      'deferred',
    ]);
  });

  it('collects filter errors, protects the query boundary and returns traced problem details', async () => {
    const { app, performanceMonitor } = await monitorFixture();
    performanceMonitor.refresh();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const url of [path, path + '/runs']) {
        for (const query of [
          { page: -1, size: 0, sort: 'bad', revision: 0, purpose: '<script>', workflowId: "1' OR 1" },
          {
            page: 100001,
            size: 101,
            sort: 'id,other',
            revision: '9007199254740992',
            purpose: '',
            workflowId: '',
          },
          { page: '', size: '2.5', sort: '', revision: 'abc', purpose: ['eval', 'work'], workflowId: 'null' },
        ]) {
          const res = await request(app).get(url).query(query).expect(400);
          expect(res.type).toBe('application/problem+json');
          expect(res.body.traceId).toBe(res.headers['x-trace-id']);
          expect(res.body.errors.map((e) => e.field).sort()).toEqual(Object.keys(query).sort());
          expect(res.text).not.toContain('<script>');
        }
        await request(app).get(url).set('Content-Type', 'application/json').send('{').expect(400);
      }
      for (const runId of ['', 'null', '<script>', [randomUUID(), randomUUID()]]) {
        const invalid = await request(app).get(path).query({ runId }).expect(400);
        expect(invalid.body.errors[0].field).toBe('runId');
        expect(invalid.body.traceId).toBeTruthy();
      }
      const missing = await request(app)
        .get(path + '/runs')
        .expect(400);
      expect(missing.body.errors.map((e) => e.field).sort()).toEqual(['purpose', 'revision', 'workflowId']);
      for (const level of ['purple', '', 'deferred<script>', ['deferred', 'action']]) {
        const invalid = await request(app).get(path).query({ level }).expect(400);
        expect(invalid.body.errors).toEqual(
          expect.arrayContaining([expect.objectContaining({ field: 'level' })]),
        );
        expect(invalid.body.traceId).toBe(invalid.headers['x-trace-id']);
      }
      await request(app)
        .get(path + '?extra=value')
        .expect(400);
      expect(warn.mock.calls.flat().join(' ')).not.toContain('<script>');
    } finally {
      warn.mockRestore();
    }
  });
});

it('pages experiment evidence and validated cases, pins owner plans and binds approval to one test', async () => {
  const workflowId = randomUUID(),
    proposalId = randomUUID(),
    id = randomUUID();
  const path = base + '/improvements/experiments';
  const plan = {
    workflowId,
    agentId: randomUUID(),
    revision: 2,
    version: 0,
    dailyLimit: 12,
    cases: ['control', 'control', 'holdout', 'regression', 'adversarial'].map((category) => ({
      category,
      caseId: randomUUID(),
    })),
  };
  const row = { id: randomUUID(), name: 'Build', role: 'Dev', project: 'Demo', revision: 1 };
  const owner = { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' };
  const decide = vi.fn(),
    retry = vi.fn();
  const experiments = {
    list: () => [],
    configure: vi.fn((input) => ({ ...input, version: 1 })),
    plan: () => null,
    planIssue: () => null,
    retry,
  };
  const { app } = await setup(() => new Date().toISOString(), null, {
    experiments,
    decide,
    experimentCases: () => [row],
  });
  expect(
    (
      await request(app)
        .get(path + '?workflowId=' + workflowId)
        .expect(200)
    ).body.page.totalElements,
  ).toBe(0);
  expect(
    (
      await request(app)
        .get(path + '/cases?size=1&role=Dev')
        .expect(200)
    ).body.data,
  ).toEqual([row]);
  for (const bad of ['?status=oops', '?proposalId=no', '?sort=x,desc', '/cases?page=-1', '/plan/invalid']) {
    expect(
      (
        await request(app)
          .get(path + bad)
          .expect(400)
      ).body.traceId,
    ).toBeTruthy();
  }
  const url = path + '/plan/' + workflowId;
  expect((await request(app).get(url).expect(200)).body.plan).toBeNull();
  await request(app).put(url).send(plan).expect(403);
  for (const patch of [{ dailyLimit: -1 }, { workflowId: randomUUID() }, { extra: true }]) {
    await request(app)
      .put(url)
      .set(owner)
      .send({ ...plan, ...patch })
      .expect(400);
  }
  const invalid = await request(app)
    .put(url)
    .set(owner)
    .send({ ...plan, dailyLimit: 41, version: -1, agentId: '<script>bad</script>' })
    .expect(400);
  expect(invalid.body.errors.map((e) => e.field).sort()).toEqual(['agentId', 'dailyLimit', 'version']);
  expect(JSON.stringify(invalid.body)).not.toContain('<script>');
  expect(experiments.configure).not.toHaveBeenCalled();
  expect((await request(app).put(url).set(owner).send(plan).expect(200)).body.plan.version).toBe(1);
  for (const verb of ['retry', 'approve']) {
    const action = path + '/' + id + '/' + verb;
    await request(app).post(action).send({ proposalId }).expect(403);
    await request(app).post(action).set(owner).send({ proposalId, passed: true }).expect(400);
    await request(app).post(action).set(owner).send({ proposalId }).expect(200);
  }
  expect(retry).toHaveBeenCalledWith(proposalId, id);
  expect(decide).toHaveBeenCalledExactlyOnceWith(proposalId, { action: 'approve' }, true, id);
});
