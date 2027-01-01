/** The pinned adaptive block of a run, and what each step of the run does with it (Phase 2, contract B). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { prepare, notePath } from '../pipelines/run-notes.js';
import { buildStepGuidance } from '../pipelines/step-guidance.js';
import { applyDevelopmentAssignment, remainingDeveloper } from '../pipelines/development-assignment.js';
import { createRunViewBuilder } from '../pipelines/run-view.js';
import { parseRunAutonomy } from '../../client/src/utils/pipelineRunRecords.js';

const NOTES = '.codedeck/runs/abcdef12';
const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.useRealTimers();
});

const sha = text => createHash('sha256').update(text).digest('hex');
const agent = (command = 'builders run --auto-checks --policy adaptive-v1 --intent deliver') =>
  ({ id: 'c410a1b2-3456-4789-8abc-def012345678', name: 'Builders', launchCommand: command, resetCommand: '/clear' });
// Verify is never the agent that developed (adaptive-verification.js).
const verifierAgent = () => ({ ...agent(), id: 'b210a1b2-3456-4789-8abc-def012345678', name: 'Checker' });
const node = (name, role, repeat, extra = {}) => ({
  kind: 'node', name, role, askOwner: false, readOnly: false, approval: false, prompt: 'Do the ' + name, repeat,
  agent: role === 'Tester' ? verifierAgent() : agent(), ...extra,
});
const obligations = () => [{ id: 'O1', source: { path: 'request', digest: sha('x'), line: 1, section: null }, occurrence: 1, text: 'Show the total', phase: null }];

function block(intent = 'deliver', list = obligations()) {
  return {
    policy: 'adaptive-v1', intent, obligations: list,
    obligationsDigest: sha(obligationsFile({ intent, progressFile: null, obligations: list })),
    profile: { name: 'builders', revision: sha('profile'), limits: { active: 1, total: 1, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null } },
  };
}

function definition({ adaptive, steps, ...extra } = {}) {
  return {
    workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', workflowName: 'Adaptive', workflowRevision: 1, agentsDecide: true, progressFile: null, notesDir: NOTES,
    steps: steps ?? [node('Develop', 'Developer', { mode: 'once' }), node('Verify', 'Tester', { mode: 'loop_back', toStepIndex: 0, max: 3 })],
    ...(adaptive && { adaptive }), ...extra,
  };
}

const pending = (extra = {}) => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0, ...extra });

function record(def, overrides = {}) {
  return {
    requestId: 'req-' + randomUUID().slice(0, 8), workflowId: def.workflowId, project: 'Demo', input: 'show the total', status: 'pending', stopReason: null,
    currentStepIndex: 0, error: null, definition: def, steps: def.steps.map(() => pending()), homePath: '/srv/app', worktreePath: '/srv/worktrees/app',
    worktreeBranch: 'feature/x', baseCommit: '1'.repeat(40), worktreeState: 'present', worktreeDetail: null, inputRequest: null, taskId: null, finishedAt: null,
    ...overrides,
  };
}

function store(snapshot = ':memory:') {
  const db = new Database(snapshot);
  cleanup.push(() => db.close());
  return { db, runs: createRunStore(db, { now: () => '2026-03-01T10:00:00.000Z', interruptOnStart: false }) };
}

function repo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'adaptive-run-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'ops@example.test');
  git('config', 'user.name', 'ops');
  writeFileSync(path.join(dir, 'app.js'), 'export const total = 1;\n');
  git('add', 'app.js');
  git('commit', '-q', '-m', 'start');
  return { dir, git, head: git('rev-parse', 'HEAD') };
}

describe('adaptive-intake run block: stored with the run', () => {
  it.each(['adaptive-v1', 'adaptive-v2'])('writes and reads the %s block unchanged', policy => {
    const { runs } = store();
    const adaptive = { ...block(), policy };
    const created = runs.create(record(definition({ adaptive })));
    expect(runs.get(created.id).definition.adaptive).toEqual(adaptive);
  });

  it('leaves a run without the block as it was', () => {
    const { runs } = store();
    const created = runs.create(record(definition()));
    expect(Object.hasOwn(runs.get(created.id).definition, 'adaptive')).toBe(false);
  });

  it.each([
    ['policy', b => ({ ...b, policy: 'adaptive-v3' })],
    ['intent', b => ({ ...b, intent: 'guess' })],
    ['obligations', b => ({ ...b, obligations: [] })],
    ['obligationsDigest', b => ({ ...b, obligationsDigest: 'x' })],
    ['profile', b => ({ ...b, profile: null })],
    ['extra', b => ({ ...b, extra: 1 })],
  ])('refuses a damaged %s on write and on read', (field, damage) => {
    const { db, runs } = store();
    expect(() => runs.create(record(definition({ adaptive: damage(block()) })))).toThrow('definition.adaptive.' + field);
    const created = runs.create(record(definition({ adaptive: block() })));
    const stored = JSON.parse(db.prepare('SELECT definition FROM pipeline_runs WHERE id = ?').get(created.id).definition);
    db.prepare('UPDATE pipeline_runs SET definition = ? WHERE id = ?').run(JSON.stringify({ ...stored, adaptive: damage(stored.adaptive) }), created.id);
    expect(() => runs.get(created.id)).toThrow('definition.adaptive.' + field);
  });

  it('refuses obligations that no longer match their digest', () => {
    const { runs } = store();
    const changed = { ...block(), obligations: [{ ...obligations()[0], text: 'Show half of the total' }] };
    expect(() => runs.create(record(definition({ adaptive: changed })))).toThrow('definition.adaptive.obligationsDigest');
  });

  it('refuses an adaptive run that keeps no notes', () => {
    const { runs } = store();
    expect(() => runs.create(record(definition({ adaptive: block(), notesDir: null })))).toThrow('definition.notesDir');
    expect(runs.create(record(definition({ notesDir: null }))).definition.notesDir).toBeNull();
  });
});

describe('adaptive-intake run block: the obligations file', () => {
  it('is written from the definition at every step, over an edited copy', async () => {
    const { dir } = repo();
    const def = definition({ adaptive: block() });
    await prepare({ worktreePath: dir, definition: def, input: 'show the total' });
    const file = path.join(dir, NOTES, 'obligations.json');
    const text = readFileSync(file, 'utf8');
    expect(sha(text)).toBe(def.adaptive.obligationsDigest);
    expect(JSON.parse(text).obligations).toEqual(obligations());
    writeFileSync(file, '{}\n');
    await prepare({ worktreePath: dir, definition: def, input: 'show the total' });
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('is not written for a run without the block', async () => {
    const { dir } = repo();
    await prepare({ worktreePath: dir, definition: definition(), input: 'show the total' });
    expect(() => readFileSync(path.join(dir, NOTES, 'obligations.json'))).toThrow('ENOENT');
  });
});

describe('adaptive-intake run block: step guidance', () => {
  const guide = (def, index) => buildStepGuidance(def, index, { worktreePath: '/srv/worktrees/app' });
  const line = def => 'OBLIGATIONS ' + NOTES + '/obligations.json sha256=' + def.adaptive.obligationsDigest;
  const NOTHING_CHANGES = 'This run only diagnoses: no product or test file may change.';

  it('gives Develop and Verify the obligations line, and Verify judges each one itself', () => {
    const def = definition({ adaptive: block() });
    for (const index of [0, 1]) expect(guide(def, index)).toContain(line(def));
    expect(guide(def, 1)).toContain('Judge each original obligation in that file yourself');
    expect(guide(def, 0)).not.toContain('Judge each original obligation');
    expect(guide(def, 1)).not.toContain(NOTHING_CHANGES);
    expect(guide(def, 1)).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it('tells both steps of a diagnosis that no product or test file may change', () => {
    const def = definition({ adaptive: block('diagnose') });
    for (const index of [0, 1]) expect(guide(def, index)).toContain(NOTHING_CHANGES);
  });

  it('adds nothing to a run without the block', () => {
    for (const index of [0, 1]) expect(guide(definition(), index)).not.toContain('OBLIGATIONS');
  });
});

/** An engine whose terminal never finishes: the test submits each signal itself. */
function engineFor(def, { developmentPolicy, dir, base, shared = store(), overrides = {} } = {}) {
  const { db, runs } = shared;
  let started = null;
  let notify = null;
  let reattached = null;
  const writes = [];
  const engine = createRunEngine({
    verificationLockDir: path.join(dir, '.git', 'verification-lock'),
    runStore: runs, developmentPolicy,
    readAgentPluginsOff: () => [],
    createWorktree: async () => ({ baseCommit: base }),
    startSession: async () => 'Demo-2',
    attachBackground: async () => ({ write: data => writes.push(data), release: () => {} }),
    createWorkflow: ({ notify: tell }) => (notify = tell, {
      start(args, options) { started = { ...args, ...options }; }, stop() {}, readTimeoutsFrom() {},
      exportState: () => (started && { status: 'running', phase: 'waiting', pass: 1, identifier: 'abcd1234-1', passIdentifiers: ['abcd1234-1'], issuedIdentifiers: ['abcd1234-1'],
        request: { requestId: started.requestId, command: started.command } }),
      reattach(state, options) { reattached = options; },
      snapshot: () => ({ status: 'running', active: true, error: null, requestId: started?.requestId ?? null, iteration: 0, limitReached: false }),
    }),
    classifyReadiness: () => 'ready',
    readExecutionState: async () => ({ executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true }),
    readScreen: async () => [],
    readProgressCount: async () => null,
    decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db), noteStore: createNoteStore(db),
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db),
    removeWorktree: async () => ({ ok: true }), listDirtyPaths: async () => [], pathExists: async () => true,
    terminalAvailable: () => true, setTerminalMuted: () => true, listWorktreeTerminals: () => [],
    restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {}, inspectTerminal: async () => ({}), terminalInFolder: async () => true,
    readTimeouts: () => ({ agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 }),
    launchEnterDelayMs: 1, readinessPollMs: 5,
    ...overrides,
  });
  const finish = () => notify({ status: 'complete', active: false, error: null, requestId: started.requestId, iteration: 1, limitReached: false });
  return { db, runs, engine, writes, started: () => started, reattached: () => reattached, finish };
}

