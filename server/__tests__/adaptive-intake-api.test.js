import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promises as fs, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { ADAPTIVE_TEMPLATE, obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { BUILT_IN_ROLES } from '../../shared/workflow-templates.mjs';
import { installAdaptiveTestDefinition } from '../pipelines/adaptive-definition.js';
import { REQUIRED_ADAPTIVE_SAFEGUARDS } from '../pipelines/adaptive-readiness.js';
import { createAgentStore } from '../pipelines/agent-store.js';
import { createWorkflowStore } from '../pipelines/workflow-store.js';
import { createSettingsStore } from '../pipelines/settings-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createRequestStore } from '../pipelines/request-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createRoleStore, createStepPresetStore, createTeamStore, createTemplateStore } from '../pipelines/library-store.js';
import { createTaskStore } from '../tasks/task-store.js';
import { createTaskService } from '../tasks/task-service.js';
import { createPipelinesRouter } from '../routes/pipelines.js';

const RUNS = '/api/pipelines/runs';
const TODO = 'docs/todos/export.md';
const TODO_TEXT = '# Export\n\n## Phase 1: Read\n- [x] Read the rota\n\n## Phase 2: Write\n- [ ] Write one row per shift\n- [ ] Refuse an empty rota\n';
const REQUEST = 'Add the rota export:\n1. Write one row per shift\n2. Refuse an empty rota';
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const LIMITS = { active: 1, total: 1, minutes: 120, turnMinutes: 30, turnsPerPiece: 6, tokens: null };
const sha = value => createHash('sha256').update(value).digest('hex');
const identity = (name, text) => ({ name, sizeBytes: Buffer.byteLength(text), digest: sha(text) });

const cleanup = [];
afterEach(() => { cleanup.splice(0).forEach(undo => undo()); });

