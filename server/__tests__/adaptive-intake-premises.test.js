/** The promises of starting an adaptive run: each with the case it allows and the one it forbids. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { OWN_REPOSITORY } from './helpers/task-state.js';
import { BUILT_IN_ROLES } from '../../shared/workflow-templates.mjs';
import { installAdaptiveTestDefinition } from '../pipelines/adaptive-definition.js';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createRoleStore, createStepPresetStore, createTeamStore, createTemplateStore } from '../pipelines/library-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { createRequestStore } from '../pipelines/request-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createRunProgressReader, readRunPlanBreakdown, readRunProgress } from '../pipelines/run-progress.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { notePath } from '../pipelines/run-notes.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createSettingsStore } from '../pipelines/settings-store.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createPipelinesRouter } from '../routes/pipelines.js';

const RUNS = '/api/pipelines/runs';
const HOME = '/srv/app';
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const sha = value => createHash('sha256').update(value).digest('hex');
const cleanup = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

/** The real router and SQLite stores; Git, the task's worktree and the saved profile are stand-ins. */
async function stage() {
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  const stores = {
    agentStore: createAgentStore(db), workflowStore: createWorkflowStore(db), settingsStore: createSettingsStore(db),
    runStore: createRunStore(db, { interruptOnStart: false }), requestStore: createRequestStore(db), phaseRoundStore: createPhaseRoundStore(db),
    decisionStore: createDecisionStore(db), noteStore: createNoteStore(db), reviewStore: createReviewStore(db), answerStore: createAnswerStore(db),
    teamStore: createTeamStore(db), templateStore: createTemplateStore(db), stepPresetStore: createStepPresetStore(db),
    roleStore: createRoleStore(db), taskStore: createTaskStore(db),
  };
  for (const role of BUILT_IN_ROLES) stores.roleStore.ensureRole(role.name, role.description);
  const agent = (name, launchCommand) => stores.agentStore.create({ name, launchCommand, resetCommand: '/clear' });
  const solo = agent('Solo', 'codex --model example');
  const checker = agent('Checker', 'claude --model example');
  const builders = agent('Builders', 'builders run');
  const team = stores.teamStore.create({ name: 'Rota team', members: BUILT_IN_ROLES.map(role => ({ role: role.name, agentId: role.name === 'Tester' ? checker.id : solo.id })) });
  stores.settingsStore.update({ setupAgentId: solo.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });

  const profile = { name: 'standard', revision: sha('first'), limits: { active: 1, total: 1, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null } };
  const policy = {
    select: vi.fn(async () => builders),
    selectAdaptive: vi.fn(async ({ intent }) => ({ agent: { ...builders, launchCommand: `builders run --auto-checks --policy adaptive-v1 --intent ${intent}` }, profile: { ...profile } })),
    checkRoot: async () => {},
    owns: command => command.startsWith('builders run'),
  };
  const taskService = {
    plan: vi.fn(async ({ project, title, titleSource }) => {
      const place = { worktreePath: '/srv/worktrees/app-rota', branch: 'task/rota', baseBranch: 'main', homePath: HOME };
      return { id: '7a000001-0000-4000-8000-000000000000', project, projectPath: HOME, title, titleSource, folder: null, ...place,
        worktrees: [{ repository: 'app', repositoryPath: null, checkoutPath: HOME, ...place }] };
    }),
    createPlanned: vi.fn(async planned => stores.taskStore.create({ ...OWN_REPOSITORY, id: planned.id, project: planned.project, title: planned.title,
      titleSource: planned.titleSource, worktreePath: planned.worktreePath, branch: planned.branch, baseBranch: 'main', baseCommit: 'c'.repeat(40) })),
  };
  const scheduled = [];
  const project = { name: 'Demo', path: HOME, host: 'local', repositories: [{ name: 'reports', path: '/srv/reports' }] };
  const app = await loopbackTestServer(express().use(createPipelinesRouter({
    db, ...stores, taskService, developmentPolicy: policy, engine: { start: vi.fn() }, scheduleStart: start => scheduled.push(start),
    findProject: name => (name === 'Demo' ? project : null), closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
    preflight: async () => ({ eligible: true, reasons: [], branch: 'main', head: 'a'.repeat(40), dirty: false }),
    resolveHomeRepoPath: async () => HOME,
    sourceIdentity: async () => ({ head: 'a'.repeat(40), changes: 'b'.repeat(64) }),
    dependencyFs: {
      lstat: async file => { throw Object.assign(new Error(`no ${file}`), { code: 'ENOENT' }); },
      realpath: async file => file, readFile: async () => Buffer.from(''),
    },
  })));
  const workflow = installAdaptiveTestDefinition({ workflows: stores.workflowStore });
  const body = overrides => ({ requestId: 'rota-1', workflowId: workflow.id, project: 'Demo', input: 'Add the rota export', teamId: team.id, newTask: { title: 'Rota' }, ...overrides });
  const preview = intent => request(app).post(`${RUNS}/preflight`).send({ intent, decisions: [], additions: [] });
  const start = (intent, digest) => request(app).post(RUNS).send(digest === undefined ? intent : { ...intent, preflight: { digest, decisions: [], additions: [] } });
  const expectNothing = () => {
    expect(stores.runStore.list()).toEqual([]);
    expect(taskService.createPlanned).not.toHaveBeenCalled();
    expect(scheduled).toEqual([]);
  };
  /** The control of every refusal: the same request, unspoiled, starts. */
  const expectStarts = async intent => {
    const seen = await preview(intent);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    const started = await start(intent, seen.body.digest);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(scheduled).toHaveLength(1);
    return stores.runStore.get(started.body.id);
  };
  return { db, ...stores, builders, team, profile, policy, workflow, body, preview, start, expectNothing, expectStarts };
}

