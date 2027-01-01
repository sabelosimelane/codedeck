/**
 * The stage of the four Adaptive journeys (Spec §1.1 and §12 A17): a request goes in through the preview
 * and Start over HTTP, and comes out as a verified task.
 *
 * Real: the routes on a local port, launch review and settings, the task with its Git worktree, the run
 * engine, its stores in one SQLite file, the recovery relay, the loop engine, tmux in a server of its own,
 * and the member program with its board, member worktrees, merge queue and socket.
 *
 * Scripted: what a member does in a turn (`members`, one function per journey, in a process of its own as
 * the agent's CLI would be), the reporter, the Setup step, and every Verify pass, which writes its notes
 * without a terminal.
 */
import Database from 'better-sqlite3';
import express from 'express';
import supertest from 'supertest';
import { execFile as execFileCallback, execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { findAgentProfile } from '../../agent-profiles/index.js';
import { createCrewSettings } from '../../crew-settings.js';
import { INITIAL_COLS, INITIAL_ROWS } from '../../mobile-session-start.js';
import { installAdaptiveTestDefinition } from '../../pipelines/adaptive-definition.js';
import { classify } from '../../pipelines/agent-readiness.js';
import { createAgentStore } from '../../pipelines/agent-store.js';
import { createAnswerStore } from '../../pipelines/answer-store.js';
import { createDecisionStore } from '../../pipelines/decision-store.js';
import { createRoleStore, createStepPresetStore, createTeamStore, createTemplateStore } from '../../pipelines/library-store.js';
import { createNoteStore } from '../../pipelines/note-store.js';
import { createPhaseRoundStore } from '../../pipelines/phase-round-store.js';
import { localOwnerDecisions } from './owner-questions.js';
import { createObjectiveProjection } from '../../pipelines/objective-projection.js';
import { createQualityLinks } from '../../pipelines/quality-links.js';
import { createRecoveryRelay } from '../../pipelines/recovery-relay.js';
import { sourceFingerprint } from '../../pipelines/repair-evidence.js';
import { createRequestStore } from '../../pipelines/request-store.js';
import { createReviewStore } from '../../pipelines/review-store.js';
import { createRunClock } from '../../pipelines/run-clock.js';
import { createRunEngine } from '../../pipelines/run-engine.js';
import { initialReviewPath, notePath } from '../../pipelines/run-notes.js';
import { createRunPlaces } from '../../pipelines/run-places.js';
import { createRunProgressReader, loopProgressCount, readRunProgress } from '../../pipelines/run-progress.js';
import { createRunStore } from '../../pipelines/run-store.js';
import { create as createWorktree, listDirtyPaths } from '../../pipelines/run-worktree.js';
import { createSettingsStore } from '../../pipelines/settings-store.js';
import { createTerminalInFolder } from '../../pipelines/terminal-folder.js';
import { createWorkflowStore } from '../../pipelines/workflow-store.js';
import { createProgramStatusRecords } from '../../program-status/records.js';
import { createPaneStatusWatcher } from '../../program-status/watcher.js';
import { createObjectivesRouter } from '../../routes/objectives.js';
import { createPipelinesRouter } from '../../routes/pipelines.js';
import { createTaskService } from '../../tasks/task-service.js';
import { createTaskStore } from '../../tasks/task-store.js';
import { createTerminalRuntime } from '../../terminal-runtime.js';
import { attachBackgroundSession, backgroundSessionAvailable } from '../../ws-handler.js';

const execFile = promisify(execFileCallback);
const at = relative => fileURLToPath(new URL(`../../../${relative}`, import.meta.url));
const PROGRAM = at('crew/bin/codedeck-crew.mjs');
const MEMBER_COMMAND = at('crew/bin/crew.cjs');
const RUNS = '/api/pipelines/runs';
const PROJECT = 'Demo';
const LIMITS = { active: 2, total: 3, minutes: 60, turnMinutes: 5, turnsPerPiece: 8, tokens: null };
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const ENDED = ['error', 'stopped', 'complete'];

const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }).trim();
const jsonLines = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);

function write(file, text, options) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, options);
}