const failures = [];
/** The run goes on in the background; what it threw is asserted by the test that waits for it. */
function begin(ctx, id) {
  ctx.done = ctx.engine.start(id).catch(error => failures.push(error));
}

async function stopIfRunning(ctx, id) {
  if (['running', 'needs_input'].includes(ctx.runs.get(id).status)) await ctx.engine.stop(id);
  await ctx.done;
}

/** Starts the run's current step and returns how its agent submits a signal. */
async function running(def, { index = 0 } = {}) {
  const { dir, head, git } = repo();
  const ctx = engineFor(def, { dir, base: head });
  const steps = def.steps.map((_, i) => pending(i < index ? { status: 'complete', sessionId: 'Demo-1', attempt: 1, iteration: 1 } : {}));
  const run = ctx.runs.create(record(def, { homePath: dir, worktreePath: dir, baseCommit: head, worktreeState: 'external', currentStepIndex: index, steps }));
  begin(ctx, run.id);
  await vi.waitFor(() => expect(ctx.started()?.confirmSignal).toBeTypeOf('function'), { timeout: 4000 });
  cleanup.push(() => stopIfRunning(ctx, run.id));
  const note = () => {
    mkdirSync(path.join(dir, NOTES), { recursive: true });
    writeFileSync(path.join(dir, notePath(def, index)), '# Looked at the total\n\nNothing else to record.\n');
  };
  return { ...ctx, id: run.id, dir, git, note, submit: signal => ctx.started().confirmSignal(1, signal) };
}