function repository(root, name) {
  const home = path.join(root, name);
  mkdirSync(path.join(home, 'docs/todos'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', home, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.test');
  git('config', 'user.name', 'Test');
  writeFileSync(path.join(home, TODO), TODO_TEXT);
  git('add', '.');
  git('commit', '-m', 'base');
  return { home, git };
}

/** The real stores, router and Git over a repository of the test's own; only the engine is replaced. */
async function setup({ adaptiveSafeguards, host = 'local' } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-adaptive-')));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { home, git } = repository(root, 'rota');
  const reports = repository(root, 'reports');
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  const stores = {
    agentStore: createAgentStore(db), workflowStore: createWorkflowStore(db), settingsStore: createSettingsStore(db),
    runStore: createRunStore(db), requestStore: createRequestStore(db), phaseRoundStore: createPhaseRoundStore(db),
    decisionStore: createDecisionStore(db), noteStore: createNoteStore(db), reviewStore: createReviewStore(db),
    answerStore: createAnswerStore(db), teamStore: createTeamStore(db), templateStore: createTemplateStore(db),
    stepPresetStore: createStepPresetStore(db), roleStore: createRoleStore(db), taskStore: createTaskStore(db),
  };
  for (const role of BUILT_IN_ROLES) stores.roleStore.ensureRole(role.name, role.description);
  const agent = (name, launchCommand) => stores.agentStore.create({ name, launchCommand, resetCommand: '/clear' });
  const solo = agent('Solo', 'codex --model example');
  const checker = agent('Checker', 'claude --model example');
  const builders = agent('Builders', 'builders run');
  const team = stores.teamStore.create({ name: 'Rota team', members: BUILT_IN_ROLES.map(role => ({ role: role.name, agentId: role.name === 'Tester' ? checker.id : solo.id })) });
  stores.settingsStore.update({ setupAgentId: solo.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });

  const profile = { name: 'balanced', revision: sha('balanced 1'), limits: LIMITS };
  const policy = {
    select: vi.fn(async () => null),
    selectAdaptive: vi.fn(async ({ agents, intent }) => {
      const found = agents.find(item => item.name === 'Builders');
      return { agent: { ...found, launchCommand: `${found.launchCommand} --auto-checks --policy adaptive-v2 --intent ${intent}` }, profile: { ...profile } };
    }),
    checkRoot: vi.fn(async () => {}),
    owns: command => /^builders run( |$)/.test(command),
  };
  const project = { name: 'Demo', path: home, host, repositories: [{ name: 'reports', path: reports.home }] };
  const findProject = name => (name === project.name ? project : null);
  const hostTools = host === 'local' ? {} : {
    resolveHostTools: () => ({ host, execFile, fs, realpath: fs.realpath, pathExists: async target => existsSync(target), mkdir: fs.mkdir, rmdir: fs.rmdir }),
  };
  const taskService = createTaskService({
    ...hostTools, taskStore: stores.taskStore, findProject, execFile, pathExists: async target => existsSync(target), startSession: vi.fn(),
    isRunWorking: () => false, listRuns: () => stores.runStore.list(), reservedWorktreePaths: () => new Set(),
  });
  const engine = { start: vi.fn(async () => {}), stop: vi.fn(async id => stores.runStore.update(id, { status: 'stopped', stopReason: 'user', error: null, finishedAt: new Date().toISOString() })) };
  const scheduled = [];
  const router = createPipelinesRouter({
    db, ...stores, taskService, findProject, engine, developmentPolicy: policy, closeRunTerminals: vi.fn(async () => ({ closed: [], notClosed: [] })),
    scheduleStart: start => scheduled.push(start), attachmentStagingRoot: path.join(root, 'staging'),
    ...(adaptiveSafeguards && { adaptiveSafeguards }),
    ...hostTools,
  });
  const app = await loopbackTestServer(express().use(router));
  const workflow = installAdaptiveTestDefinition({ workflows: stores.workflowStore });
  const intent = overrides => ({ requestId: 'rota-1', workflowId: workflow.id, project: 'Demo', input: REQUEST, teamId: team.id, newTask: { title: 'Rota export' }, ...overrides });
  const preview = (body, extra = {}) => request(app).post(`${RUNS}/preflight`).send({ intent: body, decisions: [], additions: [], ...extra });
  const reviewed = digest => ({ digest, decisions: [], additions: [] });
  const start = (body, digest) => request(app).post(RUNS).send({ ...body, preflight: reviewed(digest) });
  const startWith = (body, digest, files) => {
    let sent = request(app).post(RUNS).field('run', JSON.stringify({ ...body, preflight: reviewed(digest) }));
    for (const [name, text] of files) sent = sent.attach('files', Buffer.from(text), name);
    return sent;
  };
  /** A preview that must succeed, and its Start. */
  const launch = async body => {
    const seen = await preview(body);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    return start(body, seen.body.digest);
  };
  const expectNothingLeft = () => {
    expect(stores.runStore.list()).toEqual([]);
    expect(stores.taskStore.list()).toEqual([]);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(git('branch', '--format=%(refname:short)')).toBe('main');
    expect(readdirSync(root).sort().filter(name => name !== 'staging')).toEqual(['reports', 'rota']);
    expect(scheduled).toEqual([]);
    expect(engine.start).not.toHaveBeenCalled();
  };
  return { app, db, root, home, git, ...stores, solo, checker, builders, team, profile, policy, project, engine, scheduled, workflow, intent, preview, start, startWith, launch, expectNothingLeft };
}

describe('the Adaptive preview', () => {
  it.each(['local', 'build-host'])('reviews the committed todo and descriptors for a new task on %s', async host => {
    const ctx = await setup({ host });
    writeFileSync(path.join(ctx.home, TODO), TODO_TEXT.replaceAll('[ ]', '[x]'));
    writeFileSync(path.join(ctx.home, 'package.json'), '{"dependencies":{"local":"file:../draft"}}');
    const body = ctx.intent({ input: TODO, host, skipSync: true });
    const seen = await ctx.preview(body);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body).toMatchObject({ ready: true, pendingCount: 0, adaptive: { phase: { number: 2 }, obligationCount: 2 } });
    const started = await ctx.start(body, seen.body.digest);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(ctx.git('status', '--porcelain')).toContain('?? package.json');
  });

  it('reads a plan unique to the selected branch through preview and task creation', async () => {
    const ctx = await setup();
    ctx.git('branch', 'release');
    ctx.git('mv', TODO, 'docs/todos/other.md');
    ctx.git('commit', '-m', 'rename the plan on main');
    const body = ctx.intent({ input: TODO, newTask: { title: 'Export', baseBranch: 'release' } });
    const started = await ctx.launch(body);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
  });

  it('rejects a symlink in the selected commit even if Main has replaced it with a regular file', async () => {
    const ctx = await setup();
    ctx.git('mv', TODO, 'docs/todos/original.md');
    symlinkSync('original.md', path.join(ctx.home, TODO));
    ctx.git('add', TODO);
    ctx.git('commit', '-m', 'linked todo');
    ctx.git('branch', 'linked');
    ctx.git('checkout', 'HEAD~1', '--', TODO);
    const seen = await ctx.preview(ctx.intent({ input: TODO, newTask: { title: 'Export', baseBranch: 'linked' } }));
    expect(seen.status).toBe(400);
    expect(JSON.stringify(seen.body)).toMatch(/symlink/i);
  });

  it.each([
    [null, undefined, 'HEAD'],
    ['release/default', undefined, 'refs/heads/release/default'],
    ['release/default', 'release/next', 'refs/heads/release/next'],
  ])('checks a new task against its base, then checks the actual checkout (%s, %s)', async (defaultBaseBranch, baseBranch, base) => {
    const ctx = await setup();
    ctx.settingsStore.update({ ...ctx.settingsStore.get(), defaultBaseBranch });
    for (const branch of [defaultBaseBranch, baseBranch].filter(Boolean)) ctx.git('branch', branch);
    writeFileSync(path.join(ctx.home, 'untracked.txt'), 'Main only');
    const body = ctx.intent({ newTask: { title: 'Rota export', baseBranch } });
    const seen = await ctx.preview(body);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    const options = { host: 'local', intent: 'deliver', launchCommand: ctx.builders.launchCommand + ' --auto-checks --policy adaptive-v2 --intent deliver' };
    expect(ctx.policy.checkRoot).toHaveBeenCalledExactlyOnceWith(ctx.home, { ...options, base });
    ctx.policy.checkRoot.mockClear();
    const started = await ctx.start(body, seen.body.digest);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const run = ctx.runStore.get(started.body.id);
    expect(run.worktreePath).not.toBe(ctx.home);
    expect(existsSync(path.join(run.worktreePath, 'untracked.txt'))).toBe(false);
    const calls = ctx.policy.checkRoot.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls.slice(0, -1)) expect(call).toEqual([ctx.home, { ...options, base }]);
    expect(calls.at(-1)).toEqual([run.worktreePath, options]);
  });

  it('checks the requested intent on the selected host and starts with the pinned command', async () => {
    const host = 'devbox';
    const ctx = await setup({ host });
    const body = ctx.intent({ host, input: 'Only diagnose why the export is slow', newTask: undefined, worktreePath: ctx.home, skipSync: true });
    const seen = await ctx.preview(body);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    const launchCommand = ctx.builders.launchCommand + ' --auto-checks --policy adaptive-v2 --intent diagnose';
    expect(ctx.policy.checkRoot).toHaveBeenCalledWith(ctx.home, { host, intent: 'diagnose', launchCommand });
    ctx.policy.checkRoot.mockClear();
    const started = await ctx.start(body, seen.body.digest);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(ctx.policy.checkRoot).toHaveBeenCalledWith(ctx.home, { host, intent: 'diagnose', launchCommand });
    const run = ctx.runStore.get(started.body.id);
    expect(run.definition.steps.find(step => step.name === 'Develop').agent.launchCommand).toBe(launchCommand);
    expect(run.definition.steps.find(step => step.name === 'Verify').agent.id).toBe(ctx.checker.id);
  });

  it('names the intent, the items, the profile and the verifier of a plain request', async () => {
    const ctx = await setup();
    const response = await ctx.preview(ctx.intent());
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({ ready: true, pendingCount: 0, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const { obligations, ...adaptive } = response.body.adaptive;
    expect(adaptive).toEqual({
      policy: 'adaptive-v2', intent: 'deliver', progressFile: null, phase: null, obligationCount: 2, attachments: [],
      profile: { name: 'balanced', limits: LIMITS }, verifier: { name: 'Checker' },
    });
    expect(obligations.map(item => item.text)).toEqual(['Write one row per shift', 'Refuse an empty rota']);
    expect(Object.keys(obligations[0]).sort()).toEqual(['id', 'phase', 'text']);
    expect(ctx.policy.selectAdaptive).toHaveBeenCalledWith(expect.objectContaining({ host: 'local', intent: 'deliver' }));
    expect(ctx.policy.select).not.toHaveBeenCalled();
    ctx.expectNothingLeft();
  });

  it('names the todo and its open phase', async () => {
    const ctx = await setup();
    const { body } = await ctx.preview(ctx.intent({ input: `Build ${TODO}` }));
    expect(body.adaptive).toMatchObject({ progressFile: TODO, phase: { number: 2, heading: expect.stringContaining('Write') }, obligationCount: 2 });
    expect(body.adaptive.obligations.map(item => item.phase)).toEqual([2, 2]);
  });

  it('shows at most 50 items and counts them all', async () => {
    const ctx = await setup();
    const input = `Change these:\n${Array.from({ length: 60 }, (_, index) => `${index + 1}. Change column ${index + 1}`).join('\n')}`;
    const { body } = await ctx.preview(ctx.intent({ input }));
    expect(body.adaptive.obligationCount).toBe(60);
    expect(body.adaptive.obligations).toHaveLength(50);
  });

  it('covers the names and bytes of attachments with its digest, whatever their order', async () => {
    const ctx = await setup();
    const [a, b] = [identity('a.md', 'alpha'), identity('b.md', 'beta')];
    const digest = async attachments => (await ctx.preview(ctx.intent(), { attachments })).body.digest;
    const both = await digest([a, b]);
    expect(await digest([b, a])).toBe(both);
    expect(await digest([a])).not.toBe(both);
    expect(await digest([a, { ...b, digest: sha('other') }])).not.toBe(both);
    expect((await ctx.preview(ctx.intent(), { attachments: [a] })).body.adaptive.attachments).toEqual([a]);
  });

  it.each([
    ['a value that is not a list', 'a.md', 'attachments'],
    ['more than 20 files', Array.from({ length: 21 }, (_, index) => identity(`f${index}.md`, 'x')), 'attachments'],
    ['an entry that is not a record', [null], 'attachments[0]'],
    ['an unknown field', [{ ...identity('a.md', 'x'), path: '/srv/a.md' }], 'attachments[0].path'],
    ['a name with a folder', [identity('../a.md', 'x')], 'attachments[0].name'],
    ['a missing size', [{ name: 'a.md', digest: sha('x') }], 'attachments[0].sizeBytes'],
    ['a negative size', [{ ...identity('a.md', 'x'), sizeBytes: -1 }], 'attachments[0].sizeBytes'],
    ['a digest that is not one', [{ ...identity('a.md', 'x'), digest: 'abc' }], 'attachments[0].digest'],
  ])('refuses malformed attachments: %s', async (_, attachments, field) => {
    const ctx = await setup();
    const response = await ctx.preview(ctx.intent(), { attachments });
    expect(response.status).toBe(400);
    expect(response.body.errors.map(error => error.field)).toContain(field);
    expect(response.body.traceId).toEqual(expect.any(String));
  });
});

describe('an Adaptive start', () => {
  it('pins what was reviewed, is measured, and is dispatched once', async () => {
    const ctx = await setup();
    const response = await ctx.launch(ctx.intent({ input: `Build ${TODO}` }));
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const { definition, taskId } = ctx.runStore.get(response.body.id);
    expect(ctx.taskStore.get(taskId).title).toBe('Rota export');
    const { obligations, ...block } = definition.adaptive;
    expect(obligations.map(item => [item.text, item.source.path, item.phase])).toEqual([
      ['Write one row per shift', TODO, 2], ['Refuse an empty rota', TODO, 2],
    ]);
    expect(block).toEqual({
      policy: 'adaptive-v2', intent: 'deliver', profile: ctx.profile, decisions: 'owner-v1',
      obligationsDigest: sha(obligationsFile({ intent: 'deliver', progressFile: TODO, obligations, decisions: 'owner-v1' })),
    });
    expect(definition.progressFile).toBe(TODO);
    const developer = definition.steps.find(step => step.name === 'Develop').agent;
    expect(developer).toMatchObject({ id: ctx.builders.id, launchCommand: 'builders run --auto-checks --policy adaptive-v2 --intent deliver' });
    expect(definition.steps.find(step => step.name === 'Verify').agent.id).toBe(ctx.checker.id);
    const snapshot = ctx.runStore.quality.latestSnapshot(response.body.id).body;
    for (const item of obligations) expect(snapshot.requirements.filter(({ id }) => id === item.id)).toHaveLength(1);
    expect(JSON.parse(ctx.requestStore.get('rota-1').params).objective).toEqual({ version: 'objective-v1', continuesRunId: null });
    expect(ctx.db.prepare("SELECT run_id FROM quality_events WHERE kind = 'objective'").pluck().all()).toEqual([response.body.id]);
    expect(ctx.scheduled).toHaveLength(1);
  });

  it.each([
    [TODO, undefined, [0, 2, 2]],
    [`Phase 0 of ${TODO}`, [0], [0]],
    [`Phases 0-2 of ${TODO}`, [0, 1, 2], [0, 2, 2]],
  ])('previews and saves a plan starting at Phase 0 for %s', async (input, phases, expected) => {
    const ctx = await setup();
    writeFileSync(path.join(ctx.home, TODO), TODO_TEXT.replace('## Phase 1', '## Phase 0: Skeleton\n- [ ] Bootstrap the app\n\n## Phase 1'));
    ctx.git('commit', '-am', 'add initial setup phase');
    const body = ctx.intent({ input });
    const seen = await ctx.preview(body);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.adaptive.phase).toEqual({ number: 0, heading: 'Phase 0: Skeleton' });
    const response = await ctx.start(body, seen.body.digest);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const { adaptive } = ctx.runStore.get(response.body.id).definition;
    expect(adaptive.phases).toEqual(phases);
    expect(adaptive.obligations.filter(item => item.source.path === TODO).map(item => item.phase)).toEqual(expected);
  });

  it('is limited to the phase the request names', async () => {
    const ctx = await setup();
    writeFileSync(path.join(ctx.home, TODO), `${TODO_TEXT}\n## Phase 3: Mail\n- [ ] Mail the rota\n\n## Phase 4: Acceptance\n- [ ] A1: Keep a year of rotas\n`);
    ctx.git('commit', '-am', 'more phases');
    const body = ctx.intent({ input: `Phase 3 of ${TODO} ("Mail") and nothing more.` });
    const seen = await ctx.preview(body);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.adaptive).toMatchObject({ phase: { number: 3 } });
    const response = await ctx.start(body, seen.body.digest);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const { definition } = ctx.runStore.get(response.body.id);
    expect(definition.adaptive.phases).toEqual([3]);
    expect(definition.adaptive.obligations.filter(item => item.source.path === TODO).map(item => item.text)).toEqual(['Mail the rota']);
    const asked = ctx.runStore.quality.latestSnapshot(response.body.id).body.requirements.map(item => item.excerpt);
    expect(asked).toContain('Mail the rota');
    expect(asked.join('\n')).not.toMatch(/Write one row|Keep a year/);
  });

  it('needs a preview', async () => {
    const ctx = await setup();
    const response = await request(ctx.app).post(RUNS).send(ctx.intent());
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'dependency_review_required', preview: `${RUNS}/preflight` });
    ctx.expectNothingLeft();
  });

  it('answers a duplicate and concurrent starts with the one run', async () => {
    const ctx = await setup();
    const body = ctx.intent();
    const { digest } = (await ctx.preview(body)).body;
    const answers = await Promise.all([ctx.start(body, digest), ctx.start(body, digest), ctx.start(body, digest)]);
    expect(answers.map(answer => answer.status).sort()).toEqual([200, 200, 201]);
    const again = await ctx.start(body, digest);
    expect(again.status).toBe(200);
    expect(new Set([...answers, again].map(answer => answer.body.id)).size).toBe(1);
    expect(ctx.runStore.list()).toHaveLength(1);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(ctx.scheduled).toHaveLength(1);
  });

  it('refuses another body under the same ID', async () => {
    const ctx = await setup();
    const body = ctx.intent();
    const { digest } = (await ctx.preview(body)).body;
    expect((await ctx.start(body, digest)).status).toBe(201);
    const other = { ...body, input: 'Remove the rota export' };
    expect((await ctx.start(other, (await ctx.preview(other)).body.digest)).status).toBe(409);
    expect(ctx.runStore.list()).toHaveLength(1);
  });

  it.each([
    ['edited', ctx => ctx.workflowStore.update(ctx.workflow.id, { ...definitionOf(ctx.workflow), name: 'Renamed', revision: ctx.workflow.revision })],
    ['deleted', ctx => ctx.workflowStore.remove(ctx.workflow.id)],
  ])('answers a replay with its run after the workflow was %s', async (_, change) => {
    const ctx = await setup();
    const body = ctx.intent();
    const { digest } = (await ctx.preview(body)).body;
    const first = await ctx.start(body, digest);
    expect(first.status).toBe(201);
    change(ctx);
    const replay = await ctx.start(body, digest);
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
  });

  it.each([
    ['the todo', ctx => {
      writeFileSync(path.join(ctx.home, TODO), `${TODO_TEXT}- [ ] Sort the rows\n`);
      ctx.git('commit', '-am', 'another item');
    }],
    ['the profile', ctx => { ctx.profile.revision = sha('balanced 2'); }],
    ['the verifier', ctx => ctx.agentStore.update(ctx.checker.id, { name: 'Checker', launchCommand: 'claude --model other', resetCommand: '/clear', revision: ctx.checker.revision })],
  ])('refuses a preview that %s has changed since', async (_, change) => {
    const ctx = await setup();
    const body = ctx.intent({ input: `Build ${TODO}` });
    const { digest } = (await ctx.preview(body)).body;
    change(ctx);
    const response = await ctx.start(body, digest);
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.code).toBe('dependency_review_required');
    ctx.expectNothingLeft();
  });

  it('keeps a start that failed after its task was made among the measured requests, and retries it under the same ID', async () => {
    const ctx = await setup();
    const body = ctx.intent();
    const { digest } = (await ctx.preview(body)).body;
    const create = vi.spyOn(ctx.runStore, 'create').mockImplementationOnce(() => { throw new Error('disk is full'); });
    const failed = await ctx.start(body, digest);
    expect(failed.status).toBe(500);
    expect(failed.body.reservation).toMatchObject({ requestId: 'rota-1', provisioningState: 'failed' });
    expect(ctx.requestStore.listObjectiveIntake().map(item => item.requestId)).toEqual(['rota-1']);
    create.mockRestore();
    const retried = await ctx.start(body, digest);
    expect(retried.status, JSON.stringify(retried.body)).toBe(201);
    expect(ctx.taskStore.list()).toHaveLength(1);
    expect(ctx.requestStore.listObjectiveIntake()).toEqual([]);
  });
});