describe('adaptive-intake premises: launch', () => {
  it('dispatches only what the current preview showed, and nothing on a missing or stale one', async () => {
    const ctx = await stage();
    const intent = ctx.body();
    const { digest } = (await ctx.preview(intent)).body;
    expect((await ctx.start(intent)).body).toMatchObject({ status: 409, code: 'dependency_review_required' });
    ctx.profile.revision = sha('second');
    expect((await ctx.start(intent, digest)).body).toMatchObject({ status: 409, code: 'dependency_review_required' });
    ctx.expectNothing();
    expect((await ctx.expectStarts(intent)).definition.adaptive.profile.revision).toBe(sha('second'));
  });

  it('dispatches nothing for a run one member and an independent verifier cannot do', async () => {
    const ctx = await stage();
    const intent = ctx.body();
    const { digest } = (await ctx.preview(intent)).body;
    for (const [field, spoiled] of [
      ['repositories', { newTask: { title: 'Rota', repositories: ['app', 'reports'] } }],
      ['disabledSteps', { disabledSteps: ['Verify'] }],
      ['verifier', { stepOverrides: { Verify: ctx.builders.id } }],
      ['developmentOptOut', { developmentOptOut: true }],
    ]) {
      const refused = await ctx.start({ ...intent, ...spoiled }, digest);
      expect(refused.status, field).toBe(400);
      expect(refused.body.errors.map(error => error.field)).toContain(field);
    }
    ctx.policy.selectAdaptive.mockRejectedValueOnce(Object.assign(new Error('Save a profile with self staffing first.'), { status: 409 }));
    expect((await ctx.start(intent, digest)).status).toBe(409);
    ctx.expectNothing();
    await ctx.expectStarts(intent);
  });

  it('hands Develop to the one-member command of its intent, and an ordinary run to the usual one', async () => {
    const ctx = await stage();
    const run = await ctx.expectStarts(ctx.body({ input: 'Only diagnose why the export is slow' }));
    const develop = ({ definition }) => definition.steps.find(step => step.name === 'Develop').agent.launchCommand;
    expect(develop(run)).toBe('builders run --auto-checks --policy adaptive-v1 --intent diagnose');
    expect(ctx.policy.select).not.toHaveBeenCalled();

    const other = await stage();
    const { name, description, kind, agentsDecide, progressFile, nodes } = other.workflow;
    const ordinary = other.workflowStore.create({ name: `${name} copy`, description, kind, agentsDecide, progressFile, nodes });
    const plain = await other.expectStarts(other.body({ workflowId: ordinary.id }));
    expect(develop(plain)).toBe('builders run');
    expect(other.policy.selectAdaptive).not.toHaveBeenCalled();
    expect(plain.definition).not.toHaveProperty('adaptive');
  });

  it('measures every adaptive run without being asked, and no ordinary one', async () => {
    const objectives = ctx => ctx.db.prepare("SELECT run_id FROM quality_events WHERE kind = 'objective'").pluck().all();
    const ctx = await stage();
    const run = await ctx.expectStarts(ctx.body());
    expect(objectives(ctx)).toEqual([run.id]);

    const other = await stage();
    const { name, description, kind, agentsDecide, progressFile, nodes } = other.workflow;
    const ordinary = other.workflowStore.create({ name: `${name} copy`, description, kind, agentsDecide, progressFile, nodes });
    await other.expectStarts(other.body({ workflowId: ordinary.id }));
    expect(objectives(other)).toEqual([]);
  });
});