export async function until(check, what, ms = 30_000, describeState = () => '') {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await delay(50)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${what}\n${await describeState()}`);
}

/** One turn of a member, as its CLI runs it: a prompt on stdin, one line of JSON as the result. */
const memberProgram = (members, root) => `
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const root = ${JSON.stringify(root)};
const argv = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
const session = argv[argv.findIndex(arg => arg === '--session-id' || arg === '--resume') + 1];
const crew = (...args) => JSON.parse(execFileSync('crew', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
const refusal = (...args) => {
  try { crew(...args); return null; } catch (error) { return String(error.stderr); }
};
const record = (name, value) => appendFileSync(path.join(root, name + '.jsonl'), JSON.stringify(value) + '\\n');
const status = crew('status');
const you = status.you;
record('turns', { member: you, round: status.round, pid: process.pid });
// What the program gave this turn to speak with: a journey sends a late command with it.
writeFileSync(path.join(root, 'env-' + you + '.json'), JSON.stringify({ CREW_SOCKET: process.env.CREW_SOCKET, CREW_TOKEN: process.env.CREW_TOKEN }));
let files = 0;
const file = body => {
  const name = path.join(root, 'command-' + process.pid + '-' + (files += 1) + '.json');
  writeFileSync(name, JSON.stringify(body));
  return ['--file', name];
};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (what, holds) => {
  for (let waited = 0; !holds(); waited += 1) {
    if (waited > 400) throw new Error('never happened: ' + what);
    await pause(100);
  }
};
const marked = name => existsSync(path.join(root, name));
const mark = name => writeFileSync(path.join(root, name), '');
const once = name => !marked(name) && (mark(name), true);
const git = (...args) => execFileSync('git', args, { stdio: 'pipe' });
const pieces = () => crew('piece', 'list', '--size', '100').items;
/** The test first and failing, then the change, then the same test passing, committed and handed in. */
const deliver = (id, { test, body, change }) => {
  mkdirSync(path.dirname(test), { recursive: true });
  writeFileSync(test, "const { test } = require('node:test');\\nconst assert = require('node:assert/strict');\\nconst read = name => require('node:fs').readFileSync(name, 'utf8');\\n" + body);
  const go = () => spawnSync(process.execPath, ['--test', test], { encoding: 'utf8' }).status;
  if (go() === 0) throw new Error('The new test passes before the change');
  for (const [name, text] of Object.entries(change)) {
    mkdirSync(path.dirname(name), { recursive: true });
    writeFileSync(name, text);
  }
  if (go() !== 0) throw new Error('The new test fails after the change');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', id);
  crew('finish', '--summary', 'Built ' + id, '--tested', 'node --test ' + test + ' | 1 passed');
};
/** Asks for a peer for one piece, with what the holder of the first one knows about the work. */
const recruit = (id, handoff) => {
  const minute = 60000;
  const work = crew('status').pieces.items.filter(one => one.kind !== 'split' && !['merged', 'dropped'].includes(one.status));
  return crew('recruit', '--config', 'builder', '--piece', id, '--reason', 'It is apart from mine', '--handoff', handoff, '--estimate', JSON.stringify({
    basis: { kind: 'judgement', evidence: 'The parts are of about the same size' },
    work: work.map((one, index) => ({ piece: one.id, ms: (index === 0 ? 8 : 6) * minute })),
    startupMs: minute, briefingMs: minute, integrationMs: minute, verificationMs: 0, exclusive: [],
    output: 'The finished piece', stop: 'When the piece is settled',
  }));
};
function report() {
  const note = [...crew('brief').brief.matchAll(/\\.codedeck\\/runs\\/[0-9a-f]{8}\\/\\d\\d-develop[a-z0-9-]*\\.md/g)].at(-1)?.[0];
  if (!note) throw new Error('The brief names no note for the reporter');
  mkdirSync(path.dirname(note), { recursive: true });
  const summaries = pieces().map(({ id }) => crew('piece', 'show', id)).filter(one => one.status === 'merged').map(one => '- ' + one.id + ': ' + one.summary);
  writeFileSync(note, '# Built\\n\\n' + summaries.join('\\n') + '\\n');
  crew('report', '--status', 'complete', '--summary', 'Every obligation of this round has its piece');
}
const ask = (...args) => crew('ask-owner', ...args);
const holding = () => crew('status').holds;
const explain = summary => crew('finish', '--summary', summary);
const inbox = () => crew('inbox').items.map(one => one.text);
const plan = (reason, planned, staffing) => crew('plan', 'add', ...file({ scope: 'phase', reason, pieces: planned, staffing }));
const members = ${members.toString()};
if (you === 'reporter') report();
else await members({ you, status, crew, refusal, record, file, pause, until, mark, marked, once, git, pieces, deliver, recruit, ask, inbox, plan, holding, explain,
  read: name => readFileSync(name, 'utf8'), write: (name, text) => writeFileSync(name, text), exit: code => process.exit(code) });
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: session, total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
`;

/** `files` is the product under work, by path. `members` runs in the member's own process: it sees only its argument. */
export async function startStage({ files, members, agentsDecide = true }) {
  const root = mkdtempSync('/tmp/journeys-');
  const file = name => path.join(root, name);
  const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX };
  delete process.env.TMUX;
  process.env.TMUX_TMPDIR = root;
  const stage = { root, repo: file('demo'), home: file('home'), saved, port: 0, started: [], scripted: new Set(), verifying: [], warnings: [], dispatches: [], agentsDecide };
  try {
    for (const [name, text] of Object.entries({
      '.gitignore': '.codedeck/\n',
      'package.json': JSON.stringify({ scripts: { test: 'node --test normal.test.cjs' } }),
      'normal.test.cjs': "require('node:test')('normal piece check', () => {});\n",
      ...files,
    })) write(path.join(stage.repo, name), text);
    git(stage.repo, 'init', '-q', '-b', 'main');
    git(stage.repo, 'config', 'user.name', 'ops');
    git(stage.repo, 'config', 'user.email', 'ops@example.test');
    git(stage.repo, 'add', '.');
    git(stage.repo, 'commit', '-qm', 'start');

    write(path.join(stage.home, '.codedeck-crew/profiles.json'), JSON.stringify({ version: 1, enabled: true, profiles: { standard: {
      staffing: 'self', members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 1 }],
      reporter: 'builder', skipPermissions: true, limits: LIMITS,
    } } }));
    write(file('member.mjs'), memberProgram(members, root));
    write(file('bin/claude'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(file('member.mjs'))} "$@"\n`, { mode: 0o755 });
    const env = {
      HOME: stage.home, PATH: [file('bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', JOURNEY_STAGE: root,
    };
    // The launcher sets the environment itself, so no start-up file of the shell can put a real agent first.
    const launcher = file('bin/codedeck-crew');
    write(launcher, `#!/bin/sh\nexec env ${Object.entries(env).map(([name, value]) => `${name}=${quote(value)}`).join(' ')} ${
      [process.execPath, PROGRAM].map(quote).join(' ')} "$@"\n`, { mode: 0o755 });
    stage.launchCommand = `${launcher} run --profile standard`;
    stage.program = createCrewSettings({ env: { ...process.env, ...env } });

    stage.watcher = createPaneStatusWatcher({ socketPath: file('status.sock'), records: createProgramStatusRecords(),
      runTmux: args => execFile('tmux', args, { encoding: 'utf8' }) });
    await stage.watcher.start();
    stage.runtime = createTerminalRuntime('tmux', { programStatus: stage.watcher });
    await boot(stage, true);
    return stage;
  } catch (error) {
    await close(stage);
    throw error;
  }
}

/** One backend process: its database connection, stores, engine, relay and server. */
async function boot(stage, first = false) {
  const db = new Database(path.join(stage.root, 'server.sqlite'));
  const [agentStore, workflowStore, roleStore, settingsStore, teamStore, requestStore, taskStore] = [createAgentStore, createWorkflowStore,
    createRoleStore, createSettingsStore, createTeamStore, createRequestStore, createTaskStore].map(create => create(db));
  const runStore = createRunStore(db, { interruptOnStart: false });
  const stores = { decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db), noteStore: createNoteStore(db),
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db) };
  if (first) {
    roleStore.ensureRole('Developer', 'Implements the request');
    roleStore.ensureRole('Tester', 'Verifies the request independently');
    stage.developer = agentStore.create({ name: 'Members', launchCommand: stage.launchCommand, resetCommand: '/clear' });
    stage.verifier = agentStore.create({ name: 'Scripted verifier', launchCommand: 'scripted-verifier', resetCommand: '/clear' });
    stage.team = teamStore.create({ name: 'Journey team', members: [
      { role: 'Developer', agentId: stage.developer.id }, { role: 'Tester', agentId: stage.verifier.id },
    ] });
    settingsStore.update({ ...settingsStore.get(), setupAgentId: stage.verifier.id });
    stage.workflow = installAdaptiveTestDefinition({ workflows: workflowStore });
    if (!stage.agentsDecide) {
      const { id, revision, name, kind, description, progressFile, nodes } = stage.workflow;
      stage.workflow = workflowStore.update(id, { revision, name, kind, description, progressFile, nodes, agentsDecide: false });
    }
  }
  const { program, runtime, scripted } = stage;
  // As server/index.js puts it together.
  const developmentPolicy = {
    select: ({ host, agents = agentStore.list() }) => program.developAgent({ host, agents }),
    selectAdaptive: ({ host, agents = agentStore.list(), intent }) => program.adaptiveAgent({ host, agents, intent }),
    checkRoot: program.checkDevelopRoot, owns: program.isCrewLaunch,
  };
  const project = { name: PROJECT, path: stage.repo, host: 'local', repositories: [] };
  const findProject = name => (name === PROJECT ? project : null);
  const pathExists = async target => existsSync(target);
  const taskService = createTaskService({
    taskStore, findProject, execFile, pathExists,
    startSession: () => { throw new Error('This stage opens terminals through the run engine'); },
    isRunWorking: taskId => runStore.list().some(run => run.taskId === taskId && run.status === 'running'),
    listRuns: () => runStore.list(),
    reservedWorktreePaths: () => new Set(requestStore.listUnpublished().filter(one => one.placement !== null).map(one => one.placement.worktreePath)),
  });
  const listRunPlaces = createRunPlaces({ taskStore, findProject, execFile });
  const readProgress = run => readRunProgress({ run, workflowProgressFile: null, progressReader: createRunProgressReader() });

  const backend = { db, runStore, taskStore, ...stores, dead: false, sessions: new Map(), deleted: new Set() };
  const { sessions, deleted } = backend;
  const active = () => runStore.list().find(run => run.status === 'running');
  const readScreen = async sessionId => {
    if (scripted.has(sessionId)) return ['› '];
    const snapshot = runtime.captureSessionSnapshot(sessionId, 400);
    if (snapshot.historyGuaranteed !== true) throw new Error('screen capture failed');
    return snapshot.data.replace(/\r/g, '').split('\n');
  };
  const inFolder = createTerminalInFolder(id => runtime.inspectPaneAsync(id));
  const engine = createRunEngine({
    verificationLockDir: path.join(stage.root, 'verification-lock'),
    ...stores, runStore, developmentPolicy, pathExists, readProgress, listRunPlaces, readScreen,
    recoveryHolds: runId => backend.relay.openHolds(runId),
    ownerDecisions: localOwnerDecisions({ runStore, execFile, boardQuestions: runId => backend.relay.openQuestions(runId) }),
    readAgentPluginsOff: () => [], readTimeouts: () => TIMEOUTS, readRoundLimits: () => settingsStore.get().roundLimits,
    readProgressCount: async run => loopProgressCount(await readProgress(run)),
    createWorktree: run => createWorktree({ homePath: run.homePath, projectPath: stage.repo, worktreePath: run.worktreePath,
      branch: run.worktreeBranch, execFile, mkdir: fs.mkdir }),
    fingerprintSources: async (run, { excludeProgress = false } = {}) => sourceFingerprint((await listRunPlaces(run)).worktrees, execFile,
      excludeProgress ? { path: run.worktreePath, file: run.definition.progressFile } : null),
    listDirtyPaths: options => listDirtyPaths({ ...options, execFile }),
    restartAgentTerminal: (sessionId, cwd) => runtime.respawnMainPaneAsync(sessionId, cwd),
    typeIntoTerminal: (sessionId, text) => runtime.typeLineAsync(sessionId, text),
    terminalInFolder: async (sessionId, ...rest) => scripted.has(sessionId) || inFolder(sessionId, ...rest),
    inspectTerminal: async sessionId => (scripted.has(sessionId) ? {} : runtime.inspectPaneAsync(sessionId)),
    listWorktreeTerminals: () => [], setTerminalMuted: () => true,
    startSession: async ({ cwd }) => {
      const run = active();
      const sessionId = `${PROJECT}-${stage.started.length + 1}`;
      stage.started.push(sessionId);
      if (run.definition.steps[run.currentStepIndex].name === 'Develop') {
        runtime.createDetachedSession({ cwd, cols: INITIAL_COLS, rows: INITIAL_ROWS, sessionId });
      } else scripted.add(sessionId);
      return sessionId;
    },
    attachBackground: (sessionId, { cwd } = {}) => (scripted.has(sessionId) ? { write() {}, release() {} }
      : watched(stage, attachBackgroundSession(sessionId, sessions, runtime, deleted, { cwd }))),
    terminalAvailable: sessionId => scripted.has(sessionId) || backgroundSessionAvailable(sessionId, sessions, runtime, deleted),
    // The members' terminal brings a loop engine of its own.
    createWorkflow: ports => scriptedWorkflow(stage, active, ports),
    classifyReadiness: state => (state.scripted ? 'ready' : classify(state)),
    readExecutionState: async sessionId => {
      if (backend.dead) return new Promise(() => {});
      if (scripted.has(sessionId)) {
        return { scripted: true, executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '],
          profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true };
      }
      let text;
      const state = await runtime.getSessionExecutionStateAsync(sessionId, { onSnapshot: snapshot => { text = snapshot; } });
      const lines = typeof text === 'string' ? text.replace(/\r/g, '').split('\n') : [];
      return { executionReason: state.executionReason, foregroundCommand: state.foregroundCommand, lines,
        profile: findAgentProfile({ foregroundCommand: state.foregroundCommand, lines }),
        isAlive: sessions.get(sessionId)?.alive !== false, entryExists: true };
    },
    readinessPollMs: 100, launchEnterDelayMs: 50, dialogPollMs: 200,
  });
  const relay = createRecoveryRelay({ runStore, board: program, resume: (runId, answer) => engine.answer(runId, answer, { decided: true }),
    typed: (runId, operationId) => stores.answerStore.list(runId).some(({ answer }) => answer.includes(operationId)),
    now: () => new Date().toISOString(), warn: message => stage.warnings.push(message), intervalMs: 500 });
  const app = express();
  app.use((req, res, next) => { res.set('Connection', 'close'); next(); });
  const projection = createObjectiveProjection({ runStore, requestStore, readRunClock: createRunClock(db), now: () => new Date().toISOString(),
    links: createQualityLinks({ db, runs: runStore, onChange: () => {} }) });
  app.use(createObjectivesRouter({ runStore, projection, onAnswer: runId => relay.deliver(runId) }));
  app.use(createPipelinesRouter({
    ...stores, db, agentStore, workflowStore, settingsStore, runStore, requestStore, taskStore, teamStore, roleStore, engine, execFile,
    developmentPolicy, launchRefusal: program.refusalToStart, taskService, findProject,
    templateStore: createTemplateStore(db), stepPresetStore: createStepPresetStore(db),
    attachmentStagingRoot: path.join(stage.root, 'attachments'), closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
  }));
  Object.assign(backend, { engine, relay, readScreen });
  stage.backend = backend;
  if (!first) await engine.reconcileOnStartup();
  relay.start();
  backend.server = await new Promise((resolve, reject) => {
    const server = app.listen(stage.port, '127.0.0.1', () => resolve(server));
    server.once('error', reject);
  });
  stage.port = backend.server.address().port;
  stage.url = `http://127.0.0.1:${stage.port}`;
}

