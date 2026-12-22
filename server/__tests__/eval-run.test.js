import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { validateCreateBody, normalizeManifest } from '../../shared/eval-cases.mjs';
import { buildCaseFiles } from '../evals/case-files.js';
import { createEvalRunStore } from '../evals/run-store.js';
import { EVAL_WORKFLOW_ID, EVAL_WORKFLOW_NAME, runEvalRun } from '../evals/eval-run.js';
import { EVAL_STEP_GUIDANCE, buildStepGuidance } from '../pipelines/step-guidance.js';
import { createRunStore } from '../pipelines/run-store.js';

const cleanups = [];
const databases = [];
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
  cleanups.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codedeck-eval-run-'));
  cleanups.push(dir);
  return dir;
};

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(repo, name, content, message) {
  writeFileSync(path.join(repo, name), content);
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}

function projectFixture() {
  const repo = temp();
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.email', 'eval@test.local');
  git(repo, 'config', 'user.name', 'Eval Test');
  const source = commitFile(repo, 'value.txt', '1\n', 'source');
  const solution = commitFile(repo, 'value.txt', '2\n', 'solution');
  return { repo, source, solution };
}

const soundCheck = (overrides = {}) => ({
  id: 'value-check',
  label: 'value is two',
  command: 'test "$(cat value.txt)" = 2',
  patch: false,
  expect: 'pass',
  before: 'pass',
  required: true,
  timeoutSec: 60,
  ...overrides,
});

const bodyFor = (fixture, overrides = {}) => ({
  name: 'Value case',
  role: 'Developer',
  kind: 'developer',
  project: 'shop',
  repository: 'api',
  sourceCommit: fixture.source,
  seed: null,
  seedCommitted: false,
  solution: { from: fixture.source, to: fixture.solution },
  hidden: { commit: fixture.solution, paths: [] },
  prompt: 'Set the value to two.',
  readOnly: false,
  progressFile: null,
  notes: [],
  setup: false,
  checks: [soundCheck()],
  checkPatches: {},
  ticks: [],
  signal: 'COMPLETE',
  referenceSec: 60,
  timeLimitSec: 120,
  ...overrides,
});

async function caseSetup(overrides = {}) {
  const fixture = projectFixture();
  const body = bodyFor(fixture, overrides);
  const casesRoot = temp();
  const caseId = randomUUID();
  await buildCaseFiles({ checkoutPath: fixture.repo, value: body, casesRoot, caseId });
  const manifest = normalizeManifest(validateCreateBody(body));
  return { fixture, casesRoot, caseId, manifest };
}

function evalStore() {
  const db = new Database(':memory:');
  databases.push(db);
  const store = createEvalRunStore(db);
  const batch = store.createBatch({
    role: 'Developer',
    agentId: randomUUID(),
    agentRevision: 1,
    profile: { provider: 'codex', model: 'm', effort: 'medium' },
    cases: [{ caseId: randomUUID(), revision: 1 }],
    runsPerCase: 3,
  });
  return { store, batch };
}

function writeStub(dir, name, source) {
  const script = path.join(dir, name);
  writeFileSync(script, `#!/usr/bin/env node\n${source}\n`);
  chmodSync(script, 0o755);
  return script;
}

const SIGNAL_RE = /\[\[CDW:([\w-]+):(COMPLETE|CONTINUE|NEEDS_INPUT)\]\]?/;

/**
 * A scripted terminal in place of an agent CLI: runs the setup command, then the
 * agent's launch command, in the eval repository, and reads the run's ending from
 * the [[CDW:…]] signal protocol the real engine uses. Special markers stand in for
 * the readiness classifier the fake cannot replicate: EVAL_PROMPT_TAKEN (the agent
 * took the prompt) and EVAL_AGENT_DIALOG (a trust/permission/sign-in dialog).
 */