/** Takes a started run's Develop step to the point where its agent can submit, in a real checkout. */
async function developing(input) {
  const ctx = await stage();
  const run = await ctx.expectStarts(ctx.body({ input }));
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-adaptive-premise-')));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'ops@example.test');
  git('config', 'user.name', 'ops');
  writeFileSync(path.join(dir, 'app.js'), 'export const total = 1;\n');
  git('add', 'app.js');
  git('commit', '-q', '-m', 'start');

  const develop = run.definition.steps.findIndex(step => step.name === 'Develop');
  const { createdAt, updatedAt, id, ...fields } = run;
  const placed = ctx.runStore.create({ ...fields, requestId: 'rota-placed', taskId: null, homePath: dir, worktreePath: dir, baseCommit: git('rev-parse', 'HEAD'), worktreeState: 'external',
    currentStepIndex: develop, steps: run.steps.map((step, index) => (index < develop ? { ...step, status: 'complete', sessionId: 'Demo-1', attempt: 1, iteration: 1 } : step)) });
  let sent = null;
  const engine = createRunEngine({
    ...ctx, readAgentPluginsOff: () => [], createWorktree: async () => { throw new Error('the checkout exists'); }, removeWorktree: async () => ({ ok: true }),
    startSession: async () => 'Demo-2', attachBackground: async () => ({ write() {}, release() {} }),
    createWorkflow: () => ({ start: (args, options) => { sent = { ...args, ...options }; }, stop() {}, readTimeoutsFrom() {}, exportState: () => null,
      snapshot: () => ({ status: 'running', active: true, error: null, requestId: sent?.requestId ?? null, iteration: 0, limitReached: false }) }),
    classifyReadiness: () => 'ready', readScreen: async () => [], readProgressCount: async () => null,
    readExecutionState: async () => ({ executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true }),
    listDirtyPaths: async () => [], pathExists: async () => true, terminalAvailable: () => true, setTerminalMuted: () => true, listWorktreeTerminals: () => [],
    restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {}, inspectTerminal: async () => ({}), terminalInFolder: async () => true,
    readTimeouts: () => TIMEOUTS, launchEnterDelayMs: 1, readinessPollMs: 5,
  });
  const ended = engine.start(placed.id);
  cleanup.push(async () => { await engine.stop(placed.id); await ended; });
  await vi.waitFor(() => expect(sent?.confirmSignal).toBeTypeOf('function'), { timeout: 4000 });
  const note = path.join(dir, notePath(placed.definition, develop));
  mkdirSync(path.dirname(note), { recursive: true });
  writeFileSync(note, '# Looked at the export\n\nThe query has no index.\n');
  return { dir, submit: () => sent.confirmSignal(1, 'COMPLETE') };
}

describe('adaptive-intake premises: diagnosis', () => {
  it('accepts a diagnosis only while no file differs, and lets a delivery change files', async () => {
    const diagnosis = await developing('Only diagnose why the export is slow');
    const file = path.join(diagnosis.dir, 'app.js');
    writeFileSync(file, 'export const total = 2;\n');
    expect(await diagnosis.submit()).toMatchObject({ ok: false, stage: 'diagnosis', reason: expect.stringContaining('app.js') });
    writeFileSync(file, 'export const total = 1;\n');
    expect(await diagnosis.submit()).toMatchObject({ ok: true });

    const delivery = await developing('Add the rota export');
    writeFileSync(path.join(delivery.dir, 'app.js'), 'export const total = 2;\n');
    expect(await delivery.submit()).toMatchObject({ ok: true });
  });
});

describe('adaptive-intake premises: phases', () => {
  it('takes the phases of an adaptive run from its pinned progress file, never from its own notes plan', async () => {
    const ctx = await stage();
    const started = await ctx.expectStarts(ctx.body());
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-adaptive-phases-')));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const write = (file, content) => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content);
    };
    write(`${started.definition.notesDir}/plan.md`, '## Phase 7: My own steps\n- [ ] Look at the page\n');
    write('docs/todos/rota.md', '## Phase 1: Export\n- [x] Write the rows\n\n## Phase 2: Import\n- [ ] Read the rows\n');
    const run = { ...started, worktreePath: dir };
    const progress = (definition, workflowProgressFile = null) => readRunProgress({ run: { ...run, definition }, workflowProgressFile, progressReader: createRunProgressReader() });

    expect(await progress(run.definition)).toBeNull();
    expect(await progress(run.definition, 'docs/todos/rota.md')).toBeNull();
    expect(await readRunPlanBreakdown({ run })).toMatchObject({ status: 'absent', phases: [] });

    const pinned = { ...run.definition, progressFile: 'docs/todos/rota.md' };
    expect(await progress(pinned)).toMatchObject({ file: 'docs/todos/rota.md', phaseCount: 2, phase: { number: 2 } });

    const { adaptive, ...ordinary } = run.definition;
    expect(await progress(ordinary)).toMatchObject({ file: `${started.definition.notesDir}/plan.md`, phase: { number: 7 } });
  });
});