function definitionOf({ name, description, kind, agentsDecide, progressFile, nodes }) {
  return { name, description, kind, agentsDecide, progressFile, nodes };
}

describe('an Adaptive start with files', () => {
  const NOTES = '1. Name the file after the week\n2. Leave out holidays\n';

  it('pins the items of an attached document beside those of the request', async () => {
    const ctx = await setup();
    const body = ctx.intent();
    const { digest } = (await ctx.preview(body, { attachments: [identity('notes.md', NOTES)] })).body;
    const response = await ctx.startWith(body, digest, [['notes.md', NOTES]]);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const { obligations } = ctx.runStore.get(response.body.id).definition.adaptive;
    expect(obligations.filter(item => item.source.path === 'attachment:notes.md').map(item => item.text)).toEqual(['Name the file after the week', 'Leave out holidays']);
    expect(obligations).toHaveLength(4);
    const { requirements } = ctx.runStore.quality.latestSnapshot(response.body.id).body;
    for (const item of obligations) expect(requirements.map(({ id }) => id)).toContain(item.id);
    expect(response.body.attachments).toHaveLength(1);
  });

  it('pins the whole of a long request and of a long attached item, over several obligations', async () => {
    const ctx = await setup();
    const input = Array.from({ length: 30 }, (_, index) => `The rota page must show column ${index + 1} with its own heading and sorting.`).join(' ');
    const notes = `1. BUG-1: ${input}\n`;
    const body = ctx.intent({ input });
    const seen = (await ctx.preview(body, { attachments: [identity('notes.md', notes)] })).body;
    expect(seen.adaptive.obligationCount).toBe(3);
    expect(seen.adaptive.obligations.map(({ text }) => text).join(' ')).toBe(input);
    const response = await ctx.startWith(body, seen.digest, [['notes.md', notes]]);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const { obligations } = ctx.runStore.get(response.body.id).definition.adaptive;
    expect(obligations.map(({ id }) => id)).toEqual(['R1', 'R2', 'R3', 'BUG-1', 'BUG-1#2', 'BUG-1#3']);
    expect(obligations.slice(3).map(({ text }) => text).join(' ')).toBe(input);
    const { requirements } = ctx.runStore.quality.latestSnapshot(response.body.id).body;
    expect(requirements.map(({ id, excerpt }) => [id, excerpt])).toEqual(obligations.map(({ id, text }) => [id, text]));
  });

  it.each([
    ['other bytes', [['notes.md', '1. Something else\n']]],
    ['another name', [['other.md', NOTES]]],
    ['a file the preview did not have', [['notes.md', NOTES], ['more.md', 'x']]],
  ])('refuses %s than the preview was given', async (_, files) => {
    const ctx = await setup();
    const body = ctx.intent();
    const { digest } = (await ctx.preview(body, { attachments: [identity('notes.md', NOTES)] })).body;
    const response = await ctx.startWith(body, digest, files);
    expect(response.status).toBe(409);
    ctx.expectNothingLeft();
  });

  it('refuses files the preview did not know of, and a start without the files it did', async () => {
    const ctx = await setup();
    const body = ctx.intent();
    const plain = (await ctx.preview(body)).body.digest;
    expect((await ctx.startWith(body, plain, [['notes.md', NOTES]])).status).toBe(409);
    const withFile = (await ctx.preview(body, { attachments: [identity('notes.md', NOTES)] })).body.digest;
    expect((await ctx.start(body, withFile)).status).toBe(409);
    ctx.expectNothingLeft();
  });

  it('refuses a document whose text cannot be read', async () => {
    const ctx = await setup();
    const body = ctx.intent();
    const broken = Buffer.from([0x31, 0x2e, 0x20, 0xff, 0xfe]);
    const attachments = [{ name: 'notes.md', sizeBytes: broken.length, digest: sha(broken) }];
    const { digest } = (await ctx.preview(body, { attachments })).body;
    const response = await ctx.startWith(body, digest, [['notes.md', broken]]);
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ field: 'files', message: expect.stringContaining('notes.md') }]);
    ctx.expectNothingLeft();
  });
});

