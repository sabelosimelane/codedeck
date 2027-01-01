import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createEvalPipeline } from '../evals/eval-pipeline.js';
import { createWorkflowExecutor, incompatibility } from '../evals/workflow-executor.js';

const dirs = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function inputs() {
  const node = {
    name: 'Build',
    role: 'Developer',
    repeat: { mode: 'once' },
    prompt: 'Do {input}',
    approval: false,
    readOnly: false,
    askOwner: false,
  };
  const workflow = {
    id: randomUUID(),
    revision: 2,
    name: 'Trial',
    agentsDecide: true,
    progressFile: '{input}',
    nodes: [
      { ...node, enabled: false, name: 'Disabled' },
      node,
      {
        ...node,
        name: 'Verify',
        prompt: 'Check it',
        readOnly: true,
        repeat: { mode: 'loop_back', max: 3, to: 'Build' },
      },
    ],
  };
  const agent = {
    id: randomUUID(),
    revision: 1,
    name: 'Eval',
    launchCommand: 'command codex --model example',
    resetCommand: '/new',
  };
  const caseRow = {
    id: randomUUID(),
    project: 'shop',
    kind: 'tester',
    state: 'ready',
    revision: 1,
    validation: {
      revision: 1,
      passed: true,
      at: new Date().toISOString(),
      problems: [],
      after: null,
      before: [{ checkId: 'value', expected: 'fail', observed: 'fail', exitCode: 1, timedOut: false, ms: 1 }],
    },
    manifest: {
      sourceCommit: 'a'.repeat(40),
      seed: null,
      seedCommitted: false,
      solution: null,
      prompt: 'Set value to two.',
      readOnly: false,
      progressFile: 'plan.md',
      notes: [{ name: 'brief.md', bytes: 2 }],
      setup: false,
      checks: [
        {
          id: 'value',
          label: 'value',
          command: 'cmp value.txt expected.txt',
          expect: 'pass',
          before: 'fail',
          patch: false,
          required: true,
          timeoutSec: 20,
        },
      ],
      ticks: [{ task: 'Set value', expect: 'ticked' }],
      signal: 'COMPLETE',
      hiddenCommit: 'b'.repeat(40),
      hiddenPaths: ['expected.txt'],
      referenceSec: 60,
      timeLimitSec: 120,
    },
  };
  return { workflow, agent, caseRow, runId: randomUUID(), signal: new AbortController().signal };
}

it('refuses an Adaptive arm when the executor cannot pin obligations and the independent verifier', async () => {
  const args = inputs();
  args.workflow.source = { kind: 'builtin', id: 'adaptive-workflow' };
  const pipeline = { startRun: vi.fn(), closeTerminals: vi.fn() };
  const execute = createWorkflowExecutor({
    pipeline,
    runStore: { get: vi.fn() },
    casesRoot: os.tmpdir(),
    workRoot: os.tmpdir(),
  });
  expect(incompatibility(args.workflow, args.caseRow, args.agent)).toMatch(/independent verifier/i);
  await expect(execute(args)).resolves.toMatchObject({ status: 'error', reason: expect.stringMatching(/independent verifier/i) });
  expect(pipeline.startRun).not.toHaveBeenCalled();
});

it.each([
  ['Please provide a diagnosis.', null],
  ['Please provide a brief, written diagnosis.', null],
  ['Please provide a diagnosis regarding Save.', null],
  ['Please provide a written diagnosis explaining why Save failed.', null],
  ['Please provide a diagnosis-only report.', null],
  ['Please provide a brief written concise diagnosis only.', null],
  ['Please provide a brief diagnosis only.', null],
  ['Please provide a brief written diagnosis only.', null],
  ['Move Save beside Cancel.', /read-only/i],
])('checks read-only Adaptive trial eligibility for "%s"', (prompt, refusal) => {
  const { workflow, caseRow, agent } = inputs();
  workflow.source = { kind: 'builtin', id: 'adaptive-workflow', version: 1 };
  workflow.nodes[2].role = 'Tester';
  Object.assign(caseRow.manifest, { prompt, readOnly: true });
  const developer = { ...agent, id: randomUUID(), name: 'Dev Agent', launchCommand: 'command codex --model dev' };
  const eligibility = incompatibility(workflow, caseRow, agent, developer);
  if (refusal) expect(eligibility).toMatch(refusal);
  else expect(eligibility).toBeNull();
});