/** Notes each prompt the members' terminal is given. A later attachment brings the same loop engine again. */
const watching = new WeakSet();
function watched(stage, attachment) {
  if (watching.has(attachment.workflow)) return attachment;
  watching.add(attachment.workflow);
  const start = attachment.workflow.start;
  attachment.workflow.start = (request, options) => {
    stage.dispatches.push('Develop');
    return start(request, options);
  };
  return attachment;
}

/** The loop engine of Setup, which passes at once, and of Verify, whose pass waits until the journey plays it. */
function scriptedWorkflow(stage, active, { notify }) {
  let snapshot = { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false };
  const end = patch => { snapshot = { ...snapshot, ...patch, active: false }; notify(snapshot); };
  return {
    readTimeoutsFrom() {},
    snapshot: () => snapshot,
    stop() { end({ status: 'stopped' }); },
    start({ requestId, command }, options) {
      const run = active();
      snapshot = { ...snapshot, status: 'running', active: true, requestId, iteration: 1 };
      if (run.definition.steps[run.currentStepIndex].kind === 'setup') {
        queueMicrotask(() => end({ status: 'complete' }));
        return;
      }
      stage.dispatches.push('Verify');
      stage.verifying.push({ command, options, finish: signal => end({ status: signal === 'CONTINUE' ? 'stopped' : 'complete', limitReached: signal === 'CONTINUE' }) });
    },
  };
}

