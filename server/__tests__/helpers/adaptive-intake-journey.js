import Database from 'better-sqlite3';
import express from 'express';
import supertest from 'supertest';
import { execFile as execFileCallback } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createAgentStore } from '../../pipelines/agent-store.js';
import { createAnswerStore } from '../../pipelines/answer-store.js';
import { createDecisionStore } from '../../pipelines/decision-store.js';
import { createRoleStore, createStepPresetStore, createTeamStore, createTemplateStore } from '../../pipelines/library-store.js';
import { createNoteStore } from '../../pipelines/note-store.js';
import { createPhaseRoundStore } from '../../pipelines/phase-round-store.js';
import { sourceFingerprint } from '../../pipelines/repair-evidence.js';
import { createRequestStore } from '../../pipelines/request-store.js';
import { createReviewStore } from '../../pipelines/review-store.js';
import { createRunEngine } from '../../pipelines/run-engine.js';
import { initialReviewPath, notePath } from '../../pipelines/run-notes.js';
import { createRunPlaces } from '../../pipelines/run-places.js';
import { createRunProgressReader, loopProgressCount, readRunProgress } from '../../pipelines/run-progress.js';
import { createRunStore } from '../../pipelines/run-store.js';
import { create as createWorktree, listDirtyPaths } from '../../pipelines/run-worktree.js';
import { createSettingsStore } from '../../pipelines/settings-store.js';
import { createWorkflowStore } from '../../pipelines/workflow-store.js';
import { createPipelinesRouter } from '../../routes/pipelines.js';
import { createTasksRouter } from '../../routes/tasks.js';
import { createTaskChanges } from '../../tasks/task-changes.js';
import { createTaskLanding } from '../../tasks/task-landing.js';
import { createTaskService } from '../../tasks/task-service.js';
import { createTaskStore } from '../../tasks/task-store.js';
import { localOwnerDecisions } from './owner-questions.js';

const execFile = promisify(execFileCallback);
const RUNS = '/api/pipelines/runs';
export const PROJECT = 'Demo';
export const TODO = 'docs/todos/two-phases.md';
const limits = { active: 1, total: 1, minutes: 30, turnMinutes: 10, turnsPerPiece: 3, tokens: null };
const developerCommand = 'scripted-member --profile journey';
const digest = (text) => createHash('sha256').update(text).digest('hex');
const cloneExecutionState = () => ({
  executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '],
  profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true,
});
const capabilityError = (message) => Object.assign(new Error(message), { status: 409 });
const noOp = () => {};

function scriptTerminal(stage, runStore) {
  const writes = new Map();
  return {
    async startSession({ project }) {
      const id = `${project}-${writes.size + 1}`;
      writes.set(id, []);
      stage.terminals.push(id);
      return id;
    },
    attachBackground(sessionId) {
      return { write: data => writes.get(sessionId).push(data), release: noOp };
    },
    createWorkflow({ notify }) {
      let snapshot = { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false };
      return {
        readTimeoutsFrom: noOp,
        snapshot: () => snapshot,
        stop() { snapshot = { ...snapshot, status: 'stopped', active: false }; notify(snapshot); },
        start({ requestId, command }, options) {
          // Only one run is scripted at a time; each waiting pass has a unique stage entry.
          const active = runStore.list().filter(run => run.status === 'running');
          if (active.length !== 1) throw new Error('Expected one active scripted run');
          const [run] = active;
          const index = run.currentStepIndex;
          const step = run.definition.steps[index];
          const sessionId = run.steps[index].sessionId;
          snapshot = { ...snapshot, status: 'running', active: true, requestId };
          if (step.kind === 'setup') {
            queueMicrotask(() => {
              snapshot = { ...snapshot, status: 'complete', active: false, iteration: 1 };
              notify(snapshot);
            });
            return;
          }
          stage.dispatches.push({ runId: run.id, name: step.name, sessionId, prompt: command,
            launchCommand: writes.get(sessionId).find(value => value !== '\r') });
          stage.pending.push({
            runId: run.id, index, prompt: command, options,
            submit(signal) {
              snapshot = { ...snapshot, status: signal === 'CONTINUE' ? 'stopped' : 'complete', limitReached: signal === 'CONTINUE', active: false, iteration: 1 };
              notify(snapshot);
            },
          });
        },
      };
    },
    classifyReadiness: () => 'ready',
    readExecutionState: async () => cloneExecutionState(),
    readScreen: async () => ['› '],
    terminalAvailable: id => !stage.closedTerminals.has(id),
    setTerminalMuted: noOp,
    listWorktreeTerminals: () => [],
    restartAgentTerminal: async () => {},
    typeIntoTerminal: async () => {},
    inspectTerminal: async () => ({}),
    terminalInFolder: async () => true,
  };
}