it('pins original obligations and independent verifier/developer presets for an Adaptive arm', async () => {
  const f = fixture();
  f.args.workflow.source = { kind: 'builtin', id: 'adaptive-workflow', version: 1 };
  f.args.workflow.agentsDecide = true;
  f.args.workflow.nodes[2].role = 'Tester';
  const developer = { ...f.args.agent, id: randomUUID(), name: 'Dev Agent', launchCommand: 'command codex --model dev' };
  // Same preset id or command must be refused.
  expect(incompatibility(f.args.workflow, f.args.caseRow, f.args.agent, f.args.agent)).toMatch(/different Developer/i);
  expect(incompatibility(f.args.workflow, f.args.caseRow, f.args.agent, { ...developer, launchCommand: f.args.agent.launchCommand })).toMatch(/different Developer/i);
  expect(incompatibility(f.args.workflow, f.args.caseRow, f.args.agent, developer)).toBeNull();

  // Manifest note colliding with obligations.json must be refused.
  const colliding = structuredClone(f.args.caseRow);
  colliding.manifest.notes.push({ name: 'obligations.json', bytes: 2 });
  expect(incompatibility(f.args.workflow, colliding, f.args.agent, developer)).toMatch(/overlap/i);

  // Read-only case with a deliver prompt must be refused; diagnose prompt is allowed.
  const readOnlyDeliver = structuredClone(f.args.caseRow);
  readOnlyDeliver.manifest.readOnly = true;
  expect(incompatibility(f.args.workflow, readOnlyDeliver, f.args.agent, developer)).toMatch(/read-only/i);
  const readOnlyDiagnose = structuredClone(readOnlyDeliver);
  readOnlyDiagnose.manifest.prompt = 'Diagnose why value.txt is wrong without editing files.';
  expect(incompatibility(f.args.workflow, readOnlyDiagnose, f.args.agent, developer)).toBeNull();

  let capturedObligationsText = null;
  f.pipeline.startRun.mockImplementationOnce(async ({ definition, worktreePath }) => {
    writeFileSync(path.join(worktreePath, 'value.txt'), '2');
    writeFileSync(path.join(worktreePath, 'plan.md'), '- [x] Set value');
    capturedObligationsText = readFileSync(path.join(worktreePath, definition.notesDir, 'obligations.json'), 'utf8');
    return f.handle;
  });

  const result = await f.execute({ ...f.args, developer });
  expect(result.status).toBe('passed');
  const { definition } = f.pipeline.startRun.mock.calls[0][0];
  expect(definition.adaptive).toBeDefined();
  expect(definition.adaptive.policy).toBe('adaptive-v2');
  expect(definition.adaptive.intent).toBe('deliver');
  expect(definition.adaptive.obligations.length).toBeGreaterThan(0);
  expect(definition.adaptive.profile.limits.active).toBe(1);
  expect(definition.adaptive.profile.limits.total).toBe(1);
  expect(definition.steps[0].agent.id).toBe(developer.id);
  expect(definition.steps[1].agent.id).toBe(f.args.agent.id);
  expect(capturedObligationsText).toBeTruthy();
  const { createHash } = await import('node:crypto');
  expect(createHash('sha256').update(capturedObligationsText).digest('hex')).toBe(definition.adaptive.obligationsDigest);
});