describe('adaptive-intake run block: a diagnosis changes nothing', () => {
  const changes = {
    'an edited file': ({ dir }) => writeFileSync(path.join(dir, 'app.js'), 'export const total = 2;\n'),
    'a new file': ({ dir }) => writeFileSync(path.join(dir, 'total.test.js'), 'x\n'),
    'a committed change': ({ dir, git }) => { writeFileSync(path.join(dir, 'app.js'), 'export const total = 2;\n'); git('commit', '-qam', 'fix'); },
  };
  const named = { 'an edited file': 'app.js', 'a new file': 'total.test.js', 'a committed change': 'app.js' };

  it.each([[0, 'Develop'], [1, 'Verify']])('refuses the signal of step %i (%s) and names each changed file', async index => {
    for (const [kind, change] of Object.entries(changes)) {
      const ctx = await running(definition({ adaptive: block('diagnose') }), { index });
      ctx.note();
      change(ctx);
      const answer = await ctx.submit('COMPLETE');
      expect(answer, kind).toMatchObject({ ok: false, action: 'correct', stage: 'diagnosis' });
      expect(answer.reason, kind).toContain(named[kind]);
      expect(answer.correction, kind).toContain(named[kind]);
      await stopIfRunning(ctx, ctx.id);
    }
  });

  it('accepts a diagnosis that left only ignored run notes', async () => {
    const ctx = await running(definition({ adaptive: block('diagnose') }));
    ctx.note();
    expect(await ctx.submit('COMPLETE')).toMatchObject({ ok: true });
  });

  // A diagnosis whose last step runs once needs no note for the pass to end, and is still gated.
  const onceLast = () => definition({ adaptive: block('diagnose'), steps: [node('Develop', 'Developer', { mode: 'once' }), node('Verify', 'Tester', { mode: 'once' })] });

  it('refuses a change at a last step that runs once', async () => {
    const ctx = await running(onceLast(), { index: 1 });
    ctx.note();
    changes['an edited file'](ctx);
    expect(await ctx.submit('COMPLETE')).toMatchObject({ ok: false, stage: 'diagnosis' });
  });

  it('refuses it too after the backend restarted during that step', async () => {
    const ctx = await running(onceLast(), { index: 1 });
    ctx.note();
    changes['an edited file'](ctx);
    // Restart from the running snapshot after the old controller releases the host slot.
    const shared = store(ctx.db.serialize());
    await stopIfRunning(ctx, ctx.id);
    const next = engineFor(null, { dir: ctx.dir, shared });
    cleanup.push(() => stopIfRunning(next, ctx.id));
    expect((await next.engine.reconcileOnStartup()).interrupted).toEqual([]);
    await vi.waitFor(() => expect(next.reattached()?.confirmSignal).toBeTypeOf('function'), { timeout: 3000 });
    expect(await next.reattached().confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: false, stage: 'diagnosis' });
  });

  it.each([['a delivery', () => block('deliver')], ['a run without the block', () => undefined]])('lets %s change files', async (_, make) => {
    const ctx = await running(definition({ adaptive: make() }));
    ctx.note();
    changes['an edited file'](ctx);
    expect(await ctx.submit('COMPLETE')).toMatchObject({ ok: true });
  });
});

