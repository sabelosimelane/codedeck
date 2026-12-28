import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createEvalPipeline } from '../evals/eval-pipeline.js';
import { createWorkflowExecutor, experimentCase, incompatibility } from '../evals/workflow-executor.js';
import { createWorkflowExperiments } from '../pipelines/workflow-experiments.js';
import { planErrors, validateExperiment, validatePlan } from '../../shared/workflow-experiments.mjs';

const cleanups = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const DEVELOPER_PROMPT = 'Do {input}';
const CANDIDATE_PROMPT = 'Do {input} and name the check';
const categories = ['regression', 'control', 'holdout', 'adversarial', 'regression'];

function writeCase(casesRoot, index) {
  const id = randomUUID();
  const dir = path.join(casesRoot, id);
  mkdirSync(path.join(dir, 'hidden'), { recursive: true });
  mkdirSync(path.join(dir, 'notes'));
  writeFileSync(path.join(dir, 'hidden/expected.txt'), '2');
  writeFileSync(path.join(dir, 'notes/brief.md'), 'ok');
  writeFileSync(path.join(casesRoot, 'value.txt'), '1');
  execFileSync('tar', ['-cf', path.join(dir, 'source.tar'), '-C', casesRoot, 'value.txt']);
  return {
    id,
    name: 'Case ' + index,
    project: 'shop',
    kind: 'tester',
    state: 'ready',
    revision: 1,
    validation: {
      revision: 1,
      passed: true,
      at: '2026-12-01T00:00:00.000Z',
      problems: [],
      after: null,
      before: [{ checkId: 'value', expected: 'fail', observed: 'fail', exitCode: 1, timedOut: false, ms: 1 }],
    },
    manifest: {
      sourceCommit: String(index).repeat(40),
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
}

// The production run engine and eval pipeline; only the terminal and the agent in it are scripted.
function scriptedPipeline({ db, workRoot, launches }) {
  const runStore = createRunStore(db);
  const sessions = new Map();
  let opened = 0;
  const engine = createRunEngine({
    readAgentPluginsOff: () => [],
    runStore,
    startSession: async ({ cwd }) => {
      expect(cwd.startsWith(workRoot)).toBe(true);
      const sessionId = 'shop-' + ++opened;
      sessions.set(sessionId, cwd);
      return sessionId;
    },
    createWorktree: vi.fn(),
    listRunPlaces: vi.fn(),
    listDirtyPaths: async () => [],
    attachBackground: async (sessionId) => ({
      sessionId,
      write() {},
      release() {},
    }),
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
    typeIntoTerminal: async (...args) => launches.typed.push(args.join(' ')),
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
        start({ requestId, command }) {
          const run = runStore.list().find((row) => row.status === 'running');
          const index = run.currentStepIndex;
          const { name, agent } = run.definition.steps[index];
          launches.steps.push({ runId: run.id, step: name, agentId: agent.id, command });
          queueMicrotask(() => {
            writeFileSync(path.join(run.worktreePath, 'value.txt'), '2');
            writeFileSync(path.join(run.worktreePath, 'plan.md'), '- [x] Set value');
            writeFileSync(
              path.join(run.worktreePath, run.definition.notesDir, index ? '01-verify.md' : '00-develop.md'),
              'Value set to 2 and checked.',
            );
            // The candidate instruction saves time, so the trial has something to measure.
            const candidate = run.definition.steps[0].prompt.includes('name the check');
            vi.setSystemTime(Date.now() + (candidate ? 6000 : 10000));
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
  return { runStore, pipeline: createEvalPipeline({ runStore, engine, closeSession: vi.fn() }) };
}

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'adaptive-trial-'));
  const db = new Database(':memory:');
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => db.close());
  const node = {
    repeat: { mode: 'once' },
    approval: false,
    readOnly: false,
    askOwner: false,
  };
  const workflow = {
    id: randomUUID(),
    revision: 2,
    name: 'Adaptive trial',
    source: { kind: 'builtin', id: 'adaptive-workflow', version: 1 },
    agentsDecide: true,
    progressFile: '{input}',
    nodes: [
      { ...node, name: 'Develop', role: 'Developer', prompt: DEVELOPER_PROMPT },
      { ...node, name: 'Verify', role: 'Tester', prompt: 'Check it' },
    ],
  };
  const preset = (name, model) => ({
    id: randomUUID(),
    revision: 3,
    name,
    launchCommand: 'command codex --model ' + model,
    resetCommand: '/new',
  });
  const verifier = preset('Verifier', 'checker');
  const developer = preset('Builder', 'maker');
  const agents = [verifier, developer];
  const casesRoot = path.join(root, 'cases');
  mkdirSync(casesRoot);
  const rows = categories.map((_, i) => writeCase(casesRoot, i));
  const config = {
    workflowId: workflow.id,
    revision: 2,
    version: 0,
    agentId: verifier.id,
    developerId: developer.id,
    dailyLimit: 20,
    cases: rows.map(({ id }, i) => ({ caseId: id, category: categories[i] })),
  };
  const source = randomUUID();
  const proposal = {
    id: randomUUID(),
    workflowId: workflow.id,
    revision: 2,
    status: 'pending',
    reviewerRevision: 1,
    sourceRevisions: { [source]: 1 },
    at: '2026-12-19T00:00:00.000Z',
    draft: {
      kind: 'workflow',
      step: 'Develop',
      change: CANDIDATE_PROMPT,
      title: 'Name the check',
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
  const launches = { steps: [], typed: [] };
  const workRoot = path.join(root, 'work');
  const { runStore, pipeline } = scriptedPipeline({ db, workRoot, launches });
  const corroboration = vi.fn(() => 'a'.repeat(64));
  const deps = {
    db,
    workflows: { get: (id) => (workflow.id === id ? workflow : null) },
    agents: { get: (id) => agents.find((agent) => agent.id === id) ?? null },
    cases: { get: (id) => experimentCase(casesRoot, rows.find((row) => row.id === id) ?? null) },
    proposals: () => [proposal],
    requiresCorroboration: () => true,
    requireCorroboration: corroboration,
    execute: createWorkflowExecutor({ pipeline, runStore, casesRoot, workRoot }),
    incompatibility,
    interrupt: vi.fn(),
    busy: () => false,
    now: () => proposal.at,
  };
  const service = createWorkflowExperiments(deps);
  return { service, deps, config, workflow, verifier, developer, agents, proposal, launches, corroboration };
}

describe('adaptive prompt trial through the production executor', () => {
  it('runs the named developer and verifier in both arms and only recommends a corroborated pass', async () => {
    const { service, config, verifier, developer, proposal, launches, corroboration } = setup();
    service.configure(config);
    const operation = randomUUID();
    expect(() => service.requirePassed(proposal.id, operation)).toThrow(/no longer current/i);
    const started = service.start(proposal.id, operation);
    const team = {
      developer: { id: developer.id, name: 'Builder', revision: 3 },
      verifier: { id: verifier.id, name: 'Verifier', revision: 3 },
    };
    expect(started).toMatchObject({ status: 'queued', agentId: verifier.id, team });
    expect(() => service.requirePassed(proposal.id, operation)).toThrow(/current passing/i);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(proposal.at) });
    for (let i = 0; i < 10; i++) await service.tick();
    const [experiment] = service.list();
    expect(experiment, experiment.reason).toMatchObject({ status: 'complete', verdict: 'recommend', team });
    expect(validateExperiment(experiment)).toBe(experiment);
    const runs = new Set(launches.steps.map(({ runId }) => runId));
    expect(runs.size).toBe(10);
    for (const { step, agentId } of launches.steps)
      expect(agentId).toBe(step === 'Develop' ? developer.id : verifier.id);
    expect(() => service.requirePassed(proposal.id, operation)).not.toThrow();
    // A trial alone adopts nothing: the proposal still waits for the owner.
    expect(proposal.status).toBe('pending');
    corroboration.mockReturnValue('b'.repeat(64));
    expect(() => service.requirePassed(proposal.id, operation)).toThrow(/current passing/i);
  }, 60_000);

  it.each(['developer', 'verifier'])('voids a passing trial when the pinned %s preset changes', async (role) => {
    const t = setup();
    t.service.configure(t.config);
    t[role].revision = 4;
    expect(t.service.planIssue(t.workflow.id)).toMatch(/changed/i);
    expect(() => t.service.start(t.proposal.id, randomUUID())).toThrow(/changed/i);
    expect(t.launches.steps).toEqual([]);
  });

  it('refuses a plan without a distinct saved developer and spends nothing', async () => {
    const { service, config, verifier, developer, agents, workflow, launches } = setup();
    const { developerId, ...unnamed } = config;
    expect(() => service.configure(unnamed)).toThrow(/name the saved Developer and independent verifier/i);
    expect(() => service.configure({ ...config, developerId: verifier.id })).toThrow();
    expect(planErrors({ ...config, developerId: verifier.id })).toEqual([
      { field: 'developerId', message: expect.stringMatching(/other than the verifier/i) },
    ]);
    expect(() => service.configure({ ...config, developerId: randomUUID() })).toThrow(/Developer preset missing/i);
    const command = developer.launchCommand;
    developer.launchCommand = verifier.launchCommand;
    expect(() => service.configure(config)).toThrow(/different Developer/i);
    developer.launchCommand = command;
    expect(() => validatePlan({ ...config, challengerId: agents[1].id })).toThrow();
    workflow.source = undefined;
    expect(() => service.configure(config)).toThrow(/only for Adaptive/i);
    expect(service.plan(workflow.id)).toBeNull();
    expect(launches.steps).toEqual([]);
  });
});