describe('what an Adaptive run refuses', () => {
  const refusals = [
    ['a request with nothing in it', () => ({ input: '   ' }), 400, 'input'],
    ['a request that contradicts itself', () => ({ input: 'Only diagnose the slow export, then fix it' }), 400, 'input'],
    ['the plan of another run', () => ({ input: 'Build .codedeck/runs/abcd1234/plan.md' }), 400, 'input'],
    ['a todo that does not exist', () => ({ input: 'Build docs/todos/missing.md' }), 400, 'input'],
    ['two repositories', () => ({ newTask: { title: 'Rota export', repositories: ['rota', 'reports'] } }), 400, null],
    ['the development opt-out', () => ({ developmentOptOut: true }), 400, 'developmentOptOut'],
    ['a verifier that is the developer', ctx => ({ stepOverrides: { Verify: ctx.builders.id } }), 400, null],
    ['a skipped Verify', () => ({ disabledSteps: ['Verify'] }), 400, null],
  ];
  it.each(refusals)('%s, in the preview and at Start, leaving nothing behind', async (_, overrides, status, field) => {
    const ctx = await setup();
    const body = ctx.intent(overrides(ctx));
    const { digest } = (await ctx.preview(ctx.intent())).body;
    for (const response of [await ctx.preview(body), await ctx.start(body, digest)]) {
      expect(response.status, JSON.stringify(response.body)).toBe(status);
      expect(response.body.errors.length).toBeGreaterThan(0);
      if (field) expect(response.body.errors.map(error => error.field)).toContain(field);
      expect(response.body.traceId).toEqual(expect.any(String));
    }
    ctx.expectNothingLeft();
  });

  it('a phase the todo has not, said at the request that named it', async () => {
    const ctx = await setup();
    const response = await ctx.preview(ctx.intent({ input: `Phase 7 of ${TODO}` }));
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ field: 'input', message: expect.stringContaining('Phase 7') }]);
  });

  it('a todo with no open task', async () => {
    const ctx = await setup();
    writeFileSync(path.join(ctx.home, TODO), TODO_TEXT.replaceAll('[ ]', '[x]'));
    ctx.git('commit', '-am', 'all done');
    const response = await ctx.preview(ctx.intent({ input: `Build ${TODO}` }));
    expect(response.status).toBe(400);
    expect(response.body.errors[0].field).toBe('input');
  });

  it('a todo with an empty task, said at the request that named it', async () => {
    const ctx = await setup();
    writeFileSync(path.join(ctx.home, TODO), `${TODO_TEXT}- [ ] ****\n`);
    ctx.git('commit', '-am', 'an empty task');
    const response = await ctx.preview(ctx.intent({ input: `Build ${TODO}` }));
    expect(response.status).toBe(400);
    expect(response.body.errors).toEqual([{ field: 'input', message: expect.stringContaining('line 9') }]);
  });

  it('a verifier that develops and the opt-out, both at once', async () => {
    const ctx = await setup();
    const response = await ctx.preview(ctx.intent({ developmentOptOut: true, stepOverrides: { Verify: ctx.builders.id } }));
    expect(response.status).toBe(400);
    expect(response.body.errors.map(error => error.field).sort()).toEqual(['developmentOptOut', 'verifier']);
  });

  it('a diagnosis of uncommitted changes', async () => {
    const ctx = await setup();
    writeFileSync(path.join(ctx.home, 'notes.txt'), 'draft');
    const input = 'Only diagnose why the export is slow';
    expect((await ctx.preview(ctx.intent({ input, newTask: undefined, worktreePath: ctx.home }))).status).toBe(400);
    expect((await ctx.preview(ctx.intent({ input, moveMainChanges: true }))).status).toBe(400);
    const clean = await ctx.preview(ctx.intent({ input }));
    expect(clean.status, JSON.stringify(clean.body)).toBe(200);
    expect(clean.body.adaptive.intent).toBe('diagnose');
    ctx.expectNothingLeft();
  });

  it('an instance whose automatic development is off or not ready', async () => {
    const ctx = await setup();
    const body = ctx.intent();
    const { digest } = (await ctx.preview(body)).body;
    ctx.policy.selectAdaptive.mockRejectedValue(Object.assign(new Error('Turn on automatic development in Settings'), { status: 409 }));
    for (const response of [await ctx.preview(body), await ctx.start(body, digest)]) {
      expect(response.status).toBe(409);
      expect(response.body.message).toBe('Turn on automatic development in Settings');
    }
    delete ctx.policy.selectAdaptive;
    expect((await ctx.preview(body)).status).toBe(409);
    ctx.expectNothingLeft();
  });
});