async function boot(stage) {
  const db = new Database(stage.file);
  stage.db = db;
  const agentStore = createAgentStore(db);
  const workflowStore = createWorkflowStore(db);
  const roleStore = createRoleStore(db);
  const settingsStore = createSettingsStore(db);
  const teamStore = createTeamStore(db);
  const runStore = createRunStore(db, { interruptOnStart: false });
  const requestStore = createRequestStore(db);
  const taskStore = createTaskStore(db);
  const decisionStore = createDecisionStore(db);
  const answerStore = createAnswerStore(db);
  const noteStore = createNoteStore(db);
  const reviewStore = createReviewStore(db);
  const phaseRoundStore = createPhaseRoundStore(db);
  const project = { name: PROJECT, path: stage.repo, host: 'local', repositories: [] };
  const findProject = name => name === PROJECT ? project : null;
  const pathExists = async target => fs.stat(target).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const isRunWorking = taskId => runStore.list().some(run => run.taskId === taskId && run.status === 'running');
  const taskService = createTaskService({
    taskStore, findProject, execFile, pathExists,
    startSession: () => { throw new Error('This fixture opens terminals through the run engine'); },
    isRunWorking, listRuns: () => runStore.list(),
    reservedWorktreePaths: () => new Set(requestStore.listUnpublished()
      .filter(record => record.placement !== null).map(record => record.placement.worktreePath)),
  });

  if (!stage.legacy) {
    roleStore.ensureRole('Developer', 'Implements the request');
    roleStore.ensureRole('Tester', 'Independently verifies the request');
    const developer = agentStore.create({ name: 'Scripted member', launchCommand: developerCommand, resetCommand: '/clear' });
    const verifier = agentStore.create({ name: 'Scripted verifier', launchCommand: 'codex', resetCommand: '/clear' });
    const archiveTeam = teamStore.create({ name: 'Journey team', members: [
      { role: 'Developer', agentId: developer.id }, { role: 'Tester', agentId: verifier.id },
    ] });
    const verifyMissingTeam = teamStore.create({ name: 'Journey without verifier', members: [
      { role: 'Developer', agentId: developer.id },
    ] });
    settingsStore.update({ ...settingsStore.get(), setupAgentId: verifier.id });
    const legacy = workflowStore.create({
      name: 'Legacy journey', agentsDecide: false,
      nodes: [{ name: 'Legacy', role: 'Tester', prompt: 'Legacy: {input}', repeat: { mode: 'once' } }],
    });
    Object.assign(stage, { developer, verifier, team: archiveTeam, verifyMissingTeam, legacy });
  }
  if (stage.installAdaptive && !stage.adaptive) {
    const { installAdaptiveTestDefinition } = await import('../../pipelines/adaptive-definition.js');
    stage.adaptive = await installAdaptiveTestDefinition({ workflows: workflowStore });
  }
  const developmentPolicy = {
    select: () => null,
    owns: command => command === developerCommand || command.startsWith(developerCommand + ' '),
    checkRoot: () => {
      if (stage.restrictions.blocked) throw capabilityError('Permission to use the selected root is required');
    },
    selectAdaptive: ({ intent }) => {
      if (stage.restrictions.disabled) throw capabilityError('Enable the member launcher in Settings');
      if (stage.restrictions.partialProfile) throw capabilityError('The saved profile is incomplete');
      const agent = { ...stage.developer, launchCommand: `${developerCommand} --auto-checks --policy adaptive-v1 --intent ${intent}` };
      return { agent, profile: { name: 'journey', revision: digest(JSON.stringify(limits)), limits } };
    },
  };
  const readProgress = run => readRunProgress({ run, workflowProgressFile: null, progressReader: createRunProgressReader() });
  const readRoundLimits = () => settingsStore.get().roundLimits;
  const listRunPlaces = createRunPlaces({ taskStore, findProject, execFile });
  const engine = createRunEngine({
    verificationLockDir: path.join(stage.directory, 'verification-lock'),
    ...scriptTerminal(stage, runStore), runStore, developmentPolicy, decisionStore, answerStore, noteStore,
    reviewStore, phaseRoundStore, pathExists, readProgress, readRoundLimits,
    readProgressCount: async run => loopProgressCount(await readProgress(run)),
    readTimeouts: () => settingsStore.get().timeouts, readAgentPluginsOff: () => [], recoveryHolds: async () => [],
    ownerDecisions: localOwnerDecisions({ runStore, execFile }),
    createWorktree: run => createWorktree({ homePath: run.homePath, projectPath: stage.repo,
      worktreePath: run.worktreePath, branch: run.worktreeBranch, execFile, mkdir: fs.mkdir }),
    listRunPlaces,
    fingerprintSources: async (run, { excludeProgress = false } = {}) => sourceFingerprint(
      (await listRunPlaces(run)).worktrees, execFile,
      excludeProgress ? { path: run.worktreePath, file: run.definition.progressFile } : null,
    ),
    listDirtyPaths: options => listDirtyPaths({ ...options, execFile }),
    launchEnterDelayMs: 1, readinessPollMs: 1, readinessTimeoutMs: 300,
  });
  const attempts = new Set();
  const routeEngine = {
    ...engine,
    start(runId) {
      const attempt = stage.engine.start(runId).finally(() => attempts.delete(attempt));
      attempts.add(attempt);
      return attempt;
    },
  };
  const app = express();
  app.use((req, res, next) => {
    res.set('Connection', 'close');
    const origin = req.get('Origin');
    if (origin && /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.vary('Origin');
      if (req.method === 'OPTIONS') {
        res.set('Access-Control-Allow-Headers', 'Content-Type');
        res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        return res.sendStatus(204);
      }
    }
    next();
  });
  app.use(createTasksRouter({
    service: taskService, taskStore,
    landing: createTaskLanding({
      taskStore, findProject, execFile, pathExists, hasActiveRun: isRunWorking,
      onTaskFinished: noOp, onWorktreeFinished: noOp, closeTerminals: async () => [],
    }),
    changes: createTaskChanges({ taskStore, noteStore, listRuns: () => runStore.list() }),
  }));
  app.use(createPipelinesRouter({
    db, agentStore, workflowStore, settingsStore, runStore, requestStore, taskStore, teamStore, roleStore,
    phaseRoundStore, decisionStore, noteStore, reviewStore, answerStore, engine: routeEngine, taskService, execFile, findProject,
    // The response is already sent. Register the attempt before this request can drain.
    scheduleStart: callback => callback(),
    templateStore: createTemplateStore(db), stepPresetStore: createStepPresetStore(db), developmentPolicy,
    attachmentStagingRoot: path.join(stage.directory, 'attachments'),
    closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
    ...(stage.adaptiveSafeguards && { adaptiveSafeguards: stage.adaptiveSafeguards }),
  }));
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(stage.port, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  const port = server.address().port;
  Object.assign(stage, { app, server, port, url: `http://127.0.0.1:${port}`, engine, attempts, runStore, taskStore, workflowStore });
}

export async function startStage({ installAdaptive = true, adaptiveSafeguards = null } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'adaptive-intake-'));
  const repo = path.join(directory, 'demo');
  const stage = { directory, repo, file: path.join(directory, 'stage.sqlite'), port: 0,
    installAdaptive, adaptiveSafeguards, restrictions: {}, dispatches: [], terminals: [], closedTerminals: new Set(), pending: [] };
  stage.git = async (...args) => {
    const options = typeof args.at(-1) === 'object' ? args.pop() : {};
    return (await execFile('git', args, { cwd: repo, ...options })).stdout.trim();
  };
  try {
    await fs.mkdir(path.dirname(path.join(repo, TODO)), { recursive: true });
    await fs.writeFile(path.join(repo, '.gitignore'), '.codedeck/\n');
    await fs.writeFile(path.join(repo, 'buttons.txt'), 'Save Cancel\n');
    await fs.writeFile(path.join(repo, TODO), '## Phase 1: Move button\n- [ ] AC1: Move Save beside Cancel\n\n## Phase 2: Label button\n- [ ] AC2: Label the Save action\n');
    await fs.writeFile(path.join(repo, 'fixture.test.mjs'), [
      "import { readFileSync } from 'node:fs';",
      "import { match } from 'node:assert/strict';",
      "const buttons = readFileSync('buttons.txt', 'utf8');",
      "match(buttons, /^(?:Save Cancel|Cancel Save(?: changes| [12])?)\\n$/);",
    ].join('\n'));
    await stage.git('init', '-b', 'main');
    await stage.git('add', '.');
    await stage.git('-c', 'user.name=Journey', '-c', 'user.email=journey@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture');
    await boot(stage);
    return stage;
  } catch (error) {
    await close(stage);
    throw error;
  }
}