describe('adaptive-intake run block: Resume and team change', () => {
  const pinned = agent();
  const pairing = { id: 'a76e2213-a049-41a5-a374-664b676be918', revision: 1, name: 'Pair', launchCommand: 'builders run --auto-checks', resetCommand: '/clear' };
  const member = { ...pairing, launchCommand: 'builders run --auto-checks --policy adaptive-v1 --intent diagnose' };
  const policy = () => ({
    select: vi.fn(async () => pairing), checkRoot: vi.fn(async () => {}), owns: () => true,
    selectAdaptive: vi.fn(async () => ({ agent: member, profile: { name: 'pair', revision: sha('p'), limits: {} } })),
  });
  const run = def => ({ host: 'local', purpose: 'work', definition: def, currentStepIndex: 0, worktreeState: 'external', worktreePath: '/srv/worktrees/app', steps: def.steps.map(() => pending()) });

  it.each(['local', 'devbox'])('uses the pinned intent and never the pairing command on %s', async host => {
    const developmentPolicy = policy();
    const def = definition({ adaptive: block('diagnose'), steps: [node('Develop', 'Developer', { mode: 'once' }, { agent: pinned })] });
    const developer = await remainingDeveloper({ ...run(def), host }, developmentPolicy);
    expect(developer).toMatchObject({ launchCommand: member.launchCommand, assignment: { source: 'override' } });
    expect(developmentPolicy.selectAdaptive).toHaveBeenCalledWith({ host, intent: 'diagnose', pinnedPolicy: 'adaptive-v1' });
    expect(developmentPolicy.select).not.toHaveBeenCalled();
    expect(developmentPolicy.checkRoot).toHaveBeenCalledWith('/srv/worktrees/app', { host, intent: 'diagnose', launchCommand: member.launchCommand });
    expect(applyDevelopmentAssignment(run(def), developer).definition.adaptive).toEqual(def.adaptive);
  });

  it('asks again for the profile the run was started with', async () => {
    const developmentPolicy = policy();
    const def = { ...definition({ adaptive: block('diagnose'), steps: [node('Develop', 'Developer', { mode: 'once' }, { agent: pinned })] }), developmentProfile: 'other' };
    await remainingDeveloper(run(def), developmentPolicy);
    expect(developmentPolicy.selectAdaptive).toHaveBeenCalledWith({ host: 'local', intent: 'diagnose', profile: 'other', pinnedPolicy: 'adaptive-v1' });
  });

  it('refuses a profile that no longer fits', async () => {
    const developmentPolicy = policy();
    developmentPolicy.selectAdaptive.mockRejectedValue(Object.assign(new Error('The profile asks for two members'), { status: 409 }));
    await expect(remainingDeveloper(run(definition({ adaptive: block() })), developmentPolicy)).rejects.toMatchObject({ status: 409 });
  });

  it('refuses a policy that cannot choose a single member', async () => {
    const { selectAdaptive, ...old } = policy();
    await expect(remainingDeveloper(run(definition({ adaptive: block() })), old)).rejects.toThrow('selectAdaptive');
    expect(old.select).not.toHaveBeenCalled();
  });

  it('keeps the pairing choice for a run without the block', async () => {
    const developmentPolicy = policy();
    expect(await remainingDeveloper(run(definition()), developmentPolicy)).toMatchObject({ launchCommand: pairing.launchCommand });
    expect(developmentPolicy.selectAdaptive).not.toHaveBeenCalled();
  });
});