const intentOf = (stage, input, requestId) => ({ requestId, workflowId: stage.workflow.id, project: PROJECT, input, skipSync: true, teamId: stage.team.id,
  newTask: { title: 'Adaptive journey' } });
export const preview = (stage, input, requestId = randomUUID()) => supertest(stage.url).post(`${RUNS}/preflight`)
  .send({ intent: intentOf(stage, input, requestId), decisions: [], additions: [] });
export const start = (stage, input, { digest, requestId = randomUUID() }) => supertest(stage.url).post(RUNS)
  .send({ ...intentOf(stage, input, requestId), preflight: { digest, decisions: [], additions: [] } });
export const action = (stage, name) => supertest(stage.url).post(`${RUNS}/${stage.runId}/${name}`).send({});
/** What the task view shows of the run's questions, and the owner's decision about one of them. */
export const shown = async stage => (await supertest(stage.url).get(`${RUNS}/${stage.runId}/adaptive`).expect(200)).body;
export const decide = (stage, body) => supertest(stage.url).post(`${RUNS}/${stage.runId}/adaptive/answers`).set('Origin', stage.url).set('Sec-Fetch-Site', 'same-origin').send(body);
export const answerAll = (stage, answer) => supertest(stage.url).post(`${RUNS}/${stage.runId}/answer`).send({ answer });
export const run = stage => stage.backend.runStore.get(stage.runId);
export const runs = stage => stage.backend.runStore.list();
/** A file of the task's worktree, where the members' work is merged. */
export const product = (stage, name) => readFileSync(path.join(run(stage).worktreePath, name), 'utf8');
export const changedFiles = stage => git(run(stage).worktreePath, 'status', '--porcelain', '-uall').split('\n').filter(Boolean).map(line => line.trim().split(/\s+/).at(-1)).sort();
export const mainStatus = stage => git(stage.repo, 'status', '--porcelain');