async function shutdown(stage) {
  if (stage.server) {
    await new Promise((resolve, reject) => stage.server.close(error => error ? reject(error) : resolve()));
    stage.server = null;
  }
  if (stage.db?.open) {
    try {
      const work = [...(stage.attempts ?? [])];
      if (stage.engine) {
        for (const run of stage.runStore.list().filter(run => ['pending', 'running', 'needs_input'].includes(run.status))) {
          work.push(stage.engine.stop(run.id));
        }
      }
      const settled = await Promise.allSettled(work);
      const errors = settled.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Intake stage could not stop cleanly');
    } finally {
      stage.db.close();
    }
  }
}

export async function restart(stage) {
  await shutdown(stage);
  await boot(stage);
  return stage;
}

export async function close(stage) {
  try { await shutdown(stage); }
  finally { await fs.rm(stage.directory, { recursive: true, force: true }); }
}

function body(stage, input, options) {
  const { workflowId = stage.adaptive.id, requestId = randomUUID(), newTask } = options;
  const teamId = (stage.restrictions.missingVerifier ? stage.verifyMissingTeam : stage.team).id;
  return { requestId, workflowId, project: PROJECT, input, skipSync: true, teamId, ...(newTask && { newTask }) };
}

export function preview(stage, input, options = {}) {
  const attachments = options.files?.map(({ name, text }) => ({
    name, sizeBytes: Buffer.byteLength(text), digest: digest(text),
  }));
  return supertest(stage.url).post(`${RUNS}/preflight`).send({
    intent: body(stage, input, options), decisions: [], additions: [], ...(attachments && { attachments }),
  });
}