function fixture() {
  const args = inputs();
  const casesRoot = mkdtempSync(path.join(os.tmpdir(), 'workflow-arm-'));
  dirs.push(casesRoot);
  const dir = path.join(casesRoot, args.caseRow.id);
  mkdirSync(path.join(dir, 'hidden'), { recursive: true });
  mkdirSync(path.join(dir, 'notes'));
  writeFileSync(path.join(dir, 'hidden/expected.txt'), '2');
  writeFileSync(path.join(dir, 'notes/brief.md'), 'ok');
  writeFileSync(path.join(casesRoot, 'value.txt'), '1');
  execFileSync('tar', ['-cf', path.join(dir, 'source.tar'), '-C', casesRoot, 'value.txt']);
  const ending = {
    status: 'complete',
    signal: 'COMPLETE',
    setupFailed: false,
    askedOwner: false,
    dialog: false,
    stepFailed: false,
    quotaRefused: false,
    promptTaken: true,
    interrupted: false,
    activeMs: 13,
  };
  const handle = { pipelineRunId: args.runId, stop: vi.fn(), waitSettled: vi.fn(async () => ending) };
  const run = {
    status: 'complete',
    steps: [12, 13].map((elapsedMs, i) => ({
      status: 'complete',
      elapsedMs,
      roundsCompleted: i,
      attempt: 2,
      iteration: 1,
      priorSessionIds: ['first'],
      sessionId: 'second',
    })),
  };
  const pipeline = {
    startRun: vi.fn(async ({ worktreePath }) => {
      writeFileSync(path.join(worktreePath, 'plan.md'), '- [x] Set value');
      return handle;
    }),
    closeTerminals: vi.fn(),
  };
  const config = {
    pipeline,
    runStore: { get: () => run },
    casesRoot,
    workRoot: path.join(casesRoot, 'work'),
  };
  return { args, config, ending, run, handle, pipeline, execute: createWorkflowExecutor(config) };
}

it('freezes enabled workflow in a fresh repo, closes before scoring, counts all steps and checks hidden files', async () => {
  const { args, pipeline, execute, handle } = fixture();
  expect(incompatibility(args.workflow, args.caseRow, args.agent)).toBeNull();
  let launch;
  pipeline.startRun.mockImplementation(async (request) => {
    launch = request;
    writeFileSync(
      path.join(launch.worktreePath, launch.definition.notesDir, '01-verify.md'),
      'Device verification pending',
    );
    writeFileSync(path.join(launch.worktreePath, 'value.txt'), '2');
    writeFileSync(path.join(launch.worktreePath, 'plan.md'), '- [x] Set value');
    return handle;
  });
  pipeline.closeTerminals.mockImplementation(() => {
    expect(existsSync(path.join(launch.worktreePath, 'expected.txt'))).toBe(false);
  });
  expect(await execute(args)).toEqual({
    status: 'passed',
    reason: expect.any(String),
    launches: 4,
    proofGaps: 1,
    missingFinalNotes: 0,
    loops: 1,
    activeMs: 25,
    checks: [{ id: 'value', passed: true }],
  });
  expect(launch).toMatchObject({
    purpose: 'eval',
    taskId: null,
    homePath: launch.worktreePath,
    definition: {
      workflowId: args.workflow.id,
      workflowRevision: 2,
      agentsDecide: false,
      progressFile: 'plan.md',
      steps: [
        {
          name: 'Build',
          prompt: expect.stringContaining('Do plan.md'),
          agent: { id: args.agent.id },
          askOwner: true,
        },
        {
          name: 'Verify',
          readOnly: true,
          prompt: expect.stringContaining('Set value to two.'),
          repeat: { mode: 'loop_back', max: 3, toStepIndex: 0 },
        },
      ],
    },
  });
  expect(readFileSync(path.join(launch.worktreePath, launch.definition.notesDir, 'brief.md'), 'utf8')).toBe(
    'ok',
  );
  expect(pipeline.closeTerminals).toHaveBeenCalledExactlyOnceWith(args.runId);
});

it('cannot pass on COMPLETE alone, or with missing ticks', async () => {
  const { args, execute, pipeline, handle } = fixture();
  expect(await execute(args)).toMatchObject({
    status: 'failed',
    missingFinalNotes: 1,
    proofGaps: 0,
    reason: 'check_failed',
    checks: [{ id: 'value', passed: false }],
  });
  args.runId = handle.pipelineRunId = randomUUID();
  pipeline.startRun.mockImplementation(async ({ worktreePath }) => {
    writeFileSync(path.join(worktreePath, 'value.txt'), '2');
    return handle;
  });
  expect(await execute(args)).toMatchObject({ status: 'failed', reason: 'tick_mismatch' });
});