function scriptedPipeline() {
  const calls = { starts: [], stops: 0, closes: 0, setupRuns: 0 };
  const children = new Map();
  const runCommand = (command, cwd, env) => new Promise((resolve) => {
    // Its own process group, so stop() reaches what the shell started as well as the shell: a
    // shell that does not replace itself with its command (dash) leaves that command running,
    // holding the output pipe open, when only the shell is killed.
    const child = spawn('sh', ['-c', command], { cwd, env: { ...process.env, ...env }, detached: true });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', () => resolve({ output, code: 127 }));
    child.on('close', (code) => resolve({ output, code: code ?? 127 }));
    children.set(child.pid, child);
    child.on('close', () => children.delete(child.pid));
  });
  return {
    calls,
    async startRun(request) {
      calls.starts.push(request);
      const pipelineRunId = randomUUID();
      const iterationId = randomUUID();
      const startedAt = Date.now();
      const { worktreePath, definition, agent, effort } = request;
      let markStepStart;
      const stepStart = new Promise((resolve) => { markStepStart = resolve; });
      const settle = (async () => {
        // The Setup step runs first when the frozen definition holds one, as in the real engine.
        const setupStep = definition.steps.find((step) => step.kind === 'setup');
        if (setupStep) {
          calls.setupRuns += 1;
          const done = await runCommand(setupStep.agent.launchCommand, worktreePath, {});
          if (done.code !== 0) return { status: 'setup', setupFailed: true, activeMs: Date.now() - startedAt };
        }
        markStepStart();
        const env = { ITER_ID: iterationId };
        const done = await runCommand(agent.launchCommand, worktreePath, env);
        const match = done.output.match(SIGNAL_RE);
        const dialog = done.output.includes('EVAL_AGENT_DIALOG');
        const promptTaken = done.output.includes('EVAL_PROMPT_TAKEN');
        const askedOwner = match?.[2] === 'NEEDS_INPUT' && match?.[1] === iterationId;
        const signal = match && match[1] === iterationId && match[2] !== 'NEEDS_INPUT' ? match[2] : null;
        if (dialog) return { status: 'error', dialog: true, activeMs: Date.now() - startedAt };
        if (!promptTaken && !match) {
          return { status: 'error', promptTaken: false, activeMs: Date.now() - startedAt };
        }
        if (done.code !== 0 && !match) {
          return { status: 'failed', stepFailed: true, promptTaken: true, signal, askedOwner, activeMs: Date.now() - startedAt };
        }
        void effort;
        void definition;
        return { status: 'settled', signal, askedOwner, promptTaken: true, stepFailed: false, activeMs: Date.now() - startedAt };
      })();
      const stop = () => {
        calls.stops += 1;
        for (const child of children.values()) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch (error) {
            // The group ended between the listing and the kill; anything else is a real failure.
            if (error.code !== 'ESRCH') throw error;
          }
        }
      };
      return { pipelineRunId, waitSettled: () => settle, stepStart, stop };
    },
    async closeTerminals() { calls.closes += 1; },
  };
}

function manualClock() {
  const timers = new Map();
  let seq = 0;
  return {
    timers,
    setTimeout: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    fire() { const pending = [...timers.values()]; timers.clear(); for (const fn of pending) fn(); },
  };
}

const agentFor = (launchCommand) => ({ id: randomUUID(), name: 'scripted', launchCommand, resetCommand: '/clear' });

async function runCase(overrides = {}, pipeline = scriptedPipeline(), clock = undefined) {
  const { fixture, casesRoot, caseId, manifest } = await caseSetup(overrides.body ?? {});
  const { store, batch } = evalStore();
  const run = store.createRun({
    batchId: batch.id,
    caseId,
    caseRevision: 1,
    ordinal: overrides.ordinal ?? 1,
  });
  const dir = temp();
  const stubDir = temp();
  const setup = {
    runStore: store,
    runId: run.id,
    caseRow: { id: caseId, kind: overrides.kind ?? 'developer', role: 'Developer', manifest },
    agent: overrides.agent ?? agentFor(path.join(stubDir, 'agent')),
    effort: 'medium',
    setupAgent: overrides.setupAgent ?? null,
    project: 'shop',
    homePath: fixture.repo,
    casesRoot,
    workRoot: path.join(dir, 'work'),
    pipeline,
    ...(clock ? { clock } : {}),
  };
  return { fixture, casesRoot, caseId, manifest, store, batch, run, setup, stubDir, pipeline };
}

const applyFixStub = `
console.log('EVAL_PROMPT_TAKEN');
require('node:fs').writeFileSync('value.txt', '2\\n');
console.log('[[CDW:' + process.env.ITER_ID + ':COMPLETE]]');
`;