export function start(stage, input, options = {}) {
  const run = body(stage, input, options);
  if (options.review) run.preflight = { digest: options.review.digest, decisions: [], additions: [] };
  let request = supertest(stage.url).post(RUNS);
  if (!options.files?.length) return request.send(run);
  request = request.field('run', JSON.stringify(run));
  for (const { name, text } of options.files) request = request.attach('files', Buffer.from(text), name);
  return request;
}

const inactive = run => !['pending', 'running'].includes(run.status);
async function awaitStage(stage, runId, take) {
  const deadline = Date.now() + 2000;
  do {
    const run = stage.runStore.get(runId);
    const found = take(run);
    if (found) return found;
    if (inactive(run)) throw new Error(`Script stopped at ${run.status}: ${run.error ?? 'no engine error'}`);
    await delay(10);
  } while (Date.now() < deadline);
  const run = stage.runStore.get(runId);
  const step = run.steps[run.currentStepIndex];
  throw new Error(`Timed out on ${run.definition.steps[run.currentStepIndex].name}: ${run.status}/${step.status} attempt ${step.attempt}; scripted dispatches: ${stage.dispatches.filter(pass => pass.runId === runId).map(pass => pass.name).join(', ')}`);
}

export async function runSteps(stage, runId, actions) {
  for (const action of actions) {
    const dispatch = await awaitStage(stage, runId, () => stage.pending.find(pass => pass.runId === runId));
    stage.pending.splice(stage.pending.indexOf(dispatch), 1);
    const run = stage.runStore.get(runId);
    const noteLines = [];
    const proofs = [];
    let signal = 'COMPLETE';
    await action({
      run, note: text => noteLines.push(text), signal: value => { signal = value; },
      prove(checkId, observed) {
        const obligation = run.definition.adaptive.obligations.find(item => item.id === checkId);
        if (!obligation) throw new Error(`Unknown scripted obligation ${checkId}`);
        proofs.push({
          checkId, risk: 'boundary', scenario: obligation.text, assertion: obligation.text,
          expectedFailure: 'The observed file differs from the expected content', observed, outcome: 'pass',
          procedure: 'Read the isolated fixture and assert its expected content', evidence: 'buttons.txt',
          disposition: null, contract: null, baseline: null, repair: null,
        });
      },
    });
    await prepareVerification(run, dispatch, proofs, noteLines, signal);
    const note = notePath(run.definition, dispatch.index);
    if (note !== null) {
      await fs.writeFile(path.join(run.worktreePath, note), noteLines.join('\n') + '\n');
    }
    const answer = await dispatch.options.confirmSignal?.(1, signal);
    if (answer && !answer.ok) {
      if (action === actions.at(-1)) return { ...stage.runStore.get(runId), signalRefusal: answer };
      throw new Error(`The engine refused the scripted handoff: ${JSON.stringify(answer)}`);
    }
    dispatch.submit(signal);
  }
  return awaitStage(stage, runId, run => inactive(run) ? run : null);
}