/** The steps of a verified candidate: the first judgement, then the note CodeDeck asks for. `prove` names each check. */
export async function verify(stage, { proofs, signal = 'COMPLETE' }) {
  const pass = await whileWorking(stage, () => stage.verifying.shift(), 'Verify was prompted');
  const { definition, currentStepIndex: index, steps, worktreePath } = run(stage);
  const { attempt } = steps[index];
  const pinned = pass.command.match(/^Read (\.codedeck\/runs\/\S+\/handoff-brief-\S+\.txt) in full first\./m)?.[1];
  const brief = pinned ? readFileSync(path.join(worktreePath, pinned), 'utf8') : pass.command;
  const header = brief.match(/^TEST-PROOF \d+ [a-f0-9]{64}$/m)?.[0];
  if (!header) throw new Error('Verify was not given a proof header');
  // Verify also reviews the whole change; a phase before the last one is tested only.
  const review = brief.match(/\bINITIAL \d+ [a-f0-9]{64}\b/)?.[0];
  const proof = (checkId, observed, more) => ({
    checkId, risk: 'boundary', scenario: `The request as told in ${checkId}`, assertion: 'The integrated result does what was asked',
    expectedFailure: 'The integrated result differs from what was asked', observed, outcome: 'pass',
    procedure: 'Read the integrated files and compare them with the request', evidence: 'normal.test.cjs',
    disposition: null, contract: null, baseline: null, repair: null, ...more,
  });
  const reason = 'The text files of this product have no such path';
  const risks = (brief.match(/^Required risk categories [^:]*: (.*)$/m)?.[1] ?? '').split(', ').filter(risk => risk && risk !== 'boundary');
  const excluded = risks.map(risk => proof(`none-${risk}`, reason, { risk, outcome: 'excluded', disposition: reason }));
  const coverage = [
    ...['state', 'recovery', 'handoff'].map(kind => `NO TRACE ${kind} | ${reason}`), `NO BOUNDARIES | ${reason}`,
    ...['local', 'service', 'resume'].map(kind => `NO RETRY ${kind} | ${reason}`),
    ...['withdrawn', 'superseded', 'invalidated'].map(kind => `NO SUPPORT ${kind} | ${reason}`),
  ];
  const noteOf = entries => [header, ...coverage, ...[...Object.entries(entries).map(([id, observed]) => proof(id, observed)), ...excluded].map(one => `PROOF ${JSON.stringify(one)}`)];
  const submit = (entries, wanted) => {
    write(path.join(worktreePath, notePath(definition, index)), `${[`RECONCILED ${attempt}`, ...(review ? ['NO FINDINGS'] : []), ...noteOf(entries), `VERDICT ${attempt} PASS`,
      `SUITE ${path.basename(stage.repo)} | node --test normal.test.cjs | exit 0`].join('\n')}\n`);
    return pass.options.confirmSignal(1, wanted);
  };
  const [[firstId, firstObserved]] = Object.entries(proofs);
  write(path.join(worktreePath, initialReviewPath(definition, index)), `${[...(review ? [review, 'NO FINDINGS'] : []), ...noteOf({ [firstId]: firstObserved })].join('\n')}\n`);
  const early = await pass.options.confirmSignal(1, signal);
  if (early.ok || (early.action !== 'advance' && !/reconcil/i.test(early.correction ?? ''))) throw new Error(`Verify's first judgement was not taken: ${JSON.stringify(early)}`);
  return {
    early,
    /** What CodeDeck answers to a note it must not accept. */
    offer: (entries, wanted = signal) => submit(entries, wanted),
    async pass() {
      const reply = await submit(proofs, signal);
      if (!reply.ok) throw new Error(`Verify's handoff was refused: ${JSON.stringify(reply)} after ${JSON.stringify(early)}`);
      pass.finish(signal);
    },
    /** The same verdict once more, as a terminal that answers late would send it. */
    async again() {
      const reply = await pass.options.confirmSignal(1, signal).catch(error => ({ ok: false, reason: error.message }));
      pass.finish(signal);
      return reply;
    },
  };
}