describe('adaptive-intake run block: no plan is captured from Develop', () => {
  // A role decides what a Develop step is, so a renamed one is one too.
  const planning = adaptive => definition({ adaptive, progressFile: null, steps: [node('Plan', 'Developer', { mode: 'once' }), node('Verify', 'Tester', { mode: 'once' })] });
  const snapshot = { digest: 'a'.repeat(64), body: { version: 1, requirements: [], dependencies: [], decisions: [] } };

  async function capture(def) {
    const { dir, head } = repo();
    const ctx = engineFor(def, { dir, base: head });
    // Plan capture reads only the notes folder named after the run.
    const id = 'abcdef12-3456-4789-8abc-def012345678';
    const run = ctx.runs.create(record(def, { id, homePath: dir, worktreePath: dir, baseCommit: head, worktreeState: 'external', qualitySnapshot: snapshot }));
    const before = ctx.runs.quality.latestSnapshot(run.id).ordinal;
    begin(ctx, run.id);
    await vi.waitFor(() => expect(ctx.started()?.confirmSignal).toBeTypeOf('function'), { timeout: 5000 });
    cleanup.push(() => stopIfRunning(ctx, run.id));
    mkdirSync(path.join(dir, NOTES), { recursive: true });
    writeFileSync(path.join(dir, NOTES, 'plan.md'), '## Phase 1: Total\n\n- [ ] Show the total\n');
    writeFileSync(path.join(dir, notePath(def, 0)), '# Planned\n');
    expect(await ctx.started().confirmSignal(1, 'COMPLETE')).toMatchObject({ ok: true });
    ctx.finish();
    await vi.waitFor(() => expect(ctx.runs.get(run.id).currentStepIndex).toBe(1), { timeout: 4000 });
    return { ctx, run, before };
  }

  it.each([['adaptive', () => block(), 0], ['legacy', () => undefined, 1]])('%s run', async (_, make, added) => {
    const def = planning(make());
    const { ctx, run, before } = await capture(def);
    expect(ctx.runs.quality.latestSnapshot(run.id).ordinal - before).toBe(added);
  });
});

describe('adaptive-intake run block: views and accounting', () => {
  it('takes the intent of a measured objective from the block', () => {
    const { runs } = store();
    const quality = { qualitySnapshot: { digest: 'a'.repeat(64), body: { version: 1, requirements: [], dependencies: [], decisions: [] } }, objective: { version: 'objective-v1', continuesRunId: null } };
    const diagnosis = runs.create(record(definition({ adaptive: block('diagnose') }), quality));
    const legacy = runs.create(record(definition(), quality));
    expect(runs.quality.objectives.read(diagnosis.id).records[0].body.intent).toBe('diagnose');
    expect(runs.quality.objectives.read(legacy.id).records[0].body.intent).toBe('deliver');
  });

  it('is shown in a run view the client reads', async () => {
    const { runs } = store();
    const created = runs.create(record(definition({ adaptive: block() })));
    const none = { get: () => null, count: () => 0, latestByStep: () => new Map(), listByRun: () => [] };
    const view = await createRunViewBuilder({ runStore: runs, taskStore: none, workflowStore: none, decisionStore: none, noteStore: none, phaseRoundStore: none, progressReader: { worktreeExists: async () => false, read: async () => null } })(runs.get(created.id));
    expect(() => parseRunAutonomy(view)).not.toThrow();
  });
});