describe('the team of an Adaptive run', () => {
  const change = (ctx, id, body) => request(ctx.app).put(`${RUNS}/${id}/team`).send({ expectedUpdatedAt: ctx.runStore.get(id).updatedAt, ...body });

  it('keeps the adaptive developer of the pinned intent when a stopped run changes team', async () => {
    const ctx = await setup();
    const { id } = (await ctx.launch(ctx.intent({ input: 'Only diagnose why the export is slow' }))).body;
    await ctx.engine.stop(id);
    ctx.policy.selectAdaptive.mockClear();
    const response = await change(ctx, id, { teamId: ctx.team.id });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(ctx.policy.selectAdaptive).toHaveBeenCalledWith(expect.objectContaining({ host: 'local', intent: 'diagnose', pinnedPolicy: 'adaptive-v2' }));
    expect(ctx.policy.select).not.toHaveBeenCalled();
    expect(ctx.runStore.get(id).definition.steps.find(step => step.name === 'Develop').agent.launchCommand).toContain('--intent diagnose');
  });

  it('reviews, starts and keeps the profile chosen for the run', async () => {
    const ctx = await setup();
    const started = await ctx.launch(ctx.intent({ developmentProfile: 'other' }));
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(ctx.policy.selectAdaptive.mock.calls.length).toBeGreaterThan(1);
    for (const [selection] of ctx.policy.selectAdaptive.mock.calls) expect(selection.profile).toBe('other');
    const { id } = started.body;
    expect(ctx.runStore.get(id).definition.developmentProfile).toBe('other');
    await ctx.engine.stop(id);
    ctx.policy.selectAdaptive.mockClear();
    expect((await change(ctx, id, { teamId: ctx.team.id })).status).toBe(200);
    expect(ctx.policy.selectAdaptive).toHaveBeenCalledWith(expect.objectContaining({ profile: 'other' }));
    expect(ctx.runStore.get(id).definition.developmentProfile).toBe('other');
  });

  it('refuses the opt-out and a verifier that develops, live and stopped', async () => {
    const ctx = await setup();
    const { id } = (await ctx.launch(ctx.intent())).body;
    const before = ctx.runStore.get(id).definition;
    expect((await change(ctx, id, { stepOverrides: { Verify: ctx.builders.id } })).status).toBe(400);
    await ctx.engine.stop(id);
    expect((await change(ctx, id, { stepOverrides: { Verify: ctx.builders.id } })).status).toBe(400);
    expect((await change(ctx, id, { developmentOptOut: true, stepOverrides: { Develop: ctx.solo.id } })).status).toBe(409);
    expect(ctx.runStore.get(id).definition).toEqual(before);
  });
});