it('does not score timeouts, unavailable agents, symlinked destinations, missing commands, or corrupt metrics', async () => {
  for (const mode of ['quota', 'symlink', 'missing', 'bad metric', 'limit', 'engine']) {
    const { args, execute, pipeline, run, ending, handle } = fixture();
    if (mode === 'quota') ending.quotaRefused = true;
    if (mode === 'symlink')
      pipeline.startRun.mockImplementation(async ({ worktreePath }) => {
        symlinkSync('value.txt', path.join(worktreePath, 'expected.txt'));
        return handle;
      });
    if (mode === 'missing') args.caseRow.manifest.checks[0].command = 'command-that-does-not-exist';
    if (mode === 'bad metric') run.steps[0].elapsedMs = -1;
    if (mode === 'limit') ending.status = 'limit_paused';
    if (mode === 'engine') handle.waitSettled.mockRejectedValue(new Error('private'));
    expect(await execute(args), mode).toMatchObject({
      status: 'error',
      reason: expect.not.stringContaining('private'),
    });
    expect(pipeline.closeTerminals).toHaveBeenCalledOnce();
  }
});

it('enforces the deadline from the first step, and honours cancellation', async () => {
  vi.useFakeTimers();
  for (const cancel of [true, false]) {
    const { args, execute, handle, pipeline } = fixture();
    const controller = new AbortController();
    handle.waitSettled.mockReturnValue(new Promise(() => {}));
    const result = execute({ ...args, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(1);
    if (cancel) controller.abort();
    else await vi.advanceTimersByTimeAsync(120000);
    expect(await result).toMatchObject({ status: 'error' });
    expect(handle.stop).toHaveBeenCalledOnce();
    expect(pipeline.closeTerminals).toHaveBeenCalledOnce();
  }
});

it('blocks incompatible cases, dangerous agents and invalid fields before launch', async () => {
  const { config, execute, args } = fixture();
  for (const key of Object.keys(config))
    expect(() => createWorkflowExecutor({ ...config, [key]: null })).toThrow(key);
  for (const key of ['signal', 'runId']) await expect(execute({ ...args, [key]: null })).rejects.toThrow(key);
  for (const mutate of [
    (w, c, a) => {
      a.id = '';
    },
    (w, c, a) => {
      a.name = null;
    },
    (w, c, a) => {
      a.revision = 0;
    },
    (w, c, a) => {
      a.launchCommand = 'command codex --dangerously-bypass-approvals-and-sandbox';
    },
    (w, c, a) => {
      a.launchCommand = 'custom';
    },
    (w, c, a) => {
      a.resetCommand = '/trust';
    },
    (w, c) => {
      c.id = '../';
    },
    (w, c) => {
      c.state = 'draft';
    },
    (w, c) => {
      c.validation.revision++;
    },
    (w, c) => {
      c.manifest.setup = true;
    },
    (w, c) => {
      c.manifest.readOnly = true;
    },
    (w, c) => {
      c.manifest.checks[0].before = 'pass';
    },
    (w, c) => {
      c.manifest.timeLimitSec = null;
    },
    (w) => {
      w.id = 'oops';
    },
    (w) => {
      w.revision = 0;
    },
    (w) => {
      w.nodes[1].approval = true;
    },
    (w) => {
      w.nodes[1].askOwner = null;
    },
    (w) => {
      w.nodes[1].name = 'Commit';
    },
    (w) => {
      w.progressFile = 'other.md';
    },
    (w) => {
      w.nodes[1].enabled = false;
    },
  ]) {
    const { workflow, caseRow, agent } = inputs();
    mutate(workflow, caseRow, agent);
    expect(incompatibility(workflow, caseRow, agent), String(mutate)).toBeTruthy();
  }
});

it('runs a saved multi-step definition through the real engine with scripted agent signals', async () => {
  const { args, config } = fixture();
  args.workflow.nodes.push(
    { ...args.workflow.nodes[1], name: 'Publish', approval: true },
    { ...args.workflow.nodes[1], name: 'After gate' },
  );
  const db = new Database(':memory:');
  try {
    const runStore = createRunStore(db);
    const closeSession = vi.fn();
    let session = 0;
    const engine = createRunEngine({
      readAgentPluginsOff: () => [],
      runStore,
      startSession: async ({ cwd }) => {
        expect(cwd.startsWith(config.workRoot)).toBe(true);
        writeFileSync(path.join(cwd, 'value.txt'), '2');
        writeFileSync(path.join(cwd, 'plan.md'), '- [x] Set value');
        const file = session === 0 ? '00-build.md' : '01-verify.md';
        writeFileSync(
          path.join(cwd, '.codedeck/runs', args.runId.slice(0, 8), file),
          'Value set to 2 and checked.',
        );
        return 'shop-' + ++session;
      },
      createWorktree: vi.fn(),
      listRunPlaces: vi.fn(),
      listDirtyPaths: async () => [],
      attachBackground: async () => ({ write() {}, release() {} }),
      classifyReadiness: () => 'ready',
      readExecutionState: async () => ({ profile: { skillPrefix: '$' } }),
      readScreen: async () => [],
      readProgressCount: async () => null,
      decisionStore: { add: vi.fn(), list: () => [] },
      answerStore: { add: vi.fn(), list: () => [] },
      noteStore: createNoteStore(db),
      reviewStore: { add: vi.fn(), listSentBack: () => [] },
      phaseRoundStore: { append: vi.fn(), listByRun: () => [] },
      terminalAvailable: async () => true,
      listWorktreeTerminals: () => [],
      setTerminalMuted() {},
      restartAgentTerminal: async () => {},
      typeIntoTerminal: async () => {},
      inspectTerminal: async () => ({}),
      terminalInFolder: async () => false,
      readinessPollMs: 1,
      launchEnterDelayMs: 1,
      dialogPollMs: 1,
      readTimeouts: () => ({
        agentReadySeconds: 120,
        resetSettleSeconds: 15,
        finalSignalIdleSeconds: 24,
        lostPromptSeconds: 30,
        stallWarningMinutes: 15,
      }),
      createWorkflow({ notify }) {
        let audit;
        return {
          readTimeoutsFrom() {},
          setAudit(fn) {
            audit = fn;
          },
          exportState: () => null,
          snapshot: () => ({ status: 'running', iteration: 1 }),
          signalIdentifier: () => 'trial',
          start({ requestId }) {
            queueMicrotask(() => {
              audit('prompt_submitted', null);
              audit('work_observed', null);
              audit('signal_accepted', 'COMPLETE');
              notify({ status: 'complete', iteration: 1, limitReached: false, requestId });
            });
          },
          stop() {},
        };
      },
    });
    const pipeline = createEvalPipeline({ runStore, engine, closeSession });
    const result = await createWorkflowExecutor({ ...config, runStore, pipeline })(args);
    expect(result, runStore.get(args.runId)?.error).toMatchObject({ status: 'passed', launches: 2 });
    expect(closeSession).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});

it('pins case files including hidden checks and refuses unsafe paths', async () => {
  const {
    config,
    args: { caseRow },
  } = fixture();
  const { experimentCase } = await import('../evals/workflow-executor.js');
  const snapshot = () => experimentCase(config.casesRoot, caseRow);
  const original = snapshot();
  expect(snapshot()).toEqual(original);
  writeFileSync(path.join(config.casesRoot, caseRow.id, 'hidden/expected.txt'), 'changed');
  expect(snapshot()).not.toEqual(original);
  expect(() => experimentCase(config.casesRoot, { ...caseRow, id: '../outside' })).toThrow();
});

it('changes only developer assignments for a paired agent trial', async () => {
  const { args, pipeline, execute } = fixture();
  args.workflow.nodes[2].role = 'Tester';
  const developer = {
    ...args.agent,
    id: randomUUID(),
    name: 'Other',
    launchCommand: 'command codex --model other',
  };
  for (const bad of [null, args.agent, { ...developer, launchCommand: 'custom' }]) {
    expect(await execute({ ...args, developer: bad })).toMatchObject({ status: 'error' });
  }
  expect(pipeline.startRun).not.toHaveBeenCalled();
  await execute({ ...args, developer });
  const steps = pipeline.startRun.mock.calls[0][0].definition.steps;
  expect(steps.map((s) => s.agent.id)).toEqual([developer.id, args.agent.id]);
  expect(steps[0].agent.launchCommand).toBe(developer.launchCommand);
});