async function prepareVerification(run, dispatch, proofs, noteLines, signal) {
  const pinned = dispatch.prompt.match(/^Read (\.codedeck\/runs\/[^\s]+\/handoff-brief-[^\s]+\.txt) in full first\./m)?.[1];
  const instructions = pinned ? await fs.readFile(path.join(run.worktreePath, pinned), 'utf8') : dispatch.prompt;
  const header = instructions.match(/^TEST-PROOF \d+ [a-f0-9]{64}$/m)?.[0];
  if (!header) return;
  const step = run.steps[dispatch.index];
  const coverage = [
    'NO TRACE state | Static text fixture has no product state machine.',
    'NO TRACE recovery | Static text fixture has no product recovery path.',
    'NO TRACE handoff | Static text fixture has no product handoff path.',
    'NO BOUNDARIES | Static text fixture changes no runtime limit.',
    ...['local', 'service', 'resume'].map(kind => `NO RETRY ${kind} | Static text fixture has no product retry path.`),
    ...['withdrawn', 'superseded', 'invalidated'].map(kind => `NO SUPPORT ${kind} | Static text fixture uses no external decision support.`),
  ];
  const review = instructions.match(/\bINITIAL \d+ [a-f0-9]{64}\b/)?.[0];
  const initial = [...(review ? [review, 'NO FINDINGS'] : []), header, ...coverage, ...proofs.map(proof => 'PROOF ' + JSON.stringify(proof))];
  await fs.writeFile(path.join(run.worktreePath, initialReviewPath(run.definition, dispatch.index)), initial.join('\n') + '\n');
  const handoff = await dispatch.options.confirmSignal(1, signal);
  if (handoff.ok || (handoff.action !== 'advance' && !handoff.followUp)) {
    throw new Error(`Expected independent verification reconciliation: ${JSON.stringify(handoff)}`);
  }
  const exclusions = [
    ['cancellation', 'Cancel is a label in this fixture; it has no cancellation handler to exercise.'],
    ['stale', 'The stale-label report describes a static file; it has no cache or delayed update.'],
  ].map(([risk, disposition]) => ({
    ...proofs[0], checkId: `fixture-${risk}`, risk, observed: disposition, outcome: 'excluded', disposition,
  }));
  const proofLines = [...proofs, ...exclusions].map(proof => 'PROOF ' + JSON.stringify(proof));
  const final = [`RECONCILED ${step.attempt}`, ...(review ? ['NO FINDINGS'] : []), header, ...coverage, ...proofLines];
  noteLines.unshift(...final);
  if (signal === 'COMPLETE') {
    await execFile(process.execPath, ['--test', 'fixture.test.mjs'], { cwd: run.worktreePath });
    noteLines.push(`VERDICT ${step.attempt} PASS`, `SUITE ${path.basename(run.homePath)} | node --test fixture.test.mjs | exit 0`);
  }
}

export async function resumeWithOwnedPlan(stage, runId) {
  await awaitStage(stage, runId, () => stage.pending.find(pass => pass.runId === runId));
  const sessionId = stage.runStore.get(runId).steps.findLast(step => step.sessionId !== null).sessionId;
  const stopped = await supertest(stage.url).post(`${RUNS}/${runId}/stop`).send({});
  if (stopped.status !== 200) throw new Error(`Stop failed: ${JSON.stringify(stopped.body)}`);
  stage.pending = stage.pending.filter(pass => pass.runId !== runId);
  stage.closedTerminals.add(sessionId);
  const run = stage.runStore.get(runId);
  const file = path.join(run.worktreePath, run.definition.notesDir, 'plan.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '## Phase 99: Belongs to this run\n- [ ] Unrelated private plan item\n');
  return supertest(stage.url).post(`${RUNS}/${runId}/resume`).send({});
}