describe('an ordinary workflow beside it', () => {
  it('previews, starts and records exactly as before', async () => {
    const ctx = await setup();
    const { nodes } = definitionOf(ctx.workflow);
    const ordinary = ctx.workflowStore.create({ ...definitionOf(ctx.workflow), name: 'Ordinary', nodes });
    const body = ctx.intent({ workflowId: ordinary.id });
    const seen = await ctx.preview(body);
    expect(Object.keys(seen.body).sort()).toEqual(['data', 'digest', 'page', 'pendingCount', 'ready']);
    expect((await ctx.preview(body, { attachments: [] })).status).toBe(400);
    const started = await request(ctx.app).post(RUNS).send(body);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(ctx.runStore.get(started.body.id).definition).not.toHaveProperty('adaptive');
    expect(JSON.parse(ctx.requestStore.get('rota-1').params ?? '{}')).not.toHaveProperty('objective');
    expect(ctx.requestStore.listObjectiveIntake()).toEqual([]);
    expect(ctx.policy.select).toHaveBeenCalled();
    expect(ctx.policy.selectAdaptive).not.toHaveBeenCalled();
    expect(ctx.runStore.quality.latestSnapshot(started.body.id).body).not.toHaveProperty('adaptive');
  });

  it('is offered as a built-in only when every safeguard is proved', async () => {
    const proved = Object.fromEntries(REQUIRED_ADAPTIVE_SAFEGUARDS.map(name => [name, true]));
    const listed = async adaptiveSafeguards => {
      const ctx = await setup({ adaptiveSafeguards });
      const response = await request(ctx.app).get('/api/pipelines/builtin-workflows').query({ size: 100 });
      expect(response.status).toBe(200);
      return response.body.data.find(row => row.id === ADAPTIVE_TEMPLATE.id) ?? null;
    };
    expect(await listed({ ...proved, independentVerifier: false })).toBeNull();
    expect(await listed(proved)).toMatchObject({ status: 'linked', name: ADAPTIVE_TEMPLATE.name });
  });
});

describe('planned checks', () => {
  it('are refused for an adaptive run, in the preview and the start, and nothing is made', async () => {
    const ctx = await setup();
    const body = ctx.intent({ checks: { everyPhases: 1 } });
    for (const result of [await ctx.preview(body), await ctx.start(body, 'a'.repeat(64))]) {
      expect(result.status).toBe(400);
      expect(result.body.errors.map(error => error.field)).toEqual(['checks']);
    }
    ctx.expectNothingLeft();
  });
});