/** What the members' script recorded under a name, one entry a line. */
export const recorded = (stage, name) => jsonLines(path.join(stage.root, `${name}.jsonl`));
export const turns = stage => recorded(stage, 'turns');
export const marked = (stage, name) => existsSync(path.join(stage.root, name));
export const mark = (stage, name) => writeFileSync(path.join(stage.root, name), '');

/** A command sent with what a member's last turn was given: null when it was accepted, else the refusal. */
export function lateCommand(stage, memberId, ...args) {
  const env = { ...process.env, ...JSON.parse(readFileSync(path.join(stage.root, `env-${memberId}.json`), 'utf8')) };
  const sent = spawnSync(process.execPath, [MEMBER_COMMAND, ...args], { env, encoding: 'utf8', timeout: 10_000 });
  return sent.status === 0 ? null : sent.stderr;
}

/** The pieces, members and events of the board, from its own file. */
export function board(stage) {
  const db = new Database(path.join(stage.home, '.codedeck-crew/crew.db'), { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT id, actor, kind, subject, detail FROM events ORDER BY id').all();
    return {
      pieces: db.prepare('SELECT * FROM pieces').all().filter(piece => piece.kind !== 'split').map(piece => ({ ...piece, covers: JSON.parse(piece.covers) })),
      events: kind => rows.filter(row => row.kind === kind),
    };
  } finally {
    db.close();
  }
}

const terminalOf = stage => stage.started.findLast(id => !stage.scripted.has(id));

export async function describe(stage) {
  if (!stage.runId) return '(no run)';
  const current = run(stage);
  const session = terminalOf(stage);
  let screen = '(no terminal)';
  if (session) screen = await stage.backend.readScreen(session).then(lines => lines.join('\n').trim(), error => error.message);
  const logs = globSync('.codedeck-crew/runs/*/members/*/*-turn-*.log', { cwd: stage.home })
    .flatMap(name => readFileSync(path.join(stage.home, name), 'utf8').split('\n').filter(line => /Error:|fatal:|Refused|crew: /.test(line)).slice(-3));
  return [`${current.status}/${current.steps.map(step => `${step.status}#${step.attempt}`)} error=${current.error} detail=${current.steps[current.currentStepIndex].detail} input=${JSON.stringify(current.inputRequest)}`,
    `warnings=${stage.warnings.join(' | ')}`, `turns=${JSON.stringify(turns(stage))}`, ...logs, screen].join('\n');
}
/** Waits for something a working run does: one that ended, or asks its owner, will not do it. */
export const whileWorking = (stage, check, what, ms = 40_000) => until(async () => {
  const value = await check();
  if (!value && [...ENDED, 'needs_input'].includes(run(stage).status)) throw new Error(`The run ended before ${what}\n${await describe(stage)}`);
  return value;
}, what, ms, () => describe(stage));
export const waitForRun = (stage, statuses, ms = 40_000) => until(() => statuses.includes(run(stage).status) && run(stage),
  `the run to be ${statuses}`, ms, () => describe(stage));

const processes = () => execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).trim().split('\n').map(line => {
  const [, pid, ppid, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
  return { pid: Number(pid), ppid: Number(ppid), command };
});
/** The processes of a stage: named by its folder, or started by the program's launcher, which marks their environment. */
export function processesOf({ root }) {
  // All letters in one word without a dash: the ps of Linux refuses `eww` followed by `-axo`.
  const marked = execFileSync('ps', ['axeww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n').filter(line => line.split(/\s+/).includes(`JOURNEY_STAGE=${root}`)).map(line => Number.parseInt(line, 10));
  const named = processes().filter(one => one.pid !== process.pid && one.command.includes(root)).map(one => one.pid);
  return [...new Set([...marked, ...named])];
}
function killIfOurs(stage, pid) {
  const found = spawnSync('ps', ['eww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 1000 });
  if (found.status !== 0 || !found.stdout.split(/\s+/).includes(`JOURNEY_STAGE=${stage.root}`)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

/** Stops a backend as a process that ended would: nothing it holds reads or writes a terminal again. */
async function halt(backend) {
  backend.dead = true;
  backend.relay?.stop();
  for (const entry of backend.sessions.values()) {
    if (!entry.workflow) continue;
    entry.workflow.output = () => {};
    entry.workflowObservers.length = 0;
  }
  if (backend.server) await new Promise(resolve => backend.server.close(resolve));
}

/** Only the server ends and starts again: the members' program goes on in its terminal. */
export async function restart(stage) {
  await halt(stage.backend);
  stage.backend.db.close();
  await boot(stage);
}

/** The server, the members' program and every turn die at once, and the server starts over what they left on disk. */
export async function crash(stage) {
  await halt(stage.backend);
  const session = terminalOf(stage);
  const pane = Number(execFileSync('tmux', ['display-message', '-p', '-t', `=${session}:0.0`, '#{pane_pid}'], { encoding: 'utf8' }).trim());
  const program = processes().find(one => one.ppid === pane && one.command.includes(PROGRAM));
  if (!program) throw new Error('The program of the members does not run in its terminal');
  process.kill(program.pid, 'SIGKILL');
  for (const { pid } of turns(stage)) killIfOurs(stage, pid);
  execFileSync('tmux', ['kill-session', '-t', `=${session}`], { stdio: 'pipe' });
  await until(() => !processes().some(one => one.pid === program.pid), 'the program to end', 10_000);
  stage.backend.db.close();
  await boot(stage);
}

export async function close(stage) {
  try {
    if (stage.backend) {
      for (const one of runs(stage).filter(({ status }) => ['pending', 'running', 'needs_input'].includes(status))) await stage.backend.engine.stop(one.id);
      await halt(stage.backend);
    }
    await stage.watcher?.close();
    try {
      execFileSync('tmux', ['kill-server'], { stdio: 'pipe' });
    } catch (error) {
      if (!/no server running|error connecting/.test(String(error.stderr))) throw error;
    }
    for (const { pid } of turns(stage)) killIfOurs(stage, pid);
    // The program hands the cleanup of its Git worktrees to a process of its own when its terminal closes.
    // A call of the server to that program shows the stage only in its environment, and would write the folder again.
    await until(() => processesOf(stage).length === 0, 'the processes of the stage to end', 10_000);
    stage.backend?.db.close();
  } finally {
    for (const [name, value] of Object.entries(stage.saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(stage.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