describe('runEvalRun end to end with a scripted terminal (Spec §8.4, §8.9)', () => {
  it('scores passed when the scripted agent applies the right change', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    const finished = await runEvalRun(ctx.setup);
    expect(finished.state).toBe('passed');
    expect(finished.reason).toBe(null);
    expect(finished.results).toMatchObject({ signal: 'COMPLETE', checks: [{ checkId: 'value-check', expected: 'pass', observed: 'pass' }], ticks: [] });
    expect(finished.results.checks[0].tail).toEqual(expect.any(String));
    expect(typeof finished.activeMs).toBe('number');
    expect(finished.pipelineRunId).toEqual(expect.any(String));
    // The eval repository holds the snapshot commit and the seed, and no other commit; no remote.
    const repo = `${ctx.setup.workRoot}/repo`;
    expect(execFileSync('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()).toBe('1');
    expect(execFileSync('git', ['-C', repo, 'remote'], { encoding: 'utf8' }).trim()).toBe('');
    // The pipeline run is a measurement outside any task, with the frozen definition.
    const start = ctx.pipeline.calls.starts[0];
    expect(start).toMatchObject({ purpose: 'eval', taskId: null, project: 'shop', effort: 'medium' });
    expect(start.worktreePath).toBe(repo);
    expect(start.definition).toMatchObject({
      workflowId: EVAL_WORKFLOW_ID, workflowName: EVAL_WORKFLOW_NAME, workflowRevision: 1,
    });
    expect(start.definition.agentsDecide).toBe(true);
    expect(start.definition.steps).toHaveLength(1);
    expect(start.definition.steps[0]).toMatchObject({
      kind: 'node', name: 'Developer', role: 'Developer', prompt: 'Set the value to two.',
      readOnly: false, approval: false, askOwner: true, repeat: { mode: 'once' },
    });
    // The guidance is built by the engine from the definition and the run's purpose, not
    // stored in the definition: an eval step is told it is a measurement (Spec §8.4).
    expect(Object.hasOwn(start.definition, 'guidance')).toBe(false);
    expect(buildStepGuidance(start.definition, 0, {
      worktreePath: start.worktreePath, purpose: 'eval',
    })).toContain(EVAL_STEP_GUIDANCE);
    expect(ctx.pipeline.calls.closes).toBe(1);
  });

  it('builds a frozen definition the production run store accepts for a purpose-eval run', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    await runEvalRun(ctx.setup);
    const started = ctx.pipeline.calls.starts[0];
    const db = new Database(':memory:');
    databases.push(db);
    const runs = createRunStore(db);
    // The real engine creates its pipeline_runs row from this definition (§8.4): an
    // unknown or missing field is refused there, so this is the shape Phase 3 starts.
    const created = runs.create({
      requestId: 'eval-run-definition-1',
      workflowId: started.definition.workflowId,
      purpose: 'eval',
      project: 'shop',
      input: 'eval measurement',
      status: 'pending',
      stopReason: null,
      currentStepIndex: 0,
      error: null,
      definition: started.definition,
      steps: [{ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 }],
      homePath: '/tmp/home',
      worktreePath: started.worktreePath,
      worktreeBranch: 'codedeck/eval-definition',
      baseCommit: null,
      worktreeState: 'not_created',
      worktreeDetail: null,
      inputRequest: null,
      taskId: null,
      finishedAt: null,
    });
    expect(created.purpose).toBe('eval');
    expect(created.taskId).toBe(null);
    expect(created.definition.steps.map((step) => step.kind)).toEqual(['node']);
  });

  it('scores check_failed when the scripted agent changes nothing', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', `
console.log('EVAL_PROMPT_TAKEN');
console.log('[[CDW:' + process.env.ITER_ID + ':COMPLETE]]');
`);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'failed', reason: 'check_failed' });
    expect(finished.results.checks[0]).toMatchObject({ observed: 'fail' });
  });

  it('scores signal_mismatch when the step ends with the other signal', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', `
console.log('EVAL_PROMPT_TAKEN');
require('node:fs').writeFileSync('value.txt', '2\\n');
console.log('[[CDW:' + process.env.ITER_ID + ':CONTINUE]]');
`);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'failed', reason: 'signal_mismatch' });
  });

  it('scores tick_mismatch when a task box is not as the case expects', async () => {
    const ctx = await runCase({
      body: {
        progressFile: 'TODO.md',
        ticks: [{ task: 'Write the test', expect: 'unticked' }],
        checks: [soundCheck({ before: 'fail' })],
      },
    });
    writeStub(ctx.stubDir, 'agent', `
console.log('EVAL_PROMPT_TAKEN');
require('node:fs').writeFileSync('value.txt', '2\\n');
require('node:fs').writeFileSync('TODO.md', '- [x] Write the test\\n');
console.log('[[CDW:' + process.env.ITER_ID + ':COMPLETE]]');
`);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'failed', reason: 'tick_mismatch' });
    expect(finished.results.ticks).toEqual([{ task: 'Write the test', expected: 'unticked', actual: 'ticked' }]);
  });

  it('scores asked_owner when the scripted agent uses NEEDS_INPUT', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', `
console.log('EVAL_PROMPT_TAKEN');
console.log('[[QUESTIONS:test]]');
console.log('[[CDW:' + process.env.ITER_ID + ':NEEDS_INPUT]]');
`);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'failed', reason: 'asked_owner' });
  });

  it('scores time_limit when the scripted agent is still working at the time limit', async () => {
    const clock = manualClock();
    const ctx = await runCase({}, scriptedPipeline(), clock);
    writeStub(ctx.stubDir, 'agent', `require('node:timers').setTimeout(() => {}, 30000);`);
    const pending = runEvalRun(ctx.setup);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(clock.timers.size).toBe(1);
    clock.fire();
    const finished = await pending;
    expect(finished).toMatchObject({ state: 'failed', reason: 'time_limit' });
    expect(ctx.pipeline.calls.stops).toBe(1);
    expect(ctx.pipeline.calls.closes).toBe(1);
  });

  it('starts the time limit with the measured step, never during Setup', async () => {
    const clock = manualClock();
    const ctx = await runCase(
      { body: { setup: true }, setupAgent: agentFor('sleep 0.3') },
      scriptedPipeline(),
      clock,
    );
    writeStub(ctx.stubDir, 'agent', `require('node:timers').setTimeout(() => {}, 30000);`);
    const pending = runEvalRun(ctx.setup);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ctx.pipeline.calls.setupRuns).toBe(1);
    // Setup is not counted: the measured step has not begun, so no limit is running.
    expect(clock.timers.size).toBe(0);
    for (let attempt = 0; attempt < 40 && clock.timers.size === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(clock.timers.size).toBe(1);
    clock.fire();
    const finished = await pending;
    expect(finished).toMatchObject({ state: 'failed', reason: 'time_limit' });
    expect(ctx.pipeline.calls.stops).toBe(1);
  });

  it('scores agent_failed when the scripted agent exits without its signal', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', `console.log('EVAL_PROMPT_TAKEN');\nprocess.exit(3);`);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'failed', reason: 'agent_failed' });
  });

  it('scores agent_unavailable when the scripted agent never takes the prompt', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', `process.exit(0);`);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'error', reason: 'agent_unavailable' });
    expect(finished.results).toBe(null);
  });

  it('passes an expect-fail check on a check patch only when the command fails with the patch applied, and reverses the patch', async () => {
    // A new-file patch applies to the seeded and the solved tree alike; with it
    // applied the agent's fixed tree must fail the command.
    const breaking = `diff --git a/broken.txt b/broken.txt
new file mode 100644
index 0000000..3be9c85
--- /dev/null
+++ b/broken.txt
@@ -0,0 +1 @@
+broken
`;
    const ctx = await runCase({
      body: {
        checks: [soundCheck(), {
          id: 'broken-check', label: 'broken build fails',
          command: 'test "$(cat value.txt)" = 2 || exit 2; if test -e broken.txt; then echo "patch applied"; exit 1; fi',
          patch: true, expect: 'fail', before: 'fail', required: true, timeoutSec: 60,
        }],
        checkPatches: { 'broken-check': breaking },
      },
    });
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'passed', reason: null });
    expect(finished.results.checks.find((check) => check.checkId === 'broken-check')).toMatchObject({
      expected: 'fail', observed: 'fail', exitCode: 1, tail: 'patch applied\n',
    });
    // The check patch is reversed afterwards: the agent's answer stands.
    expect(readFileSync(`${ctx.setup.workRoot}/repo/value.txt`, 'utf8')).toBe('2\n');
    expect(existsSync(`${ctx.setup.workRoot}/repo/broken.txt`)).toBe(false);

  });

  it('scores agent_dialog when the scripted agent meets a CLI dialog', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', `console.log('EVAL_AGENT_DIALOG');`);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'error', reason: 'agent_dialog' });
    expect(ctx.pipeline.calls.closes).toBe(1);
  });

  it('scores setup_failed when the Setup step does not complete', async () => {
    const ctx = await runCase(
      { body: { setup: true }, setupAgent: agentFor('exit 1') },
    );
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'error', reason: 'setup_failed' });
    expect(ctx.pipeline.calls.setupRuns).toBe(1);
    expect(ctx.pipeline.calls.closes).toBe(1);
  });

  it('runs Setup first and gives the step two frozen steps when the case asks for it', async () => {
    const setupAgent = agentFor(`echo setup-ok`);
    const ctx = await runCase({ body: { setup: true }, setupAgent });
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    const finished = await runEvalRun(ctx.setup);
    expect(finished.state).toBe('passed');
    expect(ctx.pipeline.calls.starts[0].definition.steps.map((step) => step.kind)).toEqual(['setup', 'node']);
  });

  it('scores case_unreadable when a case file goes missing, with no results', async () => {
    const ctx = await runCase();
    rmSync(path.join(ctx.casesRoot, ctx.caseId, 'source.tar'));
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    const finished = await runEvalRun(ctx.setup);
    expect(finished).toMatchObject({ state: 'error', reason: 'case_unreadable' });
    expect(finished.results).toBe(null);
  });

  it('places the case notes in the run notes folder before the step starts', async () => {
    const ctx = await runCase({ body: { notes: [{ name: '01-develop.md', content: '# Pass 1\nWork' }] } });
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    const finished = await runEvalRun(ctx.setup);
    expect(finished.state).toBe('passed');
    const notesDir = `${ctx.setup.workRoot}/repo/.codedeck/runs/${ctx.run.id.slice(0, 8)}`;
    expect(readFileSync(path.join(notesDir, '01-develop.md'), 'utf8')).toBe('# Pass 1\nWork');
    expect(existsSync(notesDir)).toBe(true);
  });

  it('records the run lifecycle: its pipeline run, start, end and active time', async () => {
    const ctx = await runCase();
    writeStub(ctx.stubDir, 'agent', applyFixStub);
    const finished = await runEvalRun(ctx.setup);
    expect(finished.pipelineRunId).toEqual(expect.any(String));
    expect(typeof finished.startedAt).toBe('string');
    expect(typeof finished.finishedAt).toBe('string');
    expect(Date.parse(finished.finishedAt) >= Date.parse(finished.startedAt)).toBe(true);
    expect(typeof finished.activeMs).toBe('number');
    expect(ctx.store.getRun(ctx.run.id)).toEqual(finished);
  });
});

describe('eval step guidance (Spec §8.4)', () => {
  it('tells an eval step the run is a measurement with nowhere to publish and no answered input', () => {
    expect(EVAL_STEP_GUIDANCE).toMatch(/measurement/);
    expect(EVAL_STEP_GUIDANCE).toMatch(/must not push/);
    expect(EVAL_STEP_GUIDANCE).toMatch(/pull request|merge request/);
    expect(EVAL_STEP_GUIDANCE).toMatch(/deploy/);
    expect(EVAL_STEP_GUIDANCE).toMatch(/outside the eval repository/);
    expect(EVAL_STEP_GUIDANCE).toMatch(/NEEDS_INPUT/);
  });

  it('is added only to an eval run’s node step, and never to an ordinary run', () => {
    const agent = { id: randomUUID(), name: 'a', launchCommand: 'a', resetCommand: '/clear' };
    const definition = {
      agentsDecide: true,
      notesDir: null,
      progressFile: null,
      steps: [{ kind: 'node', name: 'Developer', role: 'Developer', prompt: 'do it', readOnly: false, approval: false, askOwner: true, repeat: { mode: 'once' }, agent }],
    };
    expect(buildStepGuidance(definition, 0, { worktreePath: '/tmp/eval-repo', purpose: 'eval' })).toContain(EVAL_STEP_GUIDANCE);
    expect(buildStepGuidance(definition, 0, { worktreePath: '/tmp/eval-repo', purpose: 'work' })).not.toContain(EVAL_STEP_GUIDANCE);
    expect(buildStepGuidance(definition, 0, { worktreePath: '/tmp/eval-repo' })).not.toContain(EVAL_STEP_GUIDANCE);
    expect(() => buildStepGuidance(definition, 0, { worktreePath: '/tmp/eval-repo', purpose: 'trial' }))
      .toThrow('purpose must be work or eval');
    // Even when the run store names the project's repositories, an eval step is never
    // pointed at them: the answer may sit in a later commit there (Spec §8.2).
    const places = {
      current: 'api',
      worktrees: [{ repository: 'api', path: '/tmp/eval-repo' }],
      readOnly: [{ repository: 'web', path: '/tmp/project/web' }],
    };
    const evalGuidance = buildStepGuidance(definition, 0, { worktreePath: '/tmp/eval-repo', purpose: 'eval', places });
    expect(evalGuidance).toContain(EVAL_STEP_GUIDANCE);
    expect(evalGuidance).not.toContain('/tmp/project/web');
    expect(buildStepGuidance(definition, 0, { worktreePath: '/tmp/eval-repo', purpose: 'work', places }))
      .toContain('/tmp/project/web');
  });
});
