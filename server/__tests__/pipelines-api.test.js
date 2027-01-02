import { applyEvent, computeActions } from '../pipelines/run-machine.js';
import { buildTemplateDraft } from '../../shared/workflow-templates.mjs';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import supertest from 'supertest';
import { closeSync, existsSync, fstatSync, mkdtempSync, mkdirSync, openSync, promises as fsPromises, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { createSettingsStore } from '../pipelines/settings-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createRequestStore, serializeStartParams } from '../pipelines/request-store.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createTaskService, TaskError } from '../tasks/task-service.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createRoleStore, createTeamStore, createTemplateStore, createStepPresetStore } from '../pipelines/library-store.js';
import { BUILT_IN_ROLES } from '../../shared/workflow-templates.mjs';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createTeamObservations } from '../pipelines/team-observations.js';
import { createTeamTrials } from '../pipelines/team-trials.js';
import { createImprovements } from '../pipelines/improvements.js';
import { createPipelinesRouter } from '../routes/pipelines.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { setTaskState, OWN_REPOSITORY } from './helpers/task-state.js';
import { buildStepGuidance } from '../pipelines/step-guidance.js';
import { GUIDANCE_MAX } from '../terminal-workflow.js';
import { create as createRunWorktree, planNames as realPlanNames } from '../pipelines/run-worktree.js';
import { AttachmentPublishError, publishAttachmentBatch } from '../pipelines/attachment-publisher.js';
import { reconcileAttachmentStarts } from '../pipelines/attachment-reconcile.js';

const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };

const base = '/api/pipelines';
const cleanup = [];
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); });
const fixtureTeams = new WeakMap();

function request(app) {
  const api = supertest(app);
  const post = api.post.bind(api);
  api.post = url => {
    const req = post(url);
    if (url !== `${base}/runs`) return req;
    const send = req.send.bind(req);
    req.send = body => {
      const teamId = fixtureTeams.get(app);
      return teamId && body && !Array.isArray(body) && typeof body === 'object' && !Object.hasOwn(body, 'teamId')
        ? send({ teamId, ...body }) : send(body);
    };
    const field = req.field.bind(req);
    req.field = (name, value) => {
      const teamId = fixtureTeams.get(app);
      if (name === 'run' && teamId && typeof value === 'string') {
        const body = JSON.parse(value);
        if (!Object.hasOwn(body, 'teamId')) value = JSON.stringify({ teamId, ...body });
      }
      return field(name, value);
    };
    return req;
  };
  return api;
}

const PROJECT = {
  name: 'Demo',
  path: '/tmp/demo-git',
  host: 'local',
  repositories: [],
};

function agentBody(overrides = {}) {
  return {
    name: 'codex-sol-high',
    launchCommand: 'codex --model gpt-5',
    resetCommand: '/clear',
    ...overrides,
  };
}

function node(agentId, overrides = {}) {
  return {
    name: 'Develop',
    role: 'Developer',
    prompt: 'Implement {input}',
    repeat: { mode: 'once' },
    ...overrides,
  };
}

async function setup(overrides = {}) {
  if (overrides.routerDeps?.progressReader) {
    const originalRead = overrides.routerDeps.progressReader.read;
    overrides = { ...overrides, routerDeps: { ...overrides.routerDeps, progressReader: {
      worktreeExists: async () => true,
      read: async args => {
        const progress = await originalRead(args);
        const phases = progress.phaseCount === null ? null : Array.from({ length: progress.phaseCount }, (_, index) => ({
          number: index + 1, position: index + 1, title: index === 0 ? progress.phase?.title ?? '' : '',
          tasksDone: index === 0 ? progress.phase?.tasksDone ?? 0 : 0,
          tasksTotal: index === 0 ? progress.phase?.tasksTotal ?? 0 : 0,
        }));
        return { ...progress, phases, tasksDone: progress.phase?.tasksDone ?? null, tasksTotal: progress.phase?.tasksTotal ?? null };
      },
    } } };
  }
  const db = new Database(overrides.databasePath ?? ':memory:');
  cleanup.push(() => db.close());

  const agentStore = createAgentStore(db);
  const workflowStore = createWorkflowStore(db);
  const settingsStore = createSettingsStore(db);
  const runStore = createRunStore(db, { now: overrides.runClock });
  const decisionStore = createDecisionStore(db);
  const noteStore = createNoteStore(db);
  const reviewStore = createReviewStore(db);
  const answerStore = createAnswerStore(db);
  const templateStore = createTemplateStore(db);
  const stepPresetStore = createStepPresetStore(db);

  const engineStarts = [];
  const engine = {
    start: vi.fn(runId => {
      engineStarts.push(runId);
      return Promise.resolve();
    }),
    stop: vi.fn(async runId => {
      const run = runStore.get(runId);
      if (!run) throw new Error(`pipeline run ${runId}: not found`);
      if (run.status === 'stopped') return run;
      if (!['pending', 'running', 'needs_input', 'limit_paused', 'interrupted'].includes(run.status)) {
        const err = new Error(`Action stop is not allowed in status ${run.status}`);
        err.code = 'ACTION_REFUSED';
        throw err;
      }
      return runStore.update(runId, {
        status: 'stopped',
        stopReason: 'user',
        error: null,
        finishedAt: new Date().toISOString(),
      });
    }),
    resume: vi.fn(async runId => {
      const run = runStore.get(runId);
      if (!run) throw new Error(`pipeline run ${runId}: not found`);
      if (!['interrupted', 'stopped', 'error'].includes(run.status)
        || !['not_created', 'present'].includes(run.worktreeState)) {
        const err = new Error(`Action resume is not allowed in status ${run.status}`);
        err.code = 'ACTION_REFUSED';
        throw err;
      }
      if (run.worktreeState === 'present' && overrides.resumeWorktreeMissing) {
        const err = new Error('The worktree directory is missing');
        err.code = 'WORKTREE_MISSING';
        throw err;
      }
      return runStore.update(runId, {
        status: 'running',
        stopReason: null,
        error: null,
        finishedAt: null,
        steps: run.steps.map((step, index) => (
          index === run.currentStepIndex
            ? {
              ...step,
              status: 'launching',
              attempt: (step.attempt ?? 0) + 1,
              priorSessionIds: step.sessionId
                ? [...(step.priorSessionIds || []), step.sessionId]
                : [...(step.priorSessionIds || [])],
              sessionId: null,
              finishedAt: null,
            }
            : step
        )),
      });
    }),
    finish: vi.fn(async (runId) => {
      const run = runStore.get(runId);
      if (!run) throw new Error(`pipeline run ${runId}: not found`);
      if (!computeActions(run).finish) {
        const err = new Error(`Action finish is not allowed in status ${run.status}`);
        err.code = 'ACTION_REFUSED';
        throw err;
      }
      const next = applyEvent(run, { type: 'finish_open', at: new Date().toISOString() });
      return runStore.update(runId, { status: next.status, stopReason: next.stopReason, error: next.error, currentStepIndex: next.currentStepIndex, finishedAt: next.finishedAt, steps: next.steps });
    }),
    continue: vi.fn(async (runId, grant) => {
      const run = runStore.get(runId);
      if (!run) throw new Error(`pipeline run ${runId}: not found`);
      if (run.status !== 'limit_paused') {
        const err = new Error(`Action continue is not allowed in status ${run.status}`);
        err.code = 'ACTION_REFUSED';
        throw err;
      }
      const paused = run.steps[run.currentStepIndex];
      if (grant !== undefined && (grant.stepIndex !== run.currentStepIndex || grant.roundsCompleted !== paused.roundsCompleted)) {
        const err = new Error('That pause is no longer current. Review the run before trying again.');
        err.code = 'ACTION_REFUSED';
        throw err;
      }
      // A granted round goes back to work on the paused step; the engine owns the loop routing.
      return runStore.update(runId, {
        status: 'running',
        steps: run.steps.map((step, index) => (index === run.currentStepIndex ? { ...step, status: 'launching' } : step)),
      });
    }),
    cleanup: vi.fn(async runId => {
      const run = runStore.get(runId);
      if (!run) throw new Error(`pipeline run ${runId}: not found`);
      if (!['complete', 'stopped', 'error', 'interrupted'].includes(run.status)
        || !['not_created', 'present', 'removal_blocked'].includes(run.worktreeState)) {
        const err = new Error(`Action cleanup is not allowed in status ${run.status}`);
        err.code = 'ACTION_REFUSED';
        throw err;
      }
      return runStore.update(runId, {
        worktreeState: 'removed',
        worktreeDetail: null,
    inputRequest: null,
      });
    }),
  };

  const projects = new Map([[PROJECT.name, { ...PROJECT, path: overrides.repo ?? PROJECT.path }]]);
  const findProject = name => projects.get(name) ?? null;

  const preflight = overrides.preflight ?? vi.fn(async () => ({
    eligible: true,
    reasons: [],
    branch: 'main',
    head: 'a'.repeat(40),
    dirty: false,
  }));

  const resolveHomeRepoPath = overrides.resolveHomeRepoPath
    ?? vi.fn(async () => '/Users/me/git/codedeck');

  const planNames = overrides.planNames ?? (({ runId, workflowName, homeRepoPath }) => {
    const shortId = String(runId).replace(/[^0-9a-f]/gi, '').slice(0, 8).toLowerCase();
    const slug = String(workflowName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
    const suffix = slug ? `${slug}-${shortId}` : shortId;
    return {
      shortId,
      slug,
      homeRepoPath,
      worktreePath: `/Users/me/git/worktrees/codedeck-${suffix}`,
      branch: `workflow/${suffix}`,
    };
  });

  const scheduled = [];
  const scheduleStart = fn => { scheduled.push(fn); };
  let fixtureTeamId = null;

  // Tasks: the real store; planning and creating a worktree are replaced, as Git is elsewhere here.
  const taskStore = createTaskStore(db);
  let plannedTasks = 0;
  const taskService = overrides.repo
    ? createTaskService({ taskStore, findProject, execFile, pathExists: async target => existsSync(target), startSession: vi.fn(), isRunWorking: () => false,
      listRuns: () => runStore.list(), reservedWorktreePaths: () => new Set() })
    : overrides.taskService ?? {
    plan: vi.fn(async ({ project, title, titleSource }) => {
      plannedTasks += 1;
      const id = `7a00000${plannedTasks}-0000-4000-8000-000000000000`;
      const worktreePath = `/Users/me/git/worktrees/codedeck-task-${plannedTasks}`;
      const branch = `task/t-${plannedTasks}`;
      // A plan as the task service makes it: the task's worktrees, the one it starts in first.
      return { id, project, projectPath: PROJECT.path, title: title.trim(), titleSource, folder: null, homePath: '/Users/me/git/codedeck', worktreePath, branch, baseBranch: 'main',
        worktrees: [{ repository: 'codedeck', repositoryPath: null, checkoutPath: PROJECT.path, homePath: '/Users/me/git/codedeck', worktreePath, branch, baseBranch: 'main' }] };
    }),
    createPlanned: vi.fn(async planned => taskStore.create({ ...OWN_REPOSITORY, id: planned.id, project: planned.project, title: planned.title,
      titleSource: planned.titleSource, worktreePath: planned.worktreePath, branch: planned.branch, baseBranch: planned.baseBranch, baseCommit: 'c'.repeat(40) })),
  };

  // Closing a run's terminals is the terminal layer's work; here it reports that none was open.
  const closeRunTerminals = overrides.closeRunTerminals ?? vi.fn(async () => ({ closed: [], notClosed: [] }));

  let currentRouter = null;
  const openApp = async () => {
    const app = express();
    if (overrides.onRequest) app.use(express.json(), overrides.onRequest);
    const roleStore = createRoleStore(db);
    for (const role of BUILT_IN_ROLES) roleStore.ensureRole(role.name, role.description);
    currentRouter = createPipelinesRouter({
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
      findProject,
      engine,
      closeRunTerminals,
      preflight: overrides.repo ? undefined : preflight,
      // Match the fake Git fixture's committed documents in the discovery filesystem.
      sourceIdentity: overrides.repo ? undefined : async () => ({head:"a".repeat(40), changes:"b".repeat(64)}),
      dependencyFs: overrides.repo ? undefined : {
        async lstat(file) {
          if (file.endsWith('.json')) throw Object.assign(new Error('Missing manifest'), {code:'ENOENT'});
          return {isSymbolicLink:()=>false, isFile:()=>true, nlink:1, size:4};
        },
        async realpath(file) { return file; },
        async readFile() { return Buffer.from('demo'); },
      },
      planNames,
      resolveHomeRepoPath: overrides.repo ? undefined : resolveHomeRepoPath,
      scheduleStart,
      ...overrides.routerDeps,
    });
    app.use(currentRouter);
    const server = await loopbackTestServer(app);
    if (fixtureTeamId) fixtureTeams.set(server, fixtureTeamId);
    return server;
  };

  const server = await openApp();
  return {
    app: server,
    router: () => currentRouter,
    openApp,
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
    taskService,
    engine,
    closeRunTerminals,
    engineStarts,
    scheduled,
    projects,
    preflight,
    flushStart: () => { while (scheduled.length) scheduled.shift()(); },
    setFixtureTeam: teamId => { fixtureTeamId = teamId; fixtureTeams.set(server, teamId); },
  };
}

function staff(ctx, agent) {
  const team = createTeamStore(ctx.db).create({ name: 'Feature team', members: BUILT_IN_ROLES.map(role => ({ role: role.name, agentId: agent.id })) });
  ctx.setFixtureTeam(team.id);
  return team;
}

async function seedReady(ctx, { withInput = true } = {}) {
  const agent = ctx.agentStore.create(agentBody());
  ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
  const workflow = ctx.workflowStore.create({
    name: 'Feature', agentsDecide: false,
    nodes: [node(agent.id, withInput ? {} : { prompt: 'No placeholder' })],
  });
  const team = staff(ctx, agent);
  return { agent, workflow, team };
}

describe('pipelines API — agents', () => {
  it('creates, lists, gets, updates and deletes an agent through the full envelope', async () => {
    const { app } = await setup();
    const created = await request(app).post(`${base}/agents`).send(agentBody());
    expect(created.status).toBe(201);
    expect(created.headers['x-trace-id']).toEqual(expect.any(String));
    expect(created.body).toMatchObject({
      name: 'codex-sol-high',
      launchCommand: 'codex --model gpt-5',
      resetCommand: '/clear',
      revision: 1,
    });
    expect(created.body.id).toMatch(/^[0-9a-f-]{36}$/i);

    const listed = await request(app).get(`${base}/agents`);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toEqual([created.body]);
    expect(listed.body.page).toEqual({
      currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false,
    });

    const got = await request(app).get(`${base}/agents/${created.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body).toEqual(created.body);

    const updated = await request(app).put(`${base}/agents/${created.body.id}`).send({
      ...agentBody({ name: 'renamed' }),
      revision: 1,
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ name: 'renamed', revision: 2 });

    const deleted = await request(app).delete(`${base}/agents/${created.body.id}`);
    expect(deleted.status).toBe(204);
    expect((await request(app).get(`${base}/agents/${created.body.id}`)).status).toBe(404);
  });

  it('returns 409 for a duplicate agent name and a stale revision', async () => {
    const { app } = await setup();
    const first = await request(app).post(`${base}/agents`).send(agentBody());
    const dup = await request(app).post(`${base}/agents`).send(agentBody({ name: 'CODEX-SOL-HIGH' }));
    expect(dup.status).toBe(409);
    expect(dup.type).toBe('application/problem+json');

    const stale = await request(app).put(`${base}/agents/${first.body.id}`).send({
      ...agentBody({ name: 'x' }),
      revision: 99,
    });
    expect(stale.status).toBe(409);
  });

  it('refuses an agent edit that would leave a team or Setup effort it no longer supports, naming the assignment', async () => {
    const ctx = await setup();
    const codex = 'command codex --model gpt-6-sol';
    const agent = ctx.agentStore.create(agentBody({ name: 'Codex', launchCommand: codex }));
    createTeamStore(ctx.db).create({ name: 'Builders', members: [{ role: 'Developer', agentId: agent.id, effort: 'high' }] });
    const toKiro = { name: 'Codex', launchCommand: 'command kiro-cli chat --model auto', resetCommand: '/clear', revision: agent.revision };
    const refused = await request(ctx.app).put(`${base}/agents/${agent.id}`).send(toKiro);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toMatch(/Builders · Developer · high/);
    expect(ctx.agentStore.get(agent.id).launchCommand).toBe(codex);

    const setupAgent = ctx.agentStore.create(agentBody({ name: 'Claude', launchCommand: 'command claude --model opus' }));
    ctx.settingsStore.update({ setupAgentId: setupAgent.id, setupEffort: 'max', defaultBaseBranch: null, timeouts: TIMEOUTS, revision: ctx.settingsStore.get().revision });
    const toCodex = { name: 'Claude', launchCommand: codex, resetCommand: '/clear', revision: setupAgent.revision };
    const setupRefused = await request(ctx.app).put(`${base}/agents/${setupAgent.id}`).send(toCodex);
    expect(setupRefused.status).toBe(409);
    expect(JSON.stringify(setupRefused.body)).toMatch(/Setup · max/);

    const sameProvider = { name: 'Codex', launchCommand: 'command codex --model gpt-6.2-astra', resetCommand: '/clear', revision: agent.revision };
    expect((await request(ctx.app).put(`${base}/agents/${agent.id}`).send(sameProvider)).status).toBe(200);
  });

  it.each([
    ['Session naming', 'custom --model x', null, 'custom command'],
    ['Session naming', 'command agent --model auto', 'none', 'effort'],
    ['Workflow reviewer', 'command agent --model auto', null, 'Claude or Codex'],
    ['Workflow reviewer', 'custom --model x', null, 'custom command'],
    ['Workflow reviewer', 'command codex --model gpt-6-sol', 'max', 'effort'],
  ])('refuses %s agent edits that break its saved selection: %s', async (setting, launchCommand, effort, reason) => {
    let selectedId;
    const ctx = await setup({ routerDeps: {
      namingStore: { storedSelection: () => setting === 'Session naming' ? { agentId: selectedId, effort } : null },
      improvements: { storedSelection: () => setting === 'Workflow reviewer' ? { agentId: selectedId, effort } : null },
    } });
    const agent = ctx.agentStore.create(agentBody({ name: 'Selected', launchCommand: 'command claude --model sonnet' }));
    selectedId = agent.id;
    const response = await request(ctx.app).put(`${base}/agents/${agent.id}`).send({ ...agentBody({ name: 'Selected', launchCommand }), revision: agent.revision });
    expect(response.status).toBe(409);
    expect(response.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'launchCommand', message: expect.stringContaining(setting) })]));
    expect(JSON.stringify(response.body)).toContain(reason);
    expect(ctx.agentStore.get(agent.id).launchCommand).toBe(agent.launchCommand);
  });

  it('guards reviewer deletion and ignores corrupt selections on unrelated agents', async () => {
    let selectedId;
    const ctx = await setup({ routerDeps: {
      namingStore: { storedSelection: () => null, settings: () => { throw new Error('corrupt naming'); } },
      improvements: { storedSelection: () => ({ agentId: selectedId, effort: null }) },
    } });
    const selected = ctx.agentStore.create(agentBody({ name: 'Reviewer' }));
    const other = ctx.agentStore.create(agentBody({ name: 'Other' }));
    selectedId = selected.id;
    const refused = await request(ctx.app).delete(`${base}/agents/${selected.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe('Cannot delete the agent used as the workflow reviewer');
    expect((await request(ctx.app).delete(`${base}/agents/${other.id}`)).status).toBe(204);
  });

  it('blocks deletion while an agent is staffed on a team, then permits it while the workflow keeps its role', async () => {
    const ctx = await setup();
    const { agent, workflow, team } = await seedReady(ctx);

    const setupDelete = await request(ctx.app).delete(`${base}/agents/${agent.id}`);
    expect(setupDelete.status).toBe(409);

    ctx.settingsStore.update({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 2 });
    const usedDelete = await request(ctx.app).delete(`${base}/agents/${agent.id}`);
    expect(usedDelete.status).toBe(409);

    createTeamStore(ctx.db).remove(team.id);
    expect((await request(ctx.app).delete(`${base}/agents/${agent.id}`)).status).toBe(204);
    expect(ctx.workflowStore.get(workflow.id).nodes[0].role).toBe('Developer');
  });

  it.each([
    ['missing name', { launchCommand: 'x', resetCommand: '/clear' }, 'name'],
    ['empty launchCommand', { name: 'a', launchCommand: '  ', resetCommand: '/clear' }, 'launchCommand'],
    ['null body fields', { name: null, launchCommand: 'x', resetCommand: '/clear' }, 'name'],
    ['unknown field', { ...agentBody(), extra: true }, 'extra'],
  ])('returns 400 with field errors for %s', async (_label, body, field) => {
    const { app } = await setup();
    const response = await request(app).post(`${base}/agents`).send(body);
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('Validation Error');
    expect(response.body.errors.some(e => e.field === field)).toBe(true);
  });

  it('paginates agents with a stable id tiebreaker across a page boundary', async () => {
    const { app, agentStore } = await setup();
    // Same updatedAt-ish names that collide on primary sort field.
    const a = agentStore.create(agentBody({ name: 'same' }));
    // Force a second with different id by renaming after create then creating another "same" via store bypass —
    // uniqueness prevents two "same". Use names that sort equal on updatedAt with id tiebreak.
    const b = agentStore.create(agentBody({ name: 'alpha' }));
    const c = agentStore.create(agentBody({ name: 'beta' }));
    void a; void b; void c;

    const page0 = await request(app).get(`${base}/agents`).query({ size: 2, sort: 'name,asc' });
    expect(page0.body.data.map(r => r.name)).toEqual(['alpha', 'beta']);
    expect(page0.body.page).toMatchObject({ currentPage: 0, hasNextPage: true, totalElements: 3 });

    const page1 = await request(app).get(`${base}/agents`).query({ page: 1, size: 2, sort: 'name,asc' });
    expect(page1.body.data.map(r => r.name)).toEqual(['same']);
    expect(page1.body.page.hasNextPage).toBe(false);
  });
});

describe('pipelines API — run notes', () => {
  it.each([
    ['bug-fix', null], ['troubleshoot', null], ['feature-build', null], ['feature-from-requirements', null],
    ['bug-fix', 'Also write release notes.'],
  ])('does not mark Commit as inspectCleanCommit so release notes and changelog are always written (%s, %s)', async (id, extra) => {
    const execFile = vi.fn((_command, args, _options, callback) => {
      expect(args[2]).toBe('ls-tree');
      callback(null, '100644 blob abc\tdocs/Report.md\0', '');
    });
    const ctx = await setup(id === 'feature-build-from-spec' ? {routerDeps:{execFile}} : {});
    await seedReady(ctx);
    const draft = buildTemplateDraft(id);
    if (extra) draft.nodes.at(-1).prompt += ' ' + extra;
    const workflow = ctx.workflowStore.create(draft);
    const response = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'snapshot', workflowId: workflow.id, project: 'Demo', input: 'Watch' });
    expect(response.status).toBe(201);
    const commit = ctx.runStore.get(response.body.id).definition.steps.at(-1);
    expect(commit.inspectCleanCommit).toBeUndefined();
  });

  it.each([
    ['feature-build', { Review: 'independent' }],
    ['quick-change', { 'Review & Test': 'combined' }],
    ['review-only', { Review: 'independent' }],
  ])('pins the review capability of %s at launch, never on Report or Test (Spec §5.2)', async (id, expected) => {
    const ctx = await setup();
    await seedReady(ctx);
    const workflow = ctx.workflowStore.create(buildTemplateDraft(id));
    const response = await request(ctx.app).post(`${base}/runs`).send({ requestId: `cap-${id}`, workflowId: workflow.id, project: 'Demo', input: 'Watch' });
    expect(response.status).toBe(201);
    const pinned = Object.fromEntries(ctx.runStore.get(response.body.id).definition.steps
      .filter(step => step.reviewCapability).map(step => [step.name, step.reviewCapability]));
    expect(pinned).toEqual(expected);
  });

  it.each([
    ['feature-build', ['Test']], ['quick-change', ['Review & Test']], ['troubleshoot', ['Verify']],
    ['review-only', []], ['bug-fix', ['Test']],
  ])('pins adverse testing only to verification in %s', async (id, expected) => {
    const ctx = await setup();
    await seedReady(ctx);
    const workflow = ctx.workflowStore.create(buildTemplateDraft(id));
    const start = await request(ctx.app).post(base+'/runs').send({requestId:'proof-'+id,workflowId:workflow.id,project:'Demo',input:'Report'});
    expect(start.status).toBe(201);
    const steps = ctx.runStore.get(start.body.id).definition.steps;
    expect(steps.filter(s => s.testCapability === 'test-v1').map(s => s.name)).toEqual(expected);
  });

  it.each(['bug-fix','quick-change','feature-build','feature-from-requirements','feature-build-from-spec','troubleshoot','review-only','brainstorm-to-spec'])('pins A09 responsibilities in %s across display renames', async id => {
    const execFile = vi.fn((_command, args, _options, callback) => {
      if (args[2] === 'cat-file') {
        expect(args.slice(3)).toEqual(['blob','HEAD:docs/Report.md']);
        return callback(null, '## Phase 1: Report\n- [ ] Build report\n', '');
      }
      expect(args[2]).toBe('ls-tree');
      callback(null, '100644 blob abc\tdocs/Report.md\0', '');
    });
    const ctx = await setup(id === 'feature-build-from-spec' ? {routerDeps:{execFile}} : {});
    await seedReady(ctx);
    const draft = buildTemplateDraft(id);
    const closer = draft.nodes.find(n => n.repeat.mode === 'loop_back');
    if (closer) closer.name = 'Contrôle';
    const workflow = ctx.workflowStore.create(draft);
    const start = await request(ctx.app).post(base+'/runs').send({requestId:'a09-'+id,workflowId:workflow.id,project:'Demo',input:'Report.md',...(id==='feature-build' && {disabledSteps:['UX verification and fixes']})});
    expect(start.status, JSON.stringify(start.body.errors)).toBe(201);
    if (id === 'feature-build-from-spec') expect(execFile.mock.calls.some(([,args])=>args[2] === 'cat-file')).toBe(true);
    const {steps,closureCapability} = ctx.runStore.get(start.body.id).definition;
    expect(closureCapability).toBe(id==='review-only'?'report-v1':id==='brainstorm-to-spec'?'planning-v1':'delivery-v1');
    expect(steps.filter(s=>s.commitCapability==='commit-v1')).toHaveLength(['review-only','feature-build-from-spec'].includes(id)?0:1);
    if (closer) expect(steps.find(s=>s.name==='Contrôle').testCapability).toBe('test-v1');
    expect(steps.filter(s=>s.suiteCapability==='changed-repositories-v1')).toHaveLength(id.startsWith('feature-')?1:0);
    if (id==='quick-change') expect(steps.find(s=>s.name==='Contrôle').reviewCapability).toBe('combined');
  });

  it('creates a notes directory and exposes a paged notes list and latest step note', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'notes-1', workflowId: workflow.id, project: 'Demo', input: 'x' });
    expect(started.status).toBe(201);
    expect(started.body.notesDir).toBe(`.codedeck/runs/${started.body.id.slice(0, 8)}`);
    expect(started.body.steps[0].notePath).toBeNull();
    expect(started.body.steps[1].notePath).toMatch(/01-develop\.md$/);
    ctx.noteStore.add({ runId: started.body.id, stepIndex: 1, stepName: 'Develop', attempt: 1, pass: 1, status: 'written', summary: 'Done', content: '# Done' });
    const page = await request(ctx.app).get(`${base}/runs/${started.body.id}/notes`);
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ data: [{ status: 'written', summary: 'Done', content: '# Done' }], page: { currentPage: 0, size: 20, totalElements: 1, totalPages: 1, hasNextPage: false } });
    expect((await request(ctx.app).get(`${base}/runs/${started.body.id}`)).body.steps[1].note.summary).toBe('Done');
    expect((await request(ctx.app).get(`${base}/runs/${started.body.id}/notes`).query({ sort: 'bad' })).status).toBe(400);
  });
  it('pages, filters, sorts, rejects bad queries, and returns 404 for an unknown run', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'notes-query', workflowId: workflow.id, project: 'Demo', input: 'x' });
    const id = started.body.id;
    for (let pass = 1; pass <= 3; pass++) ctx.noteStore.add({ runId: id, stepIndex: 1, stepName: 'Develop', attempt: 1, pass, status: 'written', summary: `Pass ${pass}`, content: `# Pass ${pass}` });
    const get = query => request(ctx.app).get(`${base}/runs/${id}/notes`).query(query);
    expect((await get({ page: 1, size: 1, sort: 'createdAt,desc', stepIndex: 1 })).body).toMatchObject({ data: [{ pass: 2 }], page: { currentPage: 1, size: 1, totalElements: 3, totalPages: 3, hasNextPage: true } });
    expect((await get({ sort: 'createdAt,asc' })).body.data.map(row => row.pass)).toEqual([1, 2, 3]);
    expect((await get({ stepIndex: 0 })).body.data).toEqual([]);
    for (const query of [{ page: -1 }, { size: 0 }, { sort: 'name,asc' }, { stepIndex: -1 }, { other: 'x' }]) {
      const response = await get(query);
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ status: 400, errors: [expect.objectContaining({ field: expect.any(String) })], traceId: expect.any(String) });
    }
    expect((await request(ctx.app).get(`${base}/runs/11111111-1111-4111-8111-111111111111/notes`)).status).toBe(404);
  });
  it.each([[true, 400], [false, 201]])('leaves room for what a planned check is told (planned checks: %s)', async (paced, status) => {
    const ctx = await setup({ planNames: () => ({ worktreePath: `/${'a'.repeat(1700)}`, branch: 'workflow/long' }) });
    const { agent } = await seedReady(ctx);
    const workflow = ctx.workflowStore.create({ name: 'Paced', agentsDecide: false, nodes: [node(agent.id, { repeat: paced ? { mode: 'until_complete', max: 8 } : { mode: 'once' } }),
      node(agent.id, { name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 40 } })] });
    const result = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'long-check', workflowId: workflow.id, project: 'Demo', input: 'x' });
    expect(result.status, JSON.stringify(result.body)).toBe(status);
    expect(ctx.runStore.list()).toHaveLength(paced ? 0 : 1);
  });
  it('starts a run with planned checks only where the guidance of any later check fits', async () => {
    const start = async (length, requestId) => {
      const ctx = await setup({ planNames: () => ({ worktreePath: `/${'a'.repeat(length)}`, branch: 'workflow/long' }) });
      const { agent } = await seedReady(ctx);
      const workflow = ctx.workflowStore.create({ name: 'Paced', agentsDecide: false, nodes: [node(agent.id, { repeat: { mode: 'until_complete', max: 8 } }),
        node(agent.id, { name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 40 } })] });
      const { status } = await request(ctx.app).post(`${base}/runs`).send({ requestId, workflowId: workflow.id, project: 'Demo', input: 'x' });
      return { status, run: ctx.runStore.list()[0] };
    };
    // The longest path that is accepted, found between one that is and one that is not.
    let fits = 100;
    let refused = 1700;
    let run;
    while (refused - fits > 1) {
      const length = Math.floor((fits + refused) / 2);
      const answer = await start(length, `fits-${length}`);
      if (answer.status === 201) { fits = length; run = answer.run; } else { expect(answer.status).toBe(400); refused = length; }
    }
    const checkIndex = run.definition.steps.findIndex(step => step.name === 'Verify');
    for (const [count, number] of [[0, 1], [1, 1], [154, 1], [400, 1], [400, 2]]) {
      const covered = Array.from({ length: count }, (_, index) => ({ position: index + 1, number: index * number + 1, title: 'T'.repeat(120), turn: 1 }));
      const guidance = buildStepGuidance(run.definition, checkIndex, { worktreePath: run.worktreePath, attempt: 999, plannedCheck: { kind: 'planned', covered } });
      expect(guidance.length).toBeLessThanOrEqual(GUIDANCE_MAX);
    }
  });
  it('refuses a worktree path that makes guidance too long before writing a run', async () => {
    const ctx = await setup({ planNames: () => ({ worktreePath: `/${'a'.repeat(3950)}`, branch: 'workflow/long' }) });
    const { workflow } = await seedReady(ctx);
    const result = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'long-notes', workflowId: workflow.id, project: 'Demo', input: 'x' });
    expect(result.status).toBe(400);
    expect(result.body.errors).toEqual([{ field: 'project', message: expect.any(String) }]);
    expect(ctx.runStore.list()).toEqual([]);
    expect(ctx.engine.start).not.toHaveBeenCalled();
  });
});

describe('pipelines API — progress file start boundary', () => {
  async function ready(overrides = {}) {
    const ctx = await setup(overrides);
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const workflow = ctx.workflowStore.create({ name: 'Progress', agentsDecide: false, progressFile: 'docs/todo.md', nodes: [node(agent.id, { prompt: 'Work' })] });
    const body = { requestId: 'progress-boundary', workflowId: workflow.id, project: 'Demo', input: 'feature' };
    return { ctx, workflow, body };
  }

  describe('a new task whose todo is only in Main\'s files', () => {
    /** A repository on main whose todo and spec were written in Main but never committed. */
    function repoWithUncommittedTodo() {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-move-main-')));
      cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      const home = path.join(root, 'backend');
      mkdirSync(home);
      const git = (...args) => execFileSync('git', ['-C', home, ...args], { encoding: 'utf8' }).trim();
      git('init', '-b', 'main');
      git('config', 'user.email', 'test@example.test');
      git('config', 'user.name', 'Test');
      writeFileSync(path.join(home, 'README.md'), 'base');
      git('add', 'README.md');
      git('commit', '-m', 'base');
      mkdirSync(path.join(home, 'docs/specifications'), { recursive: true });
      writeFileSync(path.join(home, 'docs/todo.md'), '# todo');
      writeFileSync(path.join(home, 'docs/specifications/feature.md'), '# spec');
      writeFileSync(path.join(home, 'README.md'), 'base, edited');
      return { home, git, head: git('rev-parse', 'HEAD') };
    }

    it('uses the pinned review base for the entire existing-worktree comparison and rejects stale or invalid ranges', async () => {
      const {home, git, head: original} = repoWithUncommittedTodo();
      git('add', '.');
      git('commit', '-m', 'feature');
      const tip = git('rev-parse', 'HEAD');
      const ctx = await setup({repo: home});
      await seedReady(ctx);
      const workflow = ctx.workflowStore.create(buildTemplateDraft('review-only'));
      const intent = {requestId:'pinned-review', workflowId: workflow.id, project:'Demo', worktreePath:home, teamId:fixtureTeams.get(ctx.app)};
      const preview = input => request(ctx.app).post(base+'/runs/preflight').send({intent:{...intent,input},decisions:[],additions:[]});
      for (const input of [tip+'..'+tip, original+'..'+original, 'd'.repeat(40)+'..'+tip, original+'..'+tip+' and '+original+'..'+tip]) {
        const rejected = await preview(input);
        expect(rejected.status).toBe(400);
        expect(rejected.body.errors[0].field).toBe('input');
      }
      expect((await preview(original+'..'+tip)).status).toBe(200);
      const input = 'Review the feature at '+tip+' against main at '+original+'. A local dependency is at 1234567.';
      const check = await preview(input);
      expect(check.status).toBe(200);
      const start = await request(ctx.app).post(base+'/runs').send({...intent,input,preflight:{digest:check.body.digest,decisions:[],additions:[]}});
      expect(start.status, JSON.stringify(start.body.errors)).toBe(201);
      const run = ctx.runStore.get(start.body.id);
      expect(run.baseCommit).toBe(original);
      expect(ctx.runStore.quality.listSnapshots(run.id)[0].body.lineage.originalBases).toEqual({backend:original});
    });

    it('carries spec checks into the run without inventing owner choices and refuses a stale spec', async () => {
      const {home} = repoWithUncommittedTodo();
      const {ctx,body} = await ready({repo:home});
      const intent = {...body,teamId:fixtureTeams.get(ctx.app),newTask:{},moveMainChanges:true};
      const choices = {decisions:[],additions:[]};
      const preview = () => request(ctx.app).post(base+'/runs/preflight').send({intent,...choices}).expect(200);
      const launch = digest => request(ctx.app).post(base+'/runs').send({...intent,preflight:{digest,...choices}});
      writeFileSync(path.join(home,'docs/todo.md'),'Spec: docs/specifications/feature.md');
      const spec = path.join(home,'docs/specifications/feature.md');
      const checks = '## Dependency decisions\n- Local check: Reader | Replay fixture | Parses two records\n- Optional dependency: Confirm production rollout';
      writeFileSync(spec,checks);
      const first = await preview();
      expect(first.body).toMatchObject({ready:true,pendingCount:0,page:{totalElements:2}});
      writeFileSync(spec,checks+'\n- Required dependency: staging account');
      expect((await preview()).body).toMatchObject({ready:false,pendingCount:1});
      await launch(first.body.digest).expect(409);
      expect(ctx.scheduled).toEqual([]);
      writeFileSync(spec,checks.replace('two records','three records'));
      const started = await launch((await preview()).body.digest).expect(201);
      const {dependencies,decisions} = ctx.runStore.quality.latestSnapshot(started.body.id).body;
      expect(decisions).toEqual([]);
      expect(dependencies).toMatchObject([
        {critical:true,check:'Replay fixture. Expected result: Parses three records'},
        {critical:false,label:'Confirm production rollout'},
      ]);
    });

    it('previews and moves a new spec referencing an earlier amendment without losing its checks', async () => {
      const { home, git } = repoWithUncommittedTodo();
      const writeSpec = (file, text) => writeFileSync(path.join(home, 'docs/specifications', file), text);
      writeSpec('base.md', 'Amended by [export spec](export.md) §4');
      writeSpec('export.md', '**Amends:** [Base specification](base.md) §4\n- Optional dependency: printer');
      git('add', 'docs/specifications/base.md', 'docs/specifications/export.md');
      git('commit', '-m', 'Prior specifications');
      writeSpec('feature.md', '**Amends:** [Base spec](base.md) §6');
      writeFileSync(path.join(home, 'docs/todo.md'), 'Spec: docs/specifications/feature.md');
      const { ctx, body } = await ready({ repo: home });
      const intent = { ...body, teamId: fixtureTeams.get(ctx.app), newTask: {}, moveMainChanges: true, skipSync: true };
      const choices = { decisions: [], additions: [] };
      const preview = await request(ctx.app).post(base + '/runs/preflight').send({ intent, ...choices });
      expect(preview.body).toMatchObject({ ready: true, pendingCount: 0, data: [{ label: 'printer' }] });
      const started = await request(ctx.app).post(base + '/runs')
        .send({ ...intent, preflight: { ...choices, digest: preview.body.digest } }).expect(201);
      const task = ctx.taskStore.get(started.body.taskId);
      expect(readFileSync(path.join(task.worktreePath, 'docs/specifications/feature.md'), 'utf8')).toContain('Base spec');
      expect(git('status', '--porcelain')).toBe('');
    });

    it('previews fixed documents and rejects edits in an already dirty checkout before moving anything', async () => {
      const repo = repoWithUncommittedTodo();
      const {ctx,body} = await ready({repo:repo.home});
      const intent = {...body,teamId:fixtureTeams.get(ctx.app),newTask:{},moveMainChanges:true};
      const preview = () => request(ctx.app).post(base+'/runs/preflight').send({intent,decisions:[],additions:[]});
      writeFileSync(path.join(repo.home,'docs/todo.md'),'Critical dependency: device');
      expect((await preview()).body.pendingCount).toBe(1);
      writeFileSync(path.join(repo.home,'docs/todo.md'),'# todo');
      const clean = await preview();
      expect(clean.body.ready).toBe(true);
      writeFileSync(path.join(repo.home,'README.md'),'different local changes');
      const changed = await preview();
      expect(changed.body.digest).not.toBe(clean.body.digest);
      const start = digest => request(ctx.app).post(base+'/runs').send({...intent,preflight:{digest,decisions:[],additions:[]}});
      expect((await start(clean.body.digest)).status).toBe(409);
      expect(ctx.scheduled).toEqual([]);
      expect(repo.git('status','--porcelain')).toContain('README.md');
      expect((await start(changed.body.digest)).status).toBe(201);
    });

    it('withholds dispatch when the reviewed contract stays behind during a move', async () => {
      const repo = repoWithUncommittedTodo();
      writeFileSync(path.join(repo.home, '.git/info/exclude'), 'schema.json\n');
      writeFileSync(path.join(repo.home, 'schema.json'), '{"type":"object"}');
      writeFileSync(path.join(repo.home, 'docs/todo.md'), 'Contract: schema.json');
      const {ctx, body} = await ready({repo:repo.home});
      const response = await request(ctx.app).post(base+'/runs').send({...body,newTask:{},moveMainChanges:true});
      expect(response.status).toBe(409);
      expect(ctx.scheduled).toEqual([]);
      expect(ctx.runStore.list()).toEqual([]);
      expect(readFileSync(path.join(repo.home, 'docs/todo.md'), 'utf8')).toBe('Contract: schema.json');
    });

    it('moves Main\'s uncommitted changes into the task as its first commit, then starts the run', async () => {
      const repo = repoWithUncommittedTodo();
      const { ctx, body } = await ready({ repo: repo.home });
      const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, newTask: {}, moveMainChanges: true });
      expect(response.status).toBe(201);
      const task = ctx.taskStore.get(response.body.taskId);
      const inTask = (...args) => execFileSync('git', ['-C', task.worktreePath, ...args], { encoding: 'utf8' }).trim();
      expect(inTask('log', '-1', '--format=%s')).toBe('Uncommitted changes moved from Main');
      expect(inTask('rev-parse', 'HEAD~1')).toBe(repo.head);
      expect(inTask('status', '--porcelain')).toBe('');
      expect(readFileSync(path.join(task.worktreePath, 'docs/todo.md'), 'utf8')).toBe('# todo');
      expect(readFileSync(path.join(task.worktreePath, 'README.md'), 'utf8')).toBe('base, edited');
      // The task still starts from Main's commit, so the moved commit is the task's own work.
      expect(task.baseCommit).toBe(repo.head);
      expect(repo.git('status', '--porcelain')).toBe('');
      expect(repo.git('rev-parse', 'HEAD')).toBe(repo.head);
      expect(ctx.runStore.get(response.body.id).definition.progressFile).toBe('docs/todo.md');
    });

    it('finds the todo in the task on a retry of a start whose move already happened', async () => {
      const repo = repoWithUncommittedTodo();
      const { ctx, body } = await ready({ repo: repo.home });
      // What a start that failed after the move leaves: its task, holding Main's changes, and a clean Main.
      const task = await ctx.taskService.create({ project: 'Demo', title: 'Rota export' });
      repo.git('stash', 'push', '--include-untracked', '--quiet', '-m', 'moved-by-test');
      execFileSync('git', ['-C', task.worktreePath, 'stash', 'pop', '--quiet'], { encoding: 'utf8' });
      execFileSync('git', ['-C', task.worktreePath, 'add', '-A'], { encoding: 'utf8' });
      execFileSync('git', ['-C', task.worktreePath, 'commit', '-q', '-m', 'Uncommitted changes moved from Main'], { encoding: 'utf8' });
      const start = { ...body, teamId: createTeamStore(ctx.db).list()[0].id, newTask: {}, moveMainChanges: true };
      const requests = createRequestStore(ctx.db);
      requests.reserve(start.requestId, serializeStartParams(start));
      requests.setTaskId(start.requestId, task.id);

      const response = await request(ctx.app).post(`${base}/runs`).send(start);
      expect(response.status).toBe(201);
      expect(response.body.taskId).toBe(task.id);
      expect(ctx.runStore.get(response.body.id).worktreePath).toBe(task.worktreePath);
    });

    it('refuses without the move, saying the todo is only in Main\'s files and leaving Main as it is', async () => {
      const repo = repoWithUncommittedTodo();
      const { ctx, body } = await ready({ repo: repo.home });
      const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, newTask: {} });
      expect(response.status).toBe(400);
      expect(response.body.errors).toEqual([{ field: 'input', message: 'docs/todo.md is not in this repository at its current commit: it is only in Main\'s uncommitted files. Move Main\'s uncommitted changes into the new task, or commit it first.' }]);
      expect(ctx.taskStore.list()).toEqual([]);
      expect(repo.git('status', '--porcelain', '--untracked-files=all').split('\n').map(line => line.trim())).toEqual(['M README.md', '?? docs/specifications/feature.md', '?? docs/todo.md']);
    });

    it('refuses the move, making no task and leaving Main as it is, when Main is not where the base branch is', async () => {
      const repo = repoWithUncommittedTodo();
      repo.git('branch', 'develop');
      repo.git('commit', '--allow-empty', '-m', 'only on main');
      const { ctx, body } = await ready({ repo: repo.home });
      const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, newTask: { baseBranch: 'develop' }, moveMainChanges: true });
      expect(response.status).toBe(409);
      expect(response.body.message).toBe('Main of backend is not at the latest commit of develop, which the task starts from, so its uncommitted changes cannot move into it. Put Main on develop, or commit the changes.');
      expect(ctx.taskStore.list()).toEqual([]);
      expect(repo.git('status', '--porcelain', '--untracked-files=all').split('\n').map(line => line.trim())).toEqual(['M README.md', '?? docs/specifications/feature.md', '?? docs/todo.md']);
    });

    it('tells the Run dialog, before Start, that the todo is only in Main\'s files and what would move', async () => {
      const repo = repoWithUncommittedTodo();
      const { ctx, workflow } = await ready({ repo: repo.home });
      const response = await request(ctx.app).post(`${base}/run-plans`).send({ workflowId: workflow.id, project: 'Demo', input: 'feature' });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        progressFile: 'docs/todo.md', input: 'feature', foundIn: null, problem: null, repositories: null,
        uncommitted: { repository: 'backend', paths: ['README.md', 'docs/specifications/feature.md', 'docs/todo.md'], more: 0 },
      });
    });

    it('says nothing about Main\'s files when the todo is committed', async () => {
      const repo = repoWithUncommittedTodo();
      repo.git('add', 'docs/todo.md');
      repo.git('commit', '-m', 'todo');
      const { ctx, workflow } = await ready({ repo: repo.home });
      const response = await request(ctx.app).post(`${base}/run-plans`).send({ workflowId: workflow.id, project: 'Demo', input: 'feature' });
      expect(response.body).toMatchObject({ foundIn: 'backend', uncommitted: null });
    });

    it('neither offers nor makes the move when Git ignores the todo, since it would not go with the task', async () => {
      const repo = repoWithUncommittedTodo();
      writeFileSync(path.join(repo.home, '.git/info/exclude'), 'docs/todo.md\n');
      const { ctx, body, workflow } = await ready({ repo: repo.home });
      const plan = await request(ctx.app).post(`${base}/run-plans`).send({ workflowId: workflow.id, project: 'Demo', input: 'feature' });
      expect(plan.body).toMatchObject({ foundIn: null, uncommitted: null });
      const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, newTask: {}, moveMainChanges: true });
      expect(response.status).toBe(409);
      expect(response.body.message).toBe('docs/todo.md is ignored by Git in backend, so it would not move with Main\'s uncommitted changes. Commit it, or stop ignoring it.');
      expect(ctx.taskStore.list()).toEqual([]);
      expect(existsSync(path.join(repo.home, 'docs/todo.md'))).toBe(true);
    });

    it('accepts the move only for a new task', async () => {
      const { ctx, body } = await ready();
      const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, moveMainChanges: true });
      expect(response.status).toBe(400);
      expect(response.body.errors).toContainEqual({ field: 'moveMainChanges', message: 'Moving Main\'s uncommitted changes is only for a new task' });
    });

    it('rejects a move flag that is not true or false', async () => {
      const { ctx, body } = await ready();
      const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, newTask: {}, moveMainChanges: 'yes' });
      expect(response.status).toBe(400);
      expect(response.body.errors).toContainEqual({ field: 'moveMainChanges', message: 'Use true or false' });
    });
  });

  it('starts in an adopted task whose progress file is only untracked', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-adopt-run-')));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'backend');
    const tree = path.join(root, 'worktrees', 'backend-spec');
    mkdirSync(home);
    const git = (...args) => execFileSync('git', ['-C', home, ...args], { encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    writeFileSync(path.join(home, 'README.md'), 'base');
    git('add', 'README.md');
    git('commit', '-m', 'base');
    mkdirSync(path.dirname(tree));
    git('worktree', 'add', '-b', 'feature/spec', tree);
    mkdirSync(path.join(tree, 'docs'));
    writeFileSync(path.join(tree, 'docs/todo.md'), '# untracked');
    const { ctx, body } = await ready({ repo: home });
    const task = await ctx.taskService.adoptWorktree({ project: 'Demo', worktreePath: tree });
    const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, taskId: task.id });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ taskId: task.id });
    expect(ctx.runStore.get(response.body.id).worktreePath).toBe(tree);
    expect(readFileSync(path.join(tree, 'docs/todo.md'), 'utf8')).toBe('# untracked');
  });

  it.each([
    ['/Users/me/git/demo/docs/todos/plan.md', 'docs//Users/me/git/demo/docs/todos/plan.md'],
    ['../outside.md', 'docs/../outside.md'],
    ['todos/plan', 'docs/todos/plan'],
    [`todos/${'x'.repeat(600)}.md`, `docs/todos/${'x'.repeat(109)}…`],
  ])('says what the progress file would be when the input %j does not complete its path', async (input, shown) => {
    const { ctx, body } = await ready();
    const workflow = ctx.workflowStore.create({ name: 'Templated', agentsDecide: false, progressFile: 'docs/{input}', nodes: [node(ctx.agentStore.list()[0].id, { prompt: 'Work on {input}' })] });
    const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, workflowId: workflow.id, input });
    expect(result.status).toBe(400);
    expect(result.body.errors).toEqual([{
      field: 'input',
      message: `This workflow reads its progress from docs/{input}. With this input that is "${shown}", which is not the path of a .md file inside the project. Type only the part that replaces {input}.`,
    }]);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it.each([
    ['blob', 201], ['missing', 400], ['untracked', 400], ['tree', 400],
  ])('checks the linked project commit for a %s path before storing a new run', async (kind, status) => {
    const execFile = vi.fn((_command, args, _options, callback) => {
      // A refused file is then looked for on the upstream: this branch tracks none.
      if (args[2] === 'rev-parse') { callback(null, 'main\n', ''); return; }
      if (args[2] === 'for-each-ref') { callback(null, '\0\n', ''); return; }
      expect(args).toEqual(['-C', PROJECT.path, 'ls-tree', '-z', 'HEAD', '--', 'docs/todo.md']);
      callback(null, kind === 'blob' ? '100644 blob abc\tdocs/todo.md\0' : kind === 'tree' ? '040000 tree abc\tdocs/todo.md\0' : '', '');
    });
    const { ctx, body } = await ready({ routerDeps: { execFile } });
    const result = await request(ctx.app).post(`${base}/runs`).send(body);
    expect(result.status).toBe(status);
    expect(execFile.mock.calls.filter(([, args]) => args.includes('ls-tree'))).toHaveLength(1);
    if (status === 400) {
      expect(result.body.errors).toContainEqual({ field: 'input', message: 'docs/todo.md is not in this repository at its current commit. Commit it, or start the run from the project that contains it.' });
      expect(ctx.runStore.list()).toHaveLength(0);
      expect(ctx.scheduled).toHaveLength(0);
    }
  });

  describe('a progress file missing at the current commit but on the upstream branch', () => {
    // HEAD lacks the todo; origin/main, as last fetched, has it and commits main lacks.
    const upstreamHas = (files, counts) => vi.fn((_command, args, _options, callback) => {
      const [command] = args.slice(2);
      if (command === 'rev-parse') return callback(null, 'main\n', '');
      if (command === 'for-each-ref') return callback(null, 'origin/main\0\n', '');
      if (command === 'rev-list') return callback(null, `${counts}\n`, '');
      const file = args.at(-1);
      const ref = args[4];
      return callback(null, ref === 'origin/main' && files.includes(file) ? `100644 blob abc\t${file}\0` : '', '');
    });

    it('says the todo is on the upstream main has diverged from, and how to bring it in', async () => {
      const { ctx, body } = await ready({ routerDeps: { execFile: upstreamHas(['docs/todo.md'], '1\t3') } });
      const result = await request(ctx.app).post(`${base}/runs`).send(body);
      expect(result.status).toBe(400);
      expect(result.body.errors).toEqual([{ field: 'input', message: 'docs/todo.md is not in this repository at its current commit. It is on origin/main, which main has diverged from (1 commit ahead, 3 behind): merge or rebase origin/main into main, then start the run again.' }]);
      expect(ctx.runStore.list()).toEqual([]);
    });

    it('says to pull when main is only behind the upstream', async () => {
      const { ctx, body } = await ready({ routerDeps: { execFile: upstreamHas(['docs/todo.md'], '0\t1') } });
      const result = await request(ctx.app).post(`${base}/runs`).send(body);
      expect(result.status).toBe(400);
      expect(result.body.errors).toEqual([{ field: 'input', message: 'docs/todo.md is not in this repository at its current commit. It is on origin/main, which main is 1 commit behind: pull origin/main into main, then start the run again.' }]);
    });

    it('names the reading that is on the upstream when the input was typed as a whole path', async () => {
      const execFile = upstreamHas(['docs/todos/tag-pings.md'], '2\t4');
      const { ctx, body } = await ready({ routerDeps: { execFile } });
      const workflow = ctx.workflowStore.create({ name: 'Templated', agentsDecide: false, progressFile: 'docs/{input}', nodes: [node(ctx.agentStore.list()[0].id, { prompt: 'Work on {input}' })] });
      const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, workflowId: workflow.id, input: 'docs/todos/tag-pings.md' });
      expect(result.status).toBe(400);
      expect(result.body.errors).toEqual([{ field: 'input', message: 'Neither docs/docs/todos/tag-pings.md nor docs/todos/tag-pings.md is in this repository at its current commit. docs/todos/tag-pings.md is on origin/main, which main has diverged from (2 commits ahead, 4 behind): merge or rebase origin/main into main, then start the run again.' }]);
    });

    it('keeps the plain refusal when the upstream lacks the todo too', async () => {
      const { ctx, body } = await ready({ routerDeps: { execFile: upstreamHas([], '1\t3') } });
      const result = await request(ctx.app).post(`${base}/runs`).send(body);
      expect(result.status).toBe(400);
      expect(result.body.errors).toEqual([{ field: 'input', message: 'docs/todo.md is not in this repository at its current commit. Commit it, or start the run from the project that contains it.' }]);
    });
  });

  describe('an input typed as the whole path of the progress file', () => {
    const committed = files => vi.fn((_command, args, _options, callback) => {
      const file = args.at(-1);
      callback(null, files.includes(file) ? `100644 blob abc\t${file}\0` : '', '');
    });
    const templated = (ctx, progressFile = 'docs/{input}') => ctx.workflowStore.create({ name: 'Templated', agentsDecide: false, progressFile,
      nodes: [node(ctx.agentStore.list()[0].id, { prompt: 'Work through docs/{input} now' })] });
    const looked = execFile => execFile.mock.calls.filter(([, args]) => args.includes('ls-tree')).map(([, args]) => args.at(-1));

    it('starts the run with the part that replaces {input}, in its prompts and its progress file', async () => {
      const execFile = committed(['docs/todos/tag-pings.md']);
      const { ctx, body } = await ready({ routerDeps: { execFile } });
      const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, workflowId: templated(ctx).id, input: 'docs/todos/tag-pings.md' });
      expect(result.status).toBe(201);
      // As typed first, then the whole-path reading.
      expect(looked(execFile)).toEqual(['docs/docs/todos/tag-pings.md', 'docs/todos/tag-pings.md']);
      const run = ctx.runStore.get(result.body.id);
      expect(run.input).toBe('todos/tag-pings.md');
      expect(result.body.input).toBe('todos/tag-pings.md');
      expect(run.definition.progressFile).toBe('docs/todos/tag-pings.md');
      expect(run.definition.steps.at(-1).prompt).toContain('Work through docs/todos/tag-pings.md now');
    });

    it('reads the input as typed when that file is there, even if the whole-path reading is there too', async () => {
      const execFile = committed(['docs/docs/todos/tag-pings.md', 'docs/todos/tag-pings.md']);
      const { ctx, body } = await ready({ routerDeps: { execFile } });
      const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, workflowId: templated(ctx).id, input: 'docs/todos/tag-pings.md' });
      expect(result.status).toBe(201);
      expect(looked(execFile)).toEqual(['docs/docs/todos/tag-pings.md']);
      expect(ctx.runStore.get(result.body.id)).toMatchObject({ input: 'docs/todos/tag-pings.md', definition: { progressFile: 'docs/docs/todos/tag-pings.md' } });
    });

    it('refuses with both places it looked when neither file is there', async () => {
      const execFile = committed([]);
      const { ctx, body } = await ready({ routerDeps: { execFile } });
      const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, workflowId: templated(ctx).id, input: 'docs/todos/tag-pings.md' });
      expect(result.status).toBe(400);
      expect(result.body.errors).toEqual([{ field: 'input', message: 'Neither docs/docs/todos/tag-pings.md nor docs/todos/tag-pings.md is in this repository at its current commit. Commit it, or start the run from the project that contains it.' }]);
      expect(ctx.runStore.list()).toEqual([]);
    });

    it('takes the part from a template that also ends the path', async () => {
      const execFile = committed(['docs/todos/feature.md']);
      const { ctx, body } = await ready({ routerDeps: { execFile } });
      const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, workflowId: templated(ctx, 'docs/todos/{input}.md').id, input: 'docs/todos/feature.md' });
      expect(result.status).toBe(201);
      expect(ctx.runStore.get(result.body.id)).toMatchObject({ input: 'feature', definition: { progressFile: 'docs/todos/feature.md' } });
    });

    it('keeps the one place in the refusal when the input cannot be a whole path', async () => {
      const execFile = committed([]);
      const { ctx, body } = await ready({ routerDeps: { execFile } });
      const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, workflowId: templated(ctx).id, input: 'todos/tag-pings.md' });
      expect(result.status).toBe(400);
      expect(result.body.errors).toEqual([{ field: 'input', message: 'docs/todos/tag-pings.md is not in this repository at its current commit. Commit it, or start the run from the project that contains it.' }]);
      expect(looked(execFile)).toEqual(['docs/todos/tag-pings.md']);
    });

    it('answers a replay of the same request with the same run', async () => {
      const execFile = committed(['docs/todos/tag-pings.md']);
      const { ctx, body } = await ready({ routerDeps: { execFile } });
      const start = { ...body, workflowId: templated(ctx).id, input: 'docs/todos/tag-pings.md' };
      const first = await request(ctx.app).post(`${base}/runs`).send(start);
      const replay = await request(ctx.app).post(`${base}/runs`).send(start);
      expect([first.status, replay.status]).toEqual([201, 200]);
      expect(replay.body.id).toBe(first.body.id);
      // The request is known by what was typed: the part alone under the same id is another request.
      expect((await request(ctx.app).post(`${base}/runs`).send({ ...start, input: 'todos/tag-pings.md' })).status).toBe(409);
    });

    it('finds the whole path in a chosen worktree too', async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'cd-progress-whole-'));
      cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      const worktreePath = path.join(root, 'worktree');
      mkdirSync(path.join(worktreePath, 'docs/todos'), { recursive: true });
      writeFileSync(path.join(worktreePath, 'docs/todos/tag-pings.md'), '# todo');
      const listWorktrees = vi.fn(async () => [{ path: worktreePath, head: 'a'.repeat(40), branch: 'feature/x', missing: false }]);
      const { ctx, body } = await ready({ routerDeps: { listWorktrees, readWorktreeChanges: async () => ({ readable: true, dirty: false }) } });
      const start = { ...body, workflowId: templated(ctx).id, worktreePath };
      const absent = await request(ctx.app).post(`${base}/runs`).send({ ...start, requestId: 'whole-absent', input: 'docs/todos/other.md' });
      expect(absent.status).toBe(400);
      expect(absent.body.errors).toEqual([{ field: 'input', message: 'Neither docs/docs/todos/other.md nor docs/todos/other.md is in the chosen worktree. Add it there, or choose the worktree that contains it.' }]);
      const found = await request(ctx.app).post(`${base}/runs`).send({ ...start, input: 'docs/todos/tag-pings.md' });
      expect(found.status).toBe(201);
      expect(ctx.runStore.get(found.body.id)).toMatchObject({ input: 'todos/tag-pings.md', definition: { progressFile: 'docs/todos/tag-pings.md' } });
    });
  });

  it('does not check progress on an idempotent replay after the file disappears', async () => {
    const execFile = vi.fn((_command, _args, _options, callback) => callback(null, '100644 blob abc\tdocs/todo.md\0', ''));
    const { ctx, body } = await ready({ routerDeps: { execFile } });
    const first = await request(ctx.app).post(`${base}/runs`).send(body);
    expect(first.status).toBe(201);
    execFile.mockClear();
    const replay = await request(ctx.app).post(`${base}/runs`).send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('surfaces an unexpected git failure as a server error', async () => {
    const execFile = vi.fn((_command, _args, _options, callback) => callback(new Error('git crashed'), '', 'fatal: git crashed'));
    const { ctx, body } = await ready({ routerDeps: { execFile } });
    const result = await request(ctx.app).post(`${base}/runs`).send(body);
    expect(result.status).toBe(500);
    expect(ctx.runStore.list()).toHaveLength(0);
  });

  it('does not consult the guard for a workflow without progressFile', async () => {
    const execFile = vi.fn();
    const ctx = await setup({ routerDeps: { execFile } });
    const { workflow } = await seedReady(ctx);
    const result = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'no-progress', workflowId: workflow.id, project: 'Demo', input: 'feature' });
    expect(result.status).toBe(201);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(['present', 'absent', 'outside'])('checks a chosen worktree for a %s file', async kind => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cd-progress-boundary-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const worktreePath = path.join(root, 'worktree');
    mkdirSync(path.join(worktreePath, 'docs'), { recursive: true });
    if (kind === 'present') writeFileSync(path.join(worktreePath, 'docs/todo.md'), '# todo');
    if (kind === 'outside') {
      writeFileSync(path.join(root, 'outside.md'), '# outside');
      symlinkSync(path.join(root, 'outside.md'), path.join(worktreePath, 'docs/todo.md'));
    }
    const listWorktrees = vi.fn(async () => [{ path: worktreePath, head: 'a'.repeat(40), branch: 'feature/x', missing: false }]);
    const { ctx, body } = await ready({ routerDeps: { listWorktrees, readWorktreeChanges: async () => ({ readable: true, dirty: false }) } });
    const result = await request(ctx.app).post(`${base}/runs`).send({ ...body, worktreePath });
    expect(result.status).toBe(kind === 'present' ? 201 : 400);
    if (kind !== 'present') {
      expect(result.body.errors).toContainEqual({ field: 'input', message: 'docs/todo.md is not in the chosen worktree. Add it there, or choose the worktree that contains it.' });
      expect(ctx.runStore.list()).toHaveLength(0);
    }
  });
});

describe('pipelines API — workflows and settings', () => {
  it('round limits validate each field, detect stale writes and survive legacy clients', async () => {
    const { app } = await setup();
    const url = base + '/settings';
    const body = { setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 };
    const valid = { max: 100, roundsPerPhase: 10, noProgressRounds: 100 };
    const send = roundLimits => request(app).put(url).send({ ...body, roundLimits });
    for (const bad of [null, [], '', {}, { ...valid, extra: 1 }, { ...valid, max: 101 },
      { ...valid, max: '40' }, { ...valid, roundsPerPhase: 11 }, { ...valid, noProgressRounds: 101 },
      { ...valid, noProgressRounds: 1 }, { ...valid, max: '<script>bad()</script>' }]) {
      const result = await send(bad).expect(400);
      expect(result.body).toMatchObject({ status: 400, traceId: expect.any(String),
        errors: expect.arrayContaining([expect.objectContaining({ field: expect.stringMatching(/^roundLimits/) })]) });
      expect(result.text).not.toContain('<script>');
    }
    const failed = await send({ max: 0, roundsPerPhase: 0, noProgressRounds: null }).expect(400);
    expect(failed.body.errors.map(e => e.field)).toEqual(expect.arrayContaining(['roundLimits.max', 'roundLimits.roundsPerPhase', 'roundLimits.noProgressRounds']));
    expect((await send(valid).expect(200)).body.roundLimits).toEqual(valid);
    await send(valid).expect(409);
    await request(app).put(url).send({ ...body, revision: 2 }).expect(200);
    expect((await request(app).get(url).expect(200)).body.roundLimits).toEqual(valid);
  });
  it('keeps the plugins switched off for run agents, validates each entry and survives legacy clients', async () => {
    const { app } = await setup();
    const url = base + '/settings';
    const body = { setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 };
    const send = (agentPluginsOff, revision = 1) => request(app).put(url).send({ ...body, revision, agentPluginsOff });
    expect((await request(app).get(url).expect(200)).body.agentPluginsOff).toEqual([]);

    const side = 'a'.repeat(100);
    for (const bad of [null, '', 'notes@example-market', {}, 7, [null], [''], [7], [{}], [['notes@example-market']],
      ['notes'], ['@example-market'], ['notes@'], ['notes@example market'], ["notes@example'market"], ['notes@example-market\n'],
      ['-notes@example-market'], [`${side}a@example-market`], [`notes@${side}a`],
      ['notes@example-market', 'notes@example-market'],
      ["'; DROP TABLE pipeline_settings; --@example-market"], ['<script>bad()</script>@example-market'], ['$(touch /srv/app/x)@example-market'],
      Array.from({ length: 21 }, (_, index) => `plugin-${index}@example-market`),
      Array.from({ length: 5000 }, () => '<script>bad()</script>')]) {
      const result = await send(bad).expect(400);
      expect(result.body).toMatchObject({ status: 400, traceId: expect.any(String),
        errors: expect.arrayContaining([expect.objectContaining({ field: expect.stringMatching(/^agentPluginsOff/) })]) });
      expect(result.text).not.toContain('<script>');
      expect(result.text).not.toContain('DROP TABLE');
    }
    // Every entry that is wrong is named, not only the first.
    const several = await send(['notes', 'fine@example-market', 'fine@example-market', 'also bad']).expect(400);
    expect(several.body.errors).toEqual([
      { field: 'agentPluginsOff[0]', message: expect.stringContaining('name@marketplace') },
      { field: 'agentPluginsOff[2]', message: 'This plugin is already in the list' },
      { field: 'agentPluginsOff[3]', message: expect.stringContaining('name@marketplace') },
    ]);
    expect((await request(app).get(url).expect(200)).body).toMatchObject({ agentPluginsOff: [], revision: 1 });

    const most = Array.from({ length: 20 }, (_, index) => `plugin-${index}@example-market`);
    expect((await send(most).expect(200)).body).toMatchObject({ agentPluginsOff: most, revision: 2 });
    // The same request again is a stale write, not a second change.
    await send(most).expect(409);
    const longest = [`${side}@${side}`, 'browser.tools@example_market-2'];
    expect((await send(longest, 2).expect(200)).body.agentPluginsOff).toEqual(longest);
    // A client that does not know the list leaves it as saved.
    expect((await request(app).put(url).send({ ...body, revision: 3 }).expect(200)).body.agentPluginsOff).toEqual(longest);
    expect((await send([], 4).expect(200)).body).toMatchObject({ agentPluginsOff: [], revision: 5 });
    expect((await request(app).get(url).expect(200)).body.agentPluginsOff).toEqual([]);
  });
  it('validates setup effort against the chosen preset and round trips it', async () => {
    const ctx = await setup();
    const agent = ctx.agentStore.create(agentBody({ launchCommand: 'command codex --model gpt-6-sol' }));
    const send = setupEffort => request(ctx.app).put(`${base}/settings`).send({ setupAgentId: agent.id, setupEffort, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    expect((await send('invalid').expect(400)).body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'setupEffort' })]));
    expect((await send('high').expect(200)).body).toMatchObject({ setupAgentId: agent.id, setupEffort: 'high' });
    expect((await request(ctx.app).get(`${base}/settings`).expect(200)).body.setupEffort).toBe('high');
  });
  it('creates a workflow referencing an existing agent and updates settings', async () => {
    const { app, agentStore } = await setup();
    const agent = agentStore.create(agentBody());

    const created = await request(app).post(`${base}/workflows`).send({
      name: 'Feature', agentsDecide: false,
      nodes: [node(agent.id)],
    });
    expect(created.status).toBe(201);
    expect(created.body.nodes).toHaveLength(1);
    expect(created.body.revision).toBe(1);

    const settings = await request(app).get(`${base}/settings`);
    expect(settings.body).toEqual({ roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 }, agentPluginsOff: [], setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });

    const updated = await request(app).put(`${base}/settings`).send({
      setupAgentId: agent.id,
      setupEffort: null,
      defaultBaseBranch: 'develop',
      timeouts: TIMEOUTS,
      revision: 1,
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({ roundLimits: { max: 40, roundsPerPhase: 3, noProgressRounds: 2 }, agentPluginsOff: [], setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: 'develop', timeouts: TIMEOUTS, revision: 2 });

    const unnamed = await request(app).put(`${base}/settings`).send({ setupAgentId: agent.id, setupEffort: null, revision: 2 });
    expect(unnamed.status).toBe(400);
    expect(unnamed.body.errors.map(error => error.field)).toContain('defaultBaseBranch');
    const invalidTimeout = await request(app).put(`${base}/settings`).send({
      setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: 'develop', timeouts: { ...TIMEOUTS, resetSettleSeconds: 4 }, revision: 2,
    });
    expect(invalidTimeout.status).toBe(400);
    expect(invalidTimeout.body.errors).toEqual([{ field: 'timeouts.resetSettleSeconds', message: 'Use an integer from 5 to 600' }]);
  });

  it('rejects a workflow node whose role is absent from the catalog', async () => {
    const { app } = await setup();
    const response = await request(app).post(`${base}/workflows`).send({
      name: 'Feature', agentsDecide: false,
      nodes: [node(null, { role: 'Unlisted role' })],
    });
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([
      { field: 'nodes[0].role', message: 'Choose an existing role' },
    ]);
  });

  it('returns 409 for duplicate workflow names and stale settings revision', async () => {
    const { app, agentStore } = await setup();
    const agent = agentStore.create(agentBody());
    await request(app).post(`${base}/workflows`).send({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });
    const dup = await request(app).post(`${base}/workflows`).send({ name: 'feature', agentsDecide: false, nodes: [node(agent.id)] });
    expect(dup.status).toBe(409);

    const stale = await request(app).put(`${base}/settings`).send({ setupAgentId: null, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 9 });
    expect(stale.status).toBe(409);
  });
});

describe('pipelines API — preflight and runs', () => {
  it('reports preflight eligibility for an existing project', async () => {
    const { app, preflight } = await setup();
    const response = await request(app).get(`${base}/preflight`).query({ project: 'Demo' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      project: 'Demo',
      host: 'local',
      eligible: true,
      reasons: [],
      branch: 'main',
      head: 'a'.repeat(40),
      dirty: false,
    });
    expect(preflight).toHaveBeenCalled();
  });

  it('returns 404 when preflight project is unknown', async () => {
    const { app } = await setup();
    const response = await request(app).get(`${base}/preflight`).query({ project: 'Ghost' });
    expect(response.status).toBe(404);
    expect(response.body.traceId).toEqual(expect.any(String));
    expect(response.headers['x-trace-id']).toBe(response.body.traceId);
  });

  it('starts a run, returns the run view without a Setup step, and schedules engine.start', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);

    const started = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'run-3f2a9c',
      workflowId: workflow.id,
      project: 'Demo',
      input: 'docs/todos/feature.md',
    });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({
      requestId: 'run-3f2a9c',
      workflowId: workflow.id,
      workflowName: 'Feature',
      project: 'Demo',
      input: 'docs/todos/feature.md',
      status: 'pending',
      currentStepIndex: 0,
      attachments: [],
      worktree: {
        state: 'not_created',
        baseCommit: null,
        branch: expect.stringMatching(/^workflow\/feature-/),
        path: expect.stringContaining('/worktrees/codedeck-feature-'),
      },
      actions: { stop: true, resume: false, continue: false, cleanup: false },
    });
    expect(started.body.steps).toHaveLength(2);
    expect(started.body.steps[0]).toMatchObject({
      index: 0,
      kind: 'setup', role: '', askOwner: false, readOnly: false, approval: false,
      name: 'Setup',
      agentName: 'codex-sol-high',
      status: 'pending',
      repeat: { mode: 'until_complete', max: 3 },
    });
    expect(started.body.steps[1]).toMatchObject({
      index: 1,
      kind: 'node', role: 'Developer', askOwner: false, readOnly: false, approval: false,
      name: 'Develop',
      agentName: 'codex-sol-high',
      status: 'pending',
    });
    expect(ctx.runStore.get(started.body.id).definition.steps[0].prompt).toMatch(/fresh git worktree/);

    expect(ctx.engine.start).not.toHaveBeenCalled();
    ctx.flushStart();
    expect(ctx.engine.start).toHaveBeenCalledWith(started.body.id);

    const got = await request(ctx.app).get(`${base}/runs/${started.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.id).toBe(started.body.id);

    const listed = await request(ctx.app).get(`${base}/runs`);
    expect(listed.body.data.map(r => r.id)).toEqual([started.body.id]);
  });

  it('replays the same requestId with 200 and conflicts on a different body', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);
    const body = {
      requestId: 'run-replay',
      workflowId: workflow.id,
      project: 'Demo',
      input: 'one',
    };
    const first = await request(ctx.app).post(`${base}/runs`).send(body);
    expect(first.status).toBe(201);

    const replay = await request(ctx.app).post(`${base}/runs`).send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(ctx.engine.start).toHaveBeenCalledTimes(0);
    ctx.flushStart();
    expect(ctx.engine.start).toHaveBeenCalledTimes(1);

    const conflict = await request(ctx.app).post(`${base}/runs`).send({ ...body, input: 'two' });
    expect(conflict.status).toBe(409);
  });

  it('returns 404 when the workflow or project is missing', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);

    const missingWorkflow = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'a',
      workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678',
      project: 'Demo',
      input: 'x',
    });
    expect(missingWorkflow.status).toBe(404);

    const missingProject = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'b',
      workflowId: workflow.id,
      project: 'Ghost',
      input: 'x',
    });
    expect(missingProject.status).toBe(404);
  });

  it('returns 409 with reason codes when start preconditions fail', async () => {
    const ctx = await setup({
      preflight: vi.fn(async () => ({
        eligible: false,
        reasons: [{ code: 'setup_agent_missing', message: 'Choose a setup agent in Settings → Workflows.' }],
        branch: null,
        head: null,
        dirty: null,
      })),
    });
    const { workflow } = await seedReady(ctx);
    const response = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'preflight-fail',
      workflowId: workflow.id,
      project: 'Demo',
      input: 'x',
    });
    expect(response.status).toBe(409);
    expect(response.body.reasons).toEqual([
      { code: 'setup_agent_missing', message: expect.any(String) },
    ]);
  });

  it('returns 400 when input is required by {input} or composed prompts are oversized', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);

    const empty = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'empty-input',
      workflowId: workflow.id,
      project: 'Demo',
      input: '',
    });
    expect(empty.status).toBe(400);
    expect(empty.body.errors).toEqual([
      { field: 'input', message: expect.stringMatching(/input/i) },
    ]);

    const agent = ctx.agentStore.create(agentBody({ name: 'big' }));
    const huge = ctx.workflowStore.create({
      name: 'Huge', agentsDecide: false,
      nodes: [node(agent.id, { name: 'Big', prompt: '{input}'.repeat(4) })],
    });
    const boundaryInput = `first\n\n${'y'.repeat(4089)}`;
    const atLimit = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'exact-compose-limit', workflowId: huge.id, project: 'Demo', input: boundaryInput,
    });
    expect(atLimit.status).toBe(201);
    expect(ctx.runStore.get(atLimit.body.id).definition.steps.at(-1).prompt).toBe(boundaryInput.repeat(4));

    const oneOver = ctx.workflowStore.create({
      name: 'OverLimit', agentsDecide: false,
      nodes: [node(agent.id, { name: 'Big', prompt: `${'{input}'.repeat(4)}x` })],
    });
    const oversized = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'oversized-compose',
      workflowId: oneOver.id,
      project: 'Demo',
      input: boundaryInput,
    });
    expect(oversized.status).toBe(400);
    expect(oversized.body.errors).toEqual([{ field: 'input', message: 'Composed prompt must be at most 16384 characters' }]);
  });

  it('accepts descriptive multiline input, normalizes line endings, and keeps path Progress input single-line', async () => {
    const ctx = await setup();
    const { agent, workflow } = await seedReady(ctx);
    const paragraphs = 'First paragraph.\r\n\rSecond paragraph with trailing spaces.  \n';
    const started = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'multiline-descriptive',
      workflowId: workflow.id,
      project: 'Demo',
      input: paragraphs,
    });
    expect(started.status).toBe(201);
    const stored = ctx.runStore.get(started.body.id);
    expect(stored.input).toBe('First paragraph.\n\nSecond paragraph with trailing spaces.  \n');
    expect(stored.definition.inputMode).toBe('descriptive');
    expect(stored.definition.steps.at(-1).prompt).toContain('First paragraph.\n\nSecond paragraph');
    expect(started.body.input).toBe(stored.input);
    const replayed = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'multiline-descriptive', workflowId: workflow.id, project: 'Demo', input: stored.input,
    });
    expect(replayed.status).toBe(200);
    expect(replayed.body).toMatchObject({ id: started.body.id, input: stored.input });

    const whitespace = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'whitespace-only',
      workflowId: workflow.id,
      project: 'Demo',
      input: '  \n\n  ',
    });
    expect(whitespace.status).toBe(400);
    expect(whitespace.body.errors).toEqual([{ field: 'input', message: expect.stringMatching(/input/i) }]);

    const optional = ctx.workflowStore.create({
      name: 'Optional', agentsDecide: false,
      nodes: [node(agent.id, { prompt: 'No placeholder' })],
    });
    const emptyOk = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'empty-ok',
      workflowId: optional.id,
      project: 'Demo',
      input: '',
    });
    expect(emptyOk.status).toBe(201);
    expect(ctx.runStore.get(emptyOk.body.id).input).toBe('');

    const execFile = vi.fn((_command, args, _options, callback) => {
      callback(null, args.at(-1) === 'docs/todo.md' ? '100644 blob abc\tdocs/todo.md\0' : '', '');
    });
    const fixedCtx = await setup({ routerDeps: { execFile } });
    staff(fixedCtx, fixedCtx.agentStore.create(agentBody()));
    fixedCtx.settingsStore.update({ setupAgentId: fixedCtx.agentStore.list()[0].id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const fixedWorkflow = fixedCtx.workflowStore.create({
      name: 'FixedProgress', agentsDecide: false, progressFile: 'docs/todo.md',
      nodes: [node(fixedCtx.agentStore.list()[0].id, { prompt: 'Work' })],
    });
    const fixedStart = await request(fixedCtx.app).post(`${base}/runs`).send({
      requestId: 'fixed-multiline',
      workflowId: fixedWorkflow.id,
      project: 'Demo',
      input: 'Notes about the work\nwith a second line',
    });
    expect(fixedStart.status).toBe(201);
    expect(fixedCtx.runStore.get(fixedStart.body.id).input).toBe('Notes about the work\nwith a second line');

    const pathWorkflow = ctx.workflowStore.create({
      name: 'PathProgress', agentsDecide: false, progressFile: 'docs/{input}',
      nodes: [node(agent.id, { prompt: 'Work on {input}' })],
    });
    const pathReject = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'path-multiline',
      workflowId: pathWorkflow.id,
      project: 'Demo',
      input: 'todos/x.md\nmore',
    });
    expect(pathReject.status).toBe(400);
    expect(pathReject.body.errors).toEqual([{
      field: 'input',
      message: 'Use 0–4096 characters on one line without control characters',
    }]);
    expect(ctx.runStore.getByRequestId('path-multiline')).toBeNull();

    const withLiteral = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'literal-input-token',
      workflowId: workflow.id,
      project: 'Demo',
      input: 'contains {input} literally\nand another line',
      newTask: {},
    });
    expect(withLiteral.status).toBe(201);
    const literalRun = ctx.runStore.get(withLiteral.body.id);
    expect(literalRun.definition.steps.at(-1).prompt).toBe('Implement contains {input} literally\nand another line');
    expect(literalRun.definition.inputMode).toBe('descriptive');
    expect(withLiteral.body.taskId).toEqual(expect.any(String));
    expect(ctx.taskStore.get(withLiteral.body.taskId).title).toBe('contains {input} literally and another line');
  });

  it('requires a title or nonblank input for a new task even if the workflow input is optional', async () => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const optional = ctx.workflowStore.create({
      name: 'Optional', agentsDecide: false,
      nodes: [node(agent.id, { prompt: 'No placeholder' })],
    });
    const start = { requestId: 'untitled-empty', workflowId: optional.id, project: 'Demo', input: ' \n\n ', newTask: {} };
    const rejected = await request(ctx.app).post(`${base}/runs`).send(start);
    expect(rejected.status).toBe(400);
    expect(rejected.body.errors).toContainEqual({ field: 'input', message: expect.stringMatching(/title/i) });
    expect(ctx.taskService.plan).not.toHaveBeenCalled();

    const started = await request(ctx.app).post(`${base}/runs`).send({ ...start, newTask: { title: 'Explicit title' } });
    expect(started.status).toBe(201);
    expect(ctx.taskStore.get(started.body.taskId).title).toBe('Explicit title');
    expect(ctx.runStore.get(started.body.id).input).toBe(start.input);
  });

  it('starts a multi-node workflow with Setup as step 0', async () => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const multi = ctx.workflowStore.create({
      name: 'TwoSteps', agentsDecide: false,
      nodes: [
        node(agent.id, { name: 'One' }),
        node(agent.id, { name: 'Two' }),
      ],
    });
    const response = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'multi-node',
      workflowId: multi.id,
      project: 'Demo',
      input: 'x',
    });
    expect(response.status).toBe(201);
    expect(response.body.steps.map(s => s.kind)).toEqual(['setup', 'node', 'node']);
    expect(response.body.steps.map(s => s.name)).toEqual(['Setup', 'One', 'Two']);
  });

  it('filters and sorts runs with a stable id tiebreaker across pages', async () => {
    // Fixed clock so createdAt collides and id is the only stable order.
    const times = [
      '2026-11-13T12:00:00.000Z',
      '2026-11-13T12:00:00.000Z',
      '2026-11-13T12:00:00.000Z',
    ];
    let i = 0;
    const db = new Database(':memory:');
    cleanup.push(() => db.close());
    const agentStore = createAgentStore(db);
    const workflowStore = createWorkflowStore(db);
    const settingsStore = createSettingsStore(db);
    const runStore = createRunStore(db, { now: () => times[Math.min(i++, times.length - 1)] });
    const agent = agentStore.create(agentBody());
    settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const workflow = workflowStore.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });

    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
    for (const [index, id] of ids.entries()) {
      runStore.create({
        id,
        requestId: `req-${index}`,
        workflowId: workflow.id,
        project: 'Demo',
        input: 'x',
        status: 'pending',
        stopReason: null,
        currentStepIndex: 0,
        error: null,
        definition: {
          workflowId: workflow.id,
          workflowName: 'Feature',
          workflowRevision: 1,
          agentsDecide: false,
          progressFile: null,
          notesDir: null,
          steps: [{
            kind: 'node', role: '', askOwner: false, readOnly: false, approval: false,
            name: 'Develop',
            prompt: 'Implement x',
            repeat: { mode: 'once' },
            agent: {
              id: agent.id,
              name: agent.name,
              launchCommand: agent.launchCommand,
              resetCommand: agent.resetCommand,
            },
          }],
        },
        steps: [{
          status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0,
          detail: null, startedAt: null, finishedAt: null, elapsedMs: 0,
        }],
        homePath: '/Users/me/git/codedeck',
        worktreePath: `/Users/me/git/worktrees/r-${index}`,
        worktreeBranch: `workflow/r-${index}`,
        baseCommit: null,
        worktreeState: 'not_created',
        worktreeDetail: null,
    inputRequest: null,
    taskId: null,
        finishedAt: null,
      });
    }

    const app = express();
    const roleStore = createRoleStore(db);
    for (const role of BUILT_IN_ROLES) roleStore.ensureRole(role.name, role.description);
    app.use(createPipelinesRouter({
      db,
      phaseRoundStore: createPhaseRoundStore(db),
      agentStore,
      roleStore,
      workflowStore,
      settingsStore,
      runStore,
      requestStore: createRequestStore(db),
      decisionStore: createDecisionStore(db),
      noteStore: createNoteStore(db),
      reviewStore: createReviewStore(db),
      answerStore: createAnswerStore(db),
      teamStore: createTeamStore(db),
      templateStore: createTemplateStore(db),
      stepPresetStore: createStepPresetStore(db),
      taskStore: createTaskStore(db),
      taskService: { plan: async () => { throw new Error('unused'); }, createPlanned: async () => { throw new Error('unused'); } },
      findProject: () => PROJECT,
      engine: { start: () => {} },
      closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
      preflight: async () => ({ eligible: true, reasons: [], branch: 'main', head: 'a'.repeat(40), dirty: false }),
      resolveHomeRepoPath: async () => '/Users/me/git/codedeck',
      scheduleStart: () => {},
    }));
    const server = await loopbackTestServer(app);

    const page0 = await request(server).get(`${base}/runs`).query({ size: 2, sort: 'createdAt,asc' });
    expect(page0.body.data.map(r => r.id)).toEqual([ids[0], ids[1]]);
    expect(page0.body.data.every(r => Array.isArray(r.attachments) && r.attachments.length === 0)).toBe(true);
    expect(page0.body.page.hasNextPage).toBe(true);

    const page1 = await request(server).get(`${base}/runs`).query({ page: 1, size: 2, sort: 'createdAt,asc' });
    expect(page1.body.data.map(r => r.id)).toEqual([ids[2]]);
    expect(page1.body.data[0].attachments).toEqual([]);

    const filtered = await request(server).get(`${base}/runs`).query({ project: 'Demo', open: 'true' });
    expect(filtered.body.page.totalElements).toBe(3);
  });

  it('projects ordered attachment name, path and size on detail and list without digests', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'attach-view',
      workflowId: workflow.id,
      project: 'Demo',
      input: 'x',
    });
    expect(started.status).toBe(201);
    const notesDir = ctx.runStore.get(started.body.id).definition.notesDir;
    const digest = 'cd'.repeat(32);
    const attachments = [
      { name: 'a.txt', path: `${notesDir}/attachments/01-a.txt`, sizeBytes: 1, digest },
      { name: 'b.txt', path: `${notesDir}/attachments/02-b.txt`, sizeBytes: 2, digest: 'ef'.repeat(32) },
    ];
    ctx.runStore.update(started.body.id, { attachments });

    const detail = await request(ctx.app).get(`${base}/runs/${started.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.attachments).toEqual([
      { name: 'a.txt', path: `${notesDir}/attachments/01-a.txt`, sizeBytes: 1 },
      { name: 'b.txt', path: `${notesDir}/attachments/02-b.txt`, sizeBytes: 2 },
    ]);
    expect(JSON.stringify(detail.body)).not.toMatch(/digest/);
    expect(JSON.stringify(detail.body)).not.toContain(digest);

    const listed = await request(ctx.app).get(`${base}/runs`).query({ size: 1 });
    expect(listed.body.data[0].attachments).toEqual(detail.body.attachments);

    const missing = await request(ctx.app).get(`${base}/runs/11111111-1111-4111-8111-111111111111`);
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ status: 404, traceId: expect.any(String) });
  });
});

describe('pipelines API — multipart run start', () => {
  // Accepted starts publish for real, so they work in a real repository with real run checkouts.
  async function stagingSetup() {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-pipe-attach-')));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    git('init', '-b', 'main');
    git('-c', 'user.name=API Test', '-c', 'user.email=api@test.local', 'commit', '--allow-empty', '-m', 'init');
    const stagingRoot = path.join(dir, 'staging');
    const ctx = await setup({ repo, routerDeps: { attachmentStagingRoot: stagingRoot, planNames: realPlanNames } });
    const { workflow } = await seedReady(ctx);
    return { ctx, workflow, stagingRoot };
  }

  function runFields(workflowId, requestId = 'mp-run') {
    return JSON.stringify({ requestId, workflowId, project: 'Demo', input: 'brief' });
  }

  it('accepts multipart with ordered files and returns public attachments without digests', async () => {
    const { ctx, workflow } = await stagingSetup();
    const response = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-ok'))
      .attach('files', Buffer.from('alpha'), 'a.txt')
      .attach('files', Buffer.from('beta'), 'b.txt');
    expect(response.status).toBe(201);
    expect(response.body.attachments).toEqual([
      expect.objectContaining({ name: 'a.txt', sizeBytes: 5, path: expect.stringMatching(/\.codedeck\/runs\/[0-9a-f]{8}\/attachments\//) }),
      expect.objectContaining({ name: 'b.txt', sizeBytes: 4 }),
    ]);
    expect(JSON.stringify(response.body)).not.toMatch(/digest/);
    expect(response.headers['x-trace-id']).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('returns 400 with indexed files[n] errors for an unsafe filename', async () => {
    const { ctx, workflow } = await stagingSetup();
    // Superagent basenames path separators; overlong names still reach the server.
    const response = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-bad-name'))
      .attach('files', Buffer.from('x'), `${'a'.repeat(256)}.txt`);
    expect(response.status).toBe(400);
    expect(response.type).toBe('application/problem+json');
    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'files[0]' })]);
    expect(response.body.traceId).toBe(response.headers['x-trace-id']);
  });

  it('returns 413 when more than 20 files are attached', async () => {
    const { ctx, workflow } = await stagingSetup();
    let req = request(ctx.app).post(`${base}/runs`).field('run', runFields(workflow.id, 'mp-too-many'));
    for (let i = 0; i < 21; i++) req = req.attach('files', Buffer.from(String(i)), `f${i}.txt`);
    const response = await req;
    expect(response.status).toBe(413);
    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'files' })]);
    expect(response.body.traceId).toBe(response.headers['x-trace-id']);
  });

  it('keeps hostile unexpected part names and content out of the problem and correlated warning', async () => {
    const { ctx, workflow } = await stagingSetup();
    const partName = 'hostile-<img src=x>';
    const partContent = 'private-part-marker';
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await request(ctx.app)
        .post(`${base}/runs`)
        .field('run', runFields(workflow.id, 'mp-hostile'))
        .field(partName, partContent)
        .attach('files', Buffer.from('x'), 'a.txt');
      expect(response.status).toBe(400);
      expect(response.body.traceId).toBe(response.headers['x-trace-id']);
      expect(response.body.errors).toEqual([expect.objectContaining({ field: 'field' })]);
      const correlatedWarning = warning.mock.calls.find(([line]) => line.includes(`traceId=${response.body.traceId}`));
      expect(correlatedWarning).toBeDefined();
      expect(JSON.stringify(correlatedWarning)).toMatch(/\bfield\b/);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(partContent);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(partName);
      expect(response.text).not.toContain(partContent);
      expect(response.text).not.toContain(partName);
    } finally {
      warning.mockRestore();
    }
  });

  it('returns 409 when a multipart start reuses a requestId with different launch fields', async () => {
    const { ctx, workflow } = await stagingSetup();
    const first = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-conflict'))
      .attach('files', Buffer.from('a'), 'a.txt');
    expect(first.status).toBe(201);
    const conflict = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', JSON.stringify({ requestId: 'mp-conflict', workflowId: workflow.id, project: 'Demo', input: 'changed' }))
      .attach('files', Buffer.from('a'), 'a.txt');
    expect(conflict.status).toBe(409);
  });

  it('returns 409 when attachment order or same-size bytes change under the same requestId', async () => {
    const { ctx, workflow } = await stagingSetup();
    const first = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-bytes'))
      .attach('files', Buffer.from('alpha'), 'a.txt')
      .attach('files', Buffer.from('beta'), 'b.txt');
    expect(first.status).toBe(201);
    const reordered = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-bytes'))
      .attach('files', Buffer.from('beta'), 'b.txt')
      .attach('files', Buffer.from('alpha'), 'a.txt');
    expect(reordered.status).toBe(409);
    const sameSize = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-bytes'))
      .attach('files', Buffer.from('ALPHA'), 'a.txt')
      .attach('files', Buffer.from('beta'), 'b.txt');
    expect(sameSize.status).toBe(409);
    const matching = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-bytes'))
      .attach('files', Buffer.from('alpha'), 'a.txt')
      .attach('files', Buffer.from('beta'), 'b.txt');
    expect(matching.status).toBe(200);
    expect(matching.body.id).toBe(first.body.id);
  });

  it('returns 500 when attachment staging cannot be created', async () => {
    const blocker = path.join(mkdtempSync(path.join(os.tmpdir(), 'cd-pipe-block-')), 'file');
    writeFileSync(blocker, 'x');
    cleanup.push(() => rmSync(path.dirname(blocker), { recursive: true, force: true }));
    const ctx = await setup({ routerDeps: { attachmentStagingRoot: blocker } });
    const { workflow } = await seedReady(ctx);
    const response = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', runFields(workflow.id, 'mp-storage'))
      .attach('files', Buffer.from('x'), 'a.txt');
    expect(response.status).toBe(500);
    expect(response.body.traceId).toBe(response.headers['x-trace-id']);
  });

  it('removes the staged files when the run JSON fails validation after parsing', async () => {
    const { ctx, stagingRoot } = await stagingSetup();
    const response = await request(ctx.app)
      .post(`${base}/runs`)
      .field('run', JSON.stringify({ requestId: 'mp-invalid', workflowId: 'not-a-uuid', project: 'Demo', input: 'brief' }))
      .attach('files', Buffer.from('alpha'), 'a.txt');
    expect(response.status).toBe(400);
    const attempts = path.join(stagingRoot, 'attempts');
    expect(existsSync(attempts) ? readdirSync(attempts) : []).toEqual([]);
  });

  it('keeps JSON attachment-free starts working alongside multipart', async () => {
    const { ctx, workflow } = await stagingSetup();
    const json = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'json-still',
      workflowId: workflow.id,
      project: 'Demo',
      input: 'plain',
    });
    expect(json.status).toBe(201);
    expect(json.body.attachments).toEqual([]);
  });
});

describe('pipelines API — hostile and boundary payloads', () => {
  it('returns 400 for malformed JSON and unknown collection query fields', async () => {
    const { app } = await setup();
    const malformed = await request(app).post(`${base}/agents`).type('application/json').send('{"name":');
    expect(malformed.status).toBe(400);
    expect(malformed.type).toBe('application/problem+json');

    const unknown = await request(app).get(`${base}/agents`).query({ foo: 'bar' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.errors).toEqual([{ field: 'foo', message: expect.any(String) }]);
  });

  it('returns 413 for an oversized JSON body', async () => {
    const { app } = await setup();
    const huge = { name: 'x', launchCommand: 'y'.repeat(600 * 1024), resetCommand: '/clear' };
    const response = await request(app).post(`${base}/agents`).send(huge);
    expect(response.status).toBe(413);
    expect(response.type).toBe('application/problem+json');
  });

  it('returns 404 problem details for an unknown pipelines route', async () => {
    const { app } = await setup();
    const response = await request(app).get(`${base}/nope`);
    expect(response.status).toBe(404);
    expect(response.type).toBe('application/problem+json');
    expect(response.body.error).toBe('Pipelines Error');
  });

  it.each([
    ['out-of-range size', { size: 500 }, 'size'],
    ['negative page', { page: -1 }, 'page'],
    ['unknown sort field', { sort: 'nope,asc' }, 'sort'],
    ['blank name filter', { name: '  ' }, 'name'],
  ])('rejects %s on agent collection', async (_label, query, field) => {
    const { app } = await setup();
    const response = await request(app).get(`${base}/agents`).query(query);
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ field, message: expect.any(String) }]);
  });

  it('rejects empty and null run-start bodies with field errors', async () => {
    const { app } = await setup();
    const empty = await request(app).post(`${base}/runs`).send({});
    expect(empty.status).toBe(400);
    expect(empty.body.errors.length).toBeGreaterThan(0);

    const nulled = await request(app).post(`${base}/runs`).send({
      requestId: null,
      workflowId: null,
      project: null,
      input: null,
    });
    expect(nulled.status).toBe(400);
  });
});

describe('pipelines API — owner actions (Spec §8.8)', () => {
  it.each(['approve', 'send-back'])('returns a problem 404 for unknown and malformed run ids on %s', async action => {
    const ctx = await setup();
    for (const id of ['c4f2d3e4-5678-4901-8cde-f01234567890', 'not-a-uuid']) {
      const response = await request(ctx.app).post(`${base}/runs/${id}/${action}`).send(action === 'approve' ? {} : { comment: 'Revise' });
      expect(response.status).toBe(404);
      expect(response.type).toBe('application/problem+json');
      expect(response.body.traceId).toBe(response.headers['x-trace-id']);
    }
  });
  async function seedRun(ctx, overrides = {}) {
    const { agent, workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({
      requestId: `act-${Math.random().toString(16).slice(2)}`,
      workflowId: workflow.id,
      project: 'Demo',
      input: 'docs/todos/feature.md',
    });
    expect(started.status).toBe(201);
    const id = started.body.id;
    if (Object.keys(overrides).length) {
      ctx.runStore.update(id, overrides);
    }
    return { id, agent, workflow, view: () => request(ctx.app).get(`${base}/runs/${id}`) };
  }

  describe('run actions for assistant proposals', () => {
    it('stops a run and returns its view, and refuses one that is already complete', async () => {
      const ctx = await setup();
      const { id } = await seedRun(ctx);
      const view = await ctx.router().runActions.stop(id);
      expect(view).toMatchObject({ id, status: 'stopped', stopReason: 'user', actions: { resume: true } });
      ctx.runStore.update(id, { status: 'complete', stopReason: null, finishedAt: new Date().toISOString() });
      await expect(ctx.router().runActions.stop(id)).rejects.toMatchObject({ status: 409 });
    });
    it('resumes, continues with the named pause, and answers through the engine', async () => {
      const ctx = await setup();
      const { id } = await seedRun(ctx, { status: 'limit_paused', worktreeState: 'present', currentStepIndex: 1, steps: [
        { status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'limit_reached', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 2, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ] });
      const continued = await ctx.router().runActions.continue(id, { stepIndex: 1, roundsCompleted: 0 });
      expect(continued).toMatchObject({ id, status: 'running' });
      expect(ctx.engine.continue).toHaveBeenCalledWith(id, { stepIndex: 1, roundsCompleted: 0 });
      ctx.engine.answer = vi.fn(async () => ctx.runStore.get(id));
      await ctx.router().runActions.answer(id, '1. (a) Close Batch 1 first', ctx.runStore.get(id).updatedAt);
      expect(ctx.engine.answer).toHaveBeenCalledWith(id, '1. (a) Close Batch 1 first');
    });
    it('refuses a bad answer or grant with field errors before the engine sees it', async () => {
      const ctx = await setup();
      const { id } = await seedRun(ctx);
      ctx.engine.answer = vi.fn();
      await expect(ctx.router().runActions.answer(id, '', ctx.runStore.get(id).updatedAt)).rejects.toMatchObject({ status: 400, errors: [expect.objectContaining({ field: 'answer' })] });
      await expect(ctx.router().runActions.continue(id, { stepIndex: 40, roundsCompleted: 0 })).rejects.toMatchObject({ status: 400, errors: [expect.objectContaining({ field: 'stepIndex' })] });
      expect(ctx.engine.answer).not.toHaveBeenCalled();
    });
    it('changes the team of a stopped run, refusing a team that does not exist', async () => {
      const ctx = await setup();
      const { id, agent } = await seedRun(ctx);
      ctx.runStore.update(id, { status: 'stopped', stopReason: 'user', finishedAt: new Date().toISOString() });
      const team = createTeamStore(ctx.db).create({ name: 'Second team', members: BUILT_IN_ROLES.map(role => ({ role: role.name, agentId: agent.id })) });
      const stale = ctx.runStore.get(id).updatedAt;
      await expect(ctx.router().runActions.changeTeam(id, randomUUID(), stale)).rejects.toMatchObject({ status: 400, errors: [expect.objectContaining({ field: 'teamId' })] });
      const changed = await ctx.router().runActions.changeTeam(id, team.id, stale);
      expect(changed.team).toEqual({ name: 'Second team', changed: true });
      // The card was written for the run as it was: once it changed, the same card is refused.
      await expect(ctx.router().runActions.changeTeam(id, team.id, stale)).rejects.toMatchObject({ status: 409 });
    });
    it('refuses an answer written for an earlier state of the run', async () => {
      const ctx = await setup();
      const { id } = await seedRun(ctx);
      const written = ctx.runStore.get(id).updatedAt;
      await new Promise(resolve => setTimeout(resolve, 5));
      ctx.runStore.update(id, { input: 'docs/todos/other.md' });
      ctx.engine.answer = vi.fn();
      await expect(ctx.router().runActions.answer(id, '1. Yes', written)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('changed') });
      expect(ctx.engine.answer).not.toHaveBeenCalled();
    });
    it('answers 404 for a run that does not exist', async () => {
      const ctx = await setup();
      for (const action of ['stop', 'resume']) await expect(ctx.router().runActions[action](randomUUID())).rejects.toMatchObject({ status: 404 });
      await expect(ctx.router().runActions.changeTeam(randomUUID(), randomUUID(), new Date().toISOString())).rejects.toMatchObject({ status: 404 });
    });
    it('leaves eval runs out of the project run list (Spec §8.9)', async () => {
      const ctx = await setup();
      const { id } = await seedRun(ctx);
      const queries = ['', '?open=true', '?open=true&project=Demo'];
      const listedIds = async (query) => {
        const response = await request(ctx.app).get(`${base}/runs${query}`);
        expect(response.status).toBe(200);
        return response.body.data.map(run => run.id);
      };
      for (const query of queries) expect(await listedIds(query)).toContain(id);

      ctx.runStore.update(id, { purpose: 'eval' });
      expect(ctx.runStore.get(id).purpose).toBe('eval');
      for (const query of queries) expect(await listedIds(query)).not.toContain(id);
    });
  });

  it('exposes ordered attempt evidence and refuses invalid audit filters', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx);
    const page = await request(ctx.app).get(`${base}/runs/${id}/audit?size=1&stepIndex=0`);
    expect(page.status).toBe(200);
    expect(page.body.data[0]).toMatchObject({kind:'created', host:'local', attempt:0, stepIndex:0});
    expect(page.body.page.size).toBe(1);
    const invalid = await request(ctx.app).get(`${base}/runs/${id}/audit?stepIndex=-1`);
    expect(invalid.status).toBe(400);
    expect(invalid.body.traceId).toBeTruthy();
  });

  it('validates approval bodies and returns a conflict after an approval advances', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx);
    const original = ctx.runStore.get(id);
    ctx.runStore.update(id, { status: 'awaiting_approval', steps: original.steps.map((step, index) => index === 0 ? { ...step, status: 'awaiting_approval', attempt: 1 } : step) });
    ctx.engine.approve = vi.fn(async runId => {
      const run = ctx.runStore.get(runId);
      if (run.status !== 'awaiting_approval') throw Object.assign(new Error('Approval already handled'), { code: 'ACTION_REFUSED' });
      return ctx.runStore.update(runId, { status: 'complete', finishedAt: new Date().toISOString(), steps: run.steps.map((step, index) => index === run.currentStepIndex ? { ...step, status: 'complete' } : step) });
    });
    expect((await request(ctx.app).post(`${base}/runs/${id}/approve`).send({ unexpected: true })).body.errors[0].field).toBe('unexpected');
    const approved = await request(ctx.app).post(`${base}/runs/${id}/approve`).send({});
    expect(approved.status).toBe(200);
    expect(approved.body.approvalRequest).toBeNull();
    expect((await request(ctx.app).post(`${base}/runs/${id}/approve`).send({})).status).toBe(409);
    expect((await request(ctx.app).post(`${base}/runs/${id}/send-back`).send({ comment: '' })).status).toBe(400);
    expect((await request(ctx.app).post(`${base}/runs/not-a-uuid/approve`).send({})).status).toBe(404);
  });
  it('validates send-back comments and exposes the waiting approval request', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx);
    const original = ctx.runStore.get(id);
    ctx.runStore.update(id, { status: 'awaiting_approval', steps: original.steps.map((step, index) => index === 0 ? { ...step, status: 'awaiting_approval', attempt: 1 } : step) });
    const waiting = await request(ctx.app).get(`${base}/runs/${id}`);
    expect(waiting.body.approvalRequest).toMatchObject({ stepIndex: 0, stepName: 'Setup', note: null });
    expect(waiting.body.actions).toMatchObject({ approve: true, sendBack: true });
    for (const body of [{}, { comment: '' }, { comment: 'x'.repeat(4001) }, { comment: 'bad\u0000text' }, { comment: 3 }, { comment: 'ok', extra: true }]) {
      expect((await request(ctx.app).post(`${base}/runs/${id}/send-back`).send(body)).status).toBe(400);
    }
    expect((await request(ctx.app).post(`${base}/runs/${id}/send-back`).set('Content-Type', 'application/json').send('{bad')).status).toBe(400);
    ctx.engine.sendBack = vi.fn(async (runId, comment) => {
      const run = ctx.runStore.get(runId);
      if (run.status !== 'awaiting_approval') throw Object.assign(new Error('Approval already handled'), { code: 'ACTION_REFUSED' });
      expect(comment).toBe('Please revise\nwith evidence');
      return ctx.runStore.update(runId, { status: 'running', steps: run.steps.map((step, index) => index === run.currentStepIndex ? { ...step, status: 'running' } : step) });
    });
    const sent = await request(ctx.app).post(`${base}/runs/${id}/send-back`).send({ comment: 'Please revise\nwith evidence' });
    expect(sent.status).toBe(200);
    expect(ctx.engine.sendBack).toHaveBeenCalledOnce();
    expect((await request(ctx.app).post(`${base}/runs/${id}/send-back`).send({ comment: 'Again' })).status).toBe(409);
    expect((await request(ctx.app).post(`${base}/runs/not-a-uuid/send-back`).send({ comment: 'Again' })).status).toBe(404);
  });
  it('accepts a 4000-character send-back comment and rejects 4001', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx);
    const original = ctx.runStore.get(id);
    ctx.runStore.update(id, { status: 'awaiting_approval', steps: original.steps.map((step, index) => index === 0 ? { ...step, status: 'awaiting_approval', attempt: 1 } : step) });
    const tooLong = await request(ctx.app).post(`${base}/runs/${id}/send-back`).send({ comment: 'x'.repeat(4001) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.errors[0].field).toBe('comment');
    ctx.engine.sendBack = vi.fn(async () => ctx.runStore.get(id));
    const boundary = await request(ctx.app).post(`${base}/runs/${id}/send-back`).send({ comment: 'x'.repeat(4000) });
    expect(boundary.status).toBe(200);
    expect(ctx.engine.sendBack).toHaveBeenCalledWith(id, 'x'.repeat(4000));
  });

  it('Stop is accepted from pending and idempotent when already stopped', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx);

    const stopped = await request(ctx.app).post(`${base}/runs/${id}/stop`);
    expect(stopped.status).toBe(200);
    expect(stopped.body.status).toBe('stopped');
    expect(stopped.body.stopReason).toBe('user');
    expect(stopped.body.actions).toMatchObject({ stop: false, resume: true, cleanup: true });

    const again = await request(ctx.app).post(`${base}/runs/${id}/stop`);
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('stopped');
  });
  it('returns a no-progress stop with Resume and Clean up actions', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx);
    ctx.runStore.update(id, { status: 'stopped', stopReason: 'no_progress', finishedAt: new Date().toISOString() });
    const response = await request(ctx.app).get(`${base}/runs/${id}`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'stopped', stopReason: 'no_progress', actions: { resume: true, cleanup: true } });
  });

  it('Stop is refused from complete and error', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx, {
      status: 'complete',
      finishedAt: new Date().toISOString(),
      worktreeState: 'present',
      steps: [
        { status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ],
    });
    const refused = await request(ctx.app).post(`${base}/runs/${id}/stop`);
    expect(refused.status).toBe(409);

    ctx.runStore.update(id, {
      status: 'error',
      error: 'boom',
      finishedAt: new Date().toISOString(),
      steps: [
        { status: 'failed', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ],
    });
    const refusedError = await request(ctx.app).post(`${base}/runs/${id}/stop`);
    expect(refusedError.status).toBe(409);
  });

  it('Continue is only accepted from limit_paused', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx, {
      status: 'limit_paused',
      worktreeState: 'present',
      currentStepIndex: 1,
      steps: [
        { status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'limit_reached', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 2, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ],
    });
    const ok = await request(ctx.app).post(`${base}/runs/${id}/continue`);
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('running');
    expect(ctx.engine.continue).toHaveBeenCalledWith(id, undefined);

    const refused = await request(ctx.app).post(`${base}/runs/${id}/continue`);
    expect(refused.status).toBe(409);
  });

  describe('POST /runs/:id/finish', () => {
    const asOwner = req => req.set({ Origin: 'http://localhost:43000', 'Sec-Fetch-Site': 'same-origin' });
    async function pausedAtClosing(ctx, overrides = {}) {
      const seeded = await seedRun(ctx);
      const run = ctx.runStore.get(seeded.id);
      const steps = run.definition.steps.map((step, index) => index === 1
        ? { ...step, role: 'Tester', testCapability: 'test-v1' } : step);
      ctx.runStore.update(seeded.id, { definition: { ...run.definition, closureCapability: 'delivery-v1', steps },
        status: 'limit_paused', worktreeState: 'present', currentStepIndex: 1,
        steps: [
          { status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
          { status: 'limit_reached', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        ], ...overrides });
      return seeded;
    }
    it('finishes a run paused at its closing verification step and refuses a second request', async () => {
      const ctx = await setup();
      const { id, view } = await pausedAtClosing(ctx);
      expect((await view()).body.actions.finish).toBe(true);
      const done = await asOwner(request(ctx.app).post(`${base}/runs/${id}/finish`));
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ id, status: 'complete', actions: { finish: false } });
      expect(done.body.steps[1].status).toBe('limit_accepted');
      const again = await asOwner(request(ctx.app).post(`${base}/runs/${id}/finish`));
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ status: 409, traceId: expect.any(String), path: expect.stringContaining('/finish') });
      expect(ctx.engine.finish).toHaveBeenCalledTimes(2);
    });
    it('refuses a run that is not paused there, and an unknown run', async () => {
      const ctx = await setup();
      const { id, view } = await seedRun(ctx);
      expect((await view()).body.actions.finish).toBe(false);
      expect((await asOwner(request(ctx.app).post(`${base}/runs/${id}/finish`))).status).toBe(409);
      const missing = await asOwner(request(ctx.app).post(`${base}/runs/00000000-0000-4000-8000-00000000dead/finish`));
      expect(missing.status).toBe(404);
      expect(missing.body.traceId).toEqual(expect.any(String));
    });
    it.each([
      ['an unknown field', { force: true }],
      ['a script string', { note: '<script>alert(1)</script>' }],
      ['a null field', { stepIndex: null }],
      ['an oversized field', { note: 'x'.repeat(5000) }],
    ])('rejects a body with %s and changes nothing', async (_, body) => {
      const ctx = await setup();
      const { id } = await pausedAtClosing(ctx);
      const response = await asOwner(request(ctx.app).post(`${base}/runs/${id}/finish`)).send(body);
      expect(response.status).toBe(400);
      expect(response.body.errors).toEqual([expect.objectContaining({ field: Object.keys(body)[0] })]);
      expect(JSON.stringify(response.body)).not.toContain('<script>');
      expect(ctx.engine.finish).not.toHaveBeenCalled();
      expect(ctx.runStore.get(id).status).toBe('limit_paused');
    });
    it('rejects malformed JSON with a problem body and accepts an empty object', async () => {
      const ctx = await setup();
      const { id } = await pausedAtClosing(ctx);
      const broken = await asOwner(request(ctx.app).post(`${base}/runs/${id}/finish`)).set('Content-Type', 'application/json').send('{"force":');
      expect(broken.status).toBe(400);
      expect(ctx.runStore.get(id).status).toBe('limit_paused');
      const ok = await asOwner(request(ctx.app).post(`${base}/runs/${id}/finish`)).send({});
      expect(ok.status).toBe(200);
    });
    it.each([
      ['no browser provenance', {}],
      ['no Origin', { 'Sec-Fetch-Site': 'same-origin' }],
      ['a cross-site origin', { Origin: 'https://elsewhere.test', 'Sec-Fetch-Site': 'cross-site' }],
    ])('refuses a request with %s and changes nothing', async (_, headers) => {
      const ctx = await setup();
      const { id } = await pausedAtClosing(ctx);
      const response = await request(ctx.app).post(`${base}/runs/${id}/finish`).set(headers);
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ status: 403, traceId: expect.any(String) });
      expect(ctx.engine.finish).not.toHaveBeenCalled();
      expect(ctx.runStore.get(id).status).toBe('limit_paused');
    });
  });

  it('Resume continues an interrupted run and 409s when the worktree is missing', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx, {
      status: 'interrupted',
      worktreeState: 'present',
      baseCommit: 'a'.repeat(40),
      steps: [
        { status: 'interrupted', sessionId: 'Demo-1', priorSessionIds: [], attempt: 1, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ],
    });
    const resumed = await request(ctx.app).post(`${base}/runs/${id}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.status).toBe('running');
    expect(resumed.body.steps[0].attempt).toBe(2);
    expect(resumed.body.steps[0].priorSessionIds).toEqual(['Demo-1']);

    const missing = await setup({ resumeWorktreeMissing: true });
    const seeded = await seedRun(missing, {
      status: 'stopped',
      stopReason: 'user',
      finishedAt: new Date().toISOString(),
      worktreeState: 'present',
      baseCommit: 'a'.repeat(40),
    });
    const refused = await request(missing.app).post(`${base}/runs/${seeded.id}/resume`);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/worktree/i);
  });

  it('Cleanup removes a finished run worktree and matches actions', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx, {
      status: 'complete',
      finishedAt: new Date().toISOString(),
      worktreeState: 'present',
      baseCommit: 'a'.repeat(40),
      steps: [
        { status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ],
    });
    const before = await request(ctx.app).get(`${base}/runs/${id}`);
    expect(before.body.actions.cleanup).toBe(true);

    const cleaned = await request(ctx.app).post(`${base}/runs/${id}/cleanup`);
    expect(cleaned.status).toBe(200);
    expect(cleaned.body.worktree.state).toBe('removed');
    expect(cleaned.body.actions.cleanup).toBe(false);
  });

  describe('Close run closes the terminals the run used', () => {
    const usedSteps = [
      { status: 'complete', sessionId: 'Demo-3', priorSessionIds: ['Demo-2'], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      { status: 'complete', sessionId: 'Demo-4', priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
    ];
    // The engine as it closes a run in a task or in Main: the run lets go of the place it worked in.
    const releasing = ctx => {
      ctx.engine.cleanup = vi.fn(async runId => {
        if (ctx.runStore.get(runId).worktreeState !== 'external') throw Object.assign(new Error('Action cleanup is not allowed'), { code: 'ACTION_REFUSED' });
        return ctx.runStore.update(runId, { worktreeState: 'released', worktreeDetail: null });
      });
    };
    async function seedClosable(ctx, status = 'complete') {
      const seeded = await seedRun(ctx, { status, stopReason: status === 'stopped' ? 'user' : null, error: status === 'error' ? 'The launch command exited.' : null,
        finishedAt: status === 'interrupted' ? null : new Date().toISOString(), worktreeState: 'external', baseCommit: 'a'.repeat(40), steps: usedSteps });
      return seeded.id;
    }

    it('closes them after the run is closed, and answers with the ones closed', async () => {
      const closeRunTerminals = vi.fn(async () => ({ closed: ['Demo-3', 'Demo-4'], notClosed: [] }));
      const ctx = await setup({ closeRunTerminals });
      releasing(ctx);
      const id = await seedClosable(ctx);

      const closed = await request(ctx.app).post(`${base}/runs/${id}/cleanup`);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({ id, worktree: { state: 'released' }, terminalsClosed: ['Demo-3', 'Demo-4'], terminalsNotClosed: [] });
      expect(closeRunTerminals).toHaveBeenCalledTimes(1);
      const [run, others] = closeRunTerminals.mock.calls[0];
      expect(run).toMatchObject({ id, worktreeState: 'released', steps: [{ sessionId: 'Demo-3', priorSessionIds: ['Demo-2'] }, { sessionId: 'Demo-4' }] });
      expect(others).toEqual([]);

      // A second Close run is refused and closes nothing more.
      const again = await request(ctx.app).post(`${base}/runs/${id}/cleanup`);
      expect(again.status).toBe(409);
      expect(closeRunTerminals).toHaveBeenCalledTimes(1);
    });

    it.each(['stopped', 'error', 'interrupted'])('closes them for a run that is %s when it is closed', async status => {
      const closeRunTerminals = vi.fn(async () => ({ closed: ['Demo-4'], notClosed: [] }));
      const ctx = await setup({ closeRunTerminals });
      releasing(ctx);
      const id = await seedClosable(ctx, status);
      const closed = await request(ctx.app).post(`${base}/runs/${id}/cleanup`);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({ status, terminalsClosed: ['Demo-4'], terminalsNotClosed: [] });
      expect(closeRunTerminals).toHaveBeenCalledTimes(1);
    });

    it('still closes the run when a terminal could not be closed, and says which', async () => {
      const ctx = await setup({ closeRunTerminals: vi.fn(async () => ({ closed: ['Demo-3'], notClosed: ['Demo-4'] })) });
      releasing(ctx);
      const id = await seedClosable(ctx);
      const closed = await request(ctx.app).post(`${base}/runs/${id}/cleanup`);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({ worktree: { state: 'released' }, terminalsClosed: ['Demo-3'], terminalsNotClosed: ['Demo-4'] });
      expect((await request(ctx.app).get(`${base}/runs?open=true`)).body.data).toEqual([]);
    });

    it('names the other runs still on screen, whose terminals are theirs to keep', async () => {
      const closeRunTerminals = vi.fn(async () => ({ closed: [], notClosed: [] }));
      const ctx = await setup({ closeRunTerminals });
      releasing(ctx);
      const seeded = await seedRun(ctx, { status: 'complete', finishedAt: new Date().toISOString(), worktreeState: 'external', baseCommit: 'a'.repeat(40), steps: usedSteps });
      const another = async overrides => {
        const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: `other-${overrides.worktreeState}`, workflowId: seeded.workflow.id, project: 'Demo', input: 'docs/todos/feature.md' });
        expect(started.status).toBe(201);
        ctx.runStore.update(started.body.id, { baseCommit: 'a'.repeat(40), ...overrides });
        return started.body.id;
      };
      const working = await another({ status: 'running', worktreeState: 'present' });
      // A run that was already closed is not on screen any more.
      await another({ status: 'complete', finishedAt: new Date().toISOString(), worktreeState: 'released' });

      expect((await request(ctx.app).post(`${base}/runs/${seeded.id}/cleanup`)).status).toBe(200);
      const [, others] = closeRunTerminals.mock.calls[0];
      expect(others.map(run => run.id)).toEqual([working]);
    });

    it('leaves the terminals of a run whose worktree could not be removed: that run is still on screen', async () => {
      const ctx = await setup();
      ctx.engine.cleanup = vi.fn(async runId => ctx.runStore.update(runId, { worktreeState: 'removal_blocked', worktreeDetail: 'worktree contains modified or untracked files' }));
      const { id } = await seedRun(ctx, { status: 'complete', finishedAt: new Date().toISOString(), worktreeState: 'present', baseCommit: 'a'.repeat(40), steps: usedSteps });
      const blocked = await request(ctx.app).post(`${base}/runs/${id}/cleanup`);
      expect(blocked.status).toBe(200);
      expect(blocked.body).toMatchObject({ worktree: { state: 'removal_blocked' }, terminalsClosed: [], terminalsNotClosed: [] });
      expect(ctx.closeRunTerminals).not.toHaveBeenCalled();
    });

    it('closes no terminal when Close run is refused', async () => {
      const ctx = await setup();
      const { id } = await seedRun(ctx, { status: 'running', worktreeState: 'present', baseCommit: 'a'.repeat(40), steps: usedSteps });
      expect((await request(ctx.app).post(`${base}/runs/${id}/cleanup`)).status).toBe(409);
      expect(ctx.closeRunTerminals).not.toHaveBeenCalled();
    });

    it.each([
      ['no answer', undefined],
      ['closed that is not a list', { closed: 'Demo-3', notClosed: [] }],
      ['an empty session id', { closed: [''], notClosed: [] }],
      ['notClosed missing', { closed: [] }],
    ])('fails loudly on %s from the terminal layer', async (_label, answer) => {
      const ctx = await setup({ closeRunTerminals: vi.fn(async () => answer) });
      releasing(ctx);
      const id = await seedClosable(ctx);
      const failed = await request(ctx.app).post(`${base}/runs/${id}/cleanup`);
      expect(failed.status).toBe(500);
      expect(failed.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(failed.body.traceId).toBe(failed.headers['x-trace-id']);
    });

    it('leaves the terminals alone on every other owner action', async () => {
      const ctx = await setup();
      const { id } = await seedRun(ctx, { status: 'running', worktreeState: 'present', baseCommit: 'a'.repeat(40), steps: usedSteps });
      const stopped = await request(ctx.app).post(`${base}/runs/${id}/stop`);
      expect(stopped.status).toBe(200);
      expect(stopped.body).not.toHaveProperty('terminalsClosed');
      expect((await request(ctx.app).post(`${base}/runs/${id}/resume`)).status).toBe(200);
      expect(ctx.closeRunTerminals).not.toHaveBeenCalled();
    });
  });

  it('store rebuild mid-run marks interrupted then Resume works', async () => {
    const ctx = await setup();
    const { id } = await seedRun(ctx);
    ctx.runStore.update(id, {
      status: 'running',
      worktreeState: 'present',
      baseCommit: 'a'.repeat(40),
      steps: [
        { status: 'running', sessionId: 'Demo-1', priorSessionIds: [], attempt: 1, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ],
    });

    const reopenedStore = createRunStore(ctx.db);
    expect(reopenedStore.get(id).status).toBe('interrupted');
    expect(reopenedStore.get(id).steps[0].status).toBe('interrupted');

    const app = express();
    app.use(createPipelinesRouter({
      db: ctx.db,
      phaseRoundStore: createPhaseRoundStore(ctx.db),
      agentStore: ctx.agentStore,
      roleStore: createRoleStore(ctx.db),
      workflowStore: ctx.workflowStore,
      settingsStore: ctx.settingsStore,
      runStore: reopenedStore,
      requestStore: createRequestStore(ctx.db),
      decisionStore: ctx.decisionStore,
      noteStore: ctx.noteStore,
      reviewStore: ctx.reviewStore,
      answerStore: ctx.answerStore,
      teamStore: createTeamStore(ctx.db),
      templateStore: createTemplateStore(ctx.db),
      stepPresetStore: createStepPresetStore(ctx.db),
      taskStore: ctx.taskStore,
      taskService: ctx.taskService,
      findProject: name => ctx.projects.get(name) ?? null,
      closeRunTerminals: ctx.closeRunTerminals,
      engine: {
        ...ctx.engine,
        resume: async (runId) => {
          const run = reopenedStore.get(runId);
          if (!run) throw new Error('missing');
          return reopenedStore.update(runId, {
            status: 'running',
            stopReason: null,
            error: null,
            finishedAt: null,
            steps: run.steps.map((step, index) => (
              index === run.currentStepIndex
                ? {
                  ...step,
                  status: 'launching',
                  attempt: (step.attempt ?? 0) + 1,
                  priorSessionIds: step.sessionId
                    ? [...(step.priorSessionIds || []), step.sessionId]
                    : [...(step.priorSessionIds || [])],
                  sessionId: null,
                  finishedAt: null,
                }
                : step
            )),
          });
        },
      },
      preflight: ctx.preflight,
      resolveHomeRepoPath: async () => '/Users/me/git/codedeck',
      scheduleStart: () => {},
    }));
    const server = await loopbackTestServer(app);

    const resumed = await request(server).post(`${base}/runs/${id}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.status).toBe('running');
    expect(resumed.body.steps[0].attempt).toBe(2);
    expect(resumed.body.steps[0].priorSessionIds).toEqual(['Demo-1']);
  });

  describe('Continue with a pause-bound grant', () => {
    async function pausedRun(ctx, stepIndex = 1, roundsCompleted = 0) {
      const { id } = await seedRun(ctx, {
        status: 'limit_paused',
        worktreeState: 'present',
        currentStepIndex: stepIndex,
        steps: [
          { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
          { status: 'limit_reached', sessionId: null, priorSessionIds: [], attempt: 2, iteration: 1, roundsCompleted, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
        ],
      });
      return id;
    }

    it('binds Continue to the pause on screen and forwards the grant to the engine', async () => {
      const ctx = await setup();
      const id = await pausedRun(ctx);
      ctx.engine.continue = vi.fn(async () => ctx.runStore.get(id));
      const ok = await request(ctx.app).post(`${base}/runs/${id}/continue`).send({ stepIndex: 1, roundsCompleted: 0, extraRounds: 0 });
      expect(ok.status).toBe(200);
      expect(ctx.engine.continue).toHaveBeenCalledWith(id, { stepIndex: 1, roundsCompleted: 0, extraRounds: 0 });
    });

    it('forwards the phase grants already taken with the pause', async () => {
      const ctx = await setup();
      const id = await pausedRun(ctx);
      ctx.engine.continue = vi.fn(async () => ctx.runStore.get(id));
      const ok = await request(ctx.app).post(`${base}/runs/${id}/continue`).send({ stepIndex: 1, roundsCompleted: 0, extraRounds: 0, phaseGranted: 3 });
      expect(ok.status).toBe(200);
      expect(ctx.engine.continue).toHaveBeenCalledWith(id, { stepIndex: 1, roundsCompleted: 0, extraRounds: 0, phaseGranted: 3 });
    });

    it('names a malformed phase grant on its own field', async () => {
      const ctx = await setup();
      const id = await pausedRun(ctx);
      ctx.engine.continue = vi.fn(async () => ctx.runStore.get(id));
      for (const [body, message] of [
        [{ stepIndex: 1, roundsCompleted: 0, phaseGranted: -1 }, 'Use the rounds already granted to the paused phase, 0–100'],
        [{ stepIndex: 1, roundsCompleted: 0, phaseGranted: 101 }, 'Use the rounds already granted to the paused phase, 0–100'],
        [{ stepIndex: 1, roundsCompleted: 0, phaseGranted: '3' }, 'Use the rounds already granted to the paused phase, 0–100'],
        [{ phaseGranted: 0 }, 'Send the phase grants with the paused step and its completed rounds'],
      ]) {
        const response = await request(ctx.app).post(`${base}/runs/${id}/continue`).send(body);
        expect(response.status).toBe(400);
        expect(response.body.traceId).toBeTruthy();
        expect(JSON.stringify(response.body)).toContain('phaseGranted');
        expect(JSON.stringify(response.body)).toContain(message);
      }
      expect(ctx.engine.continue).not.toHaveBeenCalled();
    });

    it('rejects malformed grants with a problem 400 and never calls the engine', async () => {
      const ctx = await setup();
      const id = await pausedRun(ctx);
      ctx.engine.continue = vi.fn(async () => ctx.runStore.get(id));
      for (const body of [
        { stepIndex: '1', roundsCompleted: 7 },
        { stepIndex: 1, roundsCompleted: -1 },
        { stepIndex: 1.5, roundsCompleted: 7 },
        { stepIndex: 1, roundsCompleted: 7, extra: true },
        { stepIndex: 1, roundsCompleted: 7, extraRounds: -1 },
        { stepIndex: 1, roundsCompleted: 7, extraRounds: 101 },
        { extraRounds: 0 },
      ]) {
        const response = await request(ctx.app).post(`${base}/runs/${id}/continue`).send(body);
        expect(response.status).toBe(400);
        expect(response.body.traceId).toBeTruthy();
      }
      expect(ctx.engine.continue).not.toHaveBeenCalled();
    });

    it('maps a stale grant to a problem 409 without launching a second round', async () => {
      const ctx = await setup();
      const id = await pausedRun(ctx);
      ctx.engine.continue = vi.fn(async (runId, grant) => {
        const run = ctx.runStore.get(runId);
        const paused = run.steps[run.currentStepIndex];
        if (!grant || grant.stepIndex !== run.currentStepIndex || grant.roundsCompleted !== paused.roundsCompleted) {
          throw Object.assign(new Error('That pause is no longer current. Review the run before trying again.'), { code: 'ACTION_REFUSED' });
        }
        return run;
      });
      const stale = await request(ctx.app).post(`${base}/runs/${id}/continue`).send({ stepIndex: 1, roundsCompleted: 6 });
      expect(stale.status).toBe(409);
      expect(stale.body.traceId).toBeTruthy();
      expect(ctx.runStore.get(id).status).toBe('limit_paused');
    });
  });
});


describe('pipelines API — worktrees', () => {
  const HEAD_A = 'a'.repeat(40);
  const HEAD_B = 'b'.repeat(40);
  const HOME_WT = { path: PROJECT.path, head: HEAD_A, branch: 'main', missing: false };
  const FEATURE_WT = { path: '/tmp/worktrees/demo-git-feature', head: HEAD_B, branch: 'feature/x', missing: false };
  const DETACHED_WT = { path: '/tmp/worktrees/demo-git-detached', head: HEAD_B, branch: null, missing: false };
  const MISSING_WT = { path: '/tmp/worktrees/demo-git-gone', head: HEAD_B, branch: 'gone', missing: true };
  const UNREADABLE_WT = { path: '/tmp/worktrees/demo-git-broken', head: HEAD_B, branch: 'broken', missing: false };

  async function setupWorktrees(worktrees = [HOME_WT, FEATURE_WT], overrides = {}) {
    const listWorktrees = vi.fn(async () => worktrees);
    const readWorktreeChanges = vi.fn(async ({ worktreePath }) => (worktreePath === UNREADABLE_WT.path
      ? { readable: false }
      : { readable: true, dirty: worktreePath === FEATURE_WT.path }));
    const ctx = await setup({
      ...overrides,
      routerDeps: { listWorktrees, readWorktreeChanges, realpath: async value => value, execFile: 'exec-file-stub', ...overrides.routerDeps },
    });
    return { ...ctx, listWorktrees, readWorktreeChanges };
  }

  const startBody = (workflow, overrides = {}) => ({
    requestId: 'run-existing',
    workflowId: workflow.id,
    project: 'Demo',
    input: 'docs/todos/feature.md',
    worktreePath: FEATURE_WT.path,
    ...overrides,
  });

  it('uses the selected host git runner for the existing checkout and its changes', async () => {
    const remoteGit = vi.fn();
    const ctx = await setupWorktrees(undefined, {routerDeps:{resolveHostTools: () => ({execFile:remoteGit,fs:fsPromises})}});
    const {workflow} = await seedReady(ctx);
    const response = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, {skipSync:true}));
    expect(response.status).toBe(201);
    expect(ctx.listWorktrees).toHaveBeenCalledWith(expect.objectContaining({execFile:remoteGit}));
    expect(ctx.readWorktreeChanges).toHaveBeenCalledWith(expect.objectContaining({execFile:remoteGit}));
  });

  describe('automatic development assignment', () => {
    it.each(['select', 'checkRoot', 'owns'])('requires a callable %s when a policy is supplied', async method => {
      const developmentPolicy = { select() {}, checkRoot() {}, owns() {}, [method]: null };
      await expect(setup({ routerDeps: { developmentPolicy } })).rejects.toThrow('developmentPolicy.' + method);
    });

    async function configured(routerDeps = {}) {
      const policy = {
        select: vi.fn(async ({ agents }) => agents.find(agent => agent.name === 'Builders')),
        checkRoot: vi.fn(async () => {}),
        owns: command => command === 'builders run',
      };
      const ctx = await setupWorktrees(undefined, { routerDeps: { developmentPolicy: policy, ...routerDeps } });
      const { agent, team, workflow } = await seedReady(ctx);
      const builders = ctx.agentStore.create(agentBody({ name: 'Builders', launchCommand: 'builders run' }));
      return { ctx, agent, team, workflow, policy, builders };
    }

    async function remoteDevelopment() {
      const host = 'devbox';
      const launchRefusal = vi.fn(async () => null);
      const fixture = await configured({ launchRefusal, resolveHostTools: () => ({ execFile: vi.fn(), fs: fsPromises }) });
      const { ctx, builders, policy, workflow, team } = fixture;
      ctx.projects.set(PROJECT.name, { ...PROJECT, locations: [PROJECT, { ...PROJECT, host }] });
      const launchCommand = 'builders run --profile fast';
      policy.select.mockResolvedValue({ ...builders, launchCommand });
      policy.owns = command => command === launchCommand;
      const intent = startBody(workflow, { host, skipSync: true, teamId: team.id, developmentProfile: 'fast' });
      return { ...fixture, host, launchCommand, launchRefusal, intent };
    }

    it('checks the selected host and pins the resolved command on Start', async () => {
      const { ctx, agent, policy, host, launchCommand, launchRefusal, intent } = await remoteDevelopment();
      const seen = await request(ctx.app).post(base+'/runs/preflight').send({ intent, decisions: [], additions: [] });
      expect(seen.status, JSON.stringify(seen.body)).toBe(200);
      expect(policy.select).toHaveBeenCalledWith(expect.objectContaining({ host, profile: 'fast' }));
      expect(policy.checkRoot).toHaveBeenCalledWith(FEATURE_WT.path, { host, intent: 'deliver', launchCommand });
      expect(launchRefusal).toHaveBeenCalledWith({ host, launchCommand });
      const start = digest => request(ctx.app).post(base+'/runs').send({ ...intent, preflight: { digest, decisions: [], additions: [] } });
      expect((await start('f'.repeat(64))).status).toBe(409);
      policy.checkRoot.mockClear();
      const started = await start(seen.body.digest);
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      expect(policy.checkRoot).toHaveBeenCalledWith(FEATURE_WT.path, { host, intent: 'deliver', launchCommand });
      const run = ctx.runStore.get(started.body.id);
      expect(run.host).toBe(host);
      expect(run.definition.steps[0].agent.launchCommand).toBe(launchCommand);
      expect((await start(seen.body.digest)).status).toBe(200);
      expect((await request(ctx.app).get(base+'/runs/'+run.id)).status).toBe(200);
      const change = () => request(ctx.app).put(base+'/runs/'+run.id+'/team').send({
        expectedUpdatedAt: ctx.runStore.get(run.id).updatedAt, stepOverrides: { Develop: agent.id },
      });
      expect((await change()).status).toBe(409);
      await ctx.engine.stop(run.id);
      policy.checkRoot.mockClear();
      expect((await change()).status).toBe(409);
      expect(policy.checkRoot).toHaveBeenCalledWith(FEATURE_WT.path, { host, intent: 'deliver', launchCommand });
    });

    it.each([409, 503])('reports remote check failure %s in preview and Start', async status => {
      const { ctx, policy, intent } = await remoteDevelopment();
      policy.checkRoot.mockRejectedValue(Object.assign(new Error('Developer unavailable'), { status }));
      for (const response of [
        await request(ctx.app).post(base+'/runs/preflight').send({ intent, decisions: [], additions: [] }),
        await request(ctx.app).post(base+'/runs').send(intent),
      ]) {
        expect(response.status).toBe(status);
        expect(response.body).toMatchObject({ traceId: expect.any(String), detail: 'Developer unavailable' });
      }
      expect(ctx.runStore.list()).toEqual([]);
      expect(ctx.scheduled).toEqual([]);
    });

    it('reports remote development unavailability on Resume', async () => {
      const { ctx, intent } = await remoteDevelopment();
      const started = await request(ctx.app).post(base+'/runs').send(intent);
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      await ctx.engine.stop(started.body.id);
      ctx.engine.resume.mockRejectedValue(Object.assign(new Error('Developer unavailable'), { code: 'DEVELOPMENT_UNAVAILABLE' }));
      const result = await request(ctx.app).post(base+'/runs/'+started.body.id+'/resume').send({});
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ traceId: expect.any(String), detail: 'Developer unavailable' });
    });

    it('opts out on one launch only and keeps it in the preview and request identity', async () => {
      const { ctx, policy, workflow, agent, builders, team } = await configured();
      const intent = startBody(workflow, { teamId: team.id, developmentOptOut: true });
      const preview = await request(ctx.app).post(base+'/runs/preflight').send({ intent, decisions: [], additions: [] });
      expect(preview.status).toBe(200);
      const started = await request(ctx.app).post(base+'/runs').send(intent);
      expect(started.status).toBe(201);
      expect(started.body.developmentOptOut).toBe(true);
      expect(ctx.runStore.get(started.body.id).definition.steps[0].agent.id).toBe(agent.id);
      expect(policy.select).not.toHaveBeenCalled();
      expect(policy.checkRoot).not.toHaveBeenCalled();
      expect((await request(ctx.app).post(base+'/runs').send({ ...intent, developmentOptOut: false })).status).toBe(409);
      const other = await request(ctx.app).post(base+'/runs').send(startBody(workflow,{requestId:'other',worktreePath:undefined}));
      expect(ctx.runStore.get(other.body.id).definition.steps.at(-1).agent.id).toBe(builders.id);
    });

    it('uses a development profile for one run only, in the preview, the start, the run and a team change', async () => {
      const { ctx, policy, workflow, team } = await configured();
      const intent = startBody(workflow, { teamId: team.id, developmentProfile: 'fast' });
      const preview = body => request(ctx.app).post(base+'/runs/preflight').send({ intent: body, decisions: [], additions: [] });
      const seen = await preview(intent);
      expect(seen.status).toBe(200);
      expect((await preview({ ...intent, developmentProfile: 'other' })).body.digest).not.toBe(seen.body.digest);
      const started = await request(ctx.app).post(base+'/runs').send(intent);
      expect(started.status).toBe(201);
      expect(started.body.developmentProfile).toBe('fast');
      expect(policy.select).toHaveBeenLastCalledWith(expect.objectContaining({ profile: 'fast' }));
      expect((await request(ctx.app).post(base+'/runs').send({ ...intent, developmentProfile: 'other' })).status).toBe(409);
      const stopped = await ctx.engine.stop(started.body.id);
      policy.select.mockClear();
      const changed = await request(ctx.app).put(base+'/runs/'+stopped.id+'/team').send({ expectedUpdatedAt: stopped.updatedAt, teamId: team.id });
      expect(changed.status).toBe(200);
      expect(changed.body.developmentProfile).toBe('fast');
      expect(policy.select).toHaveBeenCalledWith(expect.objectContaining({ profile: 'fast' }));
      const other = await request(ctx.app).post(base+'/runs').send(startBody(workflow, { requestId: 'other', worktreePath: undefined }));
      expect(other.status).toBe(201);
      expect(other.body).not.toHaveProperty('developmentProfile');
      expect(policy.select.mock.calls.at(-1)[0]).not.toHaveProperty('profile');
    });

    describe('planned checks', () => {
      const paced = agentId => [node(agentId, { repeat: { mode: 'until_complete', max: 8 } }), node(agentId, { name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 40 } })];
      const eachPhase = agentId => [node(agentId), node(agentId, { name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 40, roundsPerPhase: 3 } })];
      async function plain(nodes = paced, checks) {
        const ctx = await setupWorktrees();
        const { agent, team } = await seedReady(ctx);
        const workflow = ctx.workflowStore.create({ name: 'Paced', agentsDecide: false, nodes: nodes(agent.id), ...(checks && { checks }) });
        return { ctx, agent, team, workflow };
      }
      const post = (ctx, body) => request(ctx.app).post(base+'/runs').send(body);
      const preview = (ctx, intent) => request(ctx.app).post(base+'/runs/preflight').send({ intent, decisions: [], additions: [] });
      const fields = result => result.body.errors.map(error => error.field);

      it.each([
        ['the defaults', undefined, undefined, { everyPhases: 3, verifyRepairs: true }],
        ['the values of the workflow', { everyPhases: 7, verifyRepairs: false }, undefined, { everyPhases: 7, verifyRepairs: false }],
        ['each field sent, the other from the workflow', { everyPhases: 7, verifyRepairs: false }, { everyPhases: 1 }, { everyPhases: 1, verifyRepairs: false }],
        ['one field sent, the other by default', undefined, { verifyRepairs: false }, { everyPhases: 3, verifyRepairs: false }],
      ])('starts a run with %s', async (_, saved, sent, expected) => {
        const { ctx, workflow } = await plain(paced, saved);
        const started = await post(ctx, startBody(workflow, sent && { checks: sent }));
        expect(started.status, JSON.stringify(started.body)).toBe(201);
        expect(ctx.runStore.get(started.body.id).definition.checks).toEqual(expected);
        expect(started.body.checks).toEqual({ ...expected, builtSinceCheck: 0, nextKind: 'final' });
        const read = await request(ctx.app).get(base+'/runs/'+started.body.id);
        expect(read.body.checks).toEqual(started.body.checks);
      });

      it('saves, keeps, changes and removes them with a workflow', async () => {
        const { ctx, agent, workflow } = await plain();
        const url = base+'/workflows/'+workflow.id;
        const put = async (revision, checks) => request(ctx.app).put(url).send({ name: 'Paced', agentsDecide: false, nodes: paced(agent.id), revision, ...(checks !== undefined && { checks }) });
        const own = { everyPhases: 7, verifyRepairs: false };
        const created = await request(ctx.app).post(base+'/workflows').send({ name: 'Other', agentsDecide: false, nodes: paced(agent.id), checks: own });
        expect([created.status, created.body.checks]).toEqual([201, own]);
        const changed = await put(1, own);
        expect([changed.status, changed.body.checks]).toEqual([200, own]);
        const kept = await put(2);
        expect([kept.status, kept.body.checks]).toEqual([200, own]);
        for (const [checks, named] of [[{ everyPhases: 0, verifyRepairs: 'no', other: 1 }, ['checks.everyPhases', 'checks.other', 'checks.verifyRepairs']], ['x', ['checks']]]) {
          const refused = await put(3, checks);
          expect([refused.status, fields(refused).sort()]).toEqual([400, named]);
        }
        expect((await request(ctx.app).get(url)).body).toMatchObject({ revision: 3, checks: own });
        const removed = await put(3, null);
        expect(removed.status).toBe(200);
        expect(removed.body).not.toHaveProperty('checks');
        const noLoop = await request(ctx.app).put(url).send({ name: 'Paced', agentsDecide: false, nodes: [node(agent.id)], revision: 4, checks: own });
        expect([noLoop.status, fields(noLoop)]).toEqual([400, ['checks']]);
      });

      it.each([0, 21, 1.5, '3', null])('refuses every %j phases, in the start and its preview', async everyPhases => {
        const { ctx, workflow } = await plain();
        for (const result of [await post(ctx, startBody(workflow, { checks: { everyPhases } })), await preview(ctx, startBody(workflow, { checks: { everyPhases } }))]) {
          expect(result.status).toBe(400);
          expect(fields(result).some(field => field.endsWith('checks.everyPhases'))).toBe(true);
        }
        expect(ctx.runStore.list()).toEqual([]);
      });

      it.each([null, [], {}, { other: 1 }, 'x'])('refuses checks of %j', async checks => {
        const { ctx, workflow } = await plain();
        expect((await post(ctx, startBody(workflow, { checks }))).status).toBe(400);
        expect(ctx.runStore.list()).toEqual([]);
      });

      it('names the reason where no planned check fits, and pins nothing there without a request', async () => {
        const { ctx, workflow } = await plain(agentId => [node(agentId)]);
        const refused = await post(ctx, startBody(workflow, { checks: { everyPhases: 1 } }));
        expect(refused.status).toBe(400);
        expect(fields(refused)).toEqual(['checks']);
        const started = await post(ctx, startBody(workflow));
        expect(started.status).toBe(201);
        expect(ctx.runStore.get(started.body.id).definition).not.toHaveProperty('checks');
        expect(started.body).not.toHaveProperty('checks');
      });

      it('goes by the steps the run has, not the ones switched off for it', async () => {
        const { ctx, workflow } = await plain(agentId => [node(agentId, { name: 'Plan', role: 'Planner' }), paced(agentId)[0], { ...paced(agentId)[1], repeat: { mode: 'loop_back', to: 'Plan', max: 40 } }]);
        const refused = await post(ctx, startBody(workflow, { disabledSteps: ['Develop'], checks: { everyPhases: 1 } }));
        expect(refused.status).toBe(400);
        expect(fields(refused)).toEqual(['checks']);
      });

      it('leaves a workflow that checks after every phase as it was', async () => {
        const { ctx, workflow } = await plain(eachPhase, { verifyRepairs: false });
        expect(fields(await post(ctx, startBody(workflow, { checks: { everyPhases: 1 } })))).toEqual(['checks.everyPhases']);
        expect(fields(await post(ctx, startBody(workflow, { checks: { verifyRepairs: true } })))).toEqual(['checks.verifyRepairs']);
        const started = await post(ctx, startBody(workflow));
        expect(started.status).toBe(201);
        expect(ctx.runStore.get(started.body.id).definition).not.toHaveProperty('checks');
      });

      it('replays the same start and refuses the same request with other checks', async () => {
        const { ctx, workflow } = await plain();
        const body = startBody(workflow, { checks: { everyPhases: 2, verifyRepairs: false } });
        const first = await post(ctx, body);
        expect(first.status).toBe(201);
        const again = await post(ctx, { ...body, checks: { verifyRepairs: false, everyPhases: 2 } });
        expect([again.status, again.body.id]).toEqual([200, first.body.id]);
        for (const checks of [{ everyPhases: 3, verifyRepairs: false }, { everyPhases: 2 }, undefined]) expect((await post(ctx, { ...body, checks })).status).toBe(409);
        expect(ctx.runStore.list()).toHaveLength(1);
      });

      it('makes the checks part of what the preview confirms', async () => {
        const { ctx, workflow, team } = await plain();
        const seen = await preview(ctx, startBody(workflow, { teamId: team.id, checks: { everyPhases: 1 } }));
        expect(seen.status, JSON.stringify(seen.body)).toBe(200);
        expect((await preview(ctx, startBody(workflow, { teamId: team.id, checks: { everyPhases: 2 } }))).body.digest).not.toBe(seen.body.digest);
      });

      it('refuses them where automatic development builds, and pins none there', async () => {
        const { ctx, agent } = await configured();
        const workflow = ctx.workflowStore.create({ name: 'Paced', agentsDecide: false, nodes: paced(agent.id), checks: { everyPhases: 2, verifyRepairs: true } });
        const refused = await post(ctx, startBody(workflow, { checks: { everyPhases: 1 } }));
        expect(refused.status).toBe(400);
        expect(refused.body.errors).toEqual([{ field: 'checks', message: expect.stringContaining('Automatic development') }]);
        const started = await post(ctx, startBody(workflow));
        expect(started.status).toBe(201);
        expect(ctx.runStore.get(started.body.id).definition).not.toHaveProperty('checks');
        const solo = await post(ctx, startBody(workflow, { requestId: 'solo', worktreePath: undefined, developmentOptOut: true, checks: { everyPhases: 1 } }));
        expect(solo.status, JSON.stringify(solo.body)).toBe(201);
        expect(solo.body.checks).toMatchObject({ everyPhases: 1 });
      });
    });

    it('refuses a development profile for a run without a Develop step', async () => {
      const { ctx, agent } = await configured();
      const workflow = ctx.workflowStore.create({ name: 'Check', agentsDecide: false, nodes: [node(agent.id, { name: 'Review', role: 'Reviewer' })] });
      const result = await request(ctx.app).post(base+'/runs').send(startBody(workflow, { developmentProfile: 'fast' }));
      expect(result.status).toBe(400);
      expect(result.body.errors.map(error => error.field)).toEqual(['developmentProfile']);
      expect(ctx.runStore.list()).toHaveLength(0);
    });

    it('rejects opting out when the selected developer still launches the automatic agent', async () => {
      const { ctx, workflow, builders } = await configured();
      const body = startBody(workflow, { developmentOptOut: true, stepOverrides: { Develop: builders.id } });
      const result = await request(ctx.app).post(base+'/runs').send(body);
      expect(result.status).toBe(409);
      expect(ctx.runStore.list()).toHaveLength(0);
    });

    it('switches an older stopped run when a team is applied, allows a solo opt-out, and can re-enable without a team edit', async () => {
      const { ctx, policy, workflow, agent, builders, team } = await configured();
      policy.select.mockResolvedValueOnce(null);
      const started = await request(ctx.app).post(base+'/runs').send(startBody(workflow));
      const id = started.body.id;
      await ctx.engine.stop(id);
      const change = body => request(ctx.app).put(base+'/runs/'+id+'/team').send({expectedUpdatedAt:ctx.runStore.get(id).updatedAt,...body});
      const developer = () => ctx.runStore.get(id).definition.steps[0].agent.id;
      expect(developer()).toBe(agent.id);
      expect((await change({teamId:team.id})).status).toBe(200);
      expect(developer()).toBe(builders.id);
      expect(policy.checkRoot).toHaveBeenCalledWith(FEATURE_WT.path, { host: 'local', intent: 'deliver', launchCommand: builders.launchCommand });
      expect((await change({developmentOptOut:true})).status).toBe(409);
      const optedOut = await change({developmentOptOut:true, stepOverrides:{Develop:agent.id}});
      expect(optedOut.status).toBe(200);
      expect(optedOut.body.developmentOptOut).toBe(true);
      expect(developer()).toBe(agent.id);
      expect((await change({teamId:team.id})).status).toBe(200);
      expect(developer()).toBe(agent.id);
      const back = await change({developmentOptOut:false});
      expect(back.status).toBe(200);
      expect(back.body.developmentOptOut).toBe(false);
      expect(developer()).toBe(builders.id);
    });

    it('can exempt a legacy solo run without changing any agent, even with missing checks', async () => {
      const { ctx, policy, workflow, agent } = await configured();
      policy.select.mockResolvedValueOnce(null);
      const started = await request(ctx.app).post(base+'/runs').send(startBody(workflow));
      const stopped = await ctx.engine.stop(started.body.id);
      policy.checkRoot.mockRejectedValue(Object.assign(new Error('Missing checks'),{status:409}));
      const change = body => request(ctx.app).put(base+'/runs/'+stopped.id+'/team').send({expectedUpdatedAt:stopped.updatedAt,...body});
      expect((await change({developmentOptOut:false})).status).toBe(409);
      const exempt = await change({developmentOptOut:true});
      expect(exempt.status).toBe(200);
      expect(exempt.body.developmentOptOut).toBe(true);
      expect(ctx.runStore.get(stopped.id).definition.steps[0].agent.id).toBe(agent.id);
    });

    it('refuses changing the opt-out mid-pass and rejects invalid values', async () => {
      const { ctx, workflow, agent } = await configured();
      const started = await request(ctx.app).post(base+'/runs').send(startBody(workflow));
      const run = ctx.runStore.get(started.body.id);
      for (const [value,status] of [[true,409],[null,400],['yes',400]]) {
        const result = await request(ctx.app).put(base+'/runs/'+run.id+'/team').send({
          expectedUpdatedAt:run.updatedAt, developmentOptOut:value, stepOverrides:{Develop:agent.id},
        });
        expect(result.status).toBe(status);
        expect(result.body.traceId).toEqual(expect.any(String));
      }
    });

    it('supersedes team and explicit effort overrides only for development and preserves idempotency', async () => {
      const { ctx, policy, agent, builders } = await configured();
      const workflow = ctx.workflowStore.create({ name: 'Build', agentsDecide: false, nodes: [
        node(agent.id, { name: 'dEvElOp', role: 'Planner' }),
        node(agent.id, { name: 'Fix' }),
        node(agent.id, { name: 'Review', role: 'Reviewer' }),
      ] });
      const preset = ctx.agentStore.create(agentBody({ name: 'Solo', launchCommand: 'command codex --model gpt-6-sol' }));
      const body = startBody(workflow, { stepOverrides: { dEvElOp: { agentId: preset.id, effort: 'high' } } });
      const started = await request(ctx.app).post(`${base}/runs`).send(body);
      expect(started.status).toBe(201);
      const run = ctx.runStore.get(started.body.id);
      expect(run.definition.steps.map(step => [step.agent.id, step.agent.launchCommand, step.agent.assignment.source])).toEqual([
        [builders.id, 'builders run', 'override'], [builders.id, 'builders run', 'override'], [agent.id, agent.launchCommand, 'team'],
      ]);
      expect(policy.select).toHaveBeenCalledWith({ host: 'local', agents: expect.arrayContaining([builders]) });
      expect(policy.checkRoot).toHaveBeenCalledWith(FEATURE_WT.path, { host: 'local', intent: 'deliver', launchCommand: builders.launchCommand });
      policy.select.mockResolvedValue(null);
      const retried = await request(ctx.app).post(`${base}/runs`).send(body);
      expect(retried.status).toBe(200);
      expect(retried.body.id).toBe(run.id);
      expect(policy.select).toHaveBeenCalledTimes(1);
    });

    it('does not require the team to staff a managed role and leaves Setup alone', async () => {
      const { ctx, agent, workflow, builders } = await configured();
      const team = createTeamStore(ctx.db).create({ name: 'Test team', members: [{ role: 'Tester', agentId: agent.id }] });
      const started = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, { worktreePath: undefined, teamId: team.id }));
      expect(started.status).toBe(201);
      expect(ctx.runStore.get(started.body.id).definition.steps.map(step => step.agent.id)).toEqual([agent.id, builders.id]);
    });

    it.each(['select', 'checkRoot'])('refuses preview and launch when %s reports a configuration problem', async method => {
      const { ctx, workflow, policy, team } = await configured();
      policy[method].mockRejectedValue(Object.assign(new Error('Configure the builders.'), { status: 409 }));
      const intent = startBody(workflow, { teamId: team.id });
      for (const response of [
        await request(ctx.app).post(`${base}/runs/preflight`).send({ intent, decisions: [], additions: [] }),
        await request(ctx.app).post(`${base}/runs`).send(intent),
      ]) {
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({ traceId: expect.any(String), detail: 'Configure the builders.' });
      }
      expect(ctx.runStore.list()).toEqual([]);
      expect(ctx.scheduled).toHaveLength(0);
    });

    it('keeps the managed assignment through active changes and stopped team replacements', async () => {
      const { ctx, workflow, agent, builders } = await configured();
      const launched = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow));
      expect(launched.status).toBe(201);
      const run = ctx.runStore.get(launched.body.id);
      const change = expectedUpdatedAt => request(ctx.app).put(`${base}/runs/${run.id}/team`).send({
        expectedUpdatedAt, stepOverrides: { Develop: agent.id },
      });
      expect((await change(run.updatedAt)).status).toBe(409);
      const stopped = await ctx.engine.stop(run.id);
      expect((await change(stopped.updatedAt)).status).toBe(409);
      const other = createTeamStore(ctx.db).create({ name: 'Second', members: [{ role: 'Tester', agentId: agent.id }] });
      await ctx.router().runActions.changeTeam(run.id, other.id, stopped.updatedAt);
      expect(ctx.runStore.get(run.id).definition.steps[0].agent.id).toBe(builders.id);
    });

    it('leaves assignments alone when off and skips selection for disabled development steps', async () => {
      const { ctx, policy, agent } = await configured();
      policy.select.mockResolvedValue(null);
      const workflow = ctx.workflowStore.create({ name: 'Draft', agentsDecide: false, nodes: [
        node(agent.id), node(agent.id, { name: 'Plan', role: 'Planner' }),
      ] });
      for (const disabledSteps of [[], ['Develop']]) {
        const started = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, {
          requestId: 'start-' + disabledSteps.length, worktreePath: undefined, disabledSteps,
        }));
        expect(started.status).toBe(201);
        expect(ctx.runStore.get(started.body.id).definition.steps.every(step => step.agent.id === agent.id)).toBe(true);
      }
      expect(policy.select).toHaveBeenCalledTimes(1);
      expect(policy.checkRoot).not.toHaveBeenCalled();
    });
  });

  it('does not start or preview a run with an agent the owner switched off, and starts nothing', async () => {
    const launchRefusal = vi.fn(async ({ launchCommand }) => (launchCommand.startsWith('codex') ? 'This agent is switched off.' : null));
    const ctx = await setupWorktrees(undefined, { routerDeps: { launchRefusal } });
    const { workflow } = await seedReady(ctx);
    const { requestId, ...intent } = startBody(workflow);
    for (const refused of [
      await request(ctx.app).post(`${base}/runs`).send({ requestId, ...intent }),
      await request(ctx.app).post(`${base}/runs/preflight`).send({ intent: { requestId: 'preview', teamId: fixtureTeams.get(ctx.app), ...intent }, decisions: [], additions: [] }),
    ]) {
      expect(refused.status).toBe(400);
      expect(refused.body.errors).toEqual([{ field: 'stepOverrides', message: expect.stringMatching(/^.+: This agent is switched off\.$/) }]);
    }
    expect(launchRefusal).toHaveBeenCalledWith({ launchCommand: expect.stringMatching(/^codex/), host: 'local' });
    expect(ctx.runStore.list()).toEqual([]);

    launchRefusal.mockResolvedValue(null);
    expect((await request(ctx.app).post(`${base}/runs`).send({ requestId, ...intent })).status).toBe(201);
  });

  it('lists the project worktrees in the paginated envelope', async () => {
    const ctx = await setupWorktrees([FEATURE_WT, HOME_WT]);
    const response = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: [
        { path: PROJECT.path, name: 'demo-git', branch: 'main', head: HEAD_A, current: true, dirty: false, selectable: true, reason: null },
        { path: FEATURE_WT.path, name: 'demo-git-feature', branch: 'feature/x', head: HEAD_B, current: false, dirty: true, selectable: true, reason: null },
      ],
      page: { currentPage: 0, size: 20, totalElements: 2, totalPages: 1, hasNextPage: false },
    });
    expect(ctx.listWorktrees).toHaveBeenCalledWith({ projectPath: PROJECT.path, execFile: 'exec-file-stub' });
  });

  it('marks detached, missing and in-use worktrees as not selectable, with the reason', async () => {
    const ctx = await setupWorktrees([HOME_WT, FEATURE_WT, DETACHED_WT, MISSING_WT]);
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow));
    expect(started.status).toBe(201);

    const response = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo' });
    const byName = Object.fromEntries(response.body.data.map(item => [item.name, item]));
    expect(byName['demo-git-feature']).toMatchObject({
      selectable: false, reason: { code: 'in_use', message: 'An open workflow run is already using it.' },
    });
    expect(byName['demo-git-detached']).toMatchObject({
      branch: null, selectable: false, reason: { code: 'detached', message: 'No branch is checked out in this worktree.' },
    });
    expect(byName['demo-git-gone']).toMatchObject({
      dirty: null, selectable: false, reason: { code: 'missing', message: 'The worktree directory is missing.' },
    });
    expect(byName['demo-git']).toMatchObject({ selectable: true, reason: null });
    expect(ctx.readWorktreeChanges).not.toHaveBeenCalledWith(expect.objectContaining({ worktreePath: MISSING_WT.path }));
  });

  it('lists a worktree git cannot read as not selectable instead of failing the whole list', async () => {
    const ctx = await setupWorktrees([HOME_WT, UNREADABLE_WT, { ...UNREADABLE_WT, path: '/tmp/worktrees/demo-git-fine' }]);
    const response = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo' });

    expect(response.status).toBe(200);
    const byName = Object.fromEntries(response.body.data.map(item => [item.name, item]));
    expect(byName['demo-git-broken']).toEqual({
      path: UNREADABLE_WT.path, name: 'demo-git-broken', branch: 'broken', head: HEAD_B, current: false,
      dirty: null, selectable: false, reason: { code: 'unreadable', message: 'Git cannot read this worktree.' },
    });
    expect(byName['demo-git-fine']).toMatchObject({ dirty: false, selectable: true, reason: null });
    expect(byName['demo-git']).toMatchObject({ dirty: false, selectable: true, reason: null });
  });

  it('pages and sorts by path deterministically', async () => {
    const ctx = await setupWorktrees([FEATURE_WT, HOME_WT, DETACHED_WT]);
    const first = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo', size: 2, page: 0 });
    const second = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo', size: 2, page: 1 });
    expect(first.body.data.map(item => item.path)).toEqual([PROJECT.path, DETACHED_WT.path]);
    expect(first.body.page).toEqual({ currentPage: 0, size: 2, totalElements: 3, totalPages: 2, hasNextPage: true });
    expect(second.body.data.map(item => item.path)).toEqual([FEATURE_WT.path]);
    expect(second.body.page).toEqual({ currentPage: 1, size: 2, totalElements: 3, totalPages: 2, hasNextPage: false });
    // Only the returned page is inspected for uncommitted changes.
    expect(ctx.readWorktreeChanges).toHaveBeenCalledTimes(3);

    const descending = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo', sort: 'path,desc' });
    expect(descending.body.data.map(item => item.path)).toEqual([FEATURE_WT.path, DETACHED_WT.path, PROJECT.path]);

    const beyond = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo', page: 5 });
    expect(beyond.status).toBe(200);
    expect(beyond.body.data).toEqual([]);
  });

  it.each([
    ['no project', {}, 'project'],
    ['an empty project', { project: '' }, 'project'],
    ['an unknown query field', { project: 'Demo', branch: 'main' }, 'branch'],
    ['size 0', { project: 'Demo', size: 0 }, 'size'],
    ['size 101', { project: 'Demo', size: 101 }, 'size'],
    ['a negative page', { project: 'Demo', page: -1 }, 'page'],
    ['a non-numeric page', { project: 'Demo', page: 'x' }, 'page'],
    ['an unknown sort field', { project: 'Demo', sort: 'branch,asc' }, 'sort'],
    ['a sort without a direction', { project: 'Demo', sort: 'path' }, 'sort'],
  ])('rejects %s with a 400 naming the field', async (_label, query, field) => {
    const ctx = await setupWorktrees();
    const response = await request(ctx.app).get(`${base}/worktrees`).query(query);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ status: 400, traceId: expect.any(String), path: expect.stringContaining('/worktrees') });
    expect(response.body.errors.map(error => error.field)).toEqual([field]);
    expect(ctx.listWorktrees).not.toHaveBeenCalled();
  });

  it('accepts the size boundaries 1 and 100', async () => {
    const ctx = await setupWorktrees();
    expect((await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo', size: 1 })).body.data).toHaveLength(1);
    expect((await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo', size: 100 })).status).toBe(200);
  });

  it('returns 404 for an unknown or hostile project name without running git', async () => {
    const ctx = await setupWorktrees();
    for (const project of ['Ghost', "Demo'; DROP TABLE pipeline_runs;--", '<script>alert(1)</script>']) {
      const response = await request(ctx.app).get(`${base}/worktrees`).query({ project });
      expect(response.status).toBe(404);
      expect(response.body.message).toBe('Project not found');
      expect(JSON.stringify(response.body)).not.toContain('<script>');
    }
    expect(ctx.listWorktrees).not.toHaveBeenCalled();
  });

  it('returns 409 with the reasons when the project cannot run workflows', async () => {
    const reasons = [{ code: 'not_git_toplevel', message: 'The project path must be the top level of a git working tree.' }];
    const ctx = await setupWorktrees([HOME_WT], {
      preflight: vi.fn(async () => ({ eligible: false, reasons, branch: null, head: null, dirty: null })),
    });
    const response = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo' });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ message: reasons[0].message, reasons, traceId: expect.any(String) });
    expect(ctx.listWorktrees).not.toHaveBeenCalled();
  });

  it('lists worktrees when only the setup agent is missing', async () => {
    const ctx = await setupWorktrees([HOME_WT], {
      preflight: vi.fn(async () => ({
        eligible: false,
        reasons: [{ code: 'setup_agent_missing', message: 'Choose a setup agent in Settings → Workflows.' }],
        branch: 'main', head: HEAD_A, dirty: false,
      })),
    });
    const response = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo' });
    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
  });

  it('starts a run in an existing worktree: no Setup step, branch and commit taken from git', async () => {
    const ctx = await setupWorktrees();
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow));

    expect(started.status).toBe(201);
    expect(started.body.worktree).toEqual({
      path: FEATURE_WT.path, branch: 'feature/x', baseCommit: HEAD_B, state: 'external', detail: null,
    });
    expect(started.body.steps.map(item => [item.kind, item.name])).toEqual([['node', 'Develop']]);
    expect(started.body.actions).toEqual({ stop: true, resume: false, continue: false, finish: false, cleanup: false, answer: false, approve: false, sendBack: false });
    const stored = ctx.runStore.get(started.body.id);
    expect(stored.definition.steps.map(item => item.kind)).toEqual(['node']);
    expect(stored.worktreeState).toBe('external');
    ctx.flushStart();
    expect(ctx.engine.start).toHaveBeenCalledWith(started.body.id);

    const listed = await request(ctx.app).get(`${base}/runs`).query({ open: 'true' });
    expect(listed.body.data.map(item => item.id)).toEqual([started.body.id]);
  });

  it('needs no setup agent for an existing worktree, but still needs one for a new worktree', async () => {
    const ctx = await setupWorktrees([HOME_WT, FEATURE_WT], {
      preflight: vi.fn(async () => ({
        eligible: false,
        reasons: [{ code: 'setup_agent_missing', message: 'Choose a setup agent in Settings → Workflows.' }],
        branch: 'main', head: HEAD_A, dirty: false,
      })),
    });
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    const workflow = ctx.workflowStore.create({ name: 'Feature', agentsDecide: false, nodes: [node(agent.id)] });

    const existing = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow));
    expect(existing.status).toBe(201);

    const { worktreePath, ...withoutPath } = startBody(workflow, { requestId: 'run-new' });
    const fresh = await request(ctx.app).post(`${base}/runs`).send(withoutPath);
    expect(fresh.status).toBe(409);
    expect(fresh.body.message).toBe('Choose a setup agent in Settings → Workflows.');
  });

  it('points a loop at the step it returns to when the run has no Setup step', async () => {
    const ctx = await setupWorktrees();
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    const workflow = ctx.workflowStore.create({
      name: 'Build',
      agentsDecide: true,
      nodes: [
        node(agent.id, { name: 'Develop' }),
        node(agent.id, { name: 'Test', prompt: 'test it', repeat: { mode: 'loop_back', to: 'Develop', max: 5 } }),
      ],
    });
    const started = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow));
    expect(started.status).toBe(201);
    expect(started.body.steps.map(s => s.kind)).toEqual(['node', 'node']);
    expect(started.body.steps[1].repeat).toEqual({ mode: 'loop_back', toStepIndex: 0, max: 5, noProgressRounds: 2 });
  });

  it('pins overridden and inherited limits together even when the global settings change', async () => {
    const ctx = await setupWorktrees();
    staff(ctx, ctx.agentStore.create(agentBody()));
    const setLimits = roundLimits => ctx.settingsStore.update({ ...ctx.settingsStore.get(), roundLimits });
    setLimits({ max: 29, roundsPerPhase: 4, noProgressRounds: 5 });
    const workflow = ctx.workflowStore.create({
      name: 'Custom loop',
      agentsDecide: true,
      nodes: [
        node(ctx.settingsStore.get().setupAgentId, { name: 'Build' }),
        node(ctx.settingsStore.get().setupAgentId, { name: 'Check', prompt: 'test it',
          repeat: { mode: 'loop_back', to: 'Build', max: 12, roundsPerPhase: 3, roundOverrides: { max: 12 } } }),
      ],
    });
    const started = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow)).expect(201);
    setLimits({ max: 40, roundsPerPhase: 3, noProgressRounds: 2 });
    expect(ctx.runStore.get(started.body.id).definition.steps[1].repeat).toEqual({
      mode: 'loop_back', toStepIndex: 0, max: 12, roundsPerPhase: 4, noProgressRounds: 5,
    });
  });

  it('carries rounds per phase into the run it starts', async () => {
    const ctx = await setupWorktrees();
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    const workflow = ctx.workflowStore.create({
      name: 'Build',
      agentsDecide: true,
      nodes: [
        node(agent.id, { name: 'Develop' }),
        node(agent.id, { name: 'Test', prompt: 'test it', repeat: { mode: 'loop_back', to: 'Develop', max: 12, roundsPerPhase: 3 } }),
      ],
    });
    const started = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow));
    expect(started.status).toBe(201);
    expect(started.body.steps[1].repeat).toEqual({ mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3, noProgressRounds: 2 });
    expect(ctx.runStore.get(started.body.id).definition.steps[1].repeat.roundsPerPhase).toBe(3);
  });

  it('returns 404 when the path is not one of the project worktrees', async () => {
    const ctx = await setupWorktrees();
    const { workflow } = await seedReady(ctx);
    for (const worktreePath of ['/etc', '/tmp/worktrees/demo-git-feature/', '/tmp/worktrees/demo-git-feature; rm -rf /']) {
      const response = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, { worktreePath }));
      expect(response.status).toBe(404);
      expect(response.body.message).toBe('Worktree not found for this project');
    }
    expect(ctx.runStore.list()).toEqual([]);
  });

  it.each([
    ['detached', DETACHED_WT, 'No branch is checked out in this worktree.'],
    ['missing', MISSING_WT, 'The worktree directory is missing.'],
    ['unreadable', UNREADABLE_WT, 'Git cannot read this worktree.'],
  ])('returns 409 for a %s worktree', async (_label, worktree, message) => {
    const ctx = await setupWorktrees([HOME_WT, worktree]);
    const { workflow } = await seedReady(ctx);
    const response = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, { worktreePath: worktree.path }));
    expect(response.status).toBe(409);
    expect(response.body.message).toBe(message);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('refuses a worktree an open run is using, and allows it again once that run has released it', async () => {
    const ctx = await setupWorktrees();
    const { workflow } = await seedReady(ctx);
    const first = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow));
    expect(first.status).toBe(201);

    const second = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, { requestId: 'run-second' }));
    expect(second.status).toBe(409);
    expect(second.body.message).toBe('An open workflow run is already using it.');

    // A finished run stays open where it worked, but no longer holds the place.
    ctx.runStore.update(first.body.id, { status: 'complete', finishedAt: new Date().toISOString() });
    expect(ctx.runStore.get(first.body.id).worktreeState).toBe('external');
    const open = await request(ctx.app).get(`${base}/runs?open=true`);
    expect(open.body.data.map(run => run.id)).toEqual([first.body.id]);
    const third = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, { requestId: 'run-third' }));
    expect(third.status).toBe(201);
    // The new run takes its place: the finished one is closed.
    expect(ctx.runStore.get(first.body.id).worktreeState).toBe('released');
    // Its terminals stay: the new run goes on in the ones its agents already have there.
    expect(ctx.closeRunTerminals).not.toHaveBeenCalled();
    const after = await request(ctx.app).get(`${base}/runs?open=true`);
    expect(after.body.data.map(run => run.id)).toEqual([third.body.id]);
  });

  it('refuses the worktree of a stopped run that CodeDeck created', async () => {
    const created = { path: '/Users/me/git/worktrees/codedeck-feature-owned', head: HEAD_B, branch: 'workflow/feature-owned', missing: false };
    const ctx = await setupWorktrees([HOME_WT, created], {
      planNames: () => ({ shortId: 'owned', slug: 'feature', homeRepoPath: '/Users/me/git/codedeck', worktreePath: created.path, branch: created.branch }),
    });
    const { workflow } = await seedReady(ctx);
    const { worktreePath, ...withoutPath } = startBody(workflow, { requestId: 'run-owner' });
    const owner = await request(ctx.app).post(`${base}/runs`).send(withoutPath);
    expect(owner.status).toBe(201);
    ctx.runStore.update(owner.body.id, { status: 'stopped', stopReason: 'user', finishedAt: new Date().toISOString(), worktreeState: 'present', baseCommit: HEAD_B });

    const response = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, { worktreePath: created.path }));
    expect(response.status).toBe(409);
    expect(response.body.message).toBe('An open workflow run is already using it.');
  });

  it('replays the same request and conflicts when the worktree choice differs', async () => {
    const ctx = await setupWorktrees();
    const { workflow } = await seedReady(ctx);
    const body = startBody(workflow);
    const first = await request(ctx.app).post(`${base}/runs`).send(body);
    const replay = await request(ctx.app).post(`${base}/runs`).send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(ctx.runStore.list()).toHaveLength(1);

    const { worktreePath, ...withoutPath } = body;
    expect((await request(ctx.app).post(`${base}/runs`).send(withoutPath)).status).toBe(409);
    expect((await request(ctx.app).post(`${base}/runs`).send({ ...body, worktreePath: PROJECT.path })).status).toBe(409);

    const fresh = await request(ctx.app).post(`${base}/runs`).send({ ...withoutPath, requestId: 'run-fresh' });
    expect(fresh.status).toBe(201);
    expect((await request(ctx.app).post(`${base}/runs`).send({ ...body, requestId: 'run-fresh' })).status).toBe(409);
  });

  it.each([
    ['null', null],
    ['a number', 7],
    ['an empty string', ''],
    ['a relative path', 'demo-git-feature'],
    ['a newline', '/tmp/a\nb'],
    ['4097 characters', `/${'a'.repeat(4096)}`],
  ])('rejects a worktreePath that is %s with a 400 on that field', async (_label, worktreePath) => {
    const ctx = await setupWorktrees();
    const { workflow } = await seedReady(ctx);
    const response = await request(ctx.app).post(`${base}/runs`).send(startBody(workflow, { worktreePath }));
    expect(response.status).toBe(400);
    expect(response.body.errors.map(error => error.field)).toEqual(['worktreePath']);
    expect(ctx.runStore.list()).toEqual([]);
  });
});


describe('pipelines API — what the agent needs, and answering it', () => {
  const ASKED = { questions: '1. Which schema?\nRecommended: the existing one.', truncated: false };
  const stepIn = status => ({
    status, sessionId: 'Demo-1', priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0,
  });
  const pendingStep = { status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 };

  async function setupWaiting(inputRequest = ASKED) {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'ask-1', workflowId: workflow.id, project: 'Demo', input: 'docs/todos/feature.md',
    });
    expect(started.status).toBe(201);
    const id = started.body.id;
    ctx.runStore.update(id, { status: 'needs_input', inputRequest, steps: [stepIn('needs_input'), pendingStep] });
    // The engine double answers the way the real one does: it returns the run to running.
    ctx.engine.answer = vi.fn(async (runId) => {
      const run = ctx.runStore.get(runId);
      if (run.status !== 'needs_input' || run.inputRequest === null) {
        throw Object.assign(new Error(`Action answer is not allowed in status ${run.status}`), { code: 'ACTION_REFUSED' });
      }
      return ctx.runStore.update(runId, { status: 'running', inputRequest: null, steps: [stepIn('running'), pendingStep] });
    });
    return { ctx, id };
  }
  const answer = (ctx, id, body) => request(ctx.app).post(`${base}/runs/${id}/answer`).send(body);

  it('starts a run that is not waiting on anything', async () => {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({
      requestId: 'fresh-1', workflowId: workflow.id, project: 'Demo', input: 'docs/todos/feature.md',
    });
    expect(started.status).toBe(201);
    expect(started.body.inputRequest).toBeNull();
    expect(started.body.actions.answer).toBe(false);
  });

  it('shows what the agent asked on the run and in the run list, and offers Answer', async () => {
    const { ctx, id } = await setupWaiting();
    const one = await request(ctx.app).get(`${base}/runs/${id}`);
    expect(one.status).toBe(200);
    expect(one.body.status).toBe('needs_input');
    expect(one.body.inputRequest).toEqual(ASKED);
    expect(one.body.actions).toMatchObject({ answer: true, stop: true });

    const list = await request(ctx.app).get(`${base}/runs`).query({ project: 'Demo' });
    expect(list.body.data[0].inputRequest).toEqual(ASKED);
  });

  it('does not offer Answer for a dialog the agent shows in its terminal', async () => {
    const { ctx, id } = await setupWaiting(null);
    const one = await request(ctx.app).get(`${base}/runs/${id}`);
    expect(one.body.inputRequest).toBeNull();
    expect(one.body.actions.answer).toBe(false);
    const refused = await answer(ctx, id, { answer: 'yes' });
    expect(refused.status).toBe(409);
    expect(refused.type).toBe('application/problem+json');
  });

  it('sends the answer to the engine and returns the run, no longer waiting', async () => {
    const { ctx, id } = await setupWaiting();
    const response = await answer(ctx, id, { answer: '1. the existing schema\n2. yes' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id, status: 'running', inputRequest: null });
    expect(response.body.actions.answer).toBe(false);
    expect(ctx.engine.answer).toHaveBeenCalledTimes(1);
    expect(ctx.engine.answer).toHaveBeenCalledWith(id, '1. the existing schema\n2. yes');
  });

  it('accepts the boundary lengths 1 and 4000 and refuses 4001', async () => {
    for (const text of ['y', 'x'.repeat(4000)]) {
      const { ctx, id } = await setupWaiting();
      expect((await answer(ctx, id, { answer: text })).status).toBe(200);
    }
    const { ctx, id } = await setupWaiting();
    const tooLong = await answer(ctx, id, { answer: 'x'.repeat(4001) });
    expect(tooLong.status).toBe(400);
    expect(ctx.engine.answer).not.toHaveBeenCalled();
  });

  it.each([
    ['no body', undefined, 'answer'],
    ['an empty object', {}, 'answer'],
    ['a null answer', { answer: null }, 'answer'],
    ['an empty answer', { answer: '' }, 'answer'],
    ['a blank answer', { answer: '  \n ' }, 'answer'],
    ['a number', { answer: 42 }, 'answer'],
    ['an array', { answer: [] }, 'answer'],
    ['an escape sequence that would end the paste', { answer: 'ok\x1b[201~\rrm -rf /' }, 'answer'],
    ['a carriage return', { answer: 'ok\rnext' }, 'answer'],
    ['an unknown field', { answer: 'ok', runId: 'other' }, 'runId'],
  ])('returns 400 with the field for %s and sends nothing', async (_label, body, field) => {
    const { ctx, id } = await setupWaiting();
    const response = await answer(ctx, id, body);
    expect(response.status).toBe(400);
    expect(response.type).toBe('application/problem+json');
    expect(response.body.errors.map(error => error.field)).toContain(field);
    expect(response.body.traceId).toEqual(expect.any(String));
    expect(response.headers['x-trace-id']).toBe(response.body.traceId);
    expect(ctx.engine.answer).not.toHaveBeenCalled();
  });

  it('returns 400 for malformed JSON and a body that is not an object', async () => {
    const { ctx, id } = await setupWaiting();
    const malformed = await request(ctx.app).post(`${base}/runs/${id}/answer`).type('application/json').send('{"answer":');
    expect(malformed.status).toBe(400);
    expect(malformed.type).toBe('application/problem+json');
    const array = await request(ctx.app).post(`${base}/runs/${id}/answer`).type('application/json').send('["yes"]');
    expect(array.status).toBe(400);
    expect(array.body.errors).toEqual([{ field: 'body', message: 'A JSON object is required' }]);
    expect(ctx.engine.answer).not.toHaveBeenCalled();
  });

  it('passes hostile text through as plain answer text and never echoes it in an error', async () => {
    const { ctx, id } = await setupWaiting();
    const hostile = "'; DROP TABLE pipeline_runs; -- <script>alert(1)</script> $(rm -rf ~)";
    const accepted = await answer(ctx, id, { answer: hostile });
    expect(accepted.status).toBe(200);
    expect(ctx.engine.answer).toHaveBeenCalledWith(id, hostile);
    expect(ctx.runStore.get(id)).not.toBeNull();

    const refused = await answer(ctx, id, { answer: '<script>alert(1)</script>\x07' });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).not.toContain('<script>');
  });

  it('returns 413 for an oversized body', async () => {
    const { ctx, id } = await setupWaiting();
    const response = await answer(ctx, id, { answer: 'x'.repeat(600 * 1024) });
    expect(response.status).toBe(413);
    expect(ctx.engine.answer).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown run and for an id that is not a UUID', async () => {
    const { ctx } = await setupWaiting();
    expect((await answer(ctx, '0d9e4b1a-9999-4999-8999-999999999999', { answer: 'yes' })).status).toBe(404);
    const invalid = await answer(ctx, 'not-a-uuid', { answer: 'yes' });
    expect(invalid.status).toBe(404);
    expect(invalid.type).toBe('application/problem+json');
  });

  it('answers once: the same answer sent again is refused with 409, not typed twice', async () => {
    const { ctx, id } = await setupWaiting();
    const [first, second] = await Promise.all([answer(ctx, id, { answer: 'yes' }), answer(ctx, id, { answer: 'yes' })]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(ctx.runStore.get(id).status).toBe('running');
  });

  it('returns 409 when the engine can no longer deliver the answer', async () => {
    const { ctx, id } = await setupWaiting();
    ctx.engine.answer = vi.fn(async () => {
      throw Object.assign(new Error('The agent is no longer waiting for an answer.'), { code: 'ANSWER_UNAVAILABLE' });
    });
    const response = await answer(ctx, id, { answer: 'yes' });
    expect(response.status).toBe(409);
    expect(response.body.message).toBe('The agent is no longer waiting for an answer.');
  });
});

describe('pipelines API — loops and who decides', () => {
  const loop = (to, max = 20) => ({ mode: 'loop_back', to, max });

  async function seedLoop(ctx, { agentsDecide = true } = {}) {
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const body = {
      name: 'Build',
      agentsDecide,
      nodes: [
        node(agent.id, { name: 'Develop' }),
        node(agent.id, { name: 'Test', prompt: 'test it', repeat: loop('develop') }),
        node(agent.id, { name: 'Review', prompt: 'review it' }),
      ],
    };
    return { agent, body };
  }
  it('round trips absent, true and false node flags through POST and PUT, including repeated PUT', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const created = await request(ctx.app).post(`${base}/workflows`).send(body);
    expect(created.status).toBe(201);
    expect(created.body.nodes[0]).toMatchObject({ readOnly: false, approval: false });
    const flags = { ...body, nodes: body.nodes.map((entry, index) => index === 0 ? { ...entry, readOnly: true, approval: true } : { ...entry, readOnly: false, approval: false }) };
    const updated = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...flags, revision: 1 });
    expect(updated.status).toBe(200);
    expect(updated.body.nodes[0]).toMatchObject({ readOnly: true, approval: true });
    expect(updated.body.nodes[1]).toMatchObject({ readOnly: false, approval: false });
    const repeated = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...flags, revision: 2 });
    expect(repeated.status).toBe(200);
    expect(repeated.body.nodes[0]).toMatchObject({ readOnly: true, approval: true });
  });
  it.each(['readOnly', 'approval'])('rejects each wrong %s type in POST and PUT with the node field', async flag => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const created = await request(ctx.app).post(`${base}/workflows`).send(body);
    for (const bad of [null, 0, 'true', [], {}]) {
      const invalid = { ...body, nodes: body.nodes.map((entry, index) => index === 0 ? { ...entry, [flag]: bad } : entry) };
      for (const response of [
        await request(ctx.app).post(`${base}/workflows`).send({ ...invalid, name: 'Invalid' }),
        await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...invalid, revision: 1 }),
      ]) {
        expect(response.status).toBe(400);
        expect(response.body.errors.map(error => error.field)).toContain(`nodes[0].${flag}`);
      }
    }
  });
  it('rejects approval on a loop-closing node in POST and PUT', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const created = await request(ctx.app).post(`${base}/workflows`).send(body);
    const invalid = { ...body, nodes: body.nodes.map((entry, index) => index === 1 ? { ...entry, approval: true } : entry) };
    for (const response of [
      await request(ctx.app).post(`${base}/workflows`).send({ ...invalid, name: 'Invalid' }),
      await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...invalid, revision: 1 }),
    ]) {
      expect(response.status).toBe(400);
      expect(response.body.errors.map(error => error.field)).toContain('nodes[1].approval');
    }
  });

  it('saves a workflow with a loop and agents that decide, and returns it as stored', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const created = await request(ctx.app).post(`${base}/workflows`).send(body);
    expect(created.status).toBe(201);
    expect(created.body.agentsDecide).toBe(true);
    expect(created.body.nodes.map(n => n.repeat)).toEqual([{ mode: 'once' }, { mode: 'loop_back', to: 'Develop', max: 20 }, { mode: 'once' }]);

    const read = await request(ctx.app).get(`${base}/workflows/${created.body.id}`);
    expect(read.body).toEqual(created.body);
    const list = await request(ctx.app).get(`${base}/workflows`);
    expect(list.body.data).toEqual([created.body]);
  });

  it('changes who decides on update and refuses a stale revision', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const created = await request(ctx.app).post(`${base}/workflows`).send(body);
    const updated = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...body, agentsDecide: false, revision: 1 });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ agentsDecide: false, revision: 2 });
    const stale = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...body, revision: 1 });
    expect(stale.status).toBe(409);
    expect((await request(ctx.app).get(`${base}/workflows/${created.body.id}`)).body.agentsDecide).toBe(false);
  });

  it.each([
    ['no agentsDecide', b => { delete b.agentsDecide; }, 'agentsDecide', 'Use true or false'],
    ['agentsDecide as text', b => { b.agentsDecide = 'true'; }, 'agentsDecide', 'Use true or false'],
    ['a loop back to a later node', b => { b.nodes[1].repeat = loop('Review'); }, 'nodes[1].repeat.to', 'Choose an earlier node to loop back to'],
    ['a loop back to an unknown node', b => { b.nodes[1].repeat = loop('Deploy'); }, 'nodes[1].repeat.to', 'Choose an earlier node to loop back to'],
    ['a loop on the first node', b => { b.nodes[0].repeat = loop('Develop'); }, 'nodes[0].repeat.to', 'Choose an earlier node to loop back to'],
    ['a loop of 0 rounds', b => { b.nodes[1].repeat = loop('Develop', 0); }, 'nodes[1].repeat.max', 'Use a whole number from 1 to 100'],
    ['a loop of 101 rounds', b => { b.nodes[1].repeat = loop('Develop', 101); }, 'nodes[1].repeat.max', 'Use a whole number from 1 to 100'],
    ['loops that share a node', b => { b.nodes[2].repeat = loop('Develop'); }, 'nodes[2].repeat.to', 'Loops cannot share a node; this one overlaps the loop that ends at Test'],
    ['an index in place of a name', b => { b.nodes[1].repeat = { mode: 'loop_back', toStepIndex: 0, max: 5 }; }, 'nodes[1].repeat.toStepIndex', 'Unknown field'],
  ])('refuses a workflow with %s on create and on update, storing nothing', async (_label, breakIt, field, message) => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const created = await request(ctx.app).post(`${base}/workflows`).send(body);
    const bad = structuredClone(body);
    breakIt(bad);

    for (const response of [
      await request(ctx.app).post(`${base}/workflows`).send({ ...bad, name: 'Other' }),
      await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...bad, revision: 1 }),
    ]) {
      expect(response.status).toBe(400);
      expect(response.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(response.body.traceId).toBe(response.headers['x-trace-id']);
      expect(response.body.errors).toContainEqual({ field, message });
    }
    expect(ctx.workflowStore.list()).toHaveLength(1);
    expect(ctx.workflowStore.get(created.body.id).revision).toBe(1);
  });

  it('accepts loops of 1 and of 100 rounds', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    for (const [name, max] of [['One', 1], ['Hundred', 100]]) {
      const bounded = structuredClone(body);
      bounded.name = name;
      bounded.nodes[1].repeat = loop('Develop', max);
      const response = await request(ctx.app).post(`${base}/workflows`).send(bounded);
      expect(response.status).toBe(201);
      expect(response.body.nodes[1].repeat.max).toBe(max);
    }
  });

  it('starts a run whose loop points past Setup at the step it returns to', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const workflow = ctx.workflowStore.create(body);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'loop-1', workflowId: workflow.id, project: 'Demo', input: 'x' });
    expect(started.status).toBe(201);
    expect(started.body.agentsDecide).toBe(true);
    expect(started.body.decisionCount).toBe(0);
    expect(started.body.steps.map(s => s.name)).toEqual(['Setup', 'Develop', 'Test', 'Review']);
    expect(started.body.steps.map(s => s.repeat)).toEqual([
      { mode: 'until_complete', max: 3 }, { mode: 'once' }, { mode: 'loop_back', toStepIndex: 1, max: 20, noProgressRounds: 2 }, { mode: 'once' },
    ]);
    expect(started.body.steps.map(s => s.roundsCompleted)).toEqual([0, 0, 0, 0]);
    expect(ctx.runStore.get(started.body.id).definition.agentsDecide).toBe(true);
  });

  it('shows the rounds a loop has completed', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx, { agentsDecide: false });
    const workflow = ctx.workflowStore.create(body);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'loop-2', workflowId: workflow.id, project: 'Demo', input: 'x' });
    const run = ctx.runStore.get(started.body.id);
    ctx.runStore.update(run.id, { steps: run.steps.map((s, i) => (i === 2 ? { ...s, roundsCompleted: 7 } : s)) });
    const read = await request(ctx.app).get(`${base}/runs/${run.id}`);
    expect(read.body.steps[2].roundsCompleted).toBe(7);
    expect(read.body.agentsDecide).toBe(false);
  });

  it('keeps a run as it started when its workflow is changed afterwards', async () => {
    const ctx = await setup();
    const { body } = await seedLoop(ctx);
    const workflow = ctx.workflowStore.create(body);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'loop-3', workflowId: workflow.id, project: 'Demo', input: 'x' });
    await request(ctx.app).put(`${base}/workflows/${workflow.id}`).send({ ...body, agentsDecide: false, nodes: [body.nodes[0]], revision: 1 });
    const read = await request(ctx.app).get(`${base}/runs/${started.body.id}`);
    expect(read.body.agentsDecide).toBe(true);
    expect(read.body.steps[2].repeat).toEqual({ mode: 'loop_back', toStepIndex: 1, max: 20, noProgressRounds: 2 });
  });
});

describe('pipelines API — decisions agents made', () => {
  const OTHER = 'b3e1c2d3-4567-4890-9bcd-ef0123456789';

  async function setupRun() {
    const ctx = await setup();
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'dec-1', workflowId: workflow.id, project: 'Demo', input: 'x' });
    expect(started.status).toBe(201);
    return { ctx, id: started.body.id };
  }
  const record = (ctx, runId, pass, patch = {}) => ctx.decisionStore.add({
    runId, stepIndex: 1, stepName: 'Develop', pass, questions: `1. Question ${pass}?\nRecommended: yes`, truncated: false,
    answer: 'Proceed with your recommendations.', ...patch,
  });
  const decisions = (ctx, id, query = {}) => request(ctx.app).get(`${base}/runs/${id}/decisions`).query(query);

  it('lists the decisions of a run, oldest first, with every field and the page envelope', async () => {
    const { ctx, id } = await setupRun();
    const first = record(ctx, id, 1);
    const second = record(ctx, id, 2, { truncated: true });
    const response = await decisions(ctx, id);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: [first, second].map(d => ({
        id: d.id, stepIndex: 1, stepName: 'Develop', pass: d.pass, questions: d.questions,
        truncated: d.truncated, answer: 'Proceed with your recommendations.', createdAt: d.createdAt,
      })),
      page: { currentPage: 0, size: 20, totalElements: 2, totalPages: 1, hasNextPage: false },
    });
  });

  it('narrows decisions to one step', async () => {
    const { ctx, id } = await setupRun();
    record(ctx, id, 1);
    record(ctx, id, 1, { stepIndex: 0, stepName: 'Setup' });
    const response = await decisions(ctx, id, { stepIndex: 0 });
    expect(response.body.data.map(d => d.stepName)).toEqual(['Setup']);
    expect(response.body.page.totalElements).toBe(1);
    expect((await decisions(ctx, id, { stepIndex: 5 })).body.data).toEqual([]);
    for (const stepIndex of ['-1', 'x', '33', '']) {
      const bad = await decisions(ctx, id, { stepIndex });
      expect(bad.status).toBe(400);
      expect(bad.body.errors.map(error => error.field)).toEqual(['stepIndex']);
    }
  });

  it('lists the owner reviews of a run with the page envelope, and narrows them to a step', async () => {
    const { ctx, id } = await setupRun();
    const reviews = (query = {}) => request(ctx.app).get(`${base}/runs/${id}/reviews`).query(query);
    expect((await reviews()).body).toEqual({ data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false } });
    const sentBack = ctx.reviewStore.add({ runId: id, stepIndex: 1, stepName: 'Develop', attempt: 1, verdict: 'sent_back', comment: 'Cover the empty case <b>too</b>' });
    const approved = ctx.reviewStore.add({ runId: id, stepIndex: 1, stepName: 'Develop', attempt: 2, verdict: 'approved', comment: null });
    ctx.reviewStore.add({ runId: id, stepIndex: 0, stepName: 'Setup', attempt: 1, verdict: 'approved', comment: null });
    ctx.reviewStore.add({ runId: OTHER, stepIndex: 1, stepName: 'Develop', attempt: 1, verdict: 'approved', comment: null });

    const all = await reviews();
    expect(all.status).toBe(200);
    expect(all.body.page).toEqual({ currentPage: 0, size: 20, totalElements: 3, totalPages: 1, hasNextPage: false });
    expect(all.body.data[0]).toEqual({ id: sentBack.id, stepIndex: 1, stepName: 'Develop', attempt: 1, verdict: 'sent_back', comment: 'Cover the empty case <b>too</b>', createdAt: sentBack.createdAt });
    expect((await reviews({ stepIndex: 1 })).body.data.map(review => review.id)).toEqual([sentBack.id, approved.id]);
    expect((await reviews({ stepIndex: 1, sort: 'createdAt,desc', size: 1 })).body).toMatchObject({ data: [{ id: approved.id }], page: { totalElements: 2, totalPages: 2, hasNextPage: true } });
    expect((await reviews({ stepIndex: 1, sort: 'createdAt,desc', size: 1, page: 1 })).body.data.map(review => review.id)).toEqual([sentBack.id]);

    for (const [query, field] of [[{ stepIndex: 'x' }, 'stepIndex'], [{ size: 0 }, 'size'], [{ size: 101 }, 'size'], [{ sort: 'verdict,asc' }, 'sort'], [{ verdict: 'approved' }, 'verdict']]) {
      const bad = await reviews(query);
      expect(bad.status).toBe(400);
      expect(bad.body.errors.map(error => error.field)).toEqual([field]);
    }
    const missing = await request(ctx.app).get(`${base}/runs/${OTHER}/reviews`);
    expect(missing.status).toBe(404);
    expect(missing.type).toBe('application/problem+json');
    expect((await request(ctx.app).get(`${base}/runs/not-a-uuid/reviews`)).status).toBe(404);
  });

  it('lists what the owner answered, with the page envelope, and narrows it to a step', async () => {
    const { ctx, id } = await setupRun();
    const answers = (query = {}) => request(ctx.app).get(`${base}/runs/${id}/answers`).query(query);
    expect((await answers()).body).toEqual({ data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false } });
    const first = ctx.answerStore.add({ runId: id, stepIndex: 1, stepName: 'Develop', pass: 1, questions: '1. Which page?', answer: 'The <b>login</b> page' });
    const second = ctx.answerStore.add({ runId: id, stepIndex: 1, stepName: 'Develop', pass: 2, questions: null, answer: 'Yes' });
    ctx.answerStore.add({ runId: id, stepIndex: 0, stepName: 'Setup', pass: 1, questions: null, answer: 'Go on' });
    ctx.answerStore.add({ runId: OTHER, stepIndex: 1, stepName: 'Develop', pass: 1, questions: null, answer: 'Elsewhere' });

    const all = await answers();
    expect(all.status).toBe(200);
    expect(all.body.page.totalElements).toBe(3);
    expect(all.body.data[0]).toEqual({ id: first.id, stepIndex: 1, stepName: 'Develop', pass: 1, questions: '1. Which page?', answer: 'The <b>login</b> page', createdAt: first.createdAt });
    expect((await answers({ stepIndex: 1 })).body.data.map(item => item.id)).toEqual([first.id, second.id]);
    expect((await answers({ stepIndex: 1, sort: 'createdAt,desc', size: 1 })).body).toMatchObject({ data: [{ id: second.id }], page: { totalElements: 2, totalPages: 2, hasNextPage: true } });
    for (const [query, field] of [[{ stepIndex: 'x' }, 'stepIndex'], [{ size: 0 }, 'size'], [{ size: 101 }, 'size'], [{ sort: 'answer,asc' }, 'sort'], [{ by: 'owner' }, 'by']]) {
      const bad = await answers(query);
      expect(bad.status).toBe(400);
      expect(bad.body.errors.map(error => error.field)).toEqual([field]);
    }
    expect((await request(ctx.app).get(`${base}/runs/${OTHER}/answers`)).status).toBe(404);
    expect((await request(ctx.app).get(`${base}/runs/nope/answers`)).status).toBe(404);
  });

  it('returns an empty page for a run whose agents decided nothing', async () => {
    const { ctx, id } = await setupRun();
    const response = await decisions(ctx, id);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false } });
  });

  it('counts the decisions on the run and in the run list', async () => {
    const { ctx, id } = await setupRun();
    record(ctx, id, 1);
    record(ctx, id, 2);
    record(ctx, OTHER, 1);
    expect((await request(ctx.app).get(`${base}/runs/${id}`)).body.decisionCount).toBe(2);
    expect((await request(ctx.app).get(`${base}/runs`)).body.data.map(run => run.decisionCount)).toEqual([2]);
  });

  it('never returns another run\'s decisions', async () => {
    const { ctx, id } = await setupRun();
    record(ctx, OTHER, 1);
    const mine = record(ctx, id, 1);
    const response = await decisions(ctx, id);
    expect(response.body.data.map(d => d.id)).toEqual([mine.id]);
    expect(response.body.page.totalElements).toBe(1);
  });

  it('pages through decisions and reports whether more follow', async () => {
    const { ctx, id } = await setupRun();
    const ids = [1, 2, 3].map(pass => record(ctx, id, pass).id);
    const first = await decisions(ctx, id, { size: 2 });
    expect(first.body.data.map(d => d.id)).toEqual(ids.slice(0, 2));
    expect(first.body.page).toEqual({ currentPage: 0, size: 2, totalElements: 3, totalPages: 2, hasNextPage: true });
    const last = await decisions(ctx, id, { size: 2, page: 1 });
    expect(last.body.data.map(d => d.id)).toEqual(ids.slice(2));
    expect(last.body.page).toEqual({ currentPage: 1, size: 2, totalElements: 3, totalPages: 2, hasNextPage: false });
    const beyond = await decisions(ctx, id, { size: 2, page: 9 });
    expect(beyond.status).toBe(200);
    expect(beyond.body.data).toEqual([]);
    expect(beyond.body.page).toEqual({ currentPage: 9, size: 2, totalElements: 3, totalPages: 2, hasNextPage: false });
  });

  it('sorts by createdAt in either direction and by nothing else', async () => {
    const { ctx, id } = await setupRun();
    const ids = [1, 2, 3].map(pass => record(ctx, id, pass).id);
    expect((await decisions(ctx, id, { sort: 'createdAt,asc' })).body.data.map(d => d.id)).toEqual(ids);
    expect((await decisions(ctx, id, { sort: 'createdAt,desc' })).body.data.map(d => d.id)).toEqual([...ids].reverse());
    for (const sort of ['answer,asc', 'createdAt', 'createdAt,up', 'createdAt,asc,extra', '']) {
      const response = await decisions(ctx, id, { sort });
      expect(response.status).toBe(400);
      expect(response.body.errors).toEqual([{ field: 'sort', message: 'Sort by createdAt with asc or desc' }]);
    }
  });

  it.each([
    ['size', { size: 0 }],
    ['size', { size: 101 }],
    ['size', { size: '1e9' }],
    ['size', { size: 'ten' }],
    ['page', { page: -1 }],
    ['page', { page: 1.5 }],
    ['page', { page: 100001 }],
    ['page', { page: 'abc' }],
    ['project', { project: 'Demo' }],
    ['q', { q: "'; DROP TABLE pipeline_run_decisions; --" }],
  ])('answers 400 naming %s for the query %j', async (field, query) => {
    const { ctx, id } = await setupRun();
    record(ctx, id, 1);
    const response = await decisions(ctx, id, query);
    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(response.body.traceId).toBe(response.headers['x-trace-id']);
    expect(response.body.errors.map(error => error.field)).toEqual([field]);
    expect(ctx.decisionStore.count(id)).toBe(1);
  });

  it('accepts the largest page size and the largest page number', async () => {
    const { ctx, id } = await setupRun();
    record(ctx, id, 1);
    expect((await decisions(ctx, id, { size: 100 })).status).toBe(200);
    expect((await decisions(ctx, id, { size: 1, page: 100000 })).body.data).toEqual([]);
  });

  it.each([
    'c4f2d3e4-5678-4901-8cde-f01234567890',
    'not-a-uuid',
    '../../etc/passwd',
    '%00',
  ])('answers 404 for the unknown or malformed run %s', async (runId) => {
    const { ctx, id } = await setupRun();
    record(ctx, id, 1);
    const response = await request(ctx.app).get(`${base}/runs/${encodeURIComponent(runId)}/decisions`);
    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(response.body.traceId).toBe(response.headers['x-trace-id']);
    expect(response.body.message).toBe('Run not found');
  });

  it('gives the same answer to repeated and to simultaneous reads, and changes nothing', async () => {
    const { ctx, id } = await setupRun();
    [1, 2, 3].forEach(pass => record(ctx, id, pass));
    const before = ctx.runStore.get(id);
    const responses = await Promise.all(Array.from({ length: 8 }, () => decisions(ctx, id, { size: 2 })));
    expect(new Set(responses.map(response => JSON.stringify(response.body))).size).toBe(1);
    expect(responses.every(response => response.status === 200)).toBe(true);
    expect(ctx.decisionStore.count(id)).toBe(3);
    expect(ctx.runStore.get(id)).toEqual(before);
  });

  it('refuses to write through the collection', async () => {
    const { ctx, id } = await setupRun();
    for (const method of ['post', 'put', 'delete']) {
      const response = await request(ctx.app)[method](`${base}/runs/${id}/decisions`).set('Content-Length', '2').send({});
      expect(response.status).toBe(404);
    }
    expect(ctx.decisionStore.count(id)).toBe(0);
  });

  it('answers 500 with a trace id, not the stored text, when a stored decision is corrupt', async () => {
    const { ctx, id } = await setupRun();
    const added = record(ctx, id, 1, { questions: '1. A private question?' });
    ctx.db.prepare('UPDATE pipeline_run_decisions SET pass = 0 WHERE id = ?').run(added.id);
    const response = await decisions(ctx, id);
    expect(response.status).toBe(500);
    expect(response.body.traceId).toBe(response.headers['x-trace-id']);
    expect(JSON.stringify(response.body)).not.toContain('private question');
  });

  it('requires the task store and service', () => {
    const base = { agentStore: {}, workflowStore: {}, settingsStore: {}, runStore: {}, decisionStore: {}, noteStore: {}, findProject: () => null };
    expect(() => createPipelinesRouter(base)).toThrow('pipelines router: reviewStore is required');
    expect(() => createPipelinesRouter({ ...base, reviewStore: { list() {} } })).toThrow('pipelines router: answerStore is required');
    const withAnswers = { ...base, reviewStore: { list() {} }, answerStore: { list() {} } };
    expect(() => createPipelinesRouter(withAnswers)).toThrow('pipelines router: templateStore is required');
    expect(() => createPipelinesRouter({ ...withAnswers, templateStore: { list() {} } })).toThrow('pipelines router: stepPresetStore is required');
    const stores = { ...withAnswers, teamStore: { list() {} }, roleStore: { list() {} }, templateStore: { list() {} }, stepPresetStore: { list() {} } };
    expect(() => createPipelinesRouter({ ...withAnswers, teamStore: { list() {} }, templateStore: { list() {} }, stepPresetStore: { list() {} } })).toThrow('pipelines router: roleStore is required');
    expect(() => createPipelinesRouter(stores)).toThrow('pipelines router: taskStore is required');
    expect(() => createPipelinesRouter({ ...stores, taskStore: { get() {} } })).toThrow('pipelines router: taskService is required');
    const withTasks = { ...stores, taskStore: { get() {} }, taskService: { plan() {}, createPlanned() {} } };
    expect(() => createPipelinesRouter(withTasks)).toThrow('pipelines router: requestStore is required');
    expect(() => createPipelinesRouter({
      ...withTasks,
      requestStore: {
        get() {}, reserve() {}, setTaskId() {}, release() {},
        assertMatchingParams() {}, assignRunId() {}, setPlacement() {}, transition() {},
      },
    })).toThrow('pipelines router: requestStore is required');
    expect(() => createPipelinesRouter({
      ...withTasks,
      requestStore: {
        get() {}, reserve() {}, setTaskId() {}, release() {},
        assertMatchingParams() {}, assignRunId() {}, setPlacement() {}, transition() {}, getByRunId() {}, listUnpublished() {},
      },
    })).toThrow('pipelines router: closeRunTerminals must be a function');
  });

  it('requires the decision store', () => {
    expect(() => createPipelinesRouter({
      agentStore: {}, workflowStore: {}, settingsStore: {}, runStore: {}, findProject: () => null,
    })).toThrow('pipelines router: decisionStore is required');
  });
});

describe('pipelines API — progress file', () => {
  async function startOptionalPlanRun(read) {
    const ctx = await setup({ routerDeps: { progressReader: { read } } });
    const { workflow } = await seedReady(ctx);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'run-notes-plan', workflowId: workflow.id, project: 'Demo', input: 'build it' });
    expect(started.status).toBe(201);
    ctx.runStore.update(started.body.id, { worktreeState: 'present' });
    return { ctx, started, view: () => request(ctx.app).get(`${base}/runs/${started.body.id}`) };
  }

  it('hides a missing optional run notes plan', async () => {
    const read = vi.fn(async ({ progressFile }) => ({ file: progressFile, status: 'missing', phaseCount: null, phase: null }));
    const { ctx, started, view } = await startOptionalPlanRun(read);
    expect((await view()).body.progress).toBeNull();
    expect(read).toHaveBeenLastCalledWith({ worktreePath: ctx.runStore.get(started.body.id).worktreePath, progressFile: `${started.body.notesDir}/plan.md` });
  });

  it('shows the current phase from an optional run notes plan', async () => {
    const read = vi.fn(async ({ progressFile }) => ({ file: progressFile, status: 'in_progress', phaseCount: 1, phase: { number: 1, title: 'Build', tasksDone: 0, tasksTotal: 2 } }));
    const { started, view } = await startOptionalPlanRun(read);
    expect((await view()).body.progress).toMatchObject({ file: `${started.body.notesDir}/plan.md`, status: 'in_progress', phaseCount: 1, phase: { number: 1, title: 'Build', tasksDone: 0, tasksTotal: 2 }, tasksDone: 0, tasksTotal: 2 });
  });

  it('hides an optional run notes plan without phase sections', async () => {
    const read = vi.fn(async ({ progressFile }) => ({ file: progressFile, status: 'no_phases', phaseCount: null, phase: null }));
    const { view } = await startOptionalPlanRun(read);
    expect((await view()).body.progress).toBeNull();
  });

  it('reports an unreadable optional run notes plan', async () => {
    const read = vi.fn(async ({ progressFile }) => ({ file: progressFile, status: 'unreadable', phaseCount: null, phase: null }));
    const { view } = await startOptionalPlanRun(read);
    expect((await view()).body.progress).toMatchObject({ status: 'unreadable' });
  });

  it('reports a missing configured Progress file', async () => {
    const read = vi.fn(async ({ progressFile }) => ({ file: progressFile, status: 'missing', phaseCount: null, phase: null }));
    const { ctx, started, view } = await startOptionalPlanRun(read);
    const old = ctx.runStore.get(started.body.id);
    ctx.db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify({ ...old.definition, progressFile: 'docs/progress.md' }), old.id);
    expect((await view()).body.progress).toMatchObject({ file: 'docs/progress.md', status: 'missing' });
  });

  it('does not read progress for an old run without notes or a Progress file', async () => {
    const read = vi.fn();
    const { ctx, started, view } = await startOptionalPlanRun(read);
    const old = ctx.runStore.get(started.body.id);
    ctx.db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify({ ...old.definition, notesDir: null }), old.id);
    expect((await view()).body.progress).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
  it('follows the current workflow setting for a run without a progress snapshot', async () => {
    const read = vi.fn(async ({ progressFile }) => progressFile.endsWith('/plan.md')
      ? { file: progressFile, status: 'missing', phaseCount: null, phase: null }
      : { file: progressFile, status: 'in_progress', phaseCount: 1, phase: { number: 1, title: 'Review', tasksDone: 0, tasksTotal: 1 } });
    const ctx = await setup({ routerDeps: { progressReader: { read } } });
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const body = { name: 'Progress', agentsDecide: false, nodes: [node(agent.id, { prompt: 'Work' })] };
    const workflow = ctx.workflowStore.create(body);
    const start = (requestId, input) => request(ctx.app).post(`${base}/runs`).send({ requestId, workflowId: workflow.id, project: 'Demo', input });
    const valid = await start('before-progress', 'todo.md');
    const freeText = await start('before-progress-text', 'fix the login bug');
    expect(valid.status).toBe(201);
    expect(freeText.status).toBe(201);
    ctx.runStore.update(valid.body.id, { worktreeState: 'present' });
    ctx.runStore.update(freeText.body.id, { worktreeState: 'present' });
    expect((await request(ctx.app).get(`${base}/runs/${valid.body.id}`)).body.progress).toBeNull();

    const updated = await request(ctx.app).put(`${base}/workflows/${workflow.id}`).send({ ...body, progressFile: 'docs/{input}', revision: 1 });
    expect(updated.status).toBe(200);
    const detail = await request(ctx.app).get(`${base}/runs/${valid.body.id}`);
    expect(detail.body.progress).toMatchObject({ file: 'docs/todo.md', status: 'in_progress', phaseCount: 1, phase: { number: 1, title: 'Review', tasksDone: 0, tasksTotal: 1 }, tasksDone: 0, tasksTotal: 1 });
    const listed = await request(ctx.app).get(`${base}/runs`);
    expect(listed.body.data.find(run => run.id === valid.body.id).progress).toEqual(detail.body.progress);
    expect(ctx.runStore.get(valid.body.id).definition.progressFile).toBeNull();
    expect((await request(ctx.app).get(`${base}/runs/${freeText.body.id}`)).body.progress).toBeNull();

    const cleared = await request(ctx.app).put(`${base}/workflows/${workflow.id}`).send({ ...body, progressFile: null, revision: 2 });
    expect(cleared.status).toBe(200);
    expect((await request(ctx.app).get(`${base}/runs/${valid.body.id}`)).body.progress).toBeNull();

    ctx.workflowStore.remove(workflow.id);
    expect(ctx.workflowStore.get(workflow.id)).toBeNull();
    expect((await request(ctx.app).get(`${base}/runs/${valid.body.id}`)).body.progress).toBeNull();
  });

  it('stores SQL and HTML looking path text as inert data', async () => {
    const ctx = await setup();
    const agent = ctx.agentStore.create(agentBody());
    const progressFile = "docs/<script>alert('x')</script>';DROP TABLE.md";
    const created = await request(ctx.app).post(`${base}/workflows`).send({ name: 'Progress', agentsDecide: false, progressFile, nodes: [node(agent.id)] });
    expect(created.status).toBe(201);
    expect(ctx.workflowStore.get(created.body.id).progressFile).toBe(progressFile);
    expect(ctx.workflowStore.list()).toHaveLength(1);
  });
  it('returns each parsed status and clears a workflow setting with PUT', async () => {
    const statuses = ['all_done', 'no_phases', 'missing', 'unreadable'];
    let status = statuses[0];
    const read = vi.fn(async ({ progressFile }) => ({ file: progressFile, status, phaseCount: status === 'all_done' ? 1 : null, phase: null }));
    const execFile = vi.fn((_command, _args, _options, callback) => callback(null, '100644 blob abc\tdocs/todo.md\0', ''));
    const ctx = await setup({ routerDeps: { progressReader: { read }, execFile } });
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const body = { name: 'Progress', agentsDecide: false, progressFile: 'docs/todo.md', nodes: [node(agent.id, { prompt: 'Work' })] };
    const created = await request(ctx.app).post(`${base}/workflows`).send(body);
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'progress-status', workflowId: created.body.id, project: 'Demo', input: '' });
    ctx.runStore.update(started.body.id, { worktreeState: 'present' });
    for (const wanted of statuses) {
      status = wanted;
      const response = await request(ctx.app).get(`${base}/runs/${started.body.id}`);
      expect(response.status).toBe(200);
      expect(response.body.progress).toMatchObject({ file: 'docs/todo.md', status: wanted, phaseCount: wanted === 'all_done' ? 1 : null, phase: null, tasksDone: null, tasksTotal: null });
    }
    const changed = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...body, progressFile: 'docs/changed.md', revision: 1 });
    expect(changed.status).toBe(200);
    expect((await request(ctx.app).get(`${base}/runs/${started.body.id}`)).body.progress.file).toBe('docs/todo.md');
    const cleared = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ name: 'Progress', agentsDecide: false, nodes: body.nodes, revision: 2 });
    const duplicate = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ name: 'Progress', agentsDecide: false, nodes: body.nodes, revision: 2 });
    expect(cleared.body.progressFile).toBeNull();
    expect(duplicate.status).toBe(409);
    expect((await request(ctx.app).get(`${base}/runs/${started.body.id}`)).body.progress.file).toBe('docs/todo.md');
  });
  it('persists workflow setting, snapshots composed path, and returns progress on every run view', async () => {
    const read = vi.fn(async ({ progressFile }) => ({ file: progressFile, status: 'in_progress', phaseCount: 2, phase: { number: 1, title: 'Review', tasksDone: 0, tasksTotal: 3 } }));
    const execFile = vi.fn((_command, _args, _options, callback) => callback(null, '100644 blob abc\tdocs/todos/x.md\0', ''));
    const ctx = await setup({ routerDeps: { progressReader: { read }, execFile } });
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const workflowBody = { name: 'Progress', agentsDecide: false, progressFile: 'docs/{input}', nodes: [node(agent.id)] };
    const created = await request(ctx.app).post(`${base}/workflows`).send(workflowBody);
    expect(created.status).toBe(201);
    expect(created.body.progressFile).toBe('docs/{input}');
    expect((await request(ctx.app).get(`${base}/workflows/${created.body.id}`)).body.progressFile).toBe('docs/{input}');
    const updated = await request(ctx.app).put(`${base}/workflows/${created.body.id}`).send({ ...workflowBody, revision: 1 });
    expect(updated.status).toBe(200);
    expect(updated.body.progressFile).toBe('docs/{input}');
    const invalid = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'progress-invalid', workflowId: created.body.id, project: 'Demo', input: 'fix the login bug' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.errors.map(error => error.field)).toContain('input');
    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'progress-1', workflowId: created.body.id, project: 'Demo', input: 'todos/x.md' });
    expect(started.status).toBe(201);
    expect(ctx.runStore.get(started.body.id).definition.progressFile).toBe('docs/todos/x.md');
    expect(started.body.progress).toBeNull();
    ctx.runStore.update(started.body.id, { worktreeState: 'present' });
    const detail = await request(ctx.app).get(`${base}/runs/${started.body.id}`);
    expect(detail.body.progress).toMatchObject({ file: 'docs/todos/x.md', status: 'in_progress', phaseCount: 2, phase: { number: 1, title: 'Review', tasksDone: 0, tasksTotal: 3 }, tasksDone: 0, tasksTotal: 3 });
    expect((await request(ctx.app).get(`${base}/runs`)).body.data[0].progress).toEqual(detail.body.progress);
    expect(read).toHaveBeenCalled();
    ctx.runStore.update(started.body.id, { worktreeState: 'removed' });
    expect((await request(ctx.app).get(`${base}/runs/${started.body.id}`)).body.progress).toBeNull();
  });
  it.each([1, {}, [], '', ' ', '/bad.md', '~/bad.md', 'a\\b.md', 'a/../b.md', 'a//b.md', 'a\nb.md', 'bad.txt', 'x'.repeat(298) + '.md'])('rejects invalid workflow progressFile %s', async progressFile => {
    const ctx = await setup();
    const agent = ctx.agentStore.create(agentBody());
    const response = await request(ctx.app).post(`${base}/workflows`).send({ name: 'Progress', agentsDecide: false, progressFile, nodes: [node(agent.id)] });
    expect(response.status).toBe(400);
    expect(response.body.errors.map(error => error.field)).toContain('progressFile');
  });
  it('requires input for a progress placeholder and validates composed path', async () => {
    const ctx = await setup();
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const workflow = ctx.workflowStore.create({ name: 'Progress', agentsDecide: false, progressFile: 'docs/{input}.md', nodes: [node(agent.id, { prompt: 'Work' })] });
    for (const input of ['', '../bad', 'x'.repeat(510)]) {
      const response = await request(ctx.app).post(`${base}/runs`).send({ requestId: `progress-${input.length}`, workflowId: workflow.id, project: 'Demo', input });
      expect(response.status).toBe(400);
      expect(response.body.errors.map(error => error.field)).toContain('input');
    }
  });
});

describe('pipelines API — runs in tasks', () => {
  const HEAD_A = 'a'.repeat(40);
  const HEAD_T = 'd'.repeat(40);
  const TASK_ID = '7b000000-0000-4000-8000-000000000001';
  const TASK_WT = { path: '/tmp/worktrees/demo-git-task', head: HEAD_T, branch: 'task/replies-7b000000', missing: false };
  const HOME_WT = { path: PROJECT.path, head: HEAD_A, branch: 'main', missing: false };

  async function setupTasks(worktrees = [HOME_WT, TASK_WT], overrides = {}) {
    const listWorktrees = vi.fn(async () => worktrees);
    const readWorktreeChanges = vi.fn(async () => ({ readable: true, dirty: false }));
    const ctx = await setup({ ...overrides, routerDeps: { listWorktrees, readWorktreeChanges, realpath: async value => value, execFile: 'exec-file-stub', ...overrides.routerDeps } });
    const { workflow } = await seedReady(ctx);
    const seedTask = (fields = {}) => ctx.taskStore.create({ ...OWN_REPOSITORY, id: TASK_ID, project: 'Demo', title: 'Replies', worktreePath: TASK_WT.path,
      branch: TASK_WT.branch, baseBranch: 'main', baseCommit: HEAD_A, titleSource: 'owner', ...fields });
    const body = (extra = {}) => ({ requestId: 'run-task', workflowId: workflow.id, project: 'Demo', input: 'docs/todos/feature.md', ...extra });
    return { ...ctx, workflow, seedTask, body, listWorktrees };
  }

  async function setupRealTasks(options) {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'codedeck-api-tasks-')));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'API Test');
    git('config', 'user.email', 'api@test.local');
    git('commit', '--allow-empty', '-m', 'Initial commit');
    const ctx = await setup({ ...options, repo });
    const { workflow } = await seedReady(ctx);
    const body = { requestId: 'real-task', workflowId: workflow.id, project: 'Demo', input: 'Fix login', newTask: { title: 'Login' } };
    const post = (extra = {}, app = ctx.app) => request(app).post(`${base}/runs`).send({ ...body, ...extra });
    const expectOneWorktree = () => {
      const [task] = ctx.taskStore.list();
      expect(ctx.taskStore.list()).toHaveLength(1);
      expect(git('branch', '--format=%(refname:short)', '--list', 'task/*')).toBe(task.branch);
      expect(git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree '))).toEqual([
        `worktree ${repo}`, `worktree ${task.worktreePath}`,
      ]);
    };
    return { ...ctx, body, post, git, expectOneWorktree };
  }

  it('provisions exactly one task for overlapping identical requests', async () => {
    const ctx = await setupRealTasks();
    const responses = await Promise.all([ctx.post(), ctx.post()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 201]);
    expect(responses[0].body.id).toBe(responses[1].body.id);
    ctx.expectOneWorktree();
    expect(ctx.runStore.list()).toHaveLength(1);
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([responses[0].body.id]);
  });

  it('refuses a conflicting request while the first is provisioning', async () => {
    const ctx = await setupRealTasks();
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const create = ctx.taskService.createPlanned;
    vi.spyOn(ctx.taskService, 'createPlanned').mockImplementationOnce(async plan => {
      entered.resolve();
      await proceed.promise;
      return create(plan);
    });
    const first = ctx.post().then(response => response);
    await entered.promise;
    const conflict = await ctx.post({ input: 'Other' }).then(response => response).finally(proceed.resolve);
    const started = await first;
    expect([started.status, conflict.status]).toEqual([201, 409]);
    expect(conflict.body).toMatchObject({ message: 'This requestId was already used with a different body', traceId: conflict.headers['x-trace-id'] });
    ctx.expectOneWorktree();
    expect(ctx.runStore.list()).toHaveLength(1);
  });

  it('shares the first provisioning error with an overlapping replay, then allows a fresh attempt', async () => {
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const ctx = await setupRealTasks({ onRequest(req, _res, next) {
      next();
      if (req.get('X-Test-Replay')) setImmediate(proceed.resolve);
    } });
    vi.spyOn(ctx.taskService, 'createPlanned').mockImplementationOnce(async () => {
      entered.resolve();
      await proceed.promise;
      throw Object.assign(new Error('Provisioning failed'), { status: 409 });
    });
    const first = ctx.post().then(response => response);
    await entered.promise;
    const replay = ctx.post().set('X-Test-Replay', 'true');
    const responses = await Promise.all([first, replay]);
    for (const response of responses) {
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ message: 'Provisioning failed', traceId: response.headers['x-trace-id'] });
    }
    expect(ctx.taskStore.list()).toEqual([]);
    expect(ctx.runStore.list()).toEqual([]);
    expect((await ctx.post({ input: 'Retry with different input' })).status).toBe(201);
    ctx.expectOneWorktree();
  });

  it.each([{ title: ' Original ' }, {}])('replays the original request after a rename (%j)', async newTask => {
    const ctx = await setupTasks();
    const post = place => request(ctx.app).post(`${base}/runs`).send(ctx.body(place));
    const first = await post({ newTask });
    expect(first.status).toBe(201);
    ctx.taskStore.rename(first.body.taskId, { title: 'Renamed', revision: 1 });

    const replay = await post({ newTask: newTask.title ? { title: 'Original' } : {} });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect((await post({ newTask: { title: 'Renamed' } })).status).toBe(409);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(ctx.runStore.list()).toHaveLength(1);
  });

  it('rejects a replay that switches from a new task to its id', async () => {
    const ctx = await setupTasks();
    const first = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: {} }));
    const replay = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: first.body.taskId }));
    expect([first.status, replay.status]).toEqual([201, 409]);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(ctx.runStore.list()).toHaveLength(1);
  });

  it('rejects a replay of a legacy run without stored start parameters', async () => {
    const ctx = await setupTasks();
    const first = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: {} }));
    expect(first.status).toBe(201);
    ctx.runStore.create({ ...ctx.runStore.get(first.body.id), id: randomUUID(), requestId: 'legacy' });
    const replay = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ requestId: 'legacy', newTask: {} }));
    expect(replay.status).toBe(409);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(ctx.runStore.list()).toHaveLength(2);
  });

  it.each([
    ['open', 201, null],
    ['missing', 409, "This task's files are no longer on disk."],
    ['locked and missing', 409, "This task's files are no longer on disk."],
    ['finished', 409, 'This task is finished.'],
  ])('replays a start interrupted before run insertion with a %s task', async (state, status, message) => {
    const ctx = await setupRealTasks();
    const plan = vi.spyOn(ctx.taskService, 'plan');
    const createPlanned = vi.spyOn(ctx.taskService, 'createPlanned');
    vi.spyOn(ctx.runStore, 'create').mockImplementationOnce(() => { throw new Error('Run insert failed'); });
    expect((await ctx.post()).status).toBe(500);
    expect(ctx.runStore.list()).toEqual([]);
    ctx.expectOneWorktree();
    const [task] = ctx.taskStore.list();
    const ownerFile = path.join(task.worktreePath, 'owner.txt');
    if (state === 'open') {
      ctx.git('-C', task.worktreePath, 'commit', '--allow-empty', '-m', 'Owner commit');
      writeFileSync(ownerFile, 'Keep this');
    }
    if (state === 'missing') ctx.git('worktree', 'remove', task.worktreePath);
    if (state === 'locked and missing') {
      ctx.git('worktree', 'lock', task.worktreePath);
      rmSync(task.worktreePath, { recursive: true });
    }
    if (state === 'finished') setTaskState(ctx.taskStore, task.id, { state: 'closed' });

    const restarted = await ctx.openApp();
    const replay = await ctx.post({}, restarted);
    expect(replay.status).toBe(status);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(plan).toHaveBeenCalledTimes(1);
    expect(createPlanned).toHaveBeenCalledTimes(1);
    if (state === 'open') {
      ctx.expectOneWorktree();
      expect(ctx.runStore.list()).toHaveLength(1);
      expect(replay.body.taskId).toBe(task.id);
      expect(replay.body.steps.map(step => step.kind)).toEqual(['setup', 'node']);
      expect(replay.body.worktree).toMatchObject({ path: task.worktreePath, baseCommit: task.baseCommit, state: 'external' });
      expect(readFileSync(ownerFile, 'utf8')).toBe('Keep this');
    } else {
      expect(replay.body.message).toBe(message);
      expect(ctx.runStore.list()).toEqual([]);
      expect((await ctx.post({ input: 'Different' }, restarted)).status).toBe(409);
    }
  });

  it('validates a start before reserving an id and stores hostile-looking input as text', async () => {
    const ctx = await setupTasks();
    const post = () => request(ctx.app).post(`${base}/runs`);
    const malformed = await post().type('application/json').send('{"requestId":');
    expect(malformed.status).toBe(400);
    expect(malformed.type).toBe('application/problem+json');
    expect(malformed.body.errors).toEqual([expect.objectContaining({ field: 'body' })]);
    const invalid = await post().send(ctx.body({ requestId: '', workflowId: undefined, input: null }));
    expect(invalid.status).toBe(400);
    expect(invalid.body.traceId).toBe(invalid.headers['x-trace-id']);
    expect(invalid.body.errors.map(error => error.field)).toEqual(['requestId', 'workflowId', 'input']);
    const tooLong = await post().send(ctx.body({ requestId: 'a'.repeat(129), input: 'x'.repeat(4097) }));
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.errors.map(error => error.field)).toEqual(['requestId', 'input']);
    const oversized = await post().send(ctx.body({ input: 'x'.repeat(513 * 1024) }));
    expect(oversized.status).toBe(413);
    expect(ctx.db.prepare('SELECT request_id FROM pipeline_run_requests').all()).toEqual([]);
    expect(ctx.runStore.list()).toEqual([]);

    const input = "'; DROP TABLE pipeline_run_requests; -- <script>".padEnd(4096, 'x');
    const body = ctx.body({ requestId: 'a'.repeat(128), input });
    const started = await post().send(body);
    expect(started.status).toBe(201);
    expect(started.body.input).toBe(input);
    const replay = await post().send(body);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(started.body.id);
  });

  it('starts a run in an existing task: no Setup, the task keeps its worktree', async () => {
    const ctx = await setupTasks();
    ctx.seedTask();
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID }));

    expect(started.status).toBe(201);
    expect(started.body.taskId).toBe(TASK_ID);
    expect(started.body.worktree).toEqual({ path: TASK_WT.path, branch: TASK_WT.branch, baseCommit: HEAD_T, state: 'external', detail: null });
    expect(started.body.steps.map(item => item.kind)).toEqual(['node']);
    expect(ctx.runStore.get(started.body.id).taskId).toBe(TASK_ID);
    expect(ctx.taskService.plan).not.toHaveBeenCalled();
  });

  it('creates a task for a run, prepares it with Setup, and never lets the run remove it', async () => {
    const ctx = await setupTasks();
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: '  WhatsApp replies ' } }));

    expect(started.status).toBe(201);
    const task = ctx.taskStore.get(started.body.taskId);
    expect(task).toMatchObject({ title: 'WhatsApp replies', titleSource: 'owner', project: 'Demo', state: 'active' });
    expect(started.body.worktree).toEqual({ path: task.worktreePath, branch: task.branch, baseCommit: task.baseCommit, state: 'external', detail: null });
    expect(started.body.steps.map(item => item.kind)).toEqual(['setup', 'node']);
    expect(ctx.runStore.get(started.body.id).definition.steps[0].prompt).toContain(task.worktreePath);
    ctx.flushStart();
    expect(ctx.engine.start).toHaveBeenCalledWith(started.body.id);
  });

  it('calls a task after the input of its run when no title was typed, and marks it as one to name', async () => {
    const ctx = await setupTasks();
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ input: '"/tmp/drops/screenshot.png"', newTask: {} }));

    expect(started.status).toBe(201);
    expect(ctx.taskStore.get(started.body.taskId)).toMatchObject({ title: '"/tmp/drops/screenshot.png"', titleSource: 'input', project: 'Demo', state: 'active' });
    expect(ctx.taskService.plan).toHaveBeenCalledWith({ project: 'Demo', host: 'local', title: '"/tmp/drops/screenshot.png"', titleSource: 'input' });
  });

  it('cuts a new task from the default base branch of the settings when the run names none', async () => {
    const ctx = await setupTasks();
    ctx.settingsStore.update({ setupAgentId: ctx.settingsStore.get().setupAgentId, setupEffort: null, defaultBaseBranch: 'develop', timeouts: TIMEOUTS, revision: ctx.settingsStore.get().revision });
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'From default' } }));
    expect(started.status).toBe(201);
    expect(ctx.taskService.plan).toHaveBeenCalledWith({ project: 'Demo', host: 'local', title: 'From default', titleSource: 'owner', baseBranch: 'develop' });
  });

  it('cuts a new task from the branch the run names, over the default', async () => {
    const ctx = await setupTasks();
    ctx.settingsStore.update({ setupAgentId: ctx.settingsStore.get().setupAgentId, setupEffort: null, defaultBaseBranch: 'develop', timeouts: TIMEOUTS, revision: ctx.settingsStore.get().revision });
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Hotfix', baseBranch: 'release/2.1' } }));
    expect(started.status).toBe(201);
    expect(ctx.taskService.plan).toHaveBeenCalledWith({ project: 'Demo', host: 'local', title: 'Hotfix', titleSource: 'owner', baseBranch: 'release/2.1' });
  });

  it('names no base branch when neither the run nor the settings do', async () => {
    const ctx = await setupTasks();
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Plain' } }))).status).toBe(201);
    expect(ctx.taskService.plan).toHaveBeenCalledWith({ project: 'Demo', host: 'local', title: 'Plain', titleSource: 'owner' });
  });

  it('reports a base branch the repository lacks as a refusal of the start, with nothing created', async () => {
    const ctx = await setupTasks();
    ctx.taskService.plan.mockImplementationOnce(async () => { throw new TaskError('codedeck has no branch nope to start the task from.', 409); });
    const refused = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Nope', baseBranch: 'nope' } }));
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe('codedeck has no branch nope to start the task from.');
    expect(ctx.taskStore.list()).toEqual([]);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('takes a request naming another base branch for a different request', async () => {
    const ctx = await setupTasks();
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Once', baseBranch: 'develop' } }))).status).toBe(201);
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Once', baseBranch: 'develop' } }))).status).toBe(200);
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Once' } }))).status).toBe(409);
  });

  it('replays an untitled request without creating a second task, also once the task is named', async () => {
    const ctx = await setupTasks();
    const body = ctx.body({ newTask: {} });
    const first = await request(ctx.app).post(`${base}/runs`).send(body);
    ctx.taskStore.applyGeneratedTitle(first.body.taskId, 'Named from the work');
    const second = await request(ctx.app).post(`${base}/runs`).send(body);
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(second.body.id).toBe(first.body.id);
    expect(ctx.taskStore.list()).toHaveLength(1);
    // The same request id asking for a titled task is a different request.
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Typed' } }))).status).toBe(409);
  });

  it('does not take an untitled request for the replay of a titled one', async () => {
    const ctx = await setupTasks();
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Typed' } }))).status).toBe(201);
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: {} }))).status).toBe(409);
    expect(ctx.taskStore.list()).toHaveLength(1);
  });

  it('replays the same request without creating a second task', async () => {
    const ctx = await setupTasks();
    const body = ctx.body({ newTask: { title: 'Once' } });
    const first = await request(ctx.app).post(`${base}/runs`).send(body);
    const second = await request(ctx.app).post(`${base}/runs`).send(body);
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(second.body.id).toBe(first.body.id);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Other' } }))).status).toBe(409);
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body())).status).toBe(409);
  });

  it('creates no task when the run is refused', async () => {
    const ctx = await setupTasks();
    const noInput = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ input: '', newTask: { title: 'Refused' } }));
    expect(noInput.status).toBe(400);
    expect(noInput.body.errors.map(error => error.field)).toEqual(['input']);
    const unknownWorkflow = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ workflowId: '7c000000-0000-4000-8000-000000000009', newTask: { title: 'Refused' } }));
    expect(unknownWorkflow.status).toBe(404);
    expect(ctx.taskService.createPlanned).not.toHaveBeenCalled();
    expect(ctx.taskStore.list()).toEqual([]);
  });

  it('needs a setup agent for a new task but not for an existing one', async () => {
    const ctx = await setupTasks([HOME_WT, TASK_WT], {
      preflight: vi.fn(async () => ({ eligible: false, reasons: [{ code: 'setup_agent_missing', message: 'Choose a setup agent in Settings → Workflows.' }], branch: 'main', head: HEAD_A, dirty: false })),
    });
    ctx.seedTask();
    const fresh = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Needs setup' } }));
    expect(fresh.status).toBe(409);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ requestId: 'run-existing-task', taskId: TASK_ID }))).status).toBe(201);
  });

  it('reports what the task service refuses', async () => {
    const refuse = (status, errors) => Object.assign(new Error(status === 400 ? 'One or more fields failed validation.' : 'Tasks are only available for local projects.'), { status, errors });
    const invalid = await setupTasks([HOME_WT], { taskService: { plan: vi.fn(async () => { throw refuse(400, [{ field: 'title', message: 'Use 1–80 characters on one line' }]); }), createPlanned: vi.fn() } });
    const bad = await request(invalid.app).post(`${base}/runs`).send(invalid.body({ newTask: { title: 'x' } }));
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toEqual([{ field: 'newTask.title', message: 'Use 1–80 characters on one line' }]);

    const remote = await setupTasks([HOME_WT], { taskService: { plan: vi.fn(async () => { throw refuse(409); }), createPlanned: vi.fn() } });
    const refused = await request(remote.app).post(`${base}/runs`).send(remote.body({ newTask: { title: 'x' } }));
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe('Tasks are only available for local projects.');

    const collided = await setupTasks([HOME_WT], { taskService: {
      plan: vi.fn(async () => ({ id: TASK_ID, worktreePath: '/tmp/worktrees/x', branch: 'task/x', homePath: '/tmp/demo-git',
        worktrees: [{ repository: 'demo-git', repositoryPath: null, checkoutPath: '/tmp/demo-git', homePath: '/tmp/demo-git', worktreePath: '/tmp/worktrees/x', branch: 'task/x', baseBranch: 'main' }] })),
      createPlanned: vi.fn(async () => { throw Object.assign(new Error('A folder for this task already exists. Try again.'), { status: 409 }); }),
    } });
    const collision = await request(collided.app).post(`${base}/runs`).send(collided.body({ newTask: { title: 'x' } }));
    expect(collision.status).toBe(409);
    expect(collided.runStore.list()).toEqual([]);
  });

  it('refuses an unknown, foreign, finished, vanished or busy task', async () => {
    const ctx = await setupTasks();
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID }))).status).toBe(404);

    ctx.seedTask({ project: 'Elsewhere' });
    const foreign = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID }));
    expect(foreign.status).toBe(400);
    expect(foreign.body.errors.map(error => error.field)).toEqual(['taskId']);

    const gone = await setupTasks([HOME_WT]);
    gone.seedTask();
    const vanished = await request(gone.app).post(`${base}/runs`).send(gone.body({ taskId: TASK_ID }));
    expect(vanished.status).toBe(409);
    expect(vanished.body.message).toBe("This task's files are no longer on disk.");

    const busy = await setupTasks();
    busy.seedTask();
    expect((await request(busy.app).post(`${base}/runs`).send(busy.body({ taskId: TASK_ID }))).status).toBe(201);
    const second = await request(busy.app).post(`${base}/runs`).send(busy.body({ requestId: 'run-second', taskId: TASK_ID }));
    expect(second.status).toBe(409);
    expect(second.body.reasons).toEqual([{ code: 'in_use', message: 'An open workflow run is already using it.' }]);

    setTaskState(busy.taskStore, TASK_ID, { state: 'closed' });
    const finished = await request(busy.app).post(`${base}/runs`).send(busy.body({ requestId: 'run-third', taskId: TASK_ID }));
    expect(finished.status).toBe(409);
    expect(finished.body.message).toBe('This task is finished.');
  });

  it.each([
    [{ taskId: 'nope' }, ['taskId']],
    [{ taskId: null }, ['taskId']],
    [{ newTask: { title: '' } }, ['newTask.title']],
    [{ newTask: { title: null } }, ['newTask.title']],
    [{ newTask: { title: '   ' } }, ['newTask.title']],
    [{ newTask: { title: 'x'.repeat(81) } }, ['newTask.title']],
    [{ newTask: [] }, ['newTask']],
    [{ newTask: { title: 'x', branch: 'main' } }, ['newTask.branch']],
    [{ taskId: '7b000000-0000-4000-8000-000000000001', newTask: { title: 'x' } }, ['newTask']],
  ])('refuses a run start with %j', async (extra, fields) => {
    const ctx = await setupTasks();
    const response = await request(ctx.app).post(`${base}/runs`).send(ctx.body(extra));
    expect(response.status).toBe(400);
    expect(response.body.errors.map(error => error.field)).toEqual(fields);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('lists the runs of a task, closed ones included', async () => {
    const ctx = await setupTasks();
    ctx.seedTask();
    const inTask = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID }));
    await request(ctx.app).post(`${base}/runs`).send(ctx.body({ requestId: 'run-main', worktreePath: PROJECT.path }));
    ctx.runStore.update(inTask.body.id, { status: 'complete', worktreeState: 'released', finishedAt: new Date().toISOString(),
      steps: ctx.runStore.get(inTask.body.id).steps.map(item => ({ ...item, status: 'complete' })) });

    const listed = await request(ctx.app).get(`${base}/runs`).query({ taskId: TASK_ID });
    expect(listed.status).toBe(200);
    expect(listed.body.data.map(run => [run.id, run.taskId, run.status])).toEqual([[inTask.body.id, TASK_ID, 'complete']]);
    expect((await request(ctx.app).get(`${base}/runs`).query({ taskId: TASK_ID, open: 'true' })).body.data).toEqual([]);
    const bad = await request(ctx.app).get(`${base}/runs`).query({ taskId: 'nope' });
    expect(bad.status).toBe(400);
    expect(bad.body.errors.map(error => error.field)).toEqual(['taskId']);
  });

  it('reports no task for a run outside one', async () => {
    const ctx = await setupTasks();
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ worktreePath: PROJECT.path }));
    expect(started.status).toBe(201);
    expect(started.body.taskId).toBeNull();
  });
});

describe('pipelines API — kind, description and step roles', () => {
  it('saves and returns them on a workflow, and shows the role on a run step', async () => {
    const ctx = await setup();
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const created = await request(ctx.app).post(`${base}/workflows`).send({
      name: 'Hunt', kind: 'troubleshoot', description: ' Find the cause ', agentsDecide: false, nodes: [node(agent.id, { role: ' Investigator ' })],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ kind: 'troubleshoot', description: 'Find the cause' });
    expect(created.body.nodes[0].role).toBe('Investigator');

    const plain = await request(ctx.app).post(`${base}/workflows`).send({ name: 'Plain', agentsDecide: false, nodes: [node(agent.id)] });
    expect(plain.body).toMatchObject({ kind: 'other', description: '' });
    expect(plain.body.nodes[0].role).toBe('Developer');

    const started = await request(ctx.app).post(`${base}/runs`).send({ requestId: 'role-run', workflowId: created.body.id, project: 'Demo', input: 'x' });
    expect(started.status).toBe(201);
    expect(started.body.steps.map(step => [step.kind, step.role])).toEqual([['setup', ''], ['node', 'Investigator']]);

    for (const [extra, field] of [[{ kind: 'deploy' }, 'kind'], [{ description: 'x'.repeat(281) }, 'description'], [{ nodes: [node(agent.id, { role: 'x'.repeat(33) })] }, 'nodes[0].role']]) {
      const bad = await request(ctx.app).post(`${base}/workflows`).send({ name: 'Bad', agentsDecide: false, nodes: [node(agent.id)], ...extra });
      expect(bad.status).toBe(400);
      expect(bad.body.errors.map(error => error.field)).toEqual([field]);
    }
  });
});

describe.each([
  ['templates', 'Template', () => ({ name: 'My build', kind: 'build', description: 'Plan then build', agentsDecide: false, nodes: [{ name: 'Plan', role: 'Planner', prompt: 'Plan {input}', repeat: { mode: 'once' }, readOnly: true, approval: true }] }), { nodes: [] }, 'nodes'],
  ['step-presets', 'Saved step', () => ({ name: 'Review', role: 'Reviewer', prompt: 'Review the changes', repeat: { mode: 'once' }, readOnly: true }), { prompt: '' }, 'prompt'],
])('pipelines API — saved %s', (segment, entity, body, invalid, invalidField) => {
  const url = `${base}/${segment}`;

  it('creates, reads, lists in the page envelope, updates and removes', async () => {
    const ctx = await setup();
    const created = await request(ctx.app).post(url).send(body());
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ ...body(), revision: 1, id: expect.any(String), createdAt: expect.any(String) });
    expect((await request(ctx.app).get(`${url}/${created.body.id}`)).body).toEqual(created.body);

    await request(ctx.app).post(url).send({ ...body(), name: 'Another' });
    const listed = await request(ctx.app).get(url).query({ size: 1 });
    expect(listed.status).toBe(200);
    expect(listed.body.data.map(item => item.name)).toEqual(['Another']);
    expect(listed.body.page).toEqual({ currentPage: 0, size: 1, totalElements: 2, totalPages: 2, hasNextPage: true });
    expect((await request(ctx.app).get(url).query({ size: 1, page: 1, sort: 'name,asc' })).body.data.map(item => item.name)).toEqual([body().name]);

    const updated = await request(ctx.app).put(`${url}/${created.body.id}`).send({ ...body(), name: 'Renamed', revision: 1 });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ name: 'Renamed', revision: 2 });
    expect((await request(ctx.app).put(`${url}/${created.body.id}`).send({ ...body(), name: 'Late', revision: 1 })).status).toBe(409);

    expect((await request(ctx.app).delete(`${url}/${created.body.id}`)).status).toBe(204);
    expect((await request(ctx.app).get(`${url}/${created.body.id}`)).status).toBe(404);
    expect((await request(ctx.app).delete(`${url}/${created.body.id}`)).status).toBe(404);
  });

  it('refuses invalid, duplicate, unknown and hostile requests with problem details', async () => {
    const ctx = await setup();
    const bad = await request(ctx.app).post(url).send({ ...body(), ...invalid });
    expect(bad.status).toBe(400);
    expect(bad.type).toBe('application/problem+json');
    expect(bad.body.errors.map(error => error.field)).toEqual([invalidField]);
    expect(bad.body.traceId).toBe(bad.headers['x-trace-id']);
    for (const payload of [{}, [], { ...body(), agentId: 'x' }, { ...body(), name: '' }, { ...body(), name: null }]) {
      expect((await request(ctx.app).post(url).send(payload)).status).toBe(400);
    }
    expect((await request(ctx.app).post(url).set('Content-Type', 'application/json').send('{"name":')).status).toBe(400);

    const first = await request(ctx.app).post(url).send(body());
    const again = await request(ctx.app).post(url).send(body());
    expect([first.status, again.status]).toEqual([201, 409]);
    expect(again.body.message).toBe(`A ${entity.toLowerCase()} with this name already exists`);

    const hostile = await request(ctx.app).post(url).send({ ...body(), name: "<script>'; DROP TABLE x;--" });
    expect(hostile.status).toBe(201);
    expect(hostile.type).toBe('application/json');

    expect((await request(ctx.app).put(`${url}/${first.body.id}`).send(body())).body.errors.map(error => error.field)).toEqual(['revision']);
    expect((await request(ctx.app).get(`${url}/not-a-uuid`)).status).toBe(404);
    expect((await request(ctx.app).put(`${url}/7c000000-0000-4000-8000-000000000009`).send({ ...body(), revision: 1 })).status).toBe(404);
    for (const query of [{ size: 0 }, { size: 101 }, { page: -1 }, { sort: 'body,asc' }, { name: 'x' }]) {
      expect((await request(ctx.app).get(url).query(query)).status).toBe(400);
    }
  });
});

describe('pipelines API — what a step\'s agent is sent', () => {
  const url = `${base}/prompt-previews`;
  const workflow = (extra = {}) => ({
    name: 'Draft', agentsDecide: false,
    nodes: [
      { name: 'Plan', role: 'Planner', prompt: '/feature-spec {input}', repeat: { mode: 'once' }, readOnly: true, approval: true },
      { name: 'Develop', role: 'Developer', prompt: 'Build what the plan says', repeat: { mode: 'once' } },
      { name: 'Test', role: 'Tester', prompt: 'Test it', repeat: { mode: 'loop_back', to: 'Develop', max: 3 } },
    ],
    ...extra,
  });

  it('composes the prompt of an unsaved workflow with the real instruction and guidance', async () => {
    const ctx = await setup();
    const response = await request(ctx.app).post(url).send({ workflow: workflow(), nodeIndex: 0, input: 'docs/todos/replies.md' });
    expect(response.status).toBe(200);
    expect(response.body.stepName).toBe('Plan');
    expect(response.body.placeholders).toEqual({ worktreePath: '/path/to/the/task', notesDir: '.codedeck/runs/00000000', identifier: '<pass identifier>' });
    expect(response.body.skillRewrite).toBe(true);
    const { prompt } = response.body;
    expect(prompt.startsWith('/feature-spec docs/todos/replies.md\n\nCodeDeck workflow instruction: perform one pass')).toBe(true);
    expect(prompt).toContain("Work only inside this run's worktree, /path/to/the/task");
    expect(prompt).toContain('This step is read-only: change nothing in the worktree except files in the run notes folder, .codedeck/runs/00000000.');
    expect(prompt).toContain('write your note to .codedeck/runs/00000000/00-plan.md');
    expect(prompt).toContain('Iteration identifier: <pass identifier>');
    expect(prompt).not.toContain('The owner is not available');
    expect(ctx.workflowStore.list()).toEqual([]);
  });

  it.each([['Planner', 'Draft the spec'], ['Writer', '/feature-spec {input}']])('previews dependency instructions for a renamed specification step with role %s', async (role, prompt) => {
    const ctx = await setup();
    const draft = workflow();
    Object.assign(draft.nodes[0], {name:'Draft', role, prompt});
    const response = await request(ctx.app).post(url).send({workflow:draft, nodeIndex:0, input:'Reports'}).expect(200);
    expect(response.body.prompt).toContain('## Dependency decisions');
  });

  it('previews the file map a step built over several passes keeps in the progress file', async () => {
    const ctx = await setup();
    const draft = workflow({ progressFile: 'docs/todos/{input}' });
    draft.nodes[1].repeat = { mode: 'until_complete', max: 8 };
    const response = await request(ctx.app).post(url).send({ workflow: draft, nodeIndex: 1, input: 'replies.md' }).expect(200);
    expect(response.body.prompt).toContain('Keep one file map in the session notes of docs/todos/replies.md:');
    const unnamed = await request(ctx.app).post(url).send({ workflow: draft, nodeIndex: 1, input: '' }).expect(200);
    expect(unnamed.body.prompt).toContain('Keep one file map in the session notes of docs/todos/{input}:');
    const without = await request(ctx.app).post(url).send({ workflow: workflow(), nodeIndex: 1, input: 'replies.md' }).expect(200);
    expect(without.body.prompt).not.toContain('file map');
    const long = await request(ctx.app).post(url).send({ workflow: draft, nodeIndex: 1, input: `${'a'.repeat(600)}.md` });
    expect(long.status).toBe(400);
    expect(long.body.errors).toEqual([{ field: 'input', message: 'With this input the progress file path is longer than 512 characters' }]);
  });

  it('explains the loop to the step that closes it, and who decides when agents decide', async () => {
    const ctx = await setup();
    const response = await request(ctx.app).post(url).send({ workflow: workflow({ agentsDecide: true }), nodeIndex: 2, input: '' });
    expect(response.status).toBe(200);
    expect(response.body.prompt).toContain('This step closes a loop: CodeDeck repeats the steps from "Develop" to "Test" in order');
    // The step that tests never waits for anyone, whatever the workflow says about its other steps.
    expect(response.body.prompt).toContain('Nobody answers or decides anything while this run works, so this step never waits.');
    expect(response.body.skillRewrite).toBe(false);
    const develop = async agentsDecide => (await request(ctx.app).post(url).send({ workflow: workflow({ agentsDecide }), nodeIndex: 1, input: '' })).body.prompt;
    expect(await develop(true)).toContain('The owner is not available during this run.');
    expect(await develop(false)).not.toContain('The owner is not available during this run.');
    const first = await request(ctx.app).post(url).send({ workflow: workflow(), nodeIndex: 0, input: '' });
    expect(first.body.prompt.startsWith('/feature-spec {input}\n')).toBe(true);
  });

  it.each([
    [{ nodeIndex: 3 }, ['nodeIndex']], [{ nodeIndex: -1 }, ['nodeIndex']], [{ nodeIndex: '0' }, ['nodeIndex']], [{ nodeIndex: 1.5 }, ['nodeIndex']],
    [{ input: null }, ['input']], [{ input: 'x'.repeat(4097) }, ['input']], [{ input: 'a\nb' }, ['input']],
    [{ workflow: null }, ['workflow.body']], [{ extra: 1 }, ['extra']],
  ])('refuses %j', async (patch, fields) => {
    const ctx = await setup();
    const response = await request(ctx.app).post(url).send({ workflow: workflow(), nodeIndex: 0, input: 'x', ...patch });
    expect(response.status).toBe(400);
    expect(response.type).toBe('application/problem+json');
    expect(response.body.errors.map(error => error.field)).toEqual(fields);
  });

  it('names the invalid field of the draft, refuses agents in it, and accepts the limits', async () => {
    const ctx = await setup();
    const bad = await request(ctx.app).post(url).send({ workflow: workflow({ nodes: [{ name: 'Plan', role: 'Planner', prompt: '', repeat: { mode: 'once' } }] }), nodeIndex: 0, input: 'x' });
    expect(bad.body.errors.map(error => error.field)).toEqual(['workflow.nodes[0].prompt']);
    const withAgent = await request(ctx.app).post(url).send({ workflow: workflow({ nodes: [{ name: 'Plan', role: 'Planner', agentId: '7c000000-0000-4000-8000-000000000009', prompt: 'p', repeat: { mode: 'once' } }] }), nodeIndex: 0, input: 'x' });
    expect(withAgent.body.errors.map(error => error.field)).toEqual(['workflow.nodes[0].agentId']);
    expect((await request(ctx.app).post(url).send({ workflow: workflow(), nodeIndex: 2, input: 'x'.repeat(4096) })).status).toBe(200);
    const tooLong = await request(ctx.app).post(url).send({ workflow: workflow({ nodes: [{ name: 'Plan', role: 'Planner', prompt: `${'p'.repeat(8000)} {input} {input} {input}`, repeat: { mode: 'once' } }] }), nodeIndex: 0, input: 'x'.repeat(4096) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.errors.map(error => error.field)).toEqual(['input']);
    expect((await request(ctx.app).post(url).send([])).status).toBe(400);
    expect((await request(ctx.app).post(url).set('Content-Type', 'application/json').send('{"workflow":')).status).toBe(400);
  });

  it('returns hostile text as text and gives the same answer twice', async () => {
    const ctx = await setup();
    const body = { workflow: workflow(), nodeIndex: 1, input: "<script>alert(1)</script>'; DROP TABLE x;--" };
    const [first, second] = await Promise.all([request(ctx.app).post(url).send(body), request(ctx.app).post(url).send(body)]);
    expect(first.status).toBe(200);
    expect(first.type).toBe('application/json');
    expect(first.body).toEqual(second.body);
  });
});

// Audit b2bd312, item B03: two starts for one worktree must not both be admitted.
describe('POST /api/pipelines/runs — one worktree, two starts at once', () => {
  it('Exactly one concurrent start acquires the worktree', async () => {
    const wt = mkdtempSync(path.join(os.tmpdir(), 'codedeck-occupancy-'));
    cleanup.push(() => rmSync(wt, { recursive: true, force: true }));
    mkdirSync(path.join(wt, 'docs'));
    writeFileSync(path.join(wt, 'docs/todo.md'), '# Progress\n');
    // Both requests are held at the read that precedes the occupancy check, so each finds the
    // checkout free before the other has inserted its run; the progress-file check then runs.
    let held = 0;
    let release;
    const bothArrived = new Promise(resolve => { release = resolve; });
    const readWorktreeChanges = async () => {
      if (++held === 2) release();
      if (held <= 2) await bothArrived;
      return { readable: true, dirty: false };
    };
    const ctx = await setup({ routerDeps: {
      listWorktrees: async () => [{ path: wt, branch: 'task/x', head: 'a'.repeat(40), missing: false }], readWorktreeChanges,
    } });
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const workflow = ctx.workflowStore.create({ name: 'Occupancy', agentsDecide: false, progressFile: 'docs/todo.md', nodes: [node(agent.id, { prompt: 'Work' })] });
    const post = id => request(ctx.app).post(`${base}/runs`).send({ requestId: `start-${id}`, workflowId: workflow.id, project: 'Demo', input: 'feature', worktreePath: wt });
    const occupying = () => ctx.db.prepare("SELECT request_id FROM pipeline_runs WHERE worktree_path = ? AND worktree_state != 'released'").all(wt).length;

    const responses = await Promise.all([post(1), post(2)]);
    expect(held).toBe(2);
    ctx.flushStart();

    expect({
      statuses: responses.map(response => response.status).sort(), occupyingRows: occupying(), engineStarts: ctx.engine.start.mock.calls.length,
    }).toEqual({ statuses: [201, 409], occupyingRows: 1, engineStarts: 1 });
    const loser = responses.find(response => response.status === 409);
    expect(loser.type).toBe('application/problem+json');
    expect(loser.body.reasons).toEqual([{ code: 'in_use', message: 'An open workflow run is already using it.' }]);

    // The existing reuse rule: once the winner is finished, the worktree can be used again.
    const winner = responses.find(response => response.status === 201);
    ctx.runStore.update(winner.body.id, { status: 'complete', finishedAt: new Date().toISOString() });
    expect((await post(3)).status).toBe(201);
    expect(occupying()).toBe(1);
  });
});

describe('pipelines API — runs across the repositories of a project', () => {
  const HEAD_A = 'a'.repeat(40);
  const HEAD_M = 'e'.repeat(40);
  const TASK_ID = '7b000000-0000-4000-8000-000000000001';
  const MOBILE = '/tmp/group/mobile-app';
  const FOLDER = '/tmp/worktrees/replies-7b000000';
  const HOME_WT = { path: PROJECT.path, head: HEAD_A, branch: 'main', missing: false };
  const OWN_TASK_WT = { path: `${FOLDER}/codedeck`, head: HEAD_A, branch: 'task/replies-7b000000', missing: false };
  const MOBILE_HOME_WT = { path: MOBILE, head: HEAD_M, branch: 'main', missing: false };
  const MOBILE_TASK_WT = { path: `${FOLDER}/mobile-app`, head: HEAD_M, branch: 'task/replies-7b000000', missing: false };

  it('A14 connects preflight, owner decision, replay and later correction to SQLite', async () => {
    const { exerciseJourney } = await import('./helpers/quality-journey.js');
    await exerciseJourney(setupRepositories, TASK_ID);
  });
  it.runIf(process.env.CODEDECK_QUALITY_BROWSER === '1').each([390,1280])('A14 owner browser at %i pixels', async width => {
    const { exerciseJourney } = await import('./helpers/quality-journey.js');
    await exerciseJourney(setupRepositories, TASK_ID, width);
  }, 30000);

  /** A project whose own repository is known as `codedeck` and that lists `mobile-app`. */
  async function setupRepositories(overrides = {}) {
    const listWorktrees = vi.fn(async ({ projectPath }) => (projectPath === MOBILE ? [MOBILE_HOME_WT, MOBILE_TASK_WT] : [HOME_WT, OWN_TASK_WT]));
    const readWorktreeChanges = vi.fn(async () => ({ readable: true, dirty: false }));
    const ctx = await setup({ ...overrides, routerDeps: { listWorktrees, readWorktreeChanges, realpath: async value => value, execFile: 'exec-file-stub', ...overrides.routerDeps } });
    ctx.projects.set('Demo', { ...PROJECT, repositories: [{ name: 'mobile-app', path: MOBILE }] });
    const { workflow } = await seedReady(ctx);
    const seedTask = () => {
      ctx.taskStore.create({ id: TASK_ID, project: 'Demo', title: 'Replies', titleSource: 'owner', folder: FOLDER, repository: 'codedeck', repositoryPath: null,
        worktreePath: OWN_TASK_WT.path, branch: OWN_TASK_WT.branch, baseBranch: 'main', baseCommit: HEAD_A });
      return ctx.taskStore.addWorktree(TASK_ID, { repository: 'mobile-app', repositoryPath: MOBILE, worktreePath: MOBILE_TASK_WT.path, branch: MOBILE_TASK_WT.branch, baseBranch: 'main', baseCommit: HEAD_M });
    };
    const body = (extra = {}) => ({ requestId: 'run-repos', workflowId: workflow.id, project: 'Demo', input: 'docs/todos/feature.md', ...extra });
    return { ...ctx, workflow, seedTask, body, listWorktrees };
  }

  /** A task service that plans the worktrees asked for, the first one first, and records them as the real one does. */
  function planning(ctx) {
    const checkout = name => (name === 'codedeck' ? PROJECT.path : MOBILE);
    return {
      plan: vi.fn(async ({ project, title, titleSource, repositories = ['codedeck'] }) => {
        if (repositories.includes('nope')) throw Object.assign(new Error('One or more fields failed validation.'), { status: 400, errors: [{ field: 'repositories', message: 'nope is not a repository of this project' }] });
        const worktrees = repositories.map(repository => ({ repository, repositoryPath: repository === 'codedeck' ? null : MOBILE, checkoutPath: checkout(repository), homePath: checkout(repository),
          worktreePath: `${FOLDER}/${repository}`, branch: 'task/replies-7b000000', baseBranch: 'main' }));
        return { id: TASK_ID, project, projectPath: PROJECT.path, title: title.trim(), titleSource, folder: FOLDER, homePath: worktrees[0].homePath, worktreePath: worktrees[0].worktreePath, branch: worktrees[0].branch, baseBranch: 'main', worktrees };
      }),
      createPlanned: vi.fn(async (planned) => {
        const row = entry => ({ repository: entry.repository, repositoryPath: entry.repositoryPath, worktreePath: entry.worktreePath, branch: entry.branch, baseBranch: entry.baseBranch, baseCommit: HEAD_A });
        const [first, ...rest] = planned.worktrees;
        let task = ctx().taskStore.create({ id: planned.id, project: planned.project, title: planned.title, titleSource: planned.titleSource, folder: planned.folder, ...row(first) });
        for (const entry of rest) task = ctx().taskStore.addWorktree(planned.id, row(entry));
        return task;
      }),
    };
  }

  describe('POST /api/pipelines/run-plans', () => {
    const url = `${base}/run-plans`;
    const HEADER = '# Tag pings\n\n**Repositories**: codedeck (this todo), mobile-app (docs/todos/tag-phone.md), frontend (minor)\n**Status**: Not started\n\n## Phase 1: Models\n- [ ] One\n';
    /** Git as the plan needs it: which files each checkout holds at HEAD, and their text. */
    const committed = files => vi.fn((_command, args, _options, callback) => {
      const held = files[args[1]] ?? {};
      if (args[2] === 'ls-tree') {
        const file = args.at(-1);
        return callback(null, Object.hasOwn(held, file) ? `100644 blob abc\t${file}\0` : '', '');
      }
      if (args[2] === 'cat-file') {
        const file = args.at(-1).slice('HEAD:'.length);
        return Object.hasOwn(held, file) ? callback(null, held[file], '') : callback(new Error(`fatal: path '${file}' does not exist in 'HEAD'`));
      }
      return callback(new Error(`unexpected git ${args.join(' ')}`));
    });
    async function setupPlan(files, progressFile = 'docs/{input}') {
      const execFile = committed(files);
      const ctx = await setupRepositories({ routerDeps: { execFile } });
      const workflow = ctx.workflowStore.create({ name: 'Templated', agentsDecide: false, progressFile, nodes: [node(ctx.agentStore.list()[0].id, { prompt: 'Work on {input}' })] });
      const plan = (input, extra = {}) => request(ctx.app).post(url).send({ workflowId: workflow.id, project: 'Demo', input, ...extra });
      return { ...ctx, execFile, workflow, plan };
    }
    const FILES = { [PROJECT.path]: { 'docs/todos/tag.md': HEADER }, [MOBILE]: { 'docs/todos/tag-phone.md': '# Phone\n' } };

    it('says where the todo is and what its Repositories line asks for', async () => {
      const ctx = await setupPlan(FILES);
      const response = await ctx.plan('todos/tag.md');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ uncommitted: null,
        progressFile: 'docs/todos/tag.md',
        input: 'todos/tag.md',
        foundIn: 'codedeck',
        problem: null,
        repositories: [
          { repository: 'codedeck', role: 'this', todo: null, input: null, listed: true, present: null },
          { repository: 'mobile-app', role: 'todo', todo: 'docs/todos/tag-phone.md', input: 'todos/tag-phone.md', listed: true, present: true },
          { repository: 'frontend', role: 'minor', todo: null, input: null, listed: false, present: null },
        ],
      });
      // The same question twice gives the same answer and stores nothing.
      expect((await ctx.plan('todos/tag.md')).body).toEqual(response.body);
      expect(ctx.runStore.list()).toEqual([]);
      expect(ctx.taskStore.list()).toEqual([]);
    });

    it('finds a todo that is in another repository of the project, and one typed as its whole path', async () => {
      const ctx = await setupPlan({ [MOBILE]: { 'docs/todos/tag-phone.md': '# Phone\n\n**Repositories**: mobile-app (this todo)\n' } });
      const elsewhere = await ctx.plan('todos/tag-phone.md');
      expect(elsewhere.body).toMatchObject({ progressFile: 'docs/todos/tag-phone.md', input: 'todos/tag-phone.md', foundIn: 'mobile-app', problem: null,
        repositories: [{ repository: 'mobile-app', role: 'this', todo: null, input: null, listed: true, present: null }] });
      const whole = await ctx.plan('docs/todos/tag-phone.md');
      expect(whole.body).toMatchObject({ progressFile: 'docs/todos/tag-phone.md', input: 'todos/tag-phone.md', foundIn: 'mobile-app' });
    });

    it('plans repositories from a fixed Progress file while preserving descriptive paragraphs', async () => {
      const ctx = await setupPlan(FILES, 'docs/todos/tag.md');
      const response = await ctx.plan('First paragraph.\r\n\rSecond paragraph.  ');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ uncommitted: null,
        progressFile: 'docs/todos/tag.md',
        input: 'First paragraph.\n\nSecond paragraph.  ',
        foundIn: 'codedeck',
        problem: null,
        repositories: [
          { repository: 'codedeck', role: 'this', todo: null, input: null, listed: true, present: null },
          { repository: 'mobile-app', role: 'todo', todo: 'docs/todos/tag-phone.md', input: null, listed: true, present: true },
          { repository: 'frontend', role: 'minor', todo: null, input: null, listed: false, present: null },
        ],
      });
      // Empty input is refused without claiming that descriptive input must be one line.
      const empty = await ctx.plan('');
      expect(empty.status).toBe(400);
      expect(empty.body.errors).toEqual([{ field: 'input', message: 'Use 1–4096 characters' }]);
      // Other controls are still refused for descriptive input.
      const tab = await ctx.plan('First\tsecond');
      expect(tab.status).toBe(400);
      expect(tab.body.errors.map(error => error.field)).toEqual(['input']);
    });

    it('answers with nothing to read when there is no such file, no line, or no Progress file', async () => {
      const ctx = await setupPlan({ [PROJECT.path]: { 'docs/todos/plain.md': '# Plain\n\n## Phase 1\n- [ ] One\n' } });
      expect((await ctx.plan('todos/absent.md')).body).toEqual({ progressFile: 'docs/todos/absent.md', input: 'todos/absent.md', foundIn: null, problem: null, repositories: null, uncommitted: null });
      expect((await ctx.plan('todos/plain.md')).body).toEqual({ progressFile: 'docs/todos/plain.md', input: 'todos/plain.md', foundIn: 'codedeck', problem: null, repositories: null, uncommitted: null });
      // An input that does not complete the path of a .md file names no file to look for, and Git is not asked.
      ctx.execFile.mockClear();
      for (const input of ['fix the login', '../outside.md', '/Users/me/todo.md', 'todos/tag']) {
        expect((await ctx.plan(input)).body).toEqual({ progressFile: null, input, foundIn: null, problem: null, repositories: null, uncommitted: null });
      }
      expect(ctx.execFile).not.toHaveBeenCalled();

      const none = await setupPlan(FILES, null);
      expect((await none.plan('todos/tag.md')).body).toEqual({ progressFile: null, input: 'todos/tag.md', foundIn: null, problem: null, repositories: null, uncommitted: null });
      expect(none.execFile).not.toHaveBeenCalled();
    });

    it('reports a line it cannot read, and one that puts the todo in another repository, without guessing', async () => {
      const ctx = await setupPlan({ [PROJECT.path]: {
        'docs/todos/bad.md': '# Bad\n\n**Repositories**: codedeck (major)\n',
        'docs/todos/moved.md': '# Moved\n\n**Repositories**: mobile-app (this todo), codedeck (minor)\n',
      } });
      expect((await ctx.plan('todos/bad.md')).body).toEqual({ uncommitted: null, progressFile: 'docs/todos/bad.md', input: 'todos/bad.md', foundIn: 'codedeck', repositories: null,
        problem: 'codedeck (major): use this todo, minor, or the path of a .md file inside that repository' });
      expect((await ctx.plan('todos/moved.md')).body).toMatchObject({ foundIn: 'codedeck', repositories: null,
        problem: 'The Repositories line says this todo belongs to mobile-app, but it is in codedeck.' });
    });

    it('says when another repository\'s todo is not committed there, or does not fit the workflow\'s Progress file', async () => {
      const text = '# Tag\n\n**Repositories**: codedeck (this todo), mobile-app (docs/todos/missing.md)\n';
      const ctx = await setupPlan({ [PROJECT.path]: { 'docs/todos/tag.md': text } });
      expect((await ctx.plan('todos/tag.md')).body.repositories[1]).toEqual({ repository: 'mobile-app', role: 'todo', todo: 'docs/todos/missing.md', input: 'todos/missing.md', listed: true, present: false });

      const elsewhere = await setupPlan({ [PROJECT.path]: { 'docs/todos/tag.md': '# Tag\n\n**Repositories**: codedeck (this todo), mobile-app (plans/phone.md)\n' }, [MOBILE]: { 'plans/phone.md': '# Phone\n' } });
      expect((await elsewhere.plan('todos/tag.md')).body.repositories[1]).toEqual({ repository: 'mobile-app', role: 'todo', todo: 'plans/phone.md', input: null, listed: true, present: true });

      const whole = await setupPlan({ [PROJECT.path]: { 'docs/todos/tag.md': text } }, '{input}');
      expect((await whole.plan('docs/todos/tag.md')).body.repositories[1]).toMatchObject({ todo: 'docs/todos/missing.md', input: 'docs/todos/missing.md' });
    });

    it('refuses a body that is not what it takes, naming each field', async () => {
      const ctx = await setupPlan(FILES);
      const fields = response => { expect(response.status).toBe(400); expect(response.body.traceId).toBe(response.headers['x-trace-id']); return response.body.errors.map(error => error.field).sort(); };
      expect(fields(await request(ctx.app).post(url).send({}))).toEqual(['input', 'project', 'workflowId']);
      expect(fields(await request(ctx.app).post(url).send([]))).toEqual(['body']);
      expect(fields(await ctx.plan('todos/tag.md', { extra: 1 }))).toEqual(['extra']);
      expect(fields(await request(ctx.app).post(url).send({ workflowId: 'nope', project: 7, input: null }))).toEqual(['input', 'project', 'workflowId']);
      expect(fields(await request(ctx.app).post(url).send({ workflowId: ctx.workflow.id, project: '', input: '' }))).toEqual(['input', 'project']);
      // Boundaries of the input: 1 and 4096 characters are taken, 4097 and a control character are not.
      expect((await ctx.plan('x')).status).toBe(200);
      expect((await ctx.plan('x'.repeat(4096))).status).toBe(200);
      expect(fields(await ctx.plan('x'.repeat(4097)))).toEqual(['input']);
      expect(fields(await ctx.plan('todos/tag.md\n--upload-pack=x'))).toEqual(['input']);
      const malformed = await request(ctx.app).post(url).set('Content-Type', 'application/json').send('{"workflowId":');
      expect(malformed.status).toBe(400);
      expect(ctx.execFile).not.toHaveBeenCalledWith(expect.anything(), expect.arrayContaining(['--upload-pack=x']), expect.anything(), expect.anything());
    });

    it('neutralises input that tries to reach outside the repository or run something', async () => {
      const ctx = await setupPlan(FILES);
      for (const input of ["todos/x.md'; DROP TABLE tasks; --", '<script>alert(1)</script>.md', 'todos/$(touch x).md', '-rf.md']) {
        const response = await ctx.plan(input);
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ foundIn: null, repositories: null, uncommitted: null });
        expect(response.headers['content-type']).toMatch(/application\/json/);
      }
      // Whatever was asked, Git was only ever given a path after `--` or after `HEAD:`.
      for (const [, args] of ctx.execFile.mock.calls) expect(args.slice(0, 3)).toEqual(['-C', expect.stringMatching(/^\//), expect.stringMatching(/^(ls-tree|cat-file)$/)]);
      expect((await request(ctx.app).post(url).send({ workflowId: ctx.workflow.id, project: 'Demo', input: 'x'.repeat(600 * 1024) })).status).toBe(413);
    });

    it('answers 404 for a workflow or project it does not know', async () => {
      const ctx = await setupPlan(FILES);
      const unknownWorkflow = await request(ctx.app).post(url).send({ workflowId: '11111111-1111-4111-8111-111111111111', project: 'Demo', input: 'todos/tag.md' });
      expect(unknownWorkflow.status).toBe(404);
      expect(unknownWorkflow.body).toMatchObject({ status: 404, message: 'Workflow not found', traceId: unknownWorkflow.headers['x-trace-id'] });
      const unknownProject = await ctx.plan('todos/tag.md', { project: 'Nope' });
      expect(unknownProject.status).toBe(404);
      expect(unknownProject.body.message).toBe('Project not found');
    });
  });

  it('starts a run in the repository of an open task that is named, and in the one the task started in when none is', async () => {
    const ctx = await setupRepositories();
    ctx.seedTask();
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID, startIn: 'mobile-app' }));
    expect(started.status).toBe(201);
    expect(started.body.worktree).toEqual({ path: MOBILE_TASK_WT.path, branch: MOBILE_TASK_WT.branch, baseCommit: HEAD_M, state: 'external', detail: null });
    expect(started.body.steps.map(item => item.kind)).toEqual(['node']);
    // The worktree is looked up in the repository it belongs to, and the run records that repository's home.
    expect(ctx.listWorktrees).toHaveBeenLastCalledWith({ projectPath: MOBILE, execFile: 'exec-file-stub' });
    expect(ctx.runStore.get(started.body.id)).toMatchObject({ taskId: TASK_ID, worktreePath: MOBILE_TASK_WT.path });

    const other = await setupRepositories();
    other.seedTask();
    const unnamed = await request(other.app).post(`${base}/runs`).send(other.body({ taskId: TASK_ID }));
    expect(unnamed.body.worktree.path).toBe(OWN_TASK_WT.path);
    expect(other.listWorktrees).toHaveBeenLastCalledWith({ projectPath: PROJECT.path, execFile: 'exec-file-stub' });
  });

  it('refuses a repository the task does not have open', async () => {
    const ctx = await setupRepositories();
    const task = ctx.seedTask();
    const unknown = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID, startIn: 'frontend' }));
    expect(unknown.status).toBe(400);
    expect(unknown.body.errors).toEqual([{ field: 'startIn', message: 'Use the name of a repository of this task that is still open' }]);
    ctx.taskStore.setWorktreeState(TASK_ID, task.worktrees[1].id, { state: 'closed' });
    const closed = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID, startIn: 'mobile-app' }));
    expect(closed.status).toBe(400);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('lets a task have one unfinished run, whichever repository it starts in', async () => {
    const ctx = await setupRepositories();
    ctx.seedTask();
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body({ taskId: TASK_ID, startIn: 'mobile-app' }))).status).toBe(201);
    const second = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ requestId: 'run-second', taskId: TASK_ID }));
    expect(second.status).toBe(409);
    expect(second.body.reasons).toEqual([{ code: 'task_in_use', message: 'An open workflow run is working in another repository of this task. Stop it or let it finish first.' }]);
    expect(ctx.runStore.list()).toHaveLength(1);
  });

  it('creates a task for a run in the repositories asked for, starting where the run starts, and prepares each with Setup', async () => {
    let ctx;
    const taskService = planning(() => ctx);
    ctx = await setupRepositories({ taskService });
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { title: 'Replies', repositories: ['codedeck', 'mobile-app'] }, startIn: 'mobile-app' }));
    expect(started.status).toBe(201);
    expect(taskService.plan).toHaveBeenCalledWith({ project: 'Demo', host: 'local', title: 'Replies', titleSource: 'owner', repositories: ['mobile-app', 'codedeck'] });
    expect(started.body.worktree.path).toBe(`${FOLDER}/mobile-app`);
    expect(started.body.steps.map(item => item.kind)).toEqual(['setup', 'node']);
    const run = ctx.runStore.get(started.body.id);
    expect(run.homePath).toBe(MOBILE);
    const setup = run.definition.steps[0].prompt;
    expect(setup).toContain('You are preparing 2 fresh git worktrees of one task');
    expect(setup).toContain(`- mobile-app: home checkout ${MOBILE}, worktree ${FOLDER}/mobile-app (your current directory)`);
    expect(setup).toContain(`- codedeck: home checkout ${PROJECT.path}, worktree ${FOLDER}/codedeck`);
    expect(ctx.taskStore.get(TASK_ID).worktrees.map(worktree => [worktree.repository, worktree.first])).toEqual([['mobile-app', true], ['codedeck', false]]);
  });

  it('finishes an interrupted start in the task it recorded, in the same repository and with Setup for each one', async () => {
    let ctx;
    const taskService = planning(() => ctx);
    // Each checkout in this suite is its repository's home.
    ctx = await setupRepositories({ taskService, resolveHomeRepoPath: vi.fn(async ({ projectPath }) => projectPath) });
    const start = { newTask: { title: 'Replies', repositories: ['codedeck', 'mobile-app'] }, startIn: 'mobile-app' };
    vi.spyOn(ctx.runStore, 'create').mockImplementationOnce(() => { throw new Error('Run insert failed'); });
    expect((await request(ctx.app).post(`${base}/runs`).send(ctx.body(start))).status).toBe(500);
    expect(ctx.runStore.list()).toEqual([]);
    expect(ctx.taskStore.list()).toHaveLength(1);

    // The same request id with another starting repository, or other repositories, is another request.
    for (const changed of [{ ...start, startIn: 'codedeck' }, { ...start, newTask: { title: 'Replies', repositories: ['mobile-app'] } }, { newTask: { title: 'Replies' } }]) {
      const conflict = await request(ctx.app).post(`${base}/runs`).send(ctx.body(changed));
      expect(conflict.status).toBe(409);
      expect(conflict.body.message).toBe('This requestId was already used with a different body');
    }

    // The copies in this suite are names only; the start checks that the task's folder is on disk.
    const stat = vi.spyOn(fsPromises, 'stat').mockImplementation(async target => {
      if (target !== `${FOLDER}/mobile-app`) throw new Error(`unexpected stat of ${target}`);
      return { isDirectory: () => true };
    });
    cleanup.push(() => stat.mockRestore());
    const replay = await request(ctx.app).post(`${base}/runs`).send(ctx.body(start));
    expect(replay.status).toBe(201);
    expect(taskService.plan).toHaveBeenCalledTimes(1);
    expect(taskService.createPlanned).toHaveBeenCalledTimes(1);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(replay.body.taskId).toBe(TASK_ID);
    expect(replay.body.worktree.path).toBe(`${FOLDER}/mobile-app`);
    expect(replay.body.steps.map(item => item.kind)).toEqual(['setup', 'node']);
    const run = ctx.runStore.get(replay.body.id);
    expect(run.homePath).toBe(MOBILE);
    const setup = run.definition.steps[0].prompt;
    expect(setup).toContain('You are preparing 2 fresh git worktrees of one task');
    expect(setup).toContain(`- mobile-app: home checkout ${MOBILE}, worktree ${FOLDER}/mobile-app (your current directory)`);
    expect(setup).toContain(`- codedeck: home checkout ${PROJECT.path}, worktree ${FOLDER}/codedeck`);
  });

  it('starts a new task in the one repository named when no list is given, and in the project\'s own when nothing is', async () => {
    let ctx;
    const taskService = planning(() => ctx);
    ctx = await setupRepositories({ taskService });
    await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: {}, startIn: 'mobile-app' }));
    expect(taskService.plan).toHaveBeenLastCalledWith(expect.objectContaining({ repositories: ['mobile-app'] }));
    let other;
    const plain = planning(() => other);
    other = await setupRepositories({ taskService: plain });
    await request(other.app).post(`${base}/runs`).send(other.body({ newTask: { title: 'Alone' } }));
    expect(plain.plan).toHaveBeenLastCalledWith({ project: 'Demo', host: 'local', title: 'Alone', titleSource: 'owner' });
  });

  it('names the field to fix when a repository of the new task is not one of the project\'s', async () => {
    let ctx;
    ctx = await setupRepositories({ taskService: planning(() => ctx) });
    const listed = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ newTask: { repositories: ['nope'] } }));
    expect(listed.status).toBe(400);
    expect(listed.body.errors).toEqual([{ field: 'newTask.repositories', message: 'nope is not a repository of this project' }]);
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ requestId: 'run-start-in', newTask: {}, startIn: 'nope' }));
    expect(started.body.errors).toEqual([{ field: 'startIn', message: 'nope is not a repository of this project' }]);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('starts a run in Main of another repository of the project, in that repository\'s own checkout', async () => {
    const ctx = await setupRepositories();
    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ worktreePath: MOBILE }));
    expect(started.status).toBe(201);
    expect(started.body.worktree).toEqual({ path: MOBILE, branch: 'main', baseCommit: HEAD_M, state: 'external', detail: null });
    expect(started.body.taskId).toBeNull();
    expect(started.body.steps.map(item => item.kind)).toEqual(['node']);
    expect(ctx.listWorktrees).toHaveBeenLastCalledWith({ projectPath: MOBILE, execFile: 'exec-file-stub' });
    // A path that is neither a worktree of the project's own repository nor one of its repositories is not found.
    const elsewhere = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ requestId: 'run-elsewhere', worktreePath: '/tmp/group/unrelated' }));
    expect(elsewhere.status).toBe(404);
  });

  it('checks and starts a run in an existing worktree of another repository of the project', async () => {
    const ctx = await setupRepositories();
    // No task holds it: the worktree is one Git lists for mobile-app, not for the project's own repository.
    const intent = ctx.body({ worktreePath: MOBILE_TASK_WT.path, teamId: fixtureTeams.get(ctx.app) });
    const check = await request(ctx.app).post(`${base}/runs/preflight`).send({ intent, decisions: [], additions: [] });
    expect(check.status, JSON.stringify(check.body)).toBe(200);
    expect(ctx.listWorktrees).toHaveBeenCalledWith({ projectPath: MOBILE, execFile: 'exec-file-stub' });

    const started = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ worktreePath: MOBILE_TASK_WT.path }));
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body.worktree).toEqual({ path: MOBILE_TASK_WT.path, branch: MOBILE_TASK_WT.branch, baseCommit: HEAD_M, state: 'external', detail: null });
    expect(ctx.listWorktrees).toHaveBeenLastCalledWith({ projectPath: MOBILE, execFile: 'exec-file-stub' });

    // A worktree Git has lost the folder of is still not one a check can read.
    const gone = await setupRepositories({ routerDeps: { listWorktrees: async ({ projectPath }) => (projectPath === MOBILE ? [MOBILE_HOME_WT, { ...MOBILE_TASK_WT, missing: true }] : [HOME_WT, OWN_TASK_WT]) } });
    const refused = await request(gone.app).post(`${base}/runs/preflight`)
      .send({ intent: gone.body({ worktreePath: MOBILE_TASK_WT.path, teamId: fixtureTeams.get(gone.app) }), decisions: [], additions: [] });
    expect(refused.status).toBe(404);
  });

  it('looks for the progress file of a new task in the repository the run starts in, and names that repository when it is missing', async () => {
    let ctx;
    const execFile = vi.fn((_command, args, _options, callback) => {
      expect(args.slice(0, 2)).toEqual(['-C', MOBILE]);
      // Then looked for on the upstream of mobile-app's branch, which tracks none.
      if (args[2] === 'rev-parse') return callback(null, 'main\n', '');
      if (args[2] === 'for-each-ref') return callback(null, '\0\n', '');
      expect(args).toEqual(['-C', MOBILE, 'ls-tree', '-z', 'HEAD', '--', 'docs/todo.md']);
      return callback(null, '', '');
    });
    ctx = await setupRepositories({ taskService: planning(() => ctx), routerDeps: { execFile } });
    const agent = ctx.agentStore.list()[0];
    const workflow = ctx.workflowStore.create({ name: 'Progress', agentsDecide: false, progressFile: 'docs/todo.md', nodes: [node(agent.id, { prompt: 'Work' })] });
    const refused = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ workflowId: workflow.id, newTask: {}, startIn: 'mobile-app' }));
    expect(refused.status).toBe(400);
    expect(refused.body.errors).toEqual([{ field: 'input', message: 'docs/todo.md is not in mobile-app at its current commit. Commit it there, or start the run in the repository that contains it.' }]);
    expect(execFile.mock.calls.filter(([, args]) => args.includes('ls-tree'))).toHaveLength(1);
    expect(ctx.taskStore.list()).toEqual([]);
  });

  it('names the repository the run starts in when its todo is only on that repository\'s upstream', async () => {
    let ctx;
    const execFile = vi.fn((_command, args, _options, callback) => {
      expect(args.slice(0, 2)).toEqual(['-C', MOBILE]);
      if (args[2] === 'rev-parse') return callback(null, 'develop\n', '');
      if (args[2] === 'for-each-ref') return callback(null, 'origin/develop\0\n', '');
      if (args[2] === 'rev-list') return callback(null, '0\t2\n', '');
      return callback(null, args[4] === 'origin/develop' ? '100644 blob abc\tdocs/todo.md\0' : '', '');
    });
    ctx = await setupRepositories({ taskService: planning(() => ctx), routerDeps: { execFile } });
    const agent = ctx.agentStore.list()[0];
    const workflow = ctx.workflowStore.create({ name: 'Progress', agentsDecide: false, progressFile: 'docs/todo.md', nodes: [node(agent.id, { prompt: 'Work' })] });
    const refused = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ workflowId: workflow.id, newTask: {}, startIn: 'mobile-app' }));
    expect(refused.status).toBe(400);
    expect(refused.body.errors).toEqual([{ field: 'input', message: 'docs/todo.md is not in mobile-app at its current commit. It is on origin/develop, which develop is 2 commits behind: pull origin/develop into develop, then start the run again.' }]);
    expect(ctx.taskStore.list()).toEqual([]);
  });

  it('says which repository to start in when the input is the full path of a file in one of the project\'s repositories', async () => {
    const ctx = await setupRepositories();
    const agent = ctx.agentStore.list()[0];
    const workflow = ctx.workflowStore.create({ name: 'Todo', agentsDecide: false, progressFile: '{input}', nodes: [node(agent.id, { prompt: 'Work on {input}' })] });
    const refused = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ workflowId: workflow.id, input: `${MOBILE}/docs/todos/replies.md`, newTask: {} }));
    expect(refused.status).toBe(400);
    expect(refused.body.errors).toEqual([{ field: 'input', message: `"${MOBILE}/docs/todos/replies.md" is a file in mobile-app. Start the run in mobile-app and type its path inside that repository: docs/todos/replies.md` }]);
    // A full path that is in none of the project's repositories is answered as before.
    const outside = await request(ctx.app).post(`${base}/runs`).send(ctx.body({ requestId: 'run-outside', workflowId: workflow.id, input: '/tmp/elsewhere/todo.md', newTask: {} }));
    expect(outside.body.errors[0].message).toContain('which is not the path of a .md file inside the project');
  });
});

describe('workflow improvement endpoints', () => {
  it('pages and filters dashboard outcomes and rejects invalid query parameters', async () => {
    const id=randomUUID(), at='2026-11-19T12:00:00.000Z';
    const {app}=await setup({routerDeps:{improvements:{outcomes:()=>[{id,at,workflowId:id,revision:2}]}}});
    const url=base+'/improvements/outcomes';
    const ok=await request(app).get(url).query({workflowId:id,revision:2,from:'2026-11-19',size:1});
    expect(ok.status).toBe(200); expect(ok.body.page).toMatchObject({totalElements:1,hasNextPage:false}); expect(ok.body.data[0].id).toBe(id);
    for (const invalid of [{revision:'x'},{workflowId:'drop table'},{from:'2026-02-31'},{size:101},{sort:'constructor,desc'},{unknown:'x'}]) {
      const res=await request(app).get(url).query(invalid);
      expect(res.status).toBe(400); expect(res.body).toMatchObject({traceId:expect.any(String),errors:expect.any(Array)});
    }
    expect((await request(app).get(url).query({revision:3})).body.data).toEqual([]);
  });
});
it('uses structured errors, validates decision edges and forwards valid owner actions',async()=>{
 const id=randomUUID(), configure=vi.fn(v=>v),decide=vi.fn(()=>({id})),label=vi.fn(),evaluate=vi.fn(()=>({passed:true})),packet=vi.fn(()=>({id}));
 const {app}=await setup({routerDeps:{improvements:{configure,decide,label,evaluate,packet,status:()=>({configured:false}),calls:()=>[],proposals:()=>[]}}});
 const api=base+'/improvements';
 for (const key of ['calls','proposals'])expect((await request(app).get(api+'/'+key).query({page:0,size:100})).body.page.totalElements).toBe(0);
 expect((await request(app).get(api+'/status')).body.configured).toBe(false);
 expect((await request(app).get(api+'/outcomes/'+id)).body.id).toBe(id);
 for(const body of [null,{},[],{action:'foo'},{action:'approve',extra:1},{action:'dismiss',reason:''},{action:'dismiss',reason:'x'.repeat(1501)}]){
   const r=await request(app).post(api+'/proposals/'+id+'/decision').send(body);
   expect(r.status).toBe(400);expect(r.type).toBe('application/problem+json');expect(r.body.errors.length).toBeGreaterThan(0);
 }
 const malformed=await request(app).post(api+'/proposals/'+id+'/decision').type('json').send('{');
 expect(malformed.status).toBe(400);expect(malformed.body.traceId).toBeTruthy();
 for(const action of ['approve','activate']) expect((await request(app).post(api+'/proposals/'+id+'/decision').send({action})).body.id).toBe(id);
 expect((await request(app).post(api+'/proposals/'+id+'/decision').send({action:'dismiss',reason:'x'.repeat(1500)})).status).toBe(200);
 expect((await request(app).post(api+'/outcomes/'+id+'/label').send({label:'ordinary'})).body.label).toBe('ordinary');
 expect((await request(app).post(api+'/outcomes/'+id+'/label').send({label:'arbitrary'})).status).toBe(400);
 expect((await request(app).post(api+'/proposals/'+id+'/evaluation').set('Origin','http://localhost').set('Sec-Fetch-Site','same-origin').send({})).body.passed).toBe(true);
 expect((await request(app).post(api+'/proposals/'+id+'/evaluation').send({key:'guess'})).status).toBe(400);
 expect((await request(app).put(api+'/model').send({model:'m',provider:'codex',revision:0,effort:null})).status).toBe(200);
 expect((await request(app).put(api+'/model').send({model:'m',provider:'codex',revision:-1,effort:null})).status).toBe(400);
});

it('adaptive-learning serves bounded trusted settings, scoped corroboration and owner rollback', async () => {
  const id = randomUUID();
  const operationId = randomUUID();
  const agentId = randomUUID();
  const pool = { revision: 0, agents: [] };
  const trustedAgents = vi.fn(() => pool);
  const saveTrustedAgents = vi.fn(body => {
    if (body.revision !== 0) throw Object.assign(new Error('Pool revision changed'), { status: 409 });
    return { ...body, revision: 1 };
  });
  const corroboration = vi.fn(key => {
    if (key !== id) throw Object.assign(new Error('Proposal not found'), { status: 404 });
    return { proposalId: key, status: 'pending' };
  });
  const rollback = vi.fn((key, body, owner) => ({ revision: body.revision + 1, operationId: body.operationId }));
  const { app } = await setup({ routerDeps: { improvements: {
    trustedAgents, saveTrustedAgents, corroboration, rollback,
  } } });
  const api = base + '/improvements';
  const settings = api + '/trusted-agents';
  const decision = api + '/proposals/' + id + '/rollback';
  const asOwner = req => req.set('Origin', 'http://localhost').set('Sec-Fetch-Site', 'same-origin');
  expect((await request(app).get(settings)).body).toEqual(pool);
  const denied = await request(app).put(settings).send(pool);
  expect(denied.status).toBe(403);
  expect(denied.body.instance).toBe(settings);
  const selection = { revision: 0, agents: [{ agentId, agentRevision: 2 }] };
  expect((await asOwner(request(app).put(settings)).send(selection)).body).toEqual({ ...selection, revision: 1 });
  expect((await asOwner(request(app).put(settings)).send({ ...selection, revision: 2 })).status).toBe(409);
  const view = await request(app).get(api + '/proposals/' + id + '/corroboration');
  expect(view.body).toEqual({ proposalId: id, status: 'pending' });
  expect((await request(app).get(api + '/proposals/' + randomUUID() + '/corroboration')).status).toBe(404);
  expect((await request(app).get(settings + '?sort=revision,desc')).status).toBe(400);
  expect((await request(app).post(decision).send({ operationId, revision: 3 })).status).toBe(403);
  const bad = await asOwner(request(app).post(decision)).send({ revision: null, operationId: 'foo', extra: 1 });
  expect(bad.status).toBe(400);
  expect(bad.type).toBe('application/problem+json');
  expect(bad.body.traceId).toBeTruthy();
  expect(bad.body.errors.map(error => error.field)).toEqual(['revision', 'operationId', 'extra']);
  expect((await asOwner(request(app).post(decision)).send({ operationId, revision: 3 })).body)
    .toEqual({ operationId, revision: 4 });
  expect(rollback).toHaveBeenCalledExactlyOnceWith(id, { operationId, revision: 3 }, true);
});

describe('workflow teams', () => {
  it('pins team efforts and role fallback snapshots on start and stopped team reassignment', async () => {
    let team;
    const teamStore = { get: id => id === team.id ? team : null, list: () => [team] };
    const directory = mkdtempSync(path.join(os.tmpdir(), 'codedeck-team-snapshot-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, 'runs.sqlite');
    const ctx = await setup({ databasePath, routerDeps: { teamStore } });
    const seeded = await seedReady(ctx);
    const medium = 'command claude --model opus';
    const high = 'command claude --model opus --effort high';
    const agent = ctx.agentStore.update(seeded.agent.id, { ...agentBody({ launchCommand: medium }), revision: seeded.agent.revision });
    const first = ctx.agentStore.create(agentBody({ name: 'Developer backup', launchCommand: 'command muse' }));
    const second = ctx.agentStore.create(agentBody({ name: 'Reviewer backup' }));
    team = { id: randomUUID(), revision: 3, name: 'Team snapshot', members: [
      { role: 'Developer', agentId: agent.id, effort: 'high', fallbackAgentId: first.id, fallbackEffort: 'low' },
      { role: 'Reviewer', agentId: agent.id, fallbackAgentId: second.id },
    ] };
    const originalTeam = team;
    const workflow = ctx.workflowStore.create({ name: 'Snapshot', agentsDecide: false, nodes: [
      node(null, { name: 'Implement', role: 'developer' }),
      node(null, { name: 'Review', role: 'reviewer' }),
      node(null, { name: 'Override', role: 'Reviewer' }),
      node(agent.id, { name: 'Report' }),
    ] });
    const started = (await request(ctx.app).post(base + '/runs').send({
      workflowId: workflow.id, requestId: 'role-snapshots', project: 'Demo', input: 'Change', teamId: team.id,
      stepOverrides: { Override: agent.id },
    }).expect(201)).body;
    const projectedFallback = item => ({ id: item.id, name: item.name, agentRevision: item.revision });
    expect(started.steps.map(step => [step.agentSource, step.fallbackAgent])).toEqual([
      ['setup', undefined], ['team', projectedFallback(first)], ['team', projectedFallback(second)],
      ['override', undefined], ['team', projectedFallback(first)],
    ]);
    const snapshotted = (item, launchCommand = item.launchCommand) => ({
      id: item.id, name: item.name, launchCommand, resetCommand: item.resetCommand,
      assignment: { source: 'fallback', agentRevision: item.revision, teamId: team.id, teamRevision: originalTeam.revision },
    });
    const read = () => {
      const db = new Database(databasePath);
      try {
        const store = createRunStore(db, { interruptOnStart: false });
        return [store.get(started.id), store.attribution(started.id)];
      } finally { db.close(); }
    };
    const [saved, attribution] = read();
    expect.soft(saved.definition.steps.map(step => step.agent.launchCommand)).toEqual([medium, high, medium, medium, high]);
    const firstAtLow = snapshotted(first, 'command muse --effort low');
    expect.soft(saved.definition.steps.map(step => step.agent.fallbackAgent)).toEqual([
      undefined, firstAtLow, snapshotted(second), undefined, firstAtLow,
    ]);
    expect(attribution.configuration[2]).toMatchObject({
      role: 'reviewer', effort: '', source: 'team', teamRevision: 3, fallbackAgent: projectedFallback(second),
    });
    expect(attribution.configuration[2].fallbackAgent).toEqual(projectedFallback(second));
    team = { ...team, revision: 4, members: team.members.map(member => ({ ...member, effort: 'low', fallbackAgentId: second.id, fallbackEffort: 'high' })) };
    const revised = ctx.agentStore.update(second.id, { ...agentBody({
      name: 'Revised backup', launchCommand: 'command agy', resetCommand: '/reset',
    }), revision: second.revision });
    await request(ctx.app).delete(base + '/agents/' + first.id).expect(204);
    expect.soft(read()[0].definition.steps[1].agent.fallbackAgent).toEqual(firstAtLow);
    expect(read()[0].definition.steps[2].agent.fallbackAgent).toEqual(snapshotted(second));

    // An old, assignment-free run must acquire current fallback configuration only from an explicit team edit.
    const stopped = ctx.runStore.update(started.id, {
      status: 'stopped', stopReason: 'user', finishedAt: new Date().toISOString(), currentStepIndex: 1,
      steps: saved.steps.map((step, index) => index === 0 ? { ...step, status: 'complete' }
        : index === 1 ? { ...step, status: 'stopped' } : step),
      definition: { ...saved.definition, steps: saved.definition.steps.map(({ agent: { assignment, fallbackAgent, ...legacy }, ...step }) => ({
        ...step, agent: legacy,
      })) },
    });
    expect(read()[0].definition.steps[1].agent).not.toHaveProperty('fallbackAgent');
    await request(ctx.app).put(base + '/runs/' + started.id + '/team').send({
      expectedUpdatedAt: stopped.updatedAt, teamId: team.id, stepOverrides: { Override: agent.id },
    }).expect(200);
    const [reassigned, originalAttribution] = read();
    expect(reassigned.definition.steps.map(step => step.agent.fallbackAgent?.name)).toEqual([
      undefined, revised.name, revised.name, undefined, revised.name,
    ]);
    expect.soft(reassigned.definition.steps.map(step => step.agent.launchCommand)).toEqual([
      medium, 'command claude --model opus --effort low', 'command claude --model opus --effort low',
      medium, 'command claude --model opus --effort low',
    ]);
    expect.soft(reassigned.definition.steps[1].agent.fallbackAgent).toEqual({
      id: revised.id, name: revised.name, launchCommand: 'command agy --effort high', resetCommand: revised.resetCommand,
      assignment: { source: 'fallback', agentRevision: revised.revision, teamId: team.id, teamRevision: 4 },
    });
    expect(originalAttribution).toEqual({ ...attribution, mixed: true });

    ctx.agentStore.update(agent.id, { ...agentBody({ name: agent.name, launchCommand: 'claude --extra-flag' }), revision: agent.revision });
    const refused = await request(ctx.app).put(base + '/runs/' + started.id + '/team').send({
      expectedUpdatedAt: reassigned.updatedAt, teamId: team.id,
    });
    expect.soft(refused.status).toBe(400);
    expect.soft(refused.body.errors).toEqual([{
      field: 'teamId', message: expect.stringMatching(/Developer.*codex-sol-high/i),
    }]);
  });

  it('refuses a new run when the team effort no longer fits the saved agent', async () => {
    const ctx = await setup();
    const { agent, workflow, team } = await seedReady(ctx);
    const preset = ctx.agentStore.update(agent.id, { ...agentBody({ launchCommand: 'command claude' }), revision: agent.revision });
    const staffed = (await request(ctx.app).put(base + '/teams/' + team.id).send({
      name: team.name, revision: team.revision, members: [{ role: 'Developer', agentId: agent.id, effort: 'max' }],
    }).expect(200)).body;
    ctx.agentStore.update(agent.id, { ...agentBody({ launchCommand: 'command codex' }), revision: preset.revision });
    const response = await request(ctx.app).post(base + '/runs').send({
      workflowId: workflow.id, requestId: 'invalid-pinned-effort', project: 'Demo', input: 'Change', teamId: staffed.id,
    }).expect(400).expect('Content-Type', /application\/problem\+json/);
    expect(response.body.errors).toEqual([{ field: 'teamId', message: expect.stringMatching(/Developer.*codex-sol-high/) }]);
    expect(response.body.traceId).toBeTruthy();
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('saves team effort overrides and preserves omission for older clients', async () => {
    const ctx = await setup();
    const primary = ctx.agentStore.create(agentBody({ name: 'Primary', launchCommand: 'command codex' }));
    const backup = ctx.agentStore.create(agentBody({ name: 'Backup', launchCommand: 'command claude' }));
    const api = request(ctx.app);
    const member = { role: 'Developer', agentId: primary.id, effort: 'high', fallbackAgentId: backup.id, fallbackEffort: 'max' };
    const body = { name: 'Daily efforts', members: [member] };
    const created = await api.post(base + '/teams').send(body).expect(201);
    expect(created.body.members).toEqual([member]);
    const path = base + '/teams/' + created.body.id;
    const update = (revision, members) => api.put(path).send({ ...body, revision, members });
    const changed = { ...member, effort: 'medium', fallbackEffort: 'high' };
    const settled = await Promise.all([update(1, [changed]), update(1, [changed])]);
    expect(settled.map(response => response.status).sort()).toEqual([200, 409]);
    expect(settled.find(response => response.status === 200).body.members).toEqual([changed]);
    const legacy = { role: ' developer ', agentId: primary.id };
    expect((await update(2, [legacy]).expect(200)).body.members).toEqual([changed]);
    expect((await update(3, [{ ...legacy, effort: null, fallbackEffort: null }]).expect(200)).body.members)
      .toEqual([{ role: 'Developer', agentId: primary.id, fallbackAgentId: backup.id }]);
    await api.post(base + '/teams').send(body).expect(409);
  });

  it('rejects unsupported and malformed team effort overrides with safe field errors', async () => {
    const ctx = await setup();
    const preset = ctx.agentStore.create(agentBody({ name: 'Preset', launchCommand: 'command codex' }));
    const custom = ctx.agentStore.create(agentBody({ name: 'Custom' }));
    const api = request(ctx.app);
    const path = base + '/teams';
    const member = { role: 'Developer', agentId: preset.id };
    const body = patch => ({ name: 'Invalid efforts', members: [{ ...member, ...patch }] });
    for (const [patch, field] of [
      [{ effort: 'max' }, 'effort'],
      [{ agentId: custom.id, effort: 'high' }, 'effort'],
      [{ fallbackAgentId: custom.id, fallbackEffort: 'high' }, 'fallbackEffort'],
      [{ effort: null }, 'effort'],
      [{ effort: '' }, 'effort'],
      [{ effort: [] }, 'effort'],
      [{ effort: 'x'.repeat(17) }, 'effort'],
      [{ effort: '<script>secret' }, 'effort'],
      [{ fallbackEffort: 'high' }, 'fallbackEffort'],
    ]) {
      const result = await api.post(path).send(body(patch)).expect(400);
      expect(result.type).toBe('application/problem+json');
      expect(result.body.traceId).toBeTruthy();
      expect.soft(result.body.errors.map(error => error.field)).toEqual([`members[0].${field}`]);
      expect(result.text).not.toContain('<script>secret');
    }
    const created = await api.post(path).send(body({})).expect(201);
    const invalidUpdate = await api.put(path + '/' + created.body.id).send({ ...body({ effort: 'max' }), revision: 1 }).expect(400);
    expect(invalidUpdate.body.errors.map(error => error.field)).toEqual(['members[0].effort']);
    const malformed = await api.post(path).type('json').send('{').expect(400);
    expect(malformed.body.traceId).toBeTruthy();
    expect(malformed.body.errors.length).toBeGreaterThan(0);
  });

  it('validates, persists and releases team role fallback references', async () => {
    const ctx = await setup();
    const primary = ctx.agentStore.create(agentBody({ name: 'Primary' }));
    const backup = ctx.agentStore.create(agentBody({ name: 'Backup' }));
    const successor = ctx.agentStore.create(agentBody({ name: 'Successor' }));
    const api = request(ctx.app);
    const member = { role: 'Developer', agentId: primary.id };
    const team = { name: 'Fallback fleet', members: [member] };
    const created = await api.post(base + '/teams').send(team).expect(201);
    const path = base + '/teams/' + created.body.id;
    expect(created.body.members).toEqual([member]);
    const save = (revision, members) => api.put(path).send({ ...team, members, revision });

    const selected = { ...member, fallbackAgentId: backup.id };
    const settled = await Promise.all([save(1, [selected]), save(1, [selected])]);
    expect(settled.map(response => response.status).sort()).toEqual([200, 409]);
    expect(settled.find(response => response.status === 409).body.traceId).toBeTruthy();
    await api.delete(base + '/agents/' + backup.id).expect(409).expect('Content-Type', /application\/problem\+json/);

    const legacy = await save(2, [{ ...member, role: ' developer ' }]).expect(200);
    expect(legacy.body.members).toEqual([{ ...selected, role: 'Developer' }]);
    const implicitSelf = await save(3, [{ ...member, agentId: backup.id }]).expect(400);
    expect(implicitSelf.body.errors[0].field).toBe('members[0].fallbackAgentId');
    createRoleStore(ctx.db).ensureRole('Review');
    const changed = await save(3, [{ ...member, fallbackAgentId: successor.id }, { ...selected, role: 'Review' }]).expect(200);
    expect(changed.body.members.map(item => item.fallbackAgentId)).toEqual([successor.id, backup.id]);
    const cleared = await save(4, [{ ...member, fallbackAgentId: null }]).expect(200);
    expect(cleared.body.members).toEqual([member]);
    await api.delete(base + '/agents/' + backup.id).expect(204);
    await api.delete(base + '/agents/' + successor.id).expect(204);
    expect((await api.get(path).expect(200)).body.members).toEqual([member]);
    await api.post(base + '/teams').send(team).expect(409);
    await api.put(base + '/teams/' + randomUUID()).send({ ...team, revision: 1 }).expect(404);
  });

  it('returns safe field errors for malformed or unknown team role fallbacks', async () => {
    const ctx = await setup();
    const primary = ctx.agentStore.create(agentBody({ name: 'Primary' }));
    const api = request(ctx.app);
    const path = base + '/teams';
    for (const fallbackAgentId of [randomUUID(), '', [], {}, 1, primary.id, '<script>secret</script>', 'x'.repeat(2048)]) {
      const result = await api.post(path).send({ name: 'Daily', members: [{ role: 'Developer', agentId: primary.id, fallbackAgentId }] }).expect(400);
      expect(result.type).toBe('application/problem+json');
      expect(result.body.traceId).toBeTruthy();
      expect(result.body.errors.map(error => error.field)).toEqual(['members[0].fallbackAgentId']);
      expect(result.text).not.toContain('<script>secret');
    }
    const hostile = await api.post(path).send({ name: 'Daily', members: [{ role: 'Developer', agentId: primary.id, '<script>secret</script>': true }] }).expect(400);
    expect(hostile.body.errors.map(error => error.field)).toEqual(['members[0]']);
    expect(hostile.text).not.toContain('<script>secret');
    const malformed = await api.post(path).type('json').send('{').expect(400);
    expect(malformed.body.traceId).toBeTruthy();
    expect(malformed.body.errors.length).toBeGreaterThan(0);
  });

  it('saves reusable role assignments and snapshots a run-only step override', async () => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const reviewer = ctx.agentStore.create(agentBody({ name: 'Reviewer' }));
    const team = { name: 'Daily', members: [{ role: 'Reviewer', agentId: reviewer.id }] };
    const created = await request(ctx.app).post(base + '/teams').send(team).expect(201);
    const path = base + '/teams/' + created.body.id;
    await request(ctx.app).get(path).expect(200);
    const listed = await request(ctx.app).get(base + '/teams?name=Daily&sort=name,asc').expect(200);
    expect(listed.body).toMatchObject({ data: [created.body], page: { totalElements: 1, hasNextPage: false } });
    await request(ctx.app).post(base + '/teams').send(team).expect(409);
    await request(ctx.app).delete(base + '/agents/' + reviewer.id).expect(409);
    const workflow = await request(ctx.app).post(base + '/workflows').send({
      name: 'Review work', agentsDecide: false,
      nodes: ['Check', 'Report'].map(name => node(null, { name, role: 'reviewer' })),
    }).expect(201);
    const start = { workflowId: workflow.body.id, requestId: 'team-run', project: 'Demo', input: 'Change' };
    await request(ctx.app).post(base + '/runs').send({ ...start, teamId: null }).expect(400);
    const assigned = { ...start, teamId: created.body.id, stepOverrides: { Report: agent.id } };
    const run = await request(ctx.app).post(base + '/runs').send(assigned).expect(201);
    await request(ctx.app).post(base + '/runs').send({ ...assigned, stepOverrides: {} }).expect(409);
    await request(ctx.app).post(base + '/runs').send({ ...assigned, requestId: 'bad-step', stepOverrides: { Typo: agent.id } }).expect(400);
    await request(ctx.app).put(path).send({ ...team, revision: 1, members: [{ role: 'Reviewer', agentId: agent.id }] }).expect(200);
    await request(ctx.app).put(path).send({ ...team, revision: 1 }).expect(409);
    await request(ctx.app).delete(path).expect(204);
    expect(ctx.runStore.get(run.body.id).definition.steps.map(step => step.agent.id)).toEqual([agent.id, reviewer.id, agent.id]);
    // The run names the team it started with, also after that team is edited or deleted.
    expect(run.body.team).toEqual({ name: 'Daily', changed: false });
    expect(ctx.runStore.get(run.body.id).definition.team).toEqual({ name: 'Daily', changed: false });
    expect(ctx.runStore.attribution(run.body.id)).toMatchObject({
      teamId: created.body.id, teamRevision: 1, teamName: 'Daily', mixed: true, trialId: null,
      configuration: [
        { source: 'setup', agentRevision: agent.revision, teamId: null },
        { source: 'team', role: 'Reviewer', agentId: reviewer.id, provider: null, teamId: created.body.id },
        { source: 'override', agentId: agent.id },
      ],
      attempts: [],
    });
    expect(ctx.workflowStore.get(start.workflowId).nodes.map(step => step.role)).toEqual(['Reviewer', 'Reviewer']);
    expect(ctx.workflowStore.get(start.workflowId).nodes.every(step => !Object.hasOwn(step, 'agentId'))).toBe(true);
  });

  it.each([{}, { members: [] }, { members: [null] }, { members: [{ role: '', agentId: 'x' }] },
    { members: [{ role: 'Dev', agentId: randomUUID() }] }, { members: [{ role: 'Dev', agentId: randomUUID() }, { role: 'dev', agentId: randomUUID() }] },
    { name: 'x'.repeat(65) }])('rejects incomplete or invalid team members and names', async patch => {
    const ctx = await setup();
    const result = await request(ctx.app).post(base + '/teams').send({ name: 'Daily', ...patch }).expect(400);
    expect(result.body.traceId).toBeTruthy();
    expect(result.body.errors.length).toBeGreaterThan(0);
  });
});

it('starts with overrides alone and replays independent of override key order', async () => {
  const ctx = await setup();
  const { agent } = await seedReady(ctx);
  const trial = ctx.agentStore.create(agentBody({ name: 'Trial' }));
  const workflow = ctx.workflowStore.create({ name: 'Trial work', agentsDecide: false,
    nodes: [node(agent.id), node(null, { name: 'Report', role: 'Reviewer' })] });
  const body = { requestId: 'trial', workflowId: workflow.id, project: 'Demo', input: 'change' };
  const start = stepOverrides => request(ctx.app).post(base + '/runs').send({ ...body, stepOverrides });
  const first = await start({ Develop: trial.id, Report: agent.id }).expect(201);
  const replay = await start({ Report: agent.id, Develop: trial.id }).expect(200);
  expect(replay.body.id).toBe(first.body.id);
  expect(first.body.steps.map(step => step.agentName)).toEqual([agent.name, trial.name, agent.name]);
});

it('pins setup and per-step override efforts while accepting legacy string overrides', async () => {
  const ctx = await setup();
  const { agent, workflow } = await seedReady(ctx);
  const preset = ctx.agentStore.create(agentBody({ name: 'Effort choice', launchCommand: 'command codex --model gpt-6-sol' }));
  const settings = ctx.settingsStore.get();
  ctx.settingsStore.update({ ...settings, setupAgentId: preset.id, setupEffort: 'high' });
  const body = { workflowId: workflow.id, project: 'Demo', input: 'change' };
  const first = (await request(ctx.app).post(base + '/runs').send({ ...body, requestId: 'effort-object', stepOverrides: { Develop: { agentId: preset.id, effort: 'low' } } }).expect(201)).body;
  expect(ctx.runStore.get(first.id).definition.steps.map(step => step.agent.launchCommand)).toEqual([
    'command codex --model gpt-6-sol -c model_reasoning_effort="high"',
    'command codex --model gpt-6-sol -c model_reasoning_effort="low"',
  ]);
  const second = (await request(ctx.app).post(base + '/runs').send({ ...body, requestId: 'effort-legacy', stepOverrides: { Develop: agent.id } }).expect(201)).body;
  expect(ctx.runStore.get(second.id).definition.steps[1].agent.id).toBe(agent.id);
});

it('refuses a stored unsupported setup effort before creating a run', async () => {
  const ctx = await setup();
  const { workflow } = await seedReady(ctx);
  const preset = ctx.agentStore.create(agentBody({ name: 'Setup preset', launchCommand: 'command codex --model gpt-6-sol' }));
  ctx.db.prepare('UPDATE pipeline_settings SET setup_agent_id=?, setup_effort=? WHERE id=1').run(preset.id, 'invalid');
  const response = await request(ctx.app).post(base + '/runs').send({ workflowId: workflow.id, project: 'Demo', input: 'change', requestId: 'bad-setup-effort' }).expect(400);
  expect(response.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'setupEffort' })]));
  expect(ctx.runStore.list()).toEqual([]);
});

it('checks team field boundaries and rejects unsupported run selections before creating a task', async () => {
  const ctx = await setup();
  const { agent, workflow } = await seedReady(ctx);
  const members = Array.from({ length: 32 }, (_, index) => ({ role: String(index).padStart(32, 'x'), agentId: agent.id }));
  for (const member of members) createRoleStore(ctx.db).ensureRole(member.role);
  const teams = request(ctx.app);
  await teams.post(base + '/teams').send({ name: 'x'.repeat(64), members }).expect(201);
  for (const patch of [{ name: 'x'.repeat(65) }, { members: [...members, members[0]] },
    { members: [{ role: 'x'.repeat(33), agentId: agent.id }] }, { members: [{ role: 'X' }] },
    { members: [{ role: 'X', agentId: 'bad' }] }, { members: [members[0], members[0]] }, { name: null }]) {
    await teams.post(base + '/teams').send({ name: 'Y', members, ...patch }).expect(400);
  }
  for (const patch of [{ teamId: null }, { teamId: randomUUID() }, { stepOverrides: null }, { stepOverrides: [] },
    { stepOverrides: { Develop: 'bad' } }, { stepOverrides: { Develop: randomUUID() } }]) {
    await teams.post(base + '/runs').send({ requestId: 'refused', input: 'change', project: 'Demo', workflowId: workflow.id, newTask: {}, ...patch }).expect(400);
  }
  expect(ctx.taskService.createPlanned).not.toHaveBeenCalled();
});

describe('changing a running workflow’s team', () => {
  it('queues a team and overrides for the next iteration without restaffing this round', async () => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const next = ctx.agentStore.create(agentBody({ name: 'New developer' }));
    const reviewer = ctx.agentStore.create(agentBody({ name: 'New reviewer' }));
    const team = createTeamStore(ctx.db).create({ name: 'Next', members: [{ role: 'Developer', agentId: next.id }] });
    const workflow = ctx.workflowStore.create({ name: 'Rounds', agentsDecide: false,
      nodes: [node(agent.id), node(agent.id, { name: 'Check', repeat: { mode: 'loop_back', max: 3, to: 'Develop' } })] });
    const started = (await request(ctx.app).post(base + '/runs').send({
      project: 'Demo', input: 'fix', workflowId: workflow.id, requestId: 'next-team',
    }).expect(201)).body;
    const run = ctx.runStore.get(started.id);
    const currentTime = run.updatedAt;
    const current = ctx.runStore.update(run.id, { status: 'running', currentStepIndex: 1,
      steps: run.steps.map((step, i) => i === 1 ? { ...step, status: 'running', sessionId: 'Demo-1', attempt: 1, startedAt: currentTime } : step) });
    for (const marker of [true, false, null, 'true']) {
      const steps = current.definition.steps.map((step, i) => i === 1 ? { ...step, nextAgentRound: marker } : step);
      expect(() => ctx.runStore.update(run.id, { definition: { ...current.definition, steps } })).toThrow(/nextAgentRound/);
    }
    const put = body => request(ctx.app).put(base + '/runs/' + run.id + '/team').send(body);
    const change = { expectedUpdatedAt: current.updatedAt, nextIteration: true, teamId: team.id, stepOverrides: { Check: reviewer.id } };
    const updated = (await put(change).expect(200)).body;
    expect(updated.steps.slice(1).every(step => step.nextAgentRound)).toBe(true);
    expect(updated.steps.slice(1).map(step => [step.agentId, step.nextAgentId])).toEqual([[agent.id, next.id], [agent.id, reviewer.id]]);
    await put(change).expect(409);
    const queued = ctx.runStore.get(run.id);
    expect(queued.steps).toEqual(current.steps);
    const checking = applyEvent(queued, { type: 'step_complete', at: currentTime });
    expect(checking.definition.steps[2].agent.id).toBe(agent.id);
    checking.steps[2].status = 'running';
    checking.steps[2].startedAt = currentTime;
    const round = applyEvent(checking, { type: 'loop_back', at: currentTime, toStepIndex: 1 });
    expect(round.definition.steps.slice(1).map(step => step.agent.id)).toEqual([next.id, reviewer.id]);
    expect(round.steps[1]).toMatchObject({ sessionId: null, priorSessionIds: ['Demo-1'] });
    expect(round.currentStepIndex).toBe(1);
    const complete = applyEvent(checking, { type: 'step_complete', at: currentTime });
    expect(complete.definition.steps).toEqual(current.definition.steps);
    checking.status = 'limit_paused';
    checking.steps[2].status = 'limit_reached';
    const continued = applyEvent(checking, { type: 'continue', at: currentTime });
    expect(continued.currentStepIndex).toBe(1);
    expect(continued.definition.steps.slice(1).map(step => step.agent.id)).toEqual([next.id, reviewer.id]);
  });

  it.each([
    ['pending', 0, 'pending', 'Report', false],
    ['running', 1, 'pending', 'Verify', false],
    ['running', 1, 'launching', 'Verify', true],
    ['running', 1, 'running', 'Verify', true],
    ['needs_input', 1, 'needs_input', 'Verify', true],
    ['awaiting_approval', 1, 'awaiting_approval', 'Verify', true],
    ['limit_paused', 1, 'limit_reached', 'Verify', true],
  ])('assigns one node in %s (%s, %s)', async (status, currentStepIndex, stepStatus, name, queued) => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const replacement = ctx.agentStore.create(agentBody({ name: 'Replacement' }));
    const workflow = ctx.workflowStore.create({ name: 'Live edit', agentsDecide: false,
      nodes: ['Verify', 'Report'].map(name => node(agent.id, { name })) });
    const started = (await request(ctx.app).post(base + '/runs').send({ project: 'Demo', input: 'fix', workflowId: workflow.id, requestId: 'live-edit' }).expect(201)).body;
    const run = ctx.runStore.get(started.id);
    const current = ctx.runStore.update(run.id, { status, currentStepIndex, steps: run.steps.map((step, index) =>
      index === currentStepIndex ? { ...step, status: stepStatus, sessionId: queued ? 'Demo-1' : null } : step) });
    const url = base + '/runs/' + run.id + '/team';
    const change = { expectedUpdatedAt: current.updatedAt, stepOverrides: { [name]: replacement.id } };
    const updated = (await request(ctx.app).put(url).send(change).expect(200)).body;
    const step = updated.steps.find(step => step.name === name);
    expect(step.agentName).toBe(queued ? agent.name : replacement.name);
    expect(step.nextAgentName).toBe(queued ? replacement.name : undefined);
    expect(step.sessionId).toBe(queued ? 'Demo-1' : null);
    expect(updated.status).toBe(status);
  });

  it('keeps the running pass intact and staffs unstarted work on its next dispatch', async () => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const replacement = ctx.agentStore.create(agentBody({ name: 'Successor' }));
    const workflow = ctx.workflowStore.create({ name: 'Passes', agentsDecide: false,
      nodes: [node(agent.id, { repeat: { mode: 'until_complete', max: 3 } }), node(agent.id, { name: 'Report' })] });
    const started = (await request(ctx.app).post(base + '/runs').send({
      project: 'Demo', input: 'fix', workflowId: workflow.id, requestId: 'next-pass',
    }).expect(201)).body;
    const run = ctx.runStore.get(started.id);
    const currentTime = run.updatedAt;
    const current = ctx.runStore.update(run.id, { status: 'running', currentStepIndex: 1,
      steps: run.steps.map((step, i) => i === 1 ? { ...step, status: 'running', sessionId: 'Demo-1', attempt: 1, startedAt: currentTime } : step) });
    const url = base + '/runs/' + run.id + '/team';
    const change = { expectedUpdatedAt: current.updatedAt, nextIteration: true, stepOverrides: { Develop: replacement.id, Report: replacement.id } };
    await request(ctx.app).put(url).send({ ...change, developmentOptOut: true }).expect(409);
    const result = (await request(ctx.app).put(url).send(change).expect(200)).body;
    expect(result.steps[1]).toMatchObject({ agentId: agent.id, nextAgentId: replacement.id, sessionId: 'Demo-1' });
    expect(result.steps[2].agentId).toBe(replacement.id);
    expect(applyEvent(ctx.runStore.get(run.id), { type: 'agent_switched', at: currentTime }).definition.steps[1].agent.id).toBe(replacement.id);
  });

  it('rejects invalid live edits and separates invalid fields from state conflicts', async () => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const workflow = ctx.workflowStore.create({ name: 'Live edit', agentsDecide: false,
      nodes: ['Verify', 'Report'].map(name => node(agent.id, { name })) });
    const run = (await request(ctx.app).post(base + '/runs').send({ project: 'Demo', input: 'fix', workflowId: workflow.id, requestId: 'invalid-edit' }).expect(201)).body;
    const url = base + '/runs/' + run.id + '/team';
    const payload = { expectedUpdatedAt: run.updatedAt, stepOverrides: { Verify: agent.id } };
    const put = body => request(ctx.app).put(url).set('Content-Type', 'application/json').send(body);
    for (const body of [
      '{', 'null', ...[null, false, 'true', 1].map(nextIteration => ({ ...payload, nextIteration })), { ...payload, stepOverrides: [] }, { ...payload, stepOverrides: {} },
      { ...payload, stepOverrides: Object.fromEntries(Array.from({length:33}, (_, i) => ['step-' + i, agent.id])) },
      { ...payload, stepOverrides: { ['x'.repeat(65)]: agent.id } },
      { ...payload, stepOverrides: { Verify: '<script>' } },
      { ...payload, stepOverrides: { Setup: agent.id } },
      { ...payload, stepOverrides: { Verify: randomUUID() } },
      JSON.stringify({ ...payload, stepOverrides: { ['__proto__']: agent.id } }),
      { ...payload, unexpected: 'value' },
      { ...payload, '<script>': 'value' },
    ]) {
      const bad = await put(body).expect(400).expect('Content-Type', /problem\+json/);
      expect(bad.body).toMatchObject({ status:400, timestamp:expect.any(String), message:expect.any(String), path:url,
        traceId:bad.headers['x-trace-id'], errors:expect.arrayContaining([expect.objectContaining({field:expect.any(String)})]) });
      expect(bad.text).not.toContain('<script>');
    }
    await put({ ...payload, stepOverrides: { Verify: agent.id, Report: agent.id } }).expect(409);
    await put({ ...payload, teamId: agent.id }).expect(409);
    await put({ ...payload, expectedUpdatedAt: '2026-01-01T00:00:00.000Z' }).expect(409);
    await request(ctx.app).put(base + '/runs/' + randomUUID() + '/team').send(payload).expect(404);
    const finished = ctx.runStore.update(run.id, { status: 'complete', finishedAt: new Date().toISOString() });
    await put({ ...payload, expectedUpdatedAt: finished.updatedAt }).expect(409);
  });

  it('replaces and cancels a next-round choice without changing the completed assignment', async () => {
    const ctx = await setup();
    const { agent } = await seedReady(ctx);
    const first = ctx.agentStore.create(agentBody({ name: 'First' }));
    const second = ctx.agentStore.create(agentBody({ name: 'Second' }));
    const workflow = ctx.workflowStore.create({ name: 'Live edit', agentsDecide: false,
      nodes: [node(agent.id, { name: 'Verify' }), node(agent.id, { name: 'Report', repeat: { mode: 'loop_back', max: 2, to: 'Verify' } })] });
    const started = (await request(ctx.app).post(base + '/runs').send({
      project: 'Demo', input: 'fix', workflowId: workflow.id, requestId: 'edit-next-round',
    }).expect(201)).body;
    const original = ctx.runStore.get(started.id);
    const running = ctx.runStore.update(started.id, { status: 'running', currentStepIndex: 2,
      steps: original.steps.map((step, i) => i === 1 ? { ...step, status: 'complete', sessionId: 'Demo-1', attempt: 1 } : step),
    });
    const url = base + '/runs/' + started.id + '/team';
    const change = async (run, id, status = 200) => (await request(ctx.app).put(url)
      .send({ expectedUpdatedAt: run.updatedAt, stepOverrides: { Verify: id } }).expect(status)).body;
    const queued = await change(running, first.id);
    const replaced = await change(queued, second.id);
    expect(replaced.steps[1]).toMatchObject({ agentId: agent.id, nextAgentId: second.id, sessionId: 'Demo-1' });
    const cancelled = await change(replaced, agent.id);
    expect(cancelled.steps[1].nextAgentName).toBeUndefined();
    expect(ctx.runStore.get(started.id).definition.steps[1].agent).toEqual(original.definition.steps[1].agent);
    const current = ctx.runStore.get(started.id);
    const lastRound = ctx.runStore.update(current.id, { steps: current.steps.map((step, i) =>
      i === 2 ? { ...step, roundsCompleted: 1 } : step) });
    await change(lastRound, first.id, 400);
  });

  it('persists exactly one competing override even within one clock tick, without editing the catalog or a sibling run', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'codedeck-override-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, 'run.db');
    const ctx = await setup({ databasePath, runClock: () => '2026-01-01T00:00:00.000Z' });
    const { agent } = await seedReady(ctx);
    const first = ctx.agentStore.create(agentBody({ name: 'First' }));
    const second = ctx.agentStore.create(agentBody({ name: 'Second' }));
    const team = (await request(ctx.app).post(base + '/teams').send({ name: 'Builders', members: [{ role: 'Tester', agentId: agent.id }] }).expect(201)).body;
    const workflow = ctx.workflowStore.create({ name: 'Live edit', agentsDecide: false,
      nodes: [node(agent.id, { name: 'Verify', role: 'Tester' })] });
    const start = async requestId => (await request(ctx.app).post(base + '/runs').send({
      project: 'Demo', input: 'fix', workflowId: workflow.id, teamId: team.id, requestId,
    }).expect(201)).body;
    const run = await start('winner');
    const sibling = await start('sibling');
    const before = ctx.runStore.get(sibling.id);
    const url = base + '/runs/' + run.id + '/team';
    const results = await Promise.all([first, second].map(replacement => request(ctx.app).put(url)
      .send({ expectedUpdatedAt: run.updatedAt, stepOverrides: { Verify: replacement.id } })));
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    const winner = results.find(result => result.status === 200).body;
    const reconnected = new Database(databasePath);
    cleanup.push(() => reconnected.close());
    const reopened = createRunStore(reconnected, { interruptOnStart: false });
    expect(reopened.get(run.id).definition.steps[1].agent.name).toBe(winner.steps[1].agentName);
    expect(reopened.attribution(run.id).mixed).toBe(true);
    expect(winner.team).toEqual({ name: 'Builders', changed: true });
    expect(reopened.get(sibling.id)).toEqual(before);
    expect(ctx.workflowStore.get(workflow.id)).toEqual(workflow);
    expect((await request(ctx.app).get(base + '/teams/' + team.id).expect(200)).body).toEqual(team);
  });

  it('reassigns the failed and later steps atomically, retaining previous terminals and completed work', async () => {
    const ctx = await setup();
    const { agent, team: originalTeam } = await seedReady(ctx);
    const trial = ctx.agentStore.create(agentBody({ name: 'Replacement' }));
    const team = (await request(ctx.app).post(base + '/teams').send({ name: 'Trial team', members: [{ role: 'Tester', agentId: trial.id }] }).expect(201)).body;
    const workflow = ctx.workflowStore.create({ name: 'Verification', agentsDecide: false, nodes:
      ['Investigate', 'Verify', 'Report'].map(name => node(agent.id, { name, role: 'Tester' })) });
    const started = (await request(ctx.app).post(base + '/runs').send({ project: 'Demo', input: 'fix', workflowId: workflow.id, requestId: 'reteam' }).expect(201)).body;
    expect(started.team).toEqual({ name: 'Feature team', changed: false });
    const url = base + '/runs/' + started.id + '/team';
    const payload = { expectedUpdatedAt: started.updatedAt, teamId: team.id, stepOverrides: { Report: agent.id } };
    await request(ctx.app).put(url).send(payload).expect(409);
    const run = ctx.runStore.get(started.id);
    const stopped = ctx.runStore.update(run.id, { currentStepIndex: 2, status: 'error', error: 'Not ready', finishedAt: new Date().toISOString(), steps: run.steps.map((step, index) =>
      index <= 2 ? { ...step, status: index === 2 ? 'failed' : 'complete', sessionId: 'Demo-' + (index + 1), attempt: 1 } : step) });
    const change = { ...payload, expectedUpdatedAt: stopped.updatedAt };
    for (const patch of [{ expectedUpdatedAt: null }, { stepOverrides: { Investigate: trial.id } }, { teamId: randomUUID() }, { stepOverrides: { Report: 'bad' } }, { teamId: null }, { unknown: true }]) {
      await request(ctx.app).put(url).send({ ...change, ...patch }).expect(400);
    }
    await request(ctx.app).put(url).send({ ...change, expectedUpdatedAt: '2026-01-01T00:00:00.000Z' }).expect(409);
    const updated = (await request(ctx.app).put(url).send(change).expect(200)).body;
    expect(updated.steps.map(step => step.agentName)).toEqual([agent.name, agent.name, trial.name, agent.name]);
    expect(updated.steps[2]).toMatchObject({ priorSessionIds: ['Demo-3'], sessionId: null, attempt: 1 });
    expect(updated.status).toBe('error');
    // Reassignment replaces the starting team's name in the run snapshot.
    expect(updated.team).toEqual({ name: 'Trial team', changed: true });
    expect(ctx.runStore.get(run.id).definition.team).toEqual({ name: 'Trial team', changed: true });
    expect(ctx.runStore.get(run.id).definition.steps[2].agent.id).toBe(trial.id);
    expect(ctx.runStore.attribution(run.id)).toMatchObject({ teamId: originalTeam.id, mixed: true,
      configuration: [{source:'setup'}, {source:'team'}, {source:'team'}, {source:'team'}],
    });
    expect(ctx.workflowStore.get(workflow.id).nodes[1]).toMatchObject({ role: 'Tester' });
    expect(ctx.workflowStore.get(workflow.id).nodes[1]).not.toHaveProperty('agentId');
    // If Verify loops back, the earlier Investigator keeps its original attribution until re-entry.
    const latest = ctx.runStore.get(run.id);
    const loop = ctx.runStore.update(run.id, { definition: { ...latest.definition, steps: latest.definition.steps.map((item, index) =>
      index === 2 ? { ...item, repeat: { mode: 'loop_back', toStepIndex: 1, max: 3 } } : item) } });
    const queued = await request(ctx.app).put(url).send({ ...change, expectedUpdatedAt: loop.updatedAt }).expect(200);
    expect(queued.body.steps[1]).toMatchObject({ agentName: agent.name, nextAgentName: trial.name, sessionId: 'Demo-2' });
    // Overriding one step keeps the team's name and marks the lineup as changed.
    const overridden = await request(ctx.app).put(url).send({ expectedUpdatedAt: queued.body.updatedAt, stepOverrides: { Report: trial.id } }).expect(200);
    expect(overridden.body.team).toEqual({ name: 'Trial team', changed: true });
  });
});

describe('pipelines API — attached starts reserve, publish and close', () => {
  const IN_USE = [{ code: 'in_use', message: 'An open workflow run is already using it.' }];

  async function attachedSetup({ routerDeps = {}, repositories = false, ...options } = {}) {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'codedeck-api-attach-')));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const initRepo = name => {
      const repo = path.join(dir, name);
      mkdirSync(repo);
      git(repo, 'init', '-b', 'main');
      git(repo, 'config', 'user.name', 'API Test');
      git(repo, 'config', 'user.email', 'api@test.local');
      writeFileSync(path.join(repo, 'README.md'), '# repo\n');
      git(repo, 'add', 'README.md');
      git(repo, 'commit', '-m', 'init');
      return repo;
    };
    const repo = initRepo('repo');
    const stagingRoot = path.join(dir, 'staging');
    const ctx = await setup({ ...options, repo, routerDeps: { attachmentStagingRoot: stagingRoot, planNames: realPlanNames, ...routerDeps } });
    const backend = repositories ? initRepo('backend') : null;
    if (backend) ctx.projects.get('Demo').repositories = [{ name: 'backend', path: backend }];
    const { workflow } = await seedReady(ctx);
    const post = (fields = {}, files = [['a.txt', 'alpha'], ['a.txt', 'second a']], app = ctx.app) => {
      let req = request(app).post(`${base}/runs`)
        .field('run', JSON.stringify({ requestId: 'attached', workflowId: workflow.id, project: 'Demo', input: 'brief', ...fields }));
      for (const [name, body] of files) req = req.attach('files', Buffer.from(body), name);
      return req;
    };
    const postJson = fields => request(ctx.app).post(`${base}/runs`).send({ workflowId: workflow.id, project: 'Demo', input: 'plain', ...fields });
    const attempts = () => (existsSync(path.join(stagingRoot, 'attempts')) ? readdirSync(path.join(stagingRoot, 'attempts')) : []);
    const read = (checkout, attachment) => readFileSync(path.join(checkout, attachment.path), 'utf8');
    const clean = checkout => git(checkout, 'status', '--porcelain', '--untracked-files=all');
    return { ...ctx, repo, backend, git, workflow, requestStore: createRequestStore(ctx.db), post, postJson, attempts, read, clean, stagingRoot };
  }

  /** A publisher that waits at `entered` until `release` is resolved, then publishes for real. */
  function pausedPublisher() {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let calls = 0;
    const publishAttachments = async options => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return publishAttachmentBatch(options);
    };
    return { publishAttachments, entered: entered.promise, release: release.resolve, calls: () => calls };
  }

  function failingOnce(field = 'files[1]') {
    let failed = false;
    return async options => {
      if (!failed) {
        failed = true;
        throw new AttachmentPublishError(`Attachment ${field} could not be copied: EIO`, { status: 500, code: 'copy_failed', field });
      }
      return publishAttachmentBatch(options);
    };
  }

  it('publishes a new task\'s attachments in its starting worktree before answering 201', async () => {
    const ctx = await attachedSetup();
    const response = await ctx.post({ newTask: { title: 'Login' } });
    expect(response.status).toBe(201);
    const [task] = ctx.taskStore.list();
    const run = ctx.runStore.get(response.body.id);
    expect(run.worktreePath).toBe(task.worktreePath);
    expect(response.body.attachments.map(entry => entry.name)).toEqual(['a.txt', 'a.txt']);
    expect(response.body.attachments.map(entry => ctx.read(task.worktreePath, entry))).toEqual(['alpha', 'second a']);
    expect(ctx.clean(task.worktreePath)).toBe('');
    expect(ctx.requestStore.get('attached')).toMatchObject({
      runId: run.id, taskId: task.id, provisioningState: 'published', placement: { worktreePath: task.worktreePath, startRepository: 'repo' },
    });
    expect(ctx.attempts()).toEqual([]);
    expect(ctx.engineStarts).toEqual([]);
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([run.id]);
  });

  it('creates the selector-free checkout itself and publishes into it', async () => {
    const ctx = await attachedSetup();
    const response = await ctx.post();
    expect(response.status).toBe(201);
    const run = ctx.runStore.get(response.body.id);
    expect(run).toMatchObject({ worktreeState: 'present', baseCommit: ctx.git(ctx.repo, 'rev-parse', 'HEAD').trim() });
    expect(ctx.git(ctx.repo, 'worktree', 'list', '--porcelain')).toContain(`worktree ${run.worktreePath}\n`);
    expect(response.body.attachments.map(entry => ctx.read(run.worktreePath, entry))).toEqual(['alpha', 'second a']);
    expect(ctx.clean(run.worktreePath)).toBe('');
    expect(ctx.clean(ctx.repo)).toBe('');
  });

  it('publishes in Main and in an open task\'s worktree', async () => {
    const ctx = await attachedSetup();
    const inMain = await ctx.post({ worktreePath: ctx.repo });
    expect(inMain.status).toBe(201);
    expect(ctx.runStore.get(inMain.body.id).worktreeState).toBe('external');
    expect(inMain.body.attachments.map(entry => ctx.read(ctx.repo, entry))).toEqual(['alpha', 'second a']);
    expect(ctx.clean(ctx.repo)).toBe('');

    const task = await ctx.taskService.createPlanned(await ctx.taskService.plan({ project: 'Demo', title: 'Open', titleSource: 'owner' }));
    const inTask = await ctx.post({ requestId: 'attached-task', taskId: task.id }, [['notes.md', '# notes']]);
    expect(inTask.status).toBe(201);
    expect(inTask.body.attachments.map(entry => ctx.read(task.worktreePath, entry))).toEqual(['# notes']);
    expect(ctx.clean(task.worktreePath)).toBe('');
  });

  it('publishes only in the selected secondary repository', async () => {
    const ctx = await attachedSetup({ repositories: true });
    const response = await ctx.post({ worktreePath: ctx.backend });
    expect(response.status).toBe(201);
    expect(response.body.attachments.map(entry => ctx.read(ctx.backend, entry))).toEqual(['alpha', 'second a']);
    expect(existsSync(path.join(ctx.repo, '.codedeck'))).toBe(false);
    expect(ctx.requestStore.get('attached').placement).toMatchObject({ worktreePath: ctx.backend, startRepository: 'backend' });
  });

  it('answers a concurrent identical start with the same run while the copy is paused, enqueuing once', async () => {
    const paused = pausedPublisher();
    const ctx = await attachedSetup({ routerDeps: { publishAttachments: paused.publishAttachments } });
    let answered = false;
    const first = ctx.post().then(response => { answered = true; return response; });
    await paused.entered;
    const second = ctx.post().then(response => response);
    await vi.waitFor(() => expect(ctx.attempts()).toHaveLength(2));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    expect(ctx.runStore.list()).toEqual([]);
    paused.release();
    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 201]);
    expect(responses[0].body.id).toBe(responses[1].body.id);
    expect(paused.calls()).toBe(1);
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([responses[0].body.id]);
    expect(ctx.attempts()).toEqual([]);
  });

  it('answers 201 without waiting for the agent to become ready', async () => {
    const ctx = await attachedSetup({ routerDeps: { scheduleStart: fn => fn() } });
    ctx.engine.start.mockImplementation(() => new Promise(() => {}));
    const response = await ctx.post();
    expect(response.status).toBe(201);
    expect(ctx.engine.start).toHaveBeenCalledTimes(1);
  });

  it('keeps a recoverable copy failure under the same reservation and retries without another task', async () => {
    const ctx = await attachedSetup({ routerDeps: { publishAttachments: failingOnce() } });
    const failed = await ctx.post({ newTask: { title: 'Login' } });
    expect(failed.status).toBe(500);
    expect(failed.type).toBe('application/problem+json');
    const reservation = ctx.requestStore.get('attached');
    expect(reservation).toMatchObject({ provisioningState: 'failed', runId: expect.any(String), taskId: expect.any(String) });
    expect(failed.body).toMatchObject({
      errors: [{ field: 'files[1]' }], traceId: failed.headers['x-trace-id'],
      reservation: { requestId: 'attached', runId: reservation.runId, taskId: reservation.taskId, provisioningState: 'failed' },
    });
    expect(ctx.runStore.list()).toEqual([]);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(ctx.attempts()).toEqual([]);
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([]);

    const retried = await ctx.post({ newTask: { title: 'Login' } });
    expect(retried.status).toBe(201);
    expect(retried.body).toMatchObject({ id: reservation.runId, taskId: reservation.taskId });
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(ctx.requestStore.get('attached').provisioningState).toBe('published');
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([reservation.runId]);
  });

  it('refuses a competing start for the checkout while an attached start is publishing there', async () => {
    const paused = pausedPublisher();
    const ctx = await attachedSetup({ routerDeps: { publishAttachments: paused.publishAttachments } });
    const first = ctx.post({ worktreePath: ctx.repo }).then(response => response);
    await paused.entered;
    const competing = await ctx.postJson({ requestId: 'competing', worktreePath: ctx.repo });
    expect(competing.status).toBe(409);
    expect(competing.body.reasons).toEqual(IN_USE);
    const listed = await request(ctx.app).get(`${base}/worktrees`).query({ project: 'Demo' });
    expect(listed.body.data.find(entry => entry.path === ctx.repo)).toMatchObject({ selectable: false, reason: IN_USE[0] });
    paused.release();
    expect((await first).status).toBe(201);
    expect(ctx.runStore.list()).toHaveLength(1);
  });

  it('revalidates the checkout at publication and removes the unpublished batch', async () => {
    let ctx;
    let other;
    ctx = await attachedSetup({ routerDeps: { publishAttachments: async options => {
      const published = await publishAttachmentBatch(options);
      // Another run came to hold the checkout while the batch was being copied.
      ctx.runStore.update(other, { worktreePath: ctx.repo, worktreeState: 'external' });
      return published;
    } } });
    other = (await ctx.postJson({ requestId: 'elsewhere' })).body.id;
    const response = await ctx.post({ worktreePath: ctx.repo });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ reasons: IN_USE, reservation: { requestId: 'attached', provisioningState: 'failed' } });
    expect(ctx.runStore.list().map(run => run.id)).toEqual([other]);
    const notesDir = `.codedeck/runs/${response.body.reservation.runId.slice(0, 8)}`;
    expect(readdirSync(path.join(ctx.repo, notesDir))).toEqual([]);
  });

  it('refuses publication if the selected checkout becomes detached during the copy', async () => {
    const paused = pausedPublisher();
    const ctx = await attachedSetup({ routerDeps: { publishAttachments: paused.publishAttachments } });
    const starting = ctx.post({ worktreePath: ctx.repo }).then(response => response);
    await paused.entered;
    try {
      ctx.git(ctx.repo, 'checkout', '--detach');
    } finally {
      paused.release();
    }

    const response = await starting;
    expect(response.status).toBe(409);
    expect(response.body.reasons).toEqual([expect.objectContaining({ code: 'detached' })]);
    expect(ctx.runStore.list()).toEqual([]);
    const reservation = ctx.requestStore.get('attached');
    expect(reservation.provisioningState).toBe('failed');
    const notesDir = `.codedeck/runs/${reservation.runId.slice(0, 8)}`;
    expect(readdirSync(path.join(ctx.repo, notesDir))).toEqual([]);
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([]);
  });

  it('refuses publication if Git can no longer read the selected checkout after the copy', async () => {
    const ctx = await attachedSetup({ routerDeps: { publishAttachments: async options => {
      const published = await publishAttachmentBatch(options);
      writeFileSync(path.join(options.checkoutPath, '.git', 'index'), 'invalid checkout index');
      return published;
    } } });

    const response = await ctx.post({ worktreePath: ctx.repo });

    expect(response.status).toBe(409);
    expect(response.body.reasons).toEqual([expect.objectContaining({ code: 'unreadable' })]);
    const reservation = ctx.requestStore.get('attached');
    expect(reservation.provisioningState).toBe('failed');
    const notesDir = `.codedeck/runs/${reservation.runId.slice(0, 8)}`;
    expect(readdirSync(path.join(ctx.repo, notesDir))).toEqual([]);
    expect(ctx.runStore.list()).toEqual([]);
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([]);
  });

  it('releases a definitive rejection before provisioning so the same ID and body can retry', async () => {
    const ctx = await attachedSetup();
    const holder = await ctx.postJson({ requestId: 'holder', worktreePath: ctx.repo });
    expect(holder.status).toBe(201);
    const refused = await ctx.post({ worktreePath: ctx.repo });
    expect(refused.status).toBe(409);
    expect(refused.body.reasons).toEqual(IN_USE);
    expect(refused.body.reservation).toBeUndefined();
    expect(ctx.requestStore.get('attached')).toBeNull();
    expect(ctx.attempts()).toEqual([]);
    ctx.runStore.update(holder.body.id, { status: 'complete', finishedAt: new Date().toISOString() });
    expect((await ctx.post({ worktreePath: ctx.repo })).status).toBe(201);
  });

  it('replays a published start with 200 and never rewrites its files', async () => {
    const ctx = await attachedSetup();
    const first = await ctx.post();
    const run = ctx.runStore.get(first.body.id);
    const copy = path.join(run.worktreePath, first.body.attachments[0].path);
    const inode = (await fsPromises.stat(copy)).ino;
    const replay = await ctx.post();
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect((await fsPromises.stat(copy)).ino).toBe(inode);
    expect(ctx.attempts()).toEqual([]);
    ctx.flushStart();
    expect(ctx.engineStarts).toEqual([first.body.id]);
  });

  describe('a server stop part way through, then a retry with the same ID', () => {
    /** Holds a start at `at()` and never lets it carry on, as a server stop would. */
    function interruption() {
      const reached = Promise.withResolvers();
      const stopped = Promise.withResolvers();
      return { at: () => { reached.resolve(); return stopped.promise; }, reached: reached.promise, abandon: () => stopped.reject(new Error('server stopped')) };
    }

    /** Startup reconcile, then a new router over the same database, as after a restart. */
    async function restart(ctx) {
      await reconcileAttachmentStarts({ requestStore: createRequestStore(ctx.db), runStore: ctx.runStore, stagingRoot: ctx.stagingRoot });
      return ctx.openApp();
    }

    const worktrees = ctx => ctx.git(ctx.repo, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree '));

    it('finishes a start stopped while its task was being created, with one task and one run', async () => {
      const ctx = await attachedSetup();
      const stop = interruption();
      vi.spyOn(ctx.taskService, 'createPlanned').mockImplementationOnce(() => stop.at());
      const abandoned = ctx.post({ newTask: { title: 'Login' } }).then(response => response);
      await stop.reached;
      expect(ctx.attempts()).toHaveLength(1);

      const app = await restart(ctx);
      expect(ctx.attempts()).toEqual([]);
      expect(ctx.requestStore.get('attached').provisioningState).toBe('failed');
      const retried = await ctx.post({ newTask: { title: 'Login' } }, undefined, app);
      expect(retried.status).toBe(201);
      const [task] = ctx.taskStore.list();
      expect(ctx.taskStore.list()).toHaveLength(1);
      expect(worktrees(ctx)).toEqual([`worktree ${ctx.repo}`, `worktree ${task.worktreePath}`]);
      expect(retried.body.attachments.map(entry => ctx.read(task.worktreePath, entry))).toEqual(['alpha', 'second a']);
      expect(ctx.runStore.list()).toHaveLength(1);
      ctx.flushStart();
      expect(ctx.engineStarts).toEqual([retried.body.id]);
      stop.abandon();
      await abandoned;
    });

    it('reuses the checkout a selector-free start created before it was stopped', async () => {
      const stop = interruption();
      let created = 0;
      const ctx = await attachedSetup({ routerDeps: { createWorktree: async options => {
        const result = await createRunWorktree(options);
        if (++created === 1) await stop.at();
        return result;
      } } });
      const abandoned = ctx.post().then(response => response);
      await stop.reached;
      const { worktreePath } = ctx.requestStore.get('attached').placement;

      const retried = await ctx.post(undefined, undefined, await restart(ctx));
      expect(retried.status).toBe(201);
      expect(created).toBe(1);
      expect(ctx.runStore.get(retried.body.id)).toMatchObject({ worktreePath, worktreeState: 'present' });
      expect(worktrees(ctx)).toEqual([`worktree ${ctx.repo}`, `worktree ${worktreePath}`]);
      expect(retried.body.attachments.map(entry => ctx.read(worktreePath, entry))).toEqual(['alpha', 'second a']);
      stop.abandon();
      await abandoned;
    });

    it('removes a batch promoted before its manifest was persisted, then publishes the same paths once', async () => {
      const stop = interruption();
      let published = null;
      const ctx = await attachedSetup({ routerDeps: { publishAttachments: async options => {
        const result = await publishAttachmentBatch(options);
        if (published === null) {
          published = { ...result, checkout: options.checkoutPath, notesDir: options.notesDir };
          await stop.at();
        }
        return result;
      } } });
      const abandoned = ctx.post({ worktreePath: ctx.repo }).then(response => response);
      await stop.reached;
      // Held open, the first copy keeps its inode after it is deleted. Without that a filesystem
      // such as ext4 gives the same number to the next file, and a new copy looks like the old one.
      const firstCopy = openSync(path.join(ctx.repo, published.attachments[0].path), 'r');
      let retried;
      try {
        const inode = fstatSync(firstCopy).ino;

        const app = await restart(ctx);
        expect(readdirSync(path.join(ctx.repo, published.notesDir))).toEqual([]);
        expect(fstatSync(firstCopy).nlink).toBe(0);
        retried = await ctx.post({ worktreePath: ctx.repo }, undefined, app);
        expect(retried.status).toBe(201);
        expect(retried.body.attachments.map(entry => entry.path)).toEqual(published.attachments.map(entry => entry.path));
        expect(statSync(path.join(ctx.repo, published.attachments[0].path)).ino).not.toBe(inode);
      } finally {
        closeSync(firstCopy);
      }
      expect(retried.body.attachments.map(entry => ctx.read(ctx.repo, entry))).toEqual(['alpha', 'second a']);
      expect(ctx.runStore.list()).toHaveLength(1);
      ctx.flushStart();
      expect(ctx.engineStarts).toEqual([retried.body.id]);
      stop.abandon();
      await abandoned;
    });

    it('keeps a batch whose run was recorded before the stop and answers the lost response with 200', async () => {
      const ctx = await attachedSetup();
      const first = await ctx.post();
      ctx.flushStart();
      // Stopped after the run and its manifest were recorded, before the reservation was marked published.
      ctx.db.prepare("UPDATE pipeline_run_requests SET provisioning_state = 'reserved' WHERE request_id = 'attached'").run();
      const run = ctx.runStore.get(first.body.id);
      const inode = statSync(path.join(run.worktreePath, first.body.attachments[0].path)).ino;

      const replay = await ctx.post(undefined, undefined, await restart(ctx));
      expect(replay.status).toBe(200);
      expect(replay.body.id).toBe(first.body.id);
      expect(ctx.requestStore.get('attached').provisioningState).toBe('published');
      expect(statSync(path.join(run.worktreePath, first.body.attachments[0].path)).ino).toBe(inode);
      ctx.flushStart();
      expect(ctx.engineStarts).toEqual([first.body.id]);
    });
  });

  describe('Close run on an unpublished reservation', () => {
    it.each(['Close run', 'startup reconciliation'])('preserves a foreign attachment batch during %s', async action => {
      let foreignFile;
      const ctx = await attachedSetup({ routerDeps: { publishAttachments: async options => {
        const batch = path.join(options.checkoutPath, options.notesDir, 'attachments');
        mkdirSync(batch, { recursive: true });
        writeFileSync(path.join(options.checkoutPath, '.codedeck', '.gitignore'), '*\n');
        foreignFile = path.join(batch, 'keep.txt');
        writeFileSync(foreignFile, 'owner content');
        return publishAttachmentBatch(options);
      } } });
      const response = await ctx.post({ worktreePath: ctx.repo });
      expect(response.status).toBe(409);
      expect(response.body.reservation.provisioningState).toBe('failed');
      expect(readFileSync(foreignFile, 'utf8')).toBe('owner content');

      if (action === 'Close run') {
        await request(ctx.app).post(`${base}/runs/${response.body.reservation.runId}/cleanup`);
      } else {
        await reconcileAttachmentStarts({ requestStore: ctx.requestStore, runStore: ctx.runStore, stagingRoot: ctx.stagingRoot });
      }

      expect(existsSync(foreignFile)).toBe(true);
      expect(readFileSync(foreignFile, 'utf8')).toBe('owner content');
      expect(ctx.runStore.list()).toEqual([]);
    });

    it.each(['Close run', 'startup reconciliation'])('preserves a foreign temporary attachment directory during %s', async action => {
      let foreignFile;
      const ctx = await attachedSetup({ routerDeps: { publishAttachments: async options => {
        const batch = path.join(options.checkoutPath, options.notesDir, `.attachments-${options.attemptId}.tmp`);
        mkdirSync(batch, { recursive: true });
        writeFileSync(path.join(options.checkoutPath, '.codedeck', '.gitignore'), '*\n');
        foreignFile = path.join(batch, 'keep.txt');
        writeFileSync(foreignFile, 'owner content');
        return publishAttachmentBatch(options);
      } } });
      const response = await ctx.post({ worktreePath: ctx.repo });
      expect(response.body.reservation.provisioningState).toBe('failed');
      expect(readFileSync(foreignFile, 'utf8')).toBe('owner content');

      if (action === 'Close run') {
        const closed = await request(ctx.app).post(`${base}/runs/${response.body.reservation.runId}/cleanup`);
        expect(closed.status).toBe(200);
        expect(closed.body.provisioningState).toBe('closed');
      } else {
        const reconciled = await reconcileAttachmentStarts({ requestStore: ctx.requestStore, runStore: ctx.runStore, stagingRoot: ctx.stagingRoot });
        expect(reconciled.failed).toEqual(['attached']);
      }

      expect(existsSync(foreignFile)).toBe(true);
      expect(readFileSync(foreignFile, 'utf8')).toBe('owner content');
    });

    it('fences replay, removes its own checkout, and lets a fresh ID start the corrected draft', async () => {
      const ctx = await attachedSetup({ routerDeps: { publishAttachments: failingOnce() } });
      const failed = await ctx.post();
      expect(failed.status).toBe(500);
      const { runId } = failed.body.reservation;
      const { worktreePath } = ctx.requestStore.get('attached').placement;
      expect(existsSync(worktreePath)).toBe(true);

      const closed = await request(ctx.app).post(`${base}/runs/${runId}/cleanup`);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({
        requestId: 'attached', runId, provisioningState: 'closed',
        worktree: { path: worktreePath, state: 'removed' }, terminalsClosed: [], terminalsNotClosed: [],
      });
      expect(existsSync(worktreePath)).toBe(false);

      const replay = await ctx.post();
      expect(replay.status).toBe(409);
      expect(ctx.runStore.list()).toEqual([]);
      expect(existsSync(worktreePath)).toBe(false);
      expect((await request(ctx.app).post(`${base}/runs/${runId}/cleanup`)).status).toBe(404);

      const fresh = await ctx.post({ requestId: 'attached-2', input: 'corrected brief' });
      expect(fresh.status).toBe(201);
      expect(fresh.body.id).not.toBe(runId);
    });

    it('keeps an owned checkout with owner changes and still fences the reservation', async () => {
      const ctx = await attachedSetup({ routerDeps: { publishAttachments: failingOnce() } });
      const { runId } = (await ctx.post()).body.reservation;
      const { worktreePath } = ctx.requestStore.get('attached').placement;
      writeFileSync(path.join(worktreePath, 'README.md'), 'owner edit\n');
      const closed = await request(ctx.app).post(`${base}/runs/${runId}/cleanup`);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({ provisioningState: 'closed', worktree: { path: worktreePath, state: 'removal_blocked' } });
      expect(readFileSync(path.join(worktreePath, 'README.md'), 'utf8')).toBe('owner edit\n');
      expect((await ctx.post()).status).toBe(409);
    });

    it('leaves a created task to its own lifecycle and clears only managed files', async () => {
      const ctx = await attachedSetup({ routerDeps: { publishAttachments: failingOnce() } });
      const { runId } = (await ctx.post({ newTask: { title: 'Login' } })).body.reservation;
      const [task] = ctx.taskStore.list();
      const notes = path.join(task.worktreePath, `.codedeck/runs/${runId.slice(0, 8)}`);
      mkdirSync(path.join(notes, 'attachments'), { recursive: true });
      writeFileSync(path.join(notes, 'keep.md'), 'not managed');
      const closed = await request(ctx.app).post(`${base}/runs/${runId}/cleanup`);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject({ taskId: task.id, worktree: { path: task.worktreePath, state: 'external' } });
      expect(ctx.taskStore.get(task.id)).not.toBeNull();
      expect(readdirSync(notes)).toEqual(['keep.md']);
    });

    it('refuses Close while the start is still provisioning', async () => {
      const paused = pausedPublisher();
      const ctx = await attachedSetup({ routerDeps: { publishAttachments: paused.publishAttachments } });
      const first = ctx.post().then(response => response);
      await paused.entered;
      const { runId } = ctx.requestStore.get('attached');
      const refused = await request(ctx.app).post(`${base}/runs/${runId}/cleanup`);
      expect(refused.status).toBe(409);
      paused.release();
      expect((await first).status).toBe(201);
      expect(ctx.requestStore.get('attached').provisioningState).toBe('published');
    });
  });
});

it('reserves a candidate in the run insert transaction and replays without another slot', async () => {
  let db, candidate, backup;
  const reserve = vi.fn(context => {
    expect(db.inTransaction).toBe(true);
    expect(context).toMatchObject({ roles: ['Reviewer'], mixed: false, project: 'Demo', workflowRevision: 1 });
    expect(context.configuration[1].fallbackAgent).toEqual({ id: backup.id, name: backup.name, agentRevision: 1 });
    return { trialId, role: 'Reviewer', agent: candidate };
  });
  const trialId = randomUUID();
  let team;
  const teamStore = { get: id => id === team.id ? team : null, list: () => [team] };
  const ctx = await setup({ routerDeps: { teamStore, teamScoring: { trials: { reserve } } } });
  db = ctx.db;
  const { agent } = await seedReady(ctx);
  candidate = { ...agent, launchCommand: 'command codex --model m -c model_reasoning_effort="medium"' };
  backup = ctx.agentStore.create(agentBody({ name: 'Review backup' }));
  team = { id: randomUUID(), name: 'Correctors', revision: 1, members: [
    { role: 'Reviewer', agentId: agent.id, fallbackAgentId: backup.id },
  ] };
  const workflow = ctx.workflowStore.create({ name: 'Validate', agentsDecide: false, nodes: [node(agent.id, {role: 'Reviewer'})] });
  const body = { project: 'Demo', requestId: 'reserve', workflowId: workflow.id, input: 'fix', teamId: team.id };
  const run = (await request(ctx.app).post(base + '/runs').send(body).expect(201)).body;
  expect(ctx.runStore.get(run.id).definition.steps.at(-1).agent.launchCommand).toBe(candidate.launchCommand);
  expect(ctx.runStore.get(run.id).definition.steps.at(-1).agent).not.toHaveProperty('fallbackAgent');
  expect(run.steps.at(-1)).toMatchObject({ agentSource: 'trial' });
  expect(run.steps.at(-1)).not.toHaveProperty('fallbackAgent');
  expect(ctx.runStore.attribution(run.id)).toMatchObject({ trialId, mixed: false, configuration: [
    {source: 'setup'}, {source: 'trial', model: 'm', effort: 'medium', agentRevision: agent.revision}
  ]});
  await request(ctx.app).post(base + '/runs').send(body).expect(200);
  expect(reserve).toHaveBeenCalledTimes(1);
});

it('measures five trial deliveries through the normal run launcher, then adopts only for the selected team', async () => {
  let time = Date.parse('2026-11-20T12:00:00.000Z');
  const now = () => new Date(time).toISOString();
  const teamScoring = {};
  const ctx = await setup({ runClock: now, routerDeps: { teamScoring } });
  const teams = createTeamStore(ctx.db);
  const stores = { db:ctx.db, runs:ctx.runStore, teams, notes:ctx.noteStore, answers:ctx.answerStore,
    reviews:ctx.reviewStore, now };
  const improvements = createImprovements({...stores, tasks:ctx.taskStore, decisions:ctx.decisionStore,
    workflows:ctx.workflowStore, settings:()=>null, agentStore:ctx.agentStore, generate:vi.fn()});
  Object.assign(teamScoring, createTeamObservations({...stores,improvements}));
  teamScoring.trials = createTeamTrials({db:ctx.db, teams, agents:ctx.agentStore, workflows:ctx.workflowStore,
    observations:teamScoring.observations, now});
  const {agent} = await seedReady(ctx);
  const high = 'command codex --model m -c model_reasoning_effort="high"';
  const medium = 'command codex --model m -c model_reasoning_effort="medium"';
  ctx.agentStore.update(agent.id, {...agentBody({launchCommand:'command codex --model m'}), revision:agent.revision});
  const members = [{role:'Fix',agentId:agent.id,effort:'high'}];
  const team = teams.create({name:'Trial team',members}), other = teams.create({name:'Other team',members});
  const workflow = ctx.workflowStore.create({name:'Repair', agentsDecide:false, nodes:[node(agent.id,{role:'Fix'})]});
  const start = async selected => {
    const response = await request(ctx.app).post(base+'/runs').send({requestId:randomUUID(),teamId:selected.id,
      workflowId:workflow.id,project:'Demo',input:'Fix rotation'}).expect(201);
    return ctx.runStore.get(response.body.id);
  };
  const dashboard = base+'/improvements/teams';
  async function deliver(run, ms) {
    for (const index of [0,1]) {
      const progress = ctx.runStore.get(run.id).steps.map((s,i) => i===index
        ? {...s,status:'running',attempt:1,sessionId:'Demo-'+(i+1)} : {...s,status:'complete'});
      ctx.runStore.recordAttempt(ctx.runStore.update(run.id,{currentStepIndex:index,status:'running',steps:progress}));
      time += index === 0 ? 100 : ms;
    }
    const latest = ctx.runStore.get(run.id);
    ctx.runStore.update(run.id,{status:'complete',finishedAt:now(),steps:latest.steps.map(s=>({...s,status:'complete'}))});
    await improvements.tick();
    const details = (await request(ctx.app).get(dashboard+'/runs/'+run.id).expect(200)).body;
    await request(ctx.app).post(dashboard+'/runs/'+run.id+'/corrections').send({revision:0,signature:details.signature,
      text:'Fix rotation',verdict:'met',reason:'Verified rotation on the device.'}).expect(200);
    time += 1000;
  }
  for (let i=0;i<3;i++) await deliver(await start(team), 900);
  teamScoring.trials.refresh();
  const pending = (await request(ctx.app).get(dashboard+'/trials').expect(200)).body.data[0];
  const decision = dashboard+'/trials/'+pending.id+'/decision';
  await request(ctx.app).post(decision).send({action:'start',revision:pending.revision}).expect(200);
  for (let i=0;i<3;i++) {
    const run = await start(team);
    expect(run.definition.steps[1].agent.launchCommand).toBe(medium);
    await deliver(run, 400);
  }
  expect((await start(team)).definition.steps[1].agent.launchCommand).toBe(high);
  const measured = (await request(ctx.app).get(dashboard+'/trials').expect(200)).body.data[0];
  expect(measured).toMatchObject({status:'measured', comparison:{verdict:'helped'}});
  await request(ctx.app).post(decision).send({action:'adopt',revision:measured.revision}).expect(200);
  const later = await start(team);
  expect(later.definition.steps[1].agent.launchCommand).toBe(medium);
  expect(ctx.runStore.attribution(later.id)).toMatchObject({trialId:null,teamRevision:2});
  expect((await start(other)).definition.steps[1].agent.launchCommand).toBe(high);
});

it('refuses a selected team when none of its roles staff the workflow', async () => {
  const ctx=await setup();
  const {agent,workflow}=await seedReady(ctx);
  const team=createTeamStore(ctx.db).create({name:'Unused',members:[{role:'Review',agentId:agent.id}]});
  const response=await request(ctx.app).post(base+'/runs').send({requestId:'no-team-roles',teamId:team.id,
    workflowId:workflow.id,project:'Demo',input:'Fix rotation'}).expect(400);
  expect(response.body.errors).toContainEqual({ field: 'teamId', message: expect.stringContaining('Developer') });
  expect(ctx.runStore.list()).toEqual([]);
});

it('returns traced problem details for invalid team score queries and missing trial evidence', async () => {
  const {app} = await setup({routerDeps:{teamScoring:{
    runs:()=>[], detail:()=>{throw Object.assign(new Error('Team run evidence not found'),{status:404})},
  }}});
  const url=base+'/improvements/teams/runs';
  for (const [path,status] of [[url+'?sort=command,desc',400],[url+'/'+randomUUID(),404]]) {
    const response=await request(app).get(path);
    expect(response.status).toBe(status);
    expect(response.type).toBe('application/problem+json');
    expect(response.body).toMatchObject({status,traceId:response.headers['x-trace-id']});
    if(status===400) expect(response.body.errors).toEqual([expect.objectContaining({field:'sort'})]);
  }
});

it('omits disabled workflow stages and per-run disabledSteps while keeping loop targets aligned', async () => {
  const ctx = await setup();
  const { agent } = await seedReady(ctx);
  const workflow = (await request(ctx.app).post(base + '/workflows').send({
    name: 'Flexible build',
    agentsDecide: false,
    nodes: [
      { ...node(agent.id, { name: 'Requirements', prompt: 'Ask {input}' }), enabled: false },
      node(agent.id, { name: 'Specify', prompt: 'Specify {input}' }),
      node(agent.id, { name: 'Develop', prompt: 'Build {input}' }),
      node(agent.id, { name: 'Review', prompt: 'Review {input}' }),
      node(agent.id, { name: 'Test', prompt: 'Test {input}', repeat: { mode: 'loop_back', to: 'Develop', max: 4 } }),
    ],
  }).expect(201)).body;

  expect(workflow.nodes[0].enabled).toBe(false);

  // Starting without disabledSteps skips nodes disabled on the workflow and adjusts loop toStepIndex.
  const defaultRun = (await request(ctx.app).post(base + '/runs').send({
    requestId: 'default-disabled',
    workflowId: workflow.id,
    project: 'Demo',
    input: 'feature',
  }).expect(201)).body;
  expect(defaultRun.steps.map(s => s.name)).toEqual(['Setup', 'Specify', 'Develop', 'Review', 'Test']);
  expect(defaultRun.steps[4].repeat).toEqual({ mode: 'loop_back', toStepIndex: 2, max: 4, noProgressRounds: 2 });

  // Starting with per-run disabledSteps skips the named steps for that run.
  const customRun = (await request(ctx.app).post(base + '/runs').send({
    requestId: 'custom-disabled',
    workflowId: workflow.id,
    project: 'Demo',
    input: 'feature',
    disabledSteps: ['Requirements', 'Review'],
  }).expect(201)).body;
  expect(customRun.steps.map(s => s.name)).toEqual(['Setup', 'Specify', 'Develop', 'Test']);
  expect(customRun.steps[3].repeat).toEqual({ mode: 'loop_back', toStepIndex: 2, max: 4, noProgressRounds: 2 });

  // Refuses disabling a loop target or unknown step name.
  await request(ctx.app).post(base + '/runs').send({
    requestId: 'bad-loop-disabled',
    workflowId: workflow.id,
    project: 'Demo',
    input: 'feature',
    disabledSteps: ['Develop'],
  }).expect(400);
  await request(ctx.app).post(base + '/runs').send({
    requestId: 'unknown-disabled',
    workflowId: workflow.id,
    project: 'Demo',
    input: 'feature',
    disabledSteps: ['Nonexistent'],
  }).expect(400);
});

it('assigns the UX and code review steps independently after a Quick change update and allows skipping UX', async () => {
  const ctx = await setup();
  const { agent } = await seedReady(ctx);
  const uxAgent = ctx.agentStore.create(agentBody({ name: 'UX specialist', launchCommand: 'review-tool --model visual' }));
  const uxStep = 'UX verification and fixes';
  const draft = buildTemplateDraft('quick-change');
  const previous = { ...draft, nodes: draft.nodes.map(step => step.name === uxStep ? { ...step, role: 'Tester' } : step) };
  const workflow = ctx.workflowStore.create(previous, {
    source: { kind: 'builtin', id: 'quick-change', version: 3, base: previous, updatedAt: null },
  });
  const team = createTeamStore(ctx.db).create({
    name: 'Quick change team',
    members: ['Analyst', 'Developer', 'Tester', 'Committer'].map(role => ({ role, agentId: agent.id })),
  });
  expect(ctx.workflowStore.applyBuiltinUpdates({ log: vi.fn() })).toEqual({ updated: ['Quick change'] });

  const body = { workflowId: workflow.id, teamId: team.id, project: 'Demo', input: 'Improve search suggestions' };
  const start = (requestId, options = {}) => request(ctx.app).post(`${base}/runs`).send({ ...body, requestId, ...options });
  const missing = await start('missing-ux-role').expect(400);
  expect(missing.body.errors).toContainEqual({ field: 'teamId', message: expect.stringContaining('UX Reviewer') });
  const skipped = await start('skip-ux', { disabledSteps: [uxStep] }).expect(201);
  expect(skipped.body.steps.map(step => step.name)).toEqual(['Setup', 'Scope', 'Develop', 'Review & Test', 'Commit']);
  expect(skipped.body.steps[3].repeat).toEqual({ mode: 'loop_back', toStepIndex: 2, max: 3, noProgressRounds: 2 });

  const staffed = createTeamStore(ctx.db).create({
    name: 'Team with UX review',
    members: [...team.members, { role: 'UX Reviewer', agentId: uxAgent.id }],
  });
  const { body: enabled } = await start('include-ux', { teamId: staffed.id }).expect(201);
  expect(enabled.steps.map(step => step.name)).toEqual(['Setup', 'Scope', 'Develop', uxStep, 'Review & Test', 'Commit']);
  expect(enabled.steps[4].repeat).toEqual({ mode: 'loop_back', toStepIndex: 2, max: 3, noProgressRounds: 2 });
  const [, , , ux, review] = ctx.runStore.get(enabled.id).definition.steps;
  expect(ux).toMatchObject({ name: uxStep, role: 'UX Reviewer', readOnly: false, agent: { id: uxAgent.id, launchCommand: uxAgent.launchCommand } });
  expect(review).toMatchObject({ name: 'Review & Test', role: 'Tester', agent: { id: agent.id, launchCommand: agent.launchCommand } });
});

describe('pipelines API — a closing Test loop needs a progress file with phases', () => {
  const SPEC = 'docs/specifications/rota-export-spec.md';
  const TODO = 'docs/todos/rota-export.md';

  /** A repository with a committed spec (no phases) and the committed todo that names it. */
  function repoWithSpecAndTodo({ todo = true } = {}) {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-phases-')));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'backend');
    mkdirSync(path.join(home, 'docs/specifications'), { recursive: true });
    mkdirSync(path.join(home, 'docs/todos'));
    const git = (...args) => execFileSync('git', ['-C', home, ...args], { encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    writeFileSync(path.join(home, SPEC), '# Rota export\n\n## 1. Goal\n\n## 2. Scope\n');
    if (todo) writeFileSync(path.join(home, TODO), `# Rota export\n\n**Spec**: \`${SPEC}\`\n\n## Phase 1: Export\n- [ ] Write it\n`);
    git('add', 'docs');
    git('commit', '-m', 'docs');
    return { home };
  }

  async function ready({ todo, nodes } = {}) {
    const repo = repoWithSpecAndTodo({ todo });
    const ctx = await setup({ repo: repo.home });
    const agent = ctx.agentStore.create(agentBody());
    staff(ctx, agent);
    ctx.settingsStore.update({ setupAgentId: agent.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });
    const workflow = ctx.workflowStore.create({ name: 'From spec', agentsDecide: true, progressFile: 'docs/{input}', nodes: nodes ?? [
      node(agent.id, { name: 'Develop', prompt: 'Build docs/{input}' }),
      node(agent.id, { name: 'Test', role: 'Tester', prompt: 'Test docs/{input}', repeat: { mode: 'loop_back', to: 'Develop', max: 8 } }),
    ] });
    return { ctx, agent, home: repo.home, body: { requestId: 'phases-boundary', workflowId: workflow.id, project: 'Demo' } };
  }

  it('refuses a spec with no phases and names the todo to type instead', async () => {
    const { ctx, body } = await ready();
    const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, input: 'specifications/rota-export-spec.md' });
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ field: 'input', message: `${SPEC} has no "## Phase N" sections, so this run could never finish: its closing Test step checks that every phase's tasks are ticked. ${TODO} names it as its spec: type todos/rota-export.md.` }]);
    expect(ctx.runStore.list()).toEqual([]);
    expect(ctx.engine.start).not.toHaveBeenCalled();
  });

  it('says to start with a phased todo when none names the file', async () => {
    const { ctx, body } = await ready({ todo: false });
    const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, input: 'specifications/rota-export-spec.md' });
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ field: 'input', message: `${SPEC} has no "## Phase N" sections, so this run could never finish: its closing Test step checks that every phase's tasks are ticked. Start it with the todo that lists the phases.` }]);
  });

  it('starts with the todo that has phases', async () => {
    const { ctx, body } = await ready();
    const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, input: 'todos/rota-export.md' });
    expect(response.status).toBe(201);
    expect(ctx.runStore.get(response.body.id).definition.progressFile).toBe(TODO);
  });

  it('reads the chosen worktree, untracked todos included, for an existing task', async () => {
    const { ctx, body, home } = await ready();
    const tree = path.join(path.dirname(home), 'worktrees', 'backend-rota');
    mkdirSync(path.dirname(tree));
    execFileSync('git', ['-C', home, 'worktree', 'add', '-q', '-b', 'feature/rota', tree], { encoding: 'utf8' });
    writeFileSync(path.join(tree, 'docs/todos/rota-export-2.md'), `# Again\n**Spec**: ${SPEC}\n\n## Phase 1: Export\n- [ ] Write it\n`);
    const task = await ctx.taskService.adoptWorktree({ project: 'Demo', worktreePath: tree });
    const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, taskId: task.id, input: 'specifications/rota-export-spec.md' });
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ field: 'input', message: `${SPEC} has no "## Phase N" sections, so this run could never finish: its closing Test step checks that every phase's tasks are ticked. docs/todos/rota-export-2.md and ${TODO} name it as their spec: type todos/rota-export-2.md or todos/rota-export.md.` }]);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('starts on a file without phases when a step before the loop may write them', async () => {
    const { ctx, body } = await ready({ nodes: [
      node('unused', { name: 'Plan', prompt: 'Plan docs/{input}' }),
      node('unused', { name: 'Develop', prompt: 'Build docs/{input}' }),
      node('unused', { name: 'Test', role: 'Tester', prompt: 'Test docs/{input}', repeat: { mode: 'loop_back', to: 'Develop', max: 8 } }),
    ] });
    const response = await request(ctx.app).post(`${base}/runs`).send({ ...body, input: 'specifications/rota-export-spec.md' });
    expect(response.status).toBe(201);
  });
});

describe('dependency preview', () => {
  async function scenario() {
    const ctx = await setup();
    const { team, workflow } = await seedReady(ctx);
    const intent = { requestId: 'preview-start', project: 'Demo', workflowId: workflow.id, teamId: team.id, input: 'Critical dependency: consumer schema' };
    const preview = (decisions = [], additions = [], query = '') => request(ctx.app).post(base+'/runs/preflight'+query).send({intent, decisions, additions});
    return {ctx,intent,preview};
  }
  it('A14 reports temporary source unavailability, releases the reservation and recovers on the same request', async () => {
    let available = false;
    const ctx = await setup({ routerDeps: {
      sourceIdentity: async () => {
        if (!available) throw new Error('private-source-name');
        return { head: 'a'.repeat(40), changes: 'b'.repeat(64) };
      },
    } });
    const { team, workflow } = await seedReady(ctx);
    const intent = { requestId: 'a14-recover', project: 'Demo', workflowId: workflow.id, teamId: team.id, input: 'Check totals' };
    const preview = () => request(ctx.app).post(base + '/runs/preflight').send({ intent, decisions: [], additions: [] });
    const start = () => request(ctx.app).post(base + '/runs').send(intent);
    for (const res of [await preview(), await start()]) {
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ instance: res.body.path, traceId: res.headers['x-trace-id'] });
      expect(res.text).not.toContain('private-source-name');
    }
    expect(ctx.scheduled).toHaveLength(0);
    expect(ctx.runStore.list()).toHaveLength(0);
    available = true;
    expect((await preview()).body.ready).toBe(true);
    await start().expect(201);
    await start().expect(200);
    expect(ctx.scheduled).toHaveLength(1);
  });
  it('withholds autonomous programmatic launches until an owner decides', async () => {
    const {ctx,intent} = await scenario();
    const agent = ctx.agentStore.list()[0];
    const workflow = ctx.workflowStore.create({name:'Autonomous',agentsDecide:true,nodes:[node(agent.id)]});
    await expect(ctx.router().startRun({...intent,workflowId:workflow.id})).rejects.toMatchObject({status:409});
    expect(ctx.scheduled).toEqual([]);
    expect(ctx.runStore.list()).toEqual([]);
  });

  it('blocks unreviewed starts before dispatch and pages across all critical checks', async () => {
    const {ctx,intent,preview} = await scenario();
    const response = await preview([], ['device'], '?size=1&page=1');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ready:false,pendingCount:2,page:{currentPage:1,totalElements:2}});
    expect(response.body.data).toHaveLength(1);
    expect((await request(ctx.app).post(base+'/runs').send(intent)).status).toBe(409);
    expect(ctx.runStore.list()).toEqual([]);
    expect(ctx.scheduled).toEqual([]);
  });
  it('binds owner choices to the snapshot, refuses stale input and replays exactly once', async () => {
    const {ctx,intent,preview} = await scenario();
    const first = await preview();
    expect(first.status).toBe(200);
    const decisions = [{id:first.body.data[0].id,action:'defer',reason:'device offline',value:'owner checks later'}];
    const approved = await preview(decisions);
    expect(approved.body.ready).toBe(true);
    const preflight = {digest:approved.body.digest,decisions,additions:[]};
    const start = body => request(ctx.app).post(base+'/runs').set({Origin:'http://localhost','Sec-Fetch-Site':'same-origin'}).send(body);
    expect((await start({...intent,requestId:'other-id',input:'changed',preflight})).status).toBe(409);
    const results = await Promise.all([start({...intent,preflight}),start({...intent,preflight})]);
    expect(results.map(r=>r.status).sort()).toEqual([200,201]);
    expect(ctx.scheduled).toHaveLength(1);
    const snapshot = ctx.db.prepare('SELECT digest,body FROM quality_snapshots').get();
    expect(snapshot.digest).toBe(preflight.digest);
    expect(JSON.parse(snapshot.body).decisions).toEqual(decisions);
    expect((await start({...intent,preflight:{...preflight,decisions:[]}})).status).toBe(409);
  });
  it('invalidates a decision when the step assignment changes', async () => {
    const {ctx, intent, preview} = await scenario();
    const dependency = (await preview()).body.data[0];
    const decisions = [{id:dependency.id,action:'replace',reason:'offline',value:'Compare the fixture'}];
    const {body} = await preview(decisions);
    const changed = await request(ctx.app).post(base+'/runs').set({Origin:'http://localhost','Sec-Fetch-Site':'same-origin'}).send({
      ...intent, stepOverrides:{Develop:ctx.agentStore.list()[0].id},
      preflight:{digest:body.digest, decisions, additions:[]},
    });
    expect(changed.status).toBe(409);
    expect(ctx.scheduled).toEqual([]);
  });
  it('reports invalid queries, fields and decisions with a trace',async()=>{
    const {preview}=await scenario();
    for(const r of [await preview([],[],'?sort=bad,desc'),await preview([{}]),await preview([],[''])]){
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({traceId:expect.any(String),errors:expect.any(Array)});
    }
  });
});

it.each([
  ['Conduit d443648c', {Plan:'review-v1',Develop:'review-v1'}, ['UX verification and fixes']],
  ['Sentinel 9addeba3', {Develop:'review-v1'}, []],
  ['trade-relay 87ab8616', {}, []],
])('pins the dedicated verification role despite earlier mappings in %s',async (run,verificationRoles,disabledSteps)=>{
  const ctx = await setup();
  const { agent } = await seedReady(ctx);
  const workflow = ctx.workflowStore.create({name:'Delivery',agentsDecide:false,nodes:[
    ...(verificationRoles.Plan ? [node(agent.id,{name:'Plan',role:'Planner'})] : []),
    node(agent.id),
    node(agent.id,{name:'Review',role:'Reviewer'}),
    node(agent.id,{name:'UX verification and fixes',role:'UX Reviewer'}),
    node(agent.id,{name:'Test',role:'Tester',repeat:{mode:'loop_back',to:'Develop',max:3}}),
  ]});
  const start = overrides => request(ctx.app).post(base+'/runs').send({
    requestId:'dedicated-review',workflowId:workflow.id,project:'Demo',input:'Report',verificationRoles,disabledSteps,...overrides,
  });
  const result = await start({}).expect(201);
  const {definition} = ctx.runStore.get(result.body.id);
  expect(definition.steps.filter(s=>s.reviewCapability).map(s=>s.name)).toEqual(['Review']);
  expect(definition.steps.find(s=>s.name==='Review').reviewCapability).toBe('independent');
  expect(definition.steps.at(-1)).toMatchObject({testCapability:'test-v1',suiteCapability:'changed-repositories-v1'});
  expect(definition.closureCapability).toBe('delivery-v1');

  const disabled = await start({requestId:'disabled-review',disabledSteps:[...disabledSteps,'Review']}).expect(201);
  const steps = ctx.runStore.get(disabled.body.id).definition.steps;
  expect(steps.filter(s=>s.reviewCapability).map(s=>s.name)).toEqual([verificationRoles.Plan?'Plan':verificationRoles.Develop?'Develop':'Test']);
  expect(steps.at(-1).suiteCapability).toBe('changed-repositories-v1');
});

it('maps custom verification roles without changing assignments and binds them to replay', async () => {
  const ctx = await setup();
  const {agent} = await seedReady(ctx);
  const workflow = ctx.workflowStore.create({name:'Custom evidence',agentsDecide:false,nodes:[
    node(agent.id),node(agent.id,{name:'Revue'}),node(agent.id,{name:'Essai',repeat:{mode:'loop_back',to:'Develop',max:3}}),node(agent.id,{name:'Valider'})
  ]});
  const body = {requestId:'custom-proof',workflowId:workflow.id,project:'Demo',input:'Report'};
  const start = changes => request(ctx.app).post(base+'/runs').send({...body,...changes});
  for (const verificationRoles of [null,[],{'':'review-v1'},{Unknown:'review-v1'},{Revue:'skip'},{Essai:'review-v1'}]) {
    await start({verificationRoles}).expect(400);
  }
  const verificationRoles = {Revue:'review-v1',Valider:'commit-v1'};
  const first = await start({verificationRoles}).expect(201);
  const def = ctx.runStore.get(first.body.id).definition;
  expect(def.closureCapability).toBe('delivery-v1');
  expect(def.steps[2]).toMatchObject({role:'Developer',reviewCapability:'independent'});
  expect(def.steps[3].testCapability).toBe('test-v1');
  expect(def.steps[4].commitCapability).toBe('commit-v1');
  await start({}).expect(409);
  const implicit = await start({requestId:'implicit'}).expect(201);
  expect(ctx.runStore.get(implicit.body.id).definition.steps[3]).toMatchObject({reviewCapability:'combined',testCapability:'test-v1'});
});

it('refuses bypassing a verification loop by disabling it before commit',async()=>{
  const ctx = await setup();
  await seedReady(ctx);
  const workflow = ctx.workflowStore.create(buildTemplateDraft('quick-change'));
  await request(ctx.app).post(base+'/runs').send({requestId:'skip-proof',workflowId:workflow.id,project:'Demo',input:'Report',disabledSteps:['Review & Test']}).expect(400);
});

it('refuses to launch a direct delivery with its closing loop disabled',async()=>{
  const ctx = await setup();
  await seedReady(ctx);
  const draft = buildTemplateDraft('quick-change');
  draft.nodes.pop();
  const workflow = ctx.workflowStore.create(draft);
  await request(ctx.app).post(base+'/runs').send({requestId:'skip-direct',workflowId:workflow.id,project:'Demo',input:'Report',disabledSteps:['Review & Test']}).expect(400);
});

describe('workflow improvement quality summaries', () => {
  const path = base + '/improvements/quality';
  const workflowId = randomUUID(), taskId = randomUUID();
  const at = '2026-12-16T10:00:00.000Z';
  const assessment = { status: 'waiting', reason: 'Waiting for a batch', proposalId: null, nextAt: null };
  const row = {
    workflowId, revision: 1, status: 'complete', at, assessment,
    learning: { taskId, candidate: null, urgent: [], repeated: 0 },
    finding: { quote: 'PRIVATE' },
  };
  it('pages across revisions, excludes private notes and scores only the delivered work', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    const outcomes = [
      { ...row, id: ids[2], revision: 2, status: 'stopped' },
      { ...row, id: ids[1] }, { ...row, id: ids[0] },
    ];
    const observed = {
      id: ids[0], at, status: 'complete', mixed: false, activeMs: null, elapsedMs: 3, steps: [],
      coverageComplete: true, evidenceRefs: ['note:1'],
      criteria: [{ id: 'check', text: 'PRIVATE outcome', verdict: 'met', evidenceRefs: ['note:1'] }],
    };
    const { app } = await setup({ routerDeps: {
      improvements: { outcomes: () => outcomes },
      teamScoring: { observations: () => [observed, { ...observed, id: ids[2], status: 'stopped' }] },
    } });
    const result = await request(app).get(path).query({ workflowId, taskId, size: 1, sort: 'completedAt,desc' }).expect(200);
    expect(result.body.page).toEqual({ currentPage: 0, size: 1, totalElements: 3, totalPages: 3, hasNextPage: true });
    expect(result.body.data).toMatchObject([{ id: ids[0], workflowId, taskId, assessment, completedAt: at,
      verdict: 'met', coverageComplete: true, scores: { met: 1, total: 1 }, confirmedLinkCount: null }]);
    expect(result.text).not.toContain('PRIVATE');
    const last = await request(app).get(path).query({ size: 1, page: 2 }).expect(200);
    expect(last.body.data).toMatchObject([{ id: ids[2], verdict: null, scores: null, coverageComplete: null }]);
    expect((await request(app).get(path).query({ revision: 1, verdict: 'met' })).body.data).toEqual(result.body.data);
    for (const filter of [{ taskId: randomUUID() }, { workflowId: randomUUID() }, { revision: 3 },
      { verdict: 'missed' }, { page: 100000, size: 100 }, { revision: Number.MAX_SAFE_INTEGER }]) {
      expect((await request(app).get(path).query(filter).expect(200)).body.data).toEqual([]);
    }
  });
  it('reports all invalid fields in one traced problem without echoing their values', async () => {
    const { app } = await setup({ routerDeps: { improvements: { outcomes: () => [] } } });
    for (const invalid of [
      { workflowId: 'PRIVATE', taskId: '', revision: 0, verdict: '<script>PRIVATE', page: -1, size: 101, sort: 'constructor,asc', other: 'x' },
      { page: 100001, size: 0, revision: '9007199254740992' },
      { page: '', size: '1.5', revision: '1e1' },
      { size: ['1', '2'], sort: 'completedAt,down' },
    ]) {
      const res = await request(app).get(path).query(invalid).expect(400);
      expect(res.body).toMatchObject({ traceId: expect.any(String), status: 400, detail: expect.any(String), instance: path });
      expect(res.body.errors.map(e => e.field).sort()).toEqual(Object.keys(invalid).sort());
      expect(res.text).not.toContain('PRIVATE');
    }
  });
  it('returns a safe unavailable problem until team scoring is mounted', async () => {
    const { app } = await setup({ routerDeps: { improvements: { outcomes: () => [] } } });
    expect((await request(app).get(path).expect(503)).body.traceId).toBeTruthy();
  });
});

describe('A12 quality links API', () => {
  const quality = base + '/improvements/quality',
    path = quality + '/links';
  const originRun = randomUUID(),
    sourceRun = randomUUID(),
    workflowId = randomUUID();
  const body = {
    action: 'propose',
    operationId: randomUUID(),
    originRun,
    sourceRun,
    expectedRevision: 0,
    candidateDigest: 'a'.repeat(64),
    findingKey: 'schema',
    checkId: 'R1',
    reason: 'Later review',
    proof: 'Reproduced on original',
    severity: 'high',
    failure: 'Rejected report',
    phase: null,
    risk: null,
    cause: null,
    prevention: null,
  };
  const at = '2025-01-01T00:00:00.000Z';
  const record = {
    ...body,
    id: body.operationId,
    createdAt: '2025-01-02T00:00:00.000Z',
    revision: 1,
    status: 'proposed',
  };
  const matches = [{ originRun, candidateDigest: body.candidateDigest, reason: 'Same task', checks: ['R1'] }];
  const post = (app) =>
    request(app).post(path).set('Origin', 'http://localhost:43000').set('Sec-Fetch-Site', 'same-origin');
  async function fixture() {
    const links = {
      write: vi.fn(() => ({ record, replay: false })),
      active: () => [],
      history: () => [record],
      candidates: () => matches,
      applicable: () => false,
    };
    const outcomes = () => [
      {
        id: originRun,
        workflowId,
        revision: 1,
        at,
        elapsedMs: 10,
        status: 'complete',
        assessment: { status: 'waiting' },
        learning: null,
      },
    ];
    const { app } = await setup({
      routerDeps: {
        links,
        improvements: { outcomes, calls: () => [], isDelivery: () => true },
        teamScoring: { observations: () => [] },
      },
    });
    return { app, links };
  }
  it('requires the owner browser path, returns creation or replay, maps conflicts and rejects forged fields', async () => {
    const { app, links } = await fixture();
    await request(app).post(path).send(body).expect(403);
    await post(app).set('Sec-Fetch-Site', 'cross-site').send(body).expect(403);
    const bad = await post(app)
      .send({ ...body, actor: 'owner', originRun: 'bad', proof: '', expectedRevision: -1 })
      .expect(400);
    expect(bad.body.errors.map((x) => x.field)).toEqual(
      expect.arrayContaining(['actor', 'originRun', 'proof', 'expectedRevision']),
    );
    expect(links.write).not.toHaveBeenCalled();
    expect((await post(app).send(body).expect(201)).body).toEqual(record);
    links.write.mockReturnValueOnce({ record, replay: true });
    await post(app).send(body).expect(200);
    for (const status of [404, 409, 503, 500]) {
      links.write.mockImplementationOnce(() => {
        throw Object.assign(new Error('PRIVATE'), { status });
      });
      const res = await post(app).send(body).expect(status);
      expect(res.body).toMatchObject({ status, traceId: expect.any(String), instance: path });
      expect(res.text).not.toContain('PRIVATE');
    }
  });
  it('rejects malformed, oversized, null or invalid requests and collects invalid query fields', async () => {
    const { app, links } = await fixture();
    for (const payload of ['{', 'null', '[]', '{}']) {
      const res = await post(app).type('json').send(payload).expect(400);
      expect(res.body).toMatchObject({
        instance: path,
        errors: expect.any(Array),
        traceId: expect.any(String),
      });
    }
    await post(app)
      .send({ ...body, proof: 'x'.repeat(530000) })
      .expect(413);
    await post(app).query({ actor: 'owner' }).send(body).expect(400);
    expect(links.write).not.toHaveBeenCalled();
    const bad = await request(app)
      .get(path)
      .query({ sourceRun: '?', originRun: 1, status: 'x', size: 101, page: -1, sort: 'unknown,asc' })
      .expect(400);
    expect(bad.body.errors).toHaveLength(6);
    for (const windowDays of [0, 366, 1.1, 'x'])
      await request(app).get(quality).query({ windowDays }).expect(400);
  });
  it('pages history, matches only eligible origins and reports the sample and observation window', async () => {
    const { app } = await fixture();
    const { body: page } = await request(app)
      .get(path)
      .query({ sourceRun, originRun, status: 'proposed', size: 1, sort: 'createdAt,asc' })
      .expect(200);
    expect(page.gaps).toEqual([record.id]);
    expect(page).toMatchObject({
      data: [record],
      page: { currentPage: 0, totalElements: 1, size: 1, hasNextPage: false },
    });
    expect((await request(app).get(path).query({ status: 'confirmed' }).expect(200)).body.data).toEqual([]);
    const result = await request(app).get(quality).query({ sourceRun }).expect(200);
    expect(result.body.data[0]).toMatchObject({ match: matches[0], confirmedLinkCount: 0 });
    for (const windowDays of [1, 365]) {
      const res = await request(app).get(quality).query({ workflowId, revision: 1, windowDays }).expect(200);
      expect(res.body.metrics).toMatchObject({ windowDays, deliveries: 1, affected: 0 });
    }
  });
});

it('A12 HTTP preserves both sources, rolls back a failed projection, and counts only the first confirmation', async () => {
  const { createQualityLinks } = await import('../pipelines/quality-links.js');
  const path = base + '/improvements/quality';
  const id = randomUUID(),
    workflowId = randomUUID(),
    taskId = randomUUID(),
    snapshotId = randomUUID();
  const origin = {
    id,
    status: 'complete',
    finishedAt: '2025-01-01T00:00:00.000Z',
    taskId,
    workflowId,
    purpose: 'work',
    project: 'X',
    input: 'deliver',
    definition: { closureCapability: 'delivery-v1' },
  };
  const sources = ['report-v1', 'delivery-v1'].map((closureCapability) => ({
    ...origin,
    id: randomUUID(),
    definition: { closureCapability },
    finishedAt: '2025-01-02T00:00:00.000Z',
  }));
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  db.exec('CREATE TABLE pipeline_runs(id TEXT PRIMARY KEY)');
  for (const row of [origin, ...sources]) db.prepare('INSERT INTO pipeline_runs VALUES(?)').run(row.id);
  const candidateDigest = 'a'.repeat(64);
  const history = {
    snapshots: [{ id: snapshotId, body: { requirements: [{ id: 'R1' }] } }],
    events: [
      {
        kind: 'closure',
        snapshotId,
        body: { stage: 'completion', status: 'verified', deferrals: [], candidateDigest },
      },
    ],
    corruptRecords: [],
  };
  const runs = {
    list: () => [origin, ...sources],
    get: (key) => [origin, ...sources].find((r) => r.id === key),
    quality: { readRunHistory: () => history },
  };
  let fail = true;
  const onChange = vi.fn(() => {
    if (fail) throw new Error('projection failed');
  });
  const links = createQualityLinks({ db, runs, onChange, now: () => '2025-01-03T12:00:00.000Z' });
  const improvements = {
    outcomes: () => [
      {
        id,
        workflowId,
        revision: 1,
        at: origin.finishedAt,
        status: 'complete',
        elapsedMs: 25,
        assessment: { status: 'waiting' },
      },
    ],
    calls: () => [],
    isDelivery: () => true,
  };
  const { app } = await setup({
    routerDeps: { links, improvements, teamScoring: { observations: () => [] } },
  });
  const write = (i, action, expectedRevision, operationId = randomUUID()) =>
    request(app)
      .post(path + '/links')
      .set('Origin', 'http://localhost:43000')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({
        originRun: id,
        sourceRun: sources[i].id,
        operationId,
        expectedRevision,
        action,
        candidateDigest,
        checkId: 'R1',
        findingKey: 'schema',
        reason: 'review',
        proof: 'original rejected report',
        severity: 'high',
        failure: 'report failed',
        phase: null,
        risk: null,
        cause: null,
        prevention: null,
      });
  await write(0, 'propose', 0).expect(201);
  await write(0, 'confirm', 1).expect(500);
  expect(links.history()).toHaveLength(1);
  fail = false;
  const op = randomUUID();
  await write(0, 'confirm', 1, op).expect(201);
  await write(0, 'confirm', 1, op).expect(200);
  await write(0, 'confirm', 1).expect(409);
  await write(1, 'propose', 0).expect(201);
  await write(1, 'confirm', 1).expect(201);
  const summary = async () => (await request(app).get(path).query({ windowDays: 30 }).expect(200)).body;
  expect(await summary()).toMatchObject({
    data: [{ confirmedLinkCount: 1 }],
    metrics: { deliveries: 1, escapes: 1, affected: 1 },
  });
  await write(0, 'retract', 2).expect(201);
  expect((await summary()).metrics.escapes).toBe(1);
  await write(1, 'retract', 2).expect(201);
  expect((await summary()).metrics.escapes).toBe(0);
  expect(onChange).toHaveBeenCalledTimes(3);
  expect(
    (
      await request(app)
        .get(path + '/links')
        .expect(200)
    ).body.data,
  ).toHaveLength(6);
});

describe('A13 reviewer benchmark API', () => {
  const path = base + '/improvements/quality/benchmarks';
  const evaluation = randomUUID();
  const owner = { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' };
  const workflow = { expected: 'proofGap', current: 'ordinary', candidate: 'proofGap' };
  const delivery = { expected: 'missed', current: 'met', candidate: 'missed' };
  const rows = ['c', 'a', 'b'].map((id) => ({
    id,
    class: id === 'b' ? 'control' : 'A04',
    workflow,
    delivery,
    checkId: 'contract',
    evidence: 'Replayed consumer',
    rubricVersion: 1,
    candidateVersion: 2,
  }));
  it('paginates by case ID within the selected evaluation and optional class across concurrent reads', async () => {
    const benchmarkRows = vi.fn(() => rows);
    const { app } = await setup({ routerDeps: { improvements: { benchmarkRows } } });
    const [a, b] = await Promise.all(
      [0, 1].map((page) =>
        request(app).get(path).query({ evaluation, class: 'A04', size: 1, page }).expect(200),
      ),
    );
    expect(a.body).toEqual({
      data: [rows[1]],
      page: { currentPage: 0, size: 1, totalElements: 2, totalPages: 2, hasNextPage: true },
    });
    expect(b.body.data).toEqual([rows[0]]);
    expect(b.body.page.hasNextPage).toBe(false);
    const all = await request(app).get(path).query({ evaluation, sort: 'id,desc', size: 100 }).expect(200);
    expect(all.body.data.map((r) => r.id)).toEqual(['c', 'b', 'a']);
    expect(benchmarkRows).toHaveBeenCalledWith(evaluation);
    for (const group of ['A05', 'A06', 'A07', 'unknown', 'control']) {
      const result = await request(app).get(path).query({ evaluation, class: group }).expect(200);
      expect(result.body.data).toEqual(rows.filter((row) => row.class === group));
      expect(result.body.page.size).toBe(20);
    }
  });
  it('rejects invalid benchmark queries before accessing history with a traced validation problem', async () => {
    const benchmarkRows = vi.fn();
    const { app } = await setup({ routerDeps: { improvements: { benchmarkRows } } });
    for (const query of [
      {},
      { evaluation: '' },
      { evaluation: [evaluation, evaluation] },
      { evaluation: 'not-a-uuid' },
      { evaluation, class: '../../' },
      { evaluation, class: '' },
      { evaluation, sort: 'evidence,asc' },
      { evaluation, page: -1 },
      { evaluation, size: 101 },
      { evaluation, extra: 'unknown' },
    ]) {
      const result = await request(app).get(path).query(query).expect(400);
      expect(result.type).toBe('application/problem+json');
      expect(result.body).toMatchObject({
        status: 400,
        instance: path,
        traceId: expect.any(String),
        errors: [expect.objectContaining({ field: expect.any(String) })],
      });
    }
    expect(benchmarkRows).not.toHaveBeenCalled();
  });
  it('returns safe missing and unavailable problems and permits recovery', async () => {
    const benchmarkRows = vi.fn(() => []);
    for (const status of [404, 503])
      benchmarkRows.mockImplementationOnce(() => {
        throw Object.assign(new Error('private data'), { status });
      });
    const { app } = await setup({ routerDeps: { improvements: { benchmarkRows } } });
    for (const status of [404, 503]) {
      const result = await request(app).get(path).query({ evaluation }).expect(status);
      expect(result.body).toMatchObject({ status, instance: path, traceId: expect.any(String) });
      expect(result.text).not.toContain('private data');
    }
    await request(app).get(path).query({ evaluation }).expect(200);
  });
  it('requires owner browser provenance for spending and passes server-derived provenance for adoption', async () => {
    const evaluate = vi.fn(() => ({ passed: true }));
    const decide = vi.fn((id, body, trusted) => {
      if (!trusted) throw Object.assign(new Error('forbidden'), { status: 403 });
      return { id };
    });
    const { app } = await setup({ routerDeps: { improvements: { evaluate, decide } } });
    const proposal = base + '/improvements/proposals/' + randomUUID();
    for (const headers of [
      {},
      { Origin: owner.Origin },
      { 'Sec-Fetch-Site': 'same-origin' },
      { ...owner, 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      for (const [action, body] of [
        ['evaluation', {}],
        ['decision', { action: 'approve' }],
      ]) {
        const instance = proposal + '/' + action;
        const result = await request(app).post(instance).set(headers).send(body).expect(403);
        expect(result.body).toMatchObject({ instance, status: 403, traceId: expect.any(String) });
      }
    }
    expect(evaluate).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledWith(expect.any(String), { action: 'approve' }, false);
    await request(app)
      .post(proposal + '/evaluation')
      .set(owner)
      .send({})
      .expect(200);
    await request(app)
      .post(proposal + '/decision')
      .set(owner)
      .send({ action: 'approve' })
      .expect(200);
    expect(decide).toHaveBeenLastCalledWith(expect.any(String), { action: 'approve' }, true);
  });
});

it('A13 excludes benchmark calls from delivery cost but keeps them visible in accounting', async () => {
  const calls = vi.fn(() => []);
  const { app } = await setup({
    routerDeps: {
      improvements: { calls, outcomes: () => [] },
      links: { history: () => [] },
      teamScoring: { observations: () => [] },
    },
  });
  await request(app)
    .get(base + '/improvements/quality?windowDays=30')
    .expect(200);
  expect(calls).toHaveBeenCalledWith({ excludeBenchmarks: true });
  await request(app)
    .get(base + '/improvements/calls')
    .expect(200);
  expect(calls).toHaveBeenLastCalledWith();
});

describe('A09 explicit built-in update', () => {
  // `edited` names the field the owner changed in their copy: 'description', 'prompt', or null for none.
  async function fixture(edited = null) {
    const ctx = await setup();
    const draft = buildTemplateDraft('quick-change');
    const previous = {
      ...draft,
      nodes: draft.nodes.map((n, i) => (i === 0 ? { ...n, prompt: 'Old instructions' } : n)),
    };
    const saved = ctx.workflowStore.create(
      {
        ...previous,
        name: 'My saved copy',
        description: edited === 'description' ? 'Owner description' : previous.description,
        nodes: previous.nodes.map((n, i) => (edited === 'prompt' && i === 1 ? { ...n, prompt: n.prompt + ' Also run my smoke check.' } : n)),
      },
      { source: { kind: 'builtin', id: 'quick-change', version: 1, base: previous, updatedAt: null } },
    );
    const path = base + '/workflows/' + saved.id + '/builtin-update';
    const send = (body) =>
      request(ctx.app)
        .post(path)
        .set('Origin', 'http://localhost')
        .set('Sec-Fetch-Site', 'same-origin')
        .send(body);
    return { ...ctx, path, saved, send };
  }
  it('keeps updates out of startup', async () => {
    const { readFileSync } = await import('node:fs');
    expect(
      readFileSync(new URL('../index.js', import.meta.url), 'utf8').includes(
        'pipelineWorkflowStore.applyBuiltinUpdates(',
      ),
    ).toBe(false);
  });
  it('shows changed fields and applies only once after owner approval', async () => {
    const { app, path, send, saved, workflowStore } = await fixture();
    const { body } = await request(app).get(path).expect(200);
    expect(body).toMatchObject({
      revision: saved.revision,
      version: expect.any(Number),
      conflict: null,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(body.changes).toContainEqual({
      field: expect.stringMatching(/prompt/),
      before: 'Old instructions',
      after: expect.any(String),
    });
    expect(workflowStore.get(saved.id)).toEqual(saved);
    const decision = { digest: body.digest };
    await request(app).post(path).send(decision).expect(403);
    const invalid = await send({ digest: 'bad', other: true }).expect(400);
    expect(invalid.body).toMatchObject({ instance: path, traceId: expect.any(String) });
    expect(invalid.body.errors).toHaveLength(2);
    await send({ digest: 'f'.repeat(64) }).expect(409);
    const results = await Promise.all([send(decision), send(decision)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 200).body).toEqual({
      revision: saved.revision + 1,
      version: body.version,
    });
    expect(workflowStore.get(saved.id)).toMatchObject({
      name: saved.name,
      revision: saved.revision + 1,
      source: { version: body.version },
    });
  });
  it('rejects missing workflows, unsupported queries and unknown baselines', async () => {
    const { app, path, send, saved, db } = await fixture();
    await request(app)
      .get(base + '/workflows/invalid/builtin-update')
      .expect(404);
    await request(app)
      .get(path + '?force=true')
      .expect(400);
    await send({}).expect(400);
    db.prepare('UPDATE pipeline_workflows SET source_base=NULL WHERE id=?').run(saved.id);
    const { body } = await request(app).get(path).expect(200);
    expect(body.conflict).toMatch(/baseline/i);
    await send({ digest: body.digest }).expect(409);
  });
  it.each(['description', 'prompt'])('refuses an edited baseline without overwriting custom settings (edited %s)', async (edited) => {
    const { app, path, send, saved, workflowStore } = await fixture(edited);
    const { body } = await request(app).get(path).expect(200);
    expect(body.conflict).toMatch(/edited/i);
    await send({ digest: body.digest }).expect(409);
    expect(workflowStore.get(saved.id)).toEqual(saved);
  });
});


describe('pipelines API — worktree continuation suggestions', () => {
  const url = `${base}/worktree-suggestions`;
  const HEAD = 'a'.repeat(40);
  const TODO = [
    '# Example work',
    '',
    '## Phase 1: First',
    '- [x] One',
    '## Phase 2: Next',
    '- [ ] Two',
    '',
  ].join('\n');

  function makeWorktree() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'codedeck-suggest-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, 'docs/todos'), { recursive: true });
    writeFileSync(path.join(root, 'docs/todos/example.md'), TODO);
    return root;
  }

  const candidate = (worktreePath, patch = {}) => ({
    path: worktreePath, name: path.basename(worktreePath), repository: 'codedeck', own: true,
    branch: 'feature/example', head: HEAD, uncommittedCount: 1, selectable: true, reason: null, ...patch,
  });

  async function suggestionFixture({ candidates = [] } = {}) {
    const listWorktreeCandidates = vi.fn(async () => candidates);
    const ctx = await setup({ taskService: {
      plan: vi.fn(async () => { throw new Error('unexpected plan'); }),
      createPlanned: vi.fn(async () => { throw new Error('unexpected create'); }),
      listWorktreeCandidates,
    } });
    const agent = ctx.agentStore.create(agentBody());
    const workflow = ctx.workflowStore.create({
      name: 'Build from spec', agentsDecide: false, progressFile: 'docs/{input}',
      nodes: [node(agent.id)], kind: 'build', description: '',
    });
    return { ...ctx, workflow, listWorktreeCandidates };
  }

  it('returns the matching workflow, input and phase progress for a selectable candidate', async () => {
    const root = makeWorktree();
    const ctx = await suggestionFixture({ candidates: [candidate(root)] });
    const response = await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: root });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      worktreePath: root,
      suggestions: [{
        workflowId: ctx.workflow.id,
        workflowName: 'Build from spec',
        input: 'todos/example.md',
        progressFile: 'docs/todos/example.md',
        modifiedAt: expect.any(String),
        progress: { phaseCount: 2, tasksDone: 1, tasksTotal: 2, phase: { number: 2, position: 2, title: 'Next' } },
      }],
    });
    expect(ctx.listWorktreeCandidates).toHaveBeenCalledWith('Demo', undefined);
  });

  it('accepts a worktree held by an open task, with the host checked', async () => {
    const root = makeWorktree();
    const ctx = await suggestionFixture({ candidates: [] });
    await ctx.taskStore.create({ id: '7a000000-0000-4000-8000-000000000001', project: 'Demo', title: 'Existing work',
      titleSource: 'owner', folder: null, repository: 'codedeck', repositoryPath: null, worktreePath: root,
      branch: 'feature/example', baseBranch: 'main', baseCommit: HEAD });
    const response = await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: root });
    expect(response.status).toBe(200);
    expect(response.body.suggestions[0]).toMatchObject({ input: 'todos/example.md', workflowId: ctx.workflow.id });
    const remote = await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: root, host: 'other' });
    expect(remote.status).toBe(404);
  });

  it('reports a listed worktree that cannot take a run without guessing around it', async () => {
    const root = makeWorktree();
    const reason = { code: 'in_use', message: 'An open workflow run is already using it.' };
    const ctx = await suggestionFixture({ candidates: [candidate(root, { selectable: false, reason })] });
    const response = await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: root });
    expect(response.status).toBe(409);
    expect(response.body.detail).toBe(reason.message);
    expect(response.body.path).toBe(url);
  });

  it('returns no suggestions for a remote host and never reads local files there', async () => {
    const root = makeWorktree();
    const ctx = await suggestionFixture({ candidates: [candidate(root)] });
    const response = await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: root, host: 'other' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ worktreePath: root, suggestions: [] });
    expect(ctx.listWorktreeCandidates).toHaveBeenCalledWith('Demo', { host: 'other' });
  });

  it('refuses an unknown project, a folder that is not a worktree and invalid queries', async () => {
    const root = makeWorktree();
    const ctx = await suggestionFixture({ candidates: [] });
    expect((await request(ctx.app).get(url).query({ project: 'Missing', worktreePath: root })).status).toBe(404);
    expect((await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: root })).status).toBe(404);

    const missing = await request(ctx.app).get(url).query({ project: 'Demo' });
    expect(missing.status).toBe(400);
    expect(missing.body.errors).toContainEqual({ field: 'worktreePath', message: 'Use the absolute path of a worktree' });

    const relative = await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: 'docs/todos/example.md' });
    expect(relative.status).toBe(400);
    expect(relative.body.errors).toContainEqual({ field: 'worktreePath', message: 'Use the absolute path of a worktree' });

    const unknown = await request(ctx.app).get(url).query({ project: 'Demo', worktreePath: root, extra: 'yes' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.errors).toContainEqual({ field: 'extra', message: 'Unknown query field' });

    const repeated = await request(ctx.app).get(`${url}?project=Demo&project=Other&worktreePath=${encodeURIComponent(root)}`);
    expect(repeated.status).toBe(400);
    expect(repeated.body.errors).toContainEqual({ field: 'project', message: 'Use one value' });
  });
});

describe('pipelines API — workflow worktree matches', () => {
  const url = `${base}/worktree-matches`;
  const todo = 'docs/todos/example.md';
  const spec = 'docs/specifications/example-spec.md';
  const worktree = (root, branch, missing = false) => ({ path: root, head: 'a'.repeat(40), branch, missing });
  const expected = root => ({ path: root, progressFile: todo, input: 'todos/example.md' });

  async function fixture({ template = 'docs/{input}', routerDeps = {}, projectName = 'Demo' } = {}) {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'codedeck-matches-')));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'home');
    const detached = path.join(home, 'nested', 'app');
    const task = path.join(root, 'task');
    const other = path.join(root, 'other');
    function add(dir, file) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), '# Example');
    }
    const listed = [worktree(home, 'main'), worktree(detached, null), worktree(task, 'work'), worktree(root + '/gone', 'gone', true)];
    const listWorktrees = vi.fn(async ({ projectPath }) => projectPath === other ? [worktree(other, 'main')] : listed);
    const ctx = await setup({ routerDeps: { listWorktrees, ...routerDeps } });
    ctx.projects.set(projectName, { ...PROJECT, name: projectName, path: home, repositories: [{ name: 'other', path: other }] });
    const agent = ctx.agentStore.create(agentBody());
    const workflow = ctx.workflowStore.create({ name: 'Example', agentsDecide: false, progressFile: template, nodes: [node(agent.id)] });
    const get = (options = {}) => request(ctx.app).get(url).query({ project: projectName, workflowId: workflow.id, input: todo, ...options });
    return { ...ctx, get, workflow, root, home, detached, task, other, listed, listWorktrees, add };
  }

  it('matches exact todos in Main, an open task, a detached worktree and an additional repository, ordered and paged', async () => {
    const { get, add, root, detached, task, other, home, taskStore } = await fixture();
    for (const dir of [detached, task, other, home, root + '/gone']) add(dir, todo);
    taskStore.create({ id: randomUUID(), project: 'Demo', title: 'Example', titleSource: 'owner', folder: null,
      repository: 'home', repositoryPath: null, worktreePath: task, branch: 'work', baseBranch: 'main', baseCommit: 'a'.repeat(40) });
    const [first, second, replay] = await Promise.all([get({ size: 2 }), get({ size: 2, page: 1 }), get({ size: 2 })]);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ data: [expected(home), expected(detached)], page: {
      currentPage: 0, size: 2, totalElements: 4, totalPages: 2, hasNextPage: true,
    } });
    expect(second.body).toEqual({ data: [expected(other), expected(task)], page: {
      currentPage: 1, size: 2, totalElements: 4, totalPages: 2, hasNextPage: false,
    } });
    expect(replay.body).toEqual(first.body);
    expect((await get({ input: 'todos/example.md', sort: 'path,desc', size: 1 })).body.data).toEqual([expected(task)]);
  });

  it('resolves absolute todo and spec paths at the longest registered root, requiring both files for a spec', async () => {
    const { get, detached, home, add } = await fixture();
    add(detached, spec);
    add(home, todo);
    expect((await get({ input: spec })).body.data).toEqual([]);
    add(detached, todo);
    for (const input of [spec, path.join(detached, spec), path.join(detached, todo)]) {
      expect((await get({ input })).body.data).toEqual([expected(detached)]);
    }
    expect((await get({ input: path.join(home, spec) })).body.data).toEqual([]);
    expect((await get({ input: path.join(home, 'todos/example.md') })).body.data).toEqual([]);
    expect((await get({ input: 'docs/todos/missing.md' })).body).toEqual({
      data: [], page: { currentPage: 0, size: 20, totalElements: 0, totalPages: 0, hasNextPage: false },
    });
  });

  it.each([
    ['docs/todos/{input}.md', 'example', todo],
    ['{input}', todo, todo],
    ['docs/{input}/{input}.md', 'example', 'docs/example/example.md'],
  ])('extracts the exact workflow input for %s', async (template, input, progressFile) => {
    const { get, detached, add } = await fixture({ template });
    add(detached, progressFile);
    for (const value of [input, progressFile, path.join(detached, progressFile)]) {
      expect((await get({ input: value })).body.data).toEqual([{ path: detached, input, progressFile }]);
    }
  });

  it('checks the selected host through its Git and filesystem tools, never the local files for a remote checkout', async () => {
    const execFile = vi.fn();
    const fs = { realpath: vi.fn(async value => value), stat: vi.fn(async () => ({ isFile: () => true })) };
    const host = 'h'.repeat(200);
    const resolveHostTools = vi.fn(() => ({ execFile, fs }));
    const listWorktrees = vi.fn(async () => [worktree('/srv/demo', null)]);
    const { get, projects } = await fixture({ routerDeps: { resolveHostTools, listWorktrees } });
    projects.set('Demo', { ...PROJECT, host, path: '/srv/demo' });
    expect((await get({ host, input: '/srv/demo/' + todo })).body.data).toEqual([expected('/srv/demo')]);
    expect(resolveHostTools).toHaveBeenCalledWith(host);
    expect(listWorktrees).toHaveBeenCalledWith({ projectPath: '/srv/demo', execFile });
    expect(fs.stat).toHaveBeenCalledWith('/srv/demo/' + todo);
  });

  it('does not expose files behind escaping symlinks, non-files, or roots with only a shared prefix', async () => {
    const { get, root, home, detached, add } = await fixture();
    add(root, todo);
    add(detached, todo);
    mkdirSync(home + '/docs', { recursive: true });
    symlinkSync(root + '/docs/todos', home + '/docs/todos');
    mkdirSync(path.dirname(detached + '/' + spec), { recursive: true });
    symlinkSync(root + '/' + todo, detached + '/' + spec);
    mkdirSync(home + '/docs/directory.md');
    expect((await get({ input: todo })).body.data).toEqual([expected(detached)]);
    expect((await get({ input: spec })).body.data).toEqual([]);
    expect((await get({ input: 'docs/directory.md' })).body.data).toEqual([]);
    for (const query of [{ input: home + '-other/' + todo }, { project: 'Missing' }, { workflowId: randomUUID() }, { host: 'remote' }]) {
      const res = await get(query);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ status: 404, traceId: expect.any(String), path: url, title: expect.any(String) });
    }
  });

  it('rejects invalid, repeated and hostile fields with traced Problem Details before inspecting any checkout', async () => {
    const { get, listWorktrees } = await fixture();
    const bad = {
      project: [undefined, '', 'p'.repeat(201), ['a', 'b']], workflowId: [undefined, '', 'bad', ['a', 'b']],
      host: ['', 'h'.repeat(201), ['a', 'b']], input: [undefined, null, '', ' ', ['a', 'b'], '/tmp/../example.md', '../file.md',
        './file.md', 'docs//file.md', 'docs/./file.md', 'a\\file.md', 'a\0file.md', 'a\nfile.md', 'x'.repeat(4097)],
      page: ['-1', '100001', 'NaN'], size: [0, 101, 'NaN'], sort: ['file,desc', 'path,sideways'], extra: ['field'],
    };
    for (const [field, values] of Object.entries(bad)) {
      for (const value of values) {
        const res = await get({ [field]: value });
        expect(res.status, field).toBe(400);
        expect(res.body).toMatchObject({ status: 400, path: url, traceId: res.headers['x-trace-id'],
          errors: expect.arrayContaining([expect.objectContaining({ field, message: expect.any(String) })]) });
      }
    }
    expect(listWorktrees).not.toHaveBeenCalled();
  });

  it('accepts valid limits, treats unusual file names literally, and rejects descriptive workflows', async () => {
    const { get } = await fixture({ projectName: 'p'.repeat(200) });
    for (const input of ['a', 'x'.repeat(4096), 'docs/<script>.md', "docs/x'; DROP TABLE tasks; --.md"]) {
      const res = await get({ input, page: 100000, size: 100 });
      expect(res.status).toBe(200);
      expect(res.body.page).toMatchObject({ currentPage: 100000, size: 100, totalElements: 0 });
      expect(JSON.stringify(res.body)).not.toContain('DROP TABLE');
    }
    const fixed = await fixture({ template: 'docs/fixed.md' });
    expect((await fixed.get()).status).toBe(400);
  });

  it('uses the shared malformed-body handling and fails closed without the remote filesystem', async () => {
    const { get, app, projects, listWorktrees } = await fixture();
    const malformed = await request(app).get(url).type('json').send('{oops');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ traceId: expect.any(String), errors: [{ field: 'body', message: expect.any(String) }] });
    projects.set('Demo', { ...PROJECT, host: 'builder' });
    expect((await get({ host: 'builder' })).status).toBe(503);
    expect(listWorktrees).not.toHaveBeenCalled();
  });

  it('does not return an empty or absolute substitution from a custom template', async () => {
    const { get, detached, add } = await fixture({ template: 'docs/item{input}.md' });
    for (const file of ['docs/item .md', 'docs/item/example.md']) {
      add(detached, file);
      expect((await get({ input: path.join(detached, file) })).body.data).toEqual([]);
    }
  });

  it('rejects malformed Git data before it can select a path', async () => {
    const { get, listed } = await fixture();
    for (const [field, value] of [['path', 'relative'], ['path', '/tmp/../outside'], ['head', 'invalid'], ['branch', ''], ['missing', null], ['locked', 'yes']]) {
      listed[0] = { ...worktree('/tmp/example', 'main'), [field]: value };
      expect((await get()).status, field).toBe(500);
    }
  });
});
