/**
 * The stage of the recovery journeys: one adaptive run whose Verify sends three findings back.
 *
 * Real: the run engine, the stores and their SQLite file, the objective journal, the recovery relay, the
 * collector, the projection, the routes on a local port, the loop engine, tmux in a server of its own, and
 * the member program with its board, its worktrees, its merge queue and its socket.
 *
 * Scripted: the members (crew/test-support/stand-in-agent.mjs in `recovery` mode, behind a shim that
 * records the red and green repair proofs CodeDeck asks for), the first Develop pass, which writes the
 * three faulty files without the members, and every Verify pass, which writes its notes without a
 * terminal. The clock of the server is the real one plus what `advance` adds.
 */
import Database from 'better-sqlite3';
import express from 'express';
import supertest from 'supertest';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { obligationsFile } from '../../../shared/adaptive-workflow.mjs';
import { findAgentProfile } from '../../agent-profiles/index.js';
import { createCrewSettings } from '../../crew-settings.js';
import { INITIAL_COLS, INITIAL_ROWS } from '../../mobile-session-start.js';
import { classify } from '../../pipelines/agent-readiness.js';
import { createAgentStore } from '../../pipelines/agent-store.js';
import { createAnswerStore } from '../../pipelines/answer-store.js';
import { createDecisionStore } from '../../pipelines/decision-store.js';
import { createRoleStore, createStepPresetStore, createTeamStore, createTemplateStore } from '../../pipelines/library-store.js';
import { createNoteStore } from '../../pipelines/note-store.js';
import { createObjectiveCollector } from '../../pipelines/objective-collector.js';
import { createObjectiveProjection } from '../../pipelines/objective-projection.js';
import { createPhaseRoundStore } from '../../pipelines/phase-round-store.js';
import { createQualityLinks } from '../../pipelines/quality-links.js';
import { createRecoveryRelay } from '../../pipelines/recovery-relay.js';
import { sourceFingerprint } from '../../pipelines/repair-evidence.js';
import { createRequestStore } from '../../pipelines/request-store.js';
import { createReviewStore } from '../../pipelines/review-store.js';
import { createRunClock } from '../../pipelines/run-clock.js';
import { createRunEngine } from '../../pipelines/run-engine.js';
import { initialReviewPath, notePath } from '../../pipelines/run-notes.js';
import { createRunStore } from '../../pipelines/run-store.js';
import { listDirtyPaths } from '../../pipelines/run-worktree.js';
import { createSettingsStore } from '../../pipelines/settings-store.js';
import { createTerminalInFolder } from '../../pipelines/terminal-folder.js';
import { createWorkflowStore } from '../../pipelines/workflow-store.js';
import { createProgramStatusRecords } from '../../program-status/records.js';
import { createPaneStatusWatcher } from '../../program-status/watcher.js';
import { createObjectivesRouter } from '../../routes/objectives.js';
import { createPipelinesRouter } from '../../routes/pipelines.js';
import { createTaskStore } from '../../tasks/task-store.js';
import { createTerminalRuntime } from '../../terminal-runtime.js';
import { attachBackgroundSession, backgroundSessionAvailable } from '../../ws-handler.js';

const at = relative => fileURLToPath(new URL(`../../../${relative}`, import.meta.url));
const PROGRAM = at('crew/bin/codedeck-crew.mjs');
const STAND_IN = at('crew/test-support/stand-in-agent.mjs');
const PROOF = at('repair-proof/index.mjs');
const RUNS = '/api/pipelines/runs';
const LIMITS = { active: 2, total: 3, minutes: 60, turnMinutes: 5, turnsPerPiece: 8, tokens: null };
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };

/** What Verify finds. A keeps failing, B needs A, C is apart. `check` sorts A first, so its rule is R1. */
export const PARTS = Object.freeze({
  a: { check: 'R1', key: 'draft.current', told: 'Publish the current draft', needs: [] },
  b: { check: 'R2', key: 'notice.sent', told: 'Send the notice of a published draft', needs: ['a'] },
  c: { check: 'R3', key: 'export.sorted', told: 'Sort the export by name', needs: [] },
});
// The stand-in names a regression test for each case of A, by these words.
const CASES = ['changed while awaiting read', 'changed during last write wait', 'unchanged session'];

const sha = text => createHash('sha256').update(text).digest('hex');
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }).trim();
const jsonLines = file => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);

function write(file, text, options) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, options);
}

export async function until(check, what, ms = 30_000, describeState = () => '') {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await delay(100)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${what}\n${await describeState()}`);
}

/**
 * Runs before the stand-in in each member turn. CodeDeck wants each repair shown red on the run's worktree
 * before it is planned and green after it is merged, whoever the members are. It wants new ones after each
 * Resume, also of what is merged by then. A proof that could not be
 * recorded is written down and left to the check that needs it.
 */
const shim = ({ worktree, notesDir, faults, aside }) => `
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const crew = name => JSON.parse(execFileSync('crew', [name], { encoding: 'utf8' }));
const worktree = ${JSON.stringify(worktree)};
const folder = path.join(${JSON.stringify(notesDir)}, 'repair-tests');
const stage = crew('status').you === 'reporter' ? 'green' : 'red';
const cases = [...crew('brief').brief.matchAll(/^CASE ([\\w-]+) (\\S+) red=/gm)];
// Red is shown on the files Verify refused: what was merged since is put aside for it.
const aside = [];
if (stage === 'red' && cases.some(([, token]) => !existsSync(path.join(worktree, folder, token + '.red')))) {
  for (const part of ${JSON.stringify(Object.keys(PARTS))}) {
    for (const name of readdirSync(path.join(worktree, 'src', part)).filter(name => name !== 'index.js')) {
      const [from, to] = [path.join(worktree, 'src', part, name), path.join(${JSON.stringify(aside)}, part + '-' + name)];
      mkdirSync(path.dirname(to), { recursive: true });
      renameSync(from, to);
      aside.push([to, from]);
    }
  }
}
const seen = new Map();
for (const [, token, key] of cases) {
  const nth = (seen.get(key) ?? 0) + 1;
  seen.set(key, nth);
  const receipt = path.join(worktree, folder, token + '.' + stage);
  if (existsSync(receipt)) continue;
  const part = ${JSON.stringify(Object.fromEntries(Object.entries(PARTS).map(([part, { key }]) => [key, part])))}[key];
  const file = path.join(folder, part + '.test.cjs');
  mkdirSync(path.join(worktree, folder), { recursive: true });
  if (!existsSync(path.join(worktree, file))) writeFileSync(path.join(worktree, file), \`const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const built = () => fs.readdirSync('src/\${part}').filter(name => name.endsWith('.txt'));
test('\${part}-1', () => assert.ok(built().length > 0));
test('\${part}-2', () => assert.ok(built().some(name => fs.readFileSync('src/\${part}/' + name, 'utf8').endsWith('\\\\n'))));
test('\${part}-3', () => assert.ok(fs.existsSync('src/\${part}/index.js')));
\`);
  const name = part + '-' + nth;
  try {
    execFileSync(process.execPath, [${JSON.stringify(PROOF)}, stage, token, file, name, '--', process.execPath, '--test', '--test-reporter=tap',
      '--test-name-pattern=' + name, file], { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    writeFileSync(receipt, '');
  } catch (error) {
    appendFileSync(${JSON.stringify(faults)}, JSON.stringify({ stage, key, name, error: String(error.stderr || error.message) }) + '\\n');
  }
}
for (const [from, to] of aside) renameSync(from, to);
await import(${JSON.stringify(STAND_IN)});
`;

const pending = () => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null,
  startedAt: null, finishedAt: null, elapsedMs: 0 });

export async function startStage({ succeed, agentsDecide = true }) {
  const root = mkdtempSync('/tmp/recovery-server-');
  const file = name => path.join(root, name);
  const [home, main, worktree, log] = ['home', 'main', 'work', 'agent.jsonl'].map(file);
  const runId = randomUUID();
  const notesDir = `.codedeck/runs/${runId.slice(0, 8)}`;
  const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX };
  delete process.env.TMUX;
  process.env.TMUX_TMPDIR = root;
  const stage = { root, home, worktree, log, runId, notesDir, saved, agentsDecide, offset: 0, port: 0, started: [], verifySessions: new Set(), verifying: [], warnings: [] };
  try {
    mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.name', 'ops');
    git(main, 'config', 'user.email', 'ops@example.test');
    write(path.join(main, '.gitignore'), '.codedeck/\n');
    write(path.join(main, 'package.json'), JSON.stringify({ scripts: { test: 'node --test normal.test.cjs' } }));
    write(path.join(main, 'normal.test.cjs'), "require('node:test')('normal piece check', () => {});\n");
    git(main, 'add', '.');
    git(main, 'commit', '-qm', 'start');
    stage.baseCommit = git(main, 'rev-parse', 'HEAD');
    git(main, 'worktree', 'add', '-q', '-b', 'feature/publish', worktree);
    Object.assign(stage, { main });

    write(path.join(home, '.codedeck-crew/profiles.json'), JSON.stringify({ version: 1, enabled: true, profiles: { standard: {
      staffing: 'self', members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 1 }],
      reporter: 'builder', skipPermissions: true, limits: LIMITS,
    } } }));
    write(file('member.mjs'), shim({ worktree, notesDir, faults: file('proof-faults.jsonl'), aside: file('aside') }));
    write(file('bin/claude'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(file('member.mjs'))} "$@"\n`, { mode: 0o755 });
    // The launcher sets the environment itself, so no start-up file of the shell can put a real agent first.
    const members = {
      HOME: home, PATH: [file('bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter), GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', STANDIN_LOG: log, STANDIN_MODE: 'recovery', STANDIN_FOCUSED: '1', STANDIN_RECOVERY: file('recovery.json'),
    };
    stage.launcher = file('members.sh');
    const args = ['run', '--profile', 'standard', '--auto-checks', '--policy', 'adaptive-v1', '--intent', 'deliver'];
    write(stage.launcher, `#!/bin/sh\nexec env ${Object.entries(members).map(([name, value]) => `${name}=${quote(value)}`).join(' ')} ${
      [process.execPath, PROGRAM].map(quote).join(' ')} ${args.join(' ')}\n`, { mode: 0o755 });
    stage.program = createCrewSettings({ env: { ...process.env, ...members } });
    stage.script = command => ({
      succeed, lose: false, split: false, issue: issueOf(command, PARTS.a.check), priorApproach: 'Read the draft once',
      plan: { scope: 'follow_up', reason: 'the brief asks for repairs', pieces: Object.entries(PARTS).map(([key, { check, told, needs }]) => ({
        key, title: `Piece ${key}`, goal: told, covers: ['B1'], paths: [`src/${key}/`], depends_on: needs,
        issueIds: [issueOf(command, check)], activity: 'implementation',
      })) },
    });

    const records = createProgramStatusRecords();
    stage.watcher = createPaneStatusWatcher({ socketPath: file('status.sock'), records,
      runTmux: args => new Promise((resolve, reject) => execFile('tmux', args, { encoding: 'utf8' },
        (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })))) });
    await stage.watcher.start();
    stage.runtime = createTerminalRuntime('tmux', { programStatus: stage.watcher });
    await boot(stage, true);
    return stage;
  } catch (error) {
    await close(stage);
    throw error;
  }
}

function issueOf(command, check) {
  const found = command.match(new RegExp(`^REPAIR_ISSUE ([a-f0-9]{64}) ${check}$`, 'm'));
  if (!found) throw new Error(`The repair prompt names no issue for ${check}`);
  return found[1];
}

/** The run as a start would store it: Develop by the members, Verify by another agent that sends back. */
function newRun(stage) {
  const { runId, notesDir, worktree, main, baseCommit, developer, verifier, workflowId } = stage;
  const input = Object.values(PARTS).map(({ check, told }) => `${check}: ${told}`).join('\n');
  const obligations = Object.values(PARTS).map(({ check, told }, index) => ({
    id: check, text: told, occurrence: 1, phase: null, source: { path: 'request', digest: sha(input), line: index + 1, section: null },
  }));
  const contents = obligationsFile({ intent: 'deliver', progressFile: null, obligations });
  const node = (name, role, agent, repeat, extra) => ({ kind: 'node', name, role, prompt: `${name} the request`, repeat, askOwner: false,
    readOnly: false, approval: false, agent, ...extra });
  const pinned = ({ id, name, launchCommand, resetCommand }) => ({ id, name, launchCommand, resetCommand });
  return {
    id: runId, requestId: `req-${runId.slice(0, 8)}`, workflowId, project: 'Demo', host: 'local', input,
    status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: {
      workflowId, workflowName: 'Adaptive', workflowRevision: 1, agentsDecide: stage.agentsDecide, inputMode: 'descriptive', progressFile: null, notesDir, closureCapability: 'delivery-v1',
      steps: [node('Develop', 'Developer', pinned(developer), { mode: 'once' }),
        node('Verify', 'Tester', pinned(verifier), { mode: 'loop_back', toStepIndex: 0, max: 6 }, { testCapability: 'test-v1' })],
      adaptive: { policy: 'adaptive-v1', intent: 'deliver', obligations, obligationsDigest: sha(contents),
        profile: { name: 'standard', revision: sha('profile'), limits: LIMITS } },
    },
    steps: [pending(), pending()], homePath: main, worktreePath: worktree, worktreeBranch: 'feature/publish', baseCommit,
    worktreeState: 'external', worktreeDetail: null, inputRequest: null, taskId: null, finishedAt: null,
    qualitySnapshot: { digest: sha('snapshot'), body: { version: 1, dependencies: [], decisions: [],
      requirements: obligations.map(({ id, text }) => ({ id, excerpt: text, applicability: 'required', critical: false })) } },
    objective: { version: 'objective-v1', continuesRunId: null },
  };
}

/** One backend process: its database connection, stores, engine, relay and server. */
async function boot(stage, first = false) {
  const db = new Database(path.join(stage.root, 'server.sqlite'));
  const now = () => new Date(Date.now() + stage.offset).toISOString();
  const warn = message => stage.warnings.push(message);
  const agentStore = createAgentStore(db);
  const workflowStore = createWorkflowStore(db);
  const roleStore = createRoleStore(db);
  const settingsStore = createSettingsStore(db);
  const teamStore = createTeamStore(db);
  const requestStore = createRequestStore(db);
  const taskStore = createTaskStore(db);
  const runStore = createRunStore(db, { now, interruptOnStart: false });
  const stores = { decisionStore: createDecisionStore(db), answerStore: createAnswerStore(db), noteStore: createNoteStore(db),
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db) };
  if (first) {
    stage.developer = agentStore.create({ name: 'Members', launchCommand: stage.launcher, resetCommand: '/clear' });
    stage.verifier = agentStore.create({ name: 'Scripted verifier', launchCommand: 'scripted-verifier', resetCommand: '/clear' });
    stage.workflowId = randomUUID();
    runStore.create(newRun(stage));
  }
  const owns = command => command === stage.launcher;
  const developmentPolicy = {
    select: () => null, owns, checkRoot: () => {},
    selectAdaptive: () => ({ agent: stage.developer, profile: { name: 'standard', revision: sha('profile'), limits: LIMITS } }),
  };

  const backend = { db, runStore, ...stores, dead: false, sessions: new Map(), deleted: new Set() };
  const { sessions, deleted } = backend;
  const { runtime, verifySessions } = stage;
  const place = { repository: 'main', path: stage.worktree, repositoryPath: stage.main, branch: 'feature/publish', baseCommit: stage.baseCommit };
  const verifies = () => runStore.get(stage.runId).currentStepIndex === 1;
  const scripted = sessionId => verifySessions.has(sessionId);
  const readScreen = async sessionId => {
    if (scripted(sessionId)) return ['› '];
    const snapshot = runtime.captureSessionSnapshot(sessionId, 400);
    if (snapshot.historyGuaranteed !== true) throw new Error('screen capture failed');
    return snapshot.data.replace(/\r/g, '').split('\n');
  };
  const engine = createRunEngine({
    ...stores, runStore, developmentPolicy, now, resolveHostTools: () => ({ fs, execFile }),
    verificationLockDir: path.join(stage.root, 'verification-lock'),
    recoveryHolds: runId => backend.relay.openHolds(runId),
    readAgentPluginsOff: () => [], readTimeouts: () => TIMEOUTS, readRoundLimits: () => settingsStore.get().roundLimits,
    restartAgentTerminal: (sessionId, cwd) => runtime.respawnMainPaneAsync(sessionId, cwd),
    typeIntoTerminal: (sessionId, text) => runtime.typeLineAsync(sessionId, text),
    terminalInFolder: (sessionId, ...rest) => scripted(sessionId) || createTerminalInFolder(id => runtime.inspectPaneAsync(id))(sessionId, ...rest),
    inspectTerminal: async sessionId => (scripted(sessionId) ? {} : runtime.inspectPaneAsync(sessionId)),
    listWorktreeTerminals: () => [], setTerminalMuted: () => true, readProgressCount: async () => null,
    listRunPlaces: async () => ({ current: place.repository, worktrees: [place], readOnly: [] }),
    fingerprintSources: () => sourceFingerprint([place], execFile),
    readScreen,
    createWorktree: async () => { throw new Error('the worktree exists'); },
    listDirtyPaths: async ({ worktreePath }) => listDirtyPaths({ worktreePath, execFile }),
    startSession: async ({ cwd }) => {
      const sessionId = `Demo-${stage.started.length + 1}`;
      stage.started.push(sessionId);
      if (verifies()) verifySessions.add(sessionId);
      else runtime.createDetachedSession({ cwd, cols: INITIAL_COLS, rows: INITIAL_ROWS, sessionId });
      return sessionId;
    },
    attachBackground: (sessionId, { cwd } = {}) => (scripted(sessionId) ? { write() {}, release() {} }
      : scriptFirstPass(stage, backend, attachBackgroundSession(sessionId, sessions, runtime, deleted, { cwd }))),
    terminalAvailable: sessionId => scripted(sessionId) || backgroundSessionAvailable(sessionId, sessions, runtime, deleted),
    // The members' terminal brings a loop engine of its own.
    createWorkflow: ports => verifyWorkflow(stage, ports),
    classifyReadiness: state => (state.scripted ? 'ready' : classify(state)),
    readExecutionState: async sessionId => {
      if (backend.dead) return new Promise(() => {});
      if (scripted(sessionId)) {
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

  const readRunClock = createRunClock(db);
  const collector = createObjectiveCollector({ runStore, readRunClock, memberActivity: query => stage.program.activity(query),
    isContainerAgent: owns, now, warn });
  const relay = createRecoveryRelay({ runStore, board: stage.program, resume: (runId, answer) => engine.answer(runId, answer), now, warn, intervalMs: 500 });
  const projection = createObjectiveProjection({ runStore, requestStore, readRunClock, now, links: createQualityLinks({ db, runs: runStore, onChange: () => {} }) });
  const app = express();
  app.use((req, res, next) => { res.set('Connection', 'close'); next(); });
  app.use(createObjectivesRouter({ runStore, projection, onAnswer: runId => relay.deliver(runId) }));
  app.use(createPipelinesRouter({
    ...stores, db, agentStore, workflowStore, settingsStore, runStore, requestStore, taskStore, teamStore, roleStore, engine, execFile, developmentPolicy,
    taskService: { plan: () => { throw new Error('no task is made here'); }, createPlanned: () => { throw new Error('no task is made here'); } },
    findProject: name => (name === 'Demo' ? { name, path: stage.main, host: 'local', repositories: [] } : null),
    templateStore: createTemplateStore(db), stepPresetStore: createStepPresetStore(db),
    attachmentStagingRoot: path.join(stage.root, 'attachments'), closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
  }));
  Object.assign(backend, { engine, collector, relay, readScreen });
  stage.backend = backend;
  if (!first) backend.reconciled = await engine.reconcileOnStartup();
  relay.start();
  backend.server = await new Promise((resolve, reject) => {
    const server = app.listen(stage.port, '127.0.0.1', () => resolve(server));
    server.once('error', reject);
  });
  stage.port = backend.server.address().port;
  stage.url = `http://127.0.0.1:${stage.port}`;
}

/** The first Develop pass is scripted: it writes what Verify will refuse. Every later one is the members'. */
function scriptFirstPass(stage, backend, attachment) {
  const { workflow } = attachment;
  if (backend.runStore.get(stage.runId).steps[0].attempt > 1) return attachment;
  let notify;
  let faked = null;
  const real = { observe: attachment.observe, start: workflow.start, snapshot: workflow.snapshot };
  attachment.observe = fn => { notify = fn; real.observe(fn); };
  workflow.snapshot = () => faked ?? real.snapshot();
  workflow.start = (request, options) => {
    if (backend.runStore.get(stage.runId).steps[0].attempt > 1) {
      faked = null;
      const file = request.command.match(/^Read (\S+handoff-brief-\S+\.txt) in full first\./m)[1];
      stage.repairPrompt = readFileSync(path.join(stage.worktree, file), 'utf8');
      write(path.join(stage.root, 'recovery.json'), JSON.stringify(stage.script(stage.repairPrompt)));
      real.start(request, options);
      return;
    }
    faked = { status: 'running', active: true, error: null, requestId: request.requestId, iteration: 1, limitReached: false };
    for (const part of Object.keys(PARTS)) write(path.join(stage.worktree, `src/${part}/index.js`), `export const ${part} = 'first try';\n`);
    write(path.join(stage.worktree, notePath(backend.runStore.get(stage.runId).definition, 0)), '# Built\n\nThe three parts are written.\n');
    Promise.resolve(options.confirmSignal?.(1, 'COMPLETE')).then(reply => {
      faked = reply && !reply.ok ? { ...faked, status: 'error', active: false, error: reply.reason } : { ...faked, status: 'complete', active: false };
      notify(faked);
    }).catch(error => stage.warnings.push(`first pass: ${error.message}`));
  };
  return attachment;
}

/** The loop engine of Verify: a pass waits in `stage.verifying` until the test plays it. */
function verifyWorkflow(stage, { notify }) {
  let snapshot = { status: 'stopped', active: false, error: null, requestId: null, iteration: 0, limitReached: false };
  const end = patch => { snapshot = { ...snapshot, ...patch, active: false }; notify(snapshot); };
  return {
    readTimeoutsFrom() {},
    snapshot: () => snapshot,
    stop() { end({ status: 'stopped' }); },
    start({ requestId, command }, options) {
      snapshot = { ...snapshot, status: 'running', active: true, requestId, iteration: 1 };
      stage.verifying.push({ command, options, finish: signal => end({ status: signal === 'CONTINUE' ? 'stopped' : 'complete', limitReached: signal === 'CONTINUE' }) });
    },
  };
}

/** Plays the waiting Verify pass: every part is refused with a named rule, or every part holds. */
export async function verify(stage, outcome) {
  const { runStore } = stage.backend;
  const pass = await whileWorking(stage, () => stage.verifying.shift(), 'Verify was prompted');
  const { definition, steps: [, { attempt }] } = runStore.get(stage.runId);
  const pinned = pass.command.match(/^Read (\.codedeck\/runs\/\S+\/handoff-brief-\S+\.txt) in full first\./m)?.[1];
  const brief = pinned ? readFileSync(path.join(stage.worktree, pinned), 'utf8') + '\n' + pass.command : pass.command;
  const header = brief.match(/^TEST-PROOF \d+ [a-f0-9]{64}$/m)?.[0];
  if (!header) throw new Error('Verify was not given a proof header');
  const failing = outcome === 'fail';
  const proof = (checkId, risk, part, more) => ({
    checkId, risk, scenario: PARTS[part].told, assertion: 'The part holds its rule', expectedFailure: 'The part breaks its rule',
    observed: failing ? 'The part breaks its rule' : 'The part holds its rule', outcome, procedure: 'Read the part and compare it with its rule',
    evidence: `src/${part}/index.js`, disposition: failing ? 'Develop repairs the part' : null, contract: null, baseline: null, repair: null, ...more,
  });
  const proofs = Object.entries(PARTS).map(([part, { check }]) => proof(check, 'boundary', part));
  const risks = (brief.match(/^Required risk categories [^:]*: (.*)$/m)?.[1] ?? '').split(', ').filter(risk => risk && risk !== 'boundary');
  const reason = 'The three files have no such path';
  const excluded = risks.map(risk => proof(`none-${risk}`, risk, 'a', { outcome: 'excluded', disposition: reason, observed: reason }));
  const coverage = [
    ...['state', 'recovery', 'handoff'].map(kind => `NO TRACE ${kind} | ${reason}`), `NO BOUNDARIES | ${reason}`,
    ...['local', 'service', 'resume'].map(kind => `NO RETRY ${kind} | ${reason}`),
    ...['withdrawn', 'superseded', 'invalidated'].map(kind => `NO SUPPORT ${kind} | ${reason}`),
  ];
  const evidence = [header, ...coverage, ...[...proofs, ...excluded].map(one => `PROOF ${JSON.stringify(one)}`)];
  const repairs = Object.entries(PARTS).flatMap(([part, { check, key, told }]) => [
    `REPAIR ${attempt} ${check} | src/${part}/index.js | Requirement ${check}: ${told}`,
    `PREMISE ${attempt} ${check} ${key}`,
    `PROBES ${attempt} ${check} | state | every caller of part ${part} | the input at the last wait`,
    `CASES ${attempt} ${check} | ${told} | ${CASES.map((name, index) => `${name}${part === 'a' ? '' : ` of ${part}`}=${index < 2 ? 'fail' : 'pass'}`).join('; ')}`,
  ]);
  const signal = failing ? 'CONTINUE' : 'COMPLETE';
  const closing = failing ? repairs : [
    ...Object.values(PARTS).map(({ key }) => `HOLDOUT ${attempt} ${key} | an input of its own | pass`),
    `VERDICT ${attempt} PASS`, 'SUITE main | node --test normal.test.cjs | exit 0',
  ];
  write(path.join(stage.worktree, initialReviewPath(definition, 1)), `${evidence.join('\n')}\n`);
  const early = await pass.options.confirmSignal(1, signal);
  if (early.ok) throw new Error('Verify was accepted before it reconciled its first judgement');
  write(path.join(stage.worktree, notePath(definition, 1)), `${[`RECONCILED ${attempt}`, ...evidence, ...closing].join('\n')}\n`);
  const reply = await pass.options.confirmSignal(1, signal);
  if (!reply.ok) throw new Error(`Verify's handoff was refused: ${JSON.stringify(reply)} after ${JSON.stringify(early)}`);
  pass.finish(signal);
}

export const start = stage => { stage.backend.engine.start(stage.runId).catch(error => stage.warnings.push(`start: ${error.message}`)); };
export const run = stage => stage.backend.runStore.get(stage.runId);
/** Moves the clock of the server on. */
export const advance = (stage, minutes) => { stage.offset += minutes * 60_000; };
/** What the members recorded about the rules, read from the program itself. */
export async function recovery(stage, kind) {
  const found = [];
  for (let afterSeq = 0, more = true; more;) {
    const page = await stage.program.recovery({ workflowRunId: stage.runId, afterSeq, size: 100 });
    found.push(...page.data);
    ({ throughSeq: afterSeq, hasMore: more } = page);
  }
  return found.filter(row => row.kind === kind);
}
/** What the stand-in saw in each try at A, and the start of every member turn. */
export const tries = stage => jsonLines(`${stage.log}.attempts`);
export const turns = stage => jsonLines(stage.log);

/** The pieces and the events about them, from the board's own file. */
export function board(stage) {
  const db = new Database(path.join(stage.home, '.codedeck-crew/crew.db'), { readonly: true, fileMustExist: true });
  try {
    const events = db.prepare('SELECT id,kind,subject FROM events ORDER BY id').all();
    const pieces = db.prepare('SELECT * FROM pieces').all();
    const [a, b, c] = ['a', 'b', 'c'].map(key => pieces.find(piece => piece.title === `Piece ${key}`));
    return { a, b, c, eventId: (kind, subject) => events.find(event => event.kind === kind && event.subject === subject)?.id };
  } finally {
    db.close();
  }
}

const owner = request => request.set('Origin', 'http://127.0.0.1').set('Sec-Fetch-Site', 'same-origin');
export const view = async stage => (await supertest(stage.url).get(`${RUNS}/${stage.runId}/adaptive`).expect(200)).body;
export const holdRecords = async stage => (await supertest(stage.url).get(`${RUNS}/${stage.runId}/adaptive/records`)
  .query({ kind: 'hold', size: 100 }).expect(200)).body.data;
export const answer = (stage, hold, operationId, text) => owner(supertest(stage.url).post(`${RUNS}/${stage.runId}/adaptive/answers`))
  .send({ operationId, questionId: hold.questionId, generation: hold.generation, revision: hold.revision, answer: text });
export const action = (stage, name) => supertest(stage.url).post(`${RUNS}/${stage.runId}/${name}`).send({});

/** The members' terminal, the newest when a restart took the one before. */
const terminalOf = stage => stage.started.findLast(id => !stage.verifySessions.has(id));

export async function describe(stage) {
  const current = run(stage);
  const session = terminalOf(stage);
  let screen = '(no terminal)';
  if (session) screen = await stage.backend.readScreen(session).then(lines => lines.join('\n').trim(), error => error.message);
  const logs = globSync('.codedeck-crew/runs/*/members/*/*-turn-*.log', { cwd: stage.home })
    .flatMap(name => readFileSync(path.join(stage.home, name), 'utf8').split('\n').filter(line => /Error:|fatal:|Refused/.test(line)).slice(-3));
  return [`${current.status}/${current.steps.map(step => `${step.status}#${step.attempt}`)} error=${current.error} detail=${current.steps[current.currentStepIndex].detail}`,
    `warnings=${stage.warnings.join(' | ')}`, `tries=${JSON.stringify(tries(stage))}`,
    `proofs=${JSON.stringify(jsonLines(path.join(stage.root, 'proof-faults.jsonl')))}`, ...logs, screen].join('\n');
}
/** Waits for something a working run does: one that ended will not do it. */
export const whileWorking = (stage, check, what, ms = 60_000) => until(async () => {
  const value = await check();
  if (!value && ['error', 'stopped', 'complete'].includes(run(stage).status)) throw new Error(`The run ended before ${what}\n${await describe(stage)}`);
  return value;
}, what, ms, () => describe(stage));
export const waitForRun = (stage, statuses, ms = 90_000) => until(() => statuses.includes(run(stage).status) && run(stage),
  `the run to be ${statuses}`, ms, () => describe(stage));

/** Stops a backend as a process that ended would: nothing it holds reads or writes a terminal again. */
async function halt(backend) {
  backend.dead = true;
  backend.relay?.stop();
  backend.collector?.stop();
  for (const entry of backend.sessions.values()) {
    if (!entry.workflow) continue;
    entry.workflow.output = () => {};
    entry.workflowObservers.length = 0;
  }
  if (backend.server) await new Promise(resolve => backend.server.close(resolve));
}

const processes = () => execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).trim().split('\n').map(line => {
  const [, pid, ppid, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
  return { pid: Number(pid), ppid: Number(ppid), command };
});

/**
 * The server and the members' program both die, with the terminal, and the server starts again over what
 * they left on disk. The run is then interrupted, and the program comes back with Resume.
 */
export async function restart(stage) {
  await halt(stage.backend);
  const session = terminalOf(stage);
  const pane = Number(execFileSync('tmux', ['display-message', '-p', '-t', `=${session}:0.0`, '#{pane_pid}'], { encoding: 'utf8' }).trim());
  const program = processes().find(one => one.ppid === pane && one.command.includes(PROGRAM));
  if (!program) throw new Error('The program of the members does not run in its terminal');
  process.kill(program.pid, 'SIGKILL');
  execFileSync('tmux', ['kill-session', '-t', `=${session}`], { stdio: 'pipe' });
  await until(() => !processes().some(one => one.pid === program.pid), 'the program to end', 10_000);
  stage.backend.db.close();
  await boot(stage);
}

function killMember(stage, pid) {
  const found = spawnSync('ps', ['eww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 1000 });
  if (found.status !== 0 || !found.stdout.split(/\s+/).includes(`STANDIN_LOG=${stage.log}`)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

export async function close(stage) {
  try {
    if (stage.backend) {
      if (['running', 'needs_input'].includes(run(stage).status)) await stage.backend.engine.stop(stage.runId);
      await halt(stage.backend);
    }
    await stage.watcher?.close();
    try {
      execFileSync('tmux', ['kill-server'], { stdio: 'pipe' });
    } catch (error) {
      if (!/no server running|error connecting/.test(String(error.stderr))) throw error;
    }
    for (const { pid } of turns(stage)) killMember(stage, pid);
    // The program hands the cleanup of its Git worktrees to a process of its own when its terminal closes.
    await until(() => !processes().some(one => one.pid !== process.pid && one.command.includes(stage.root)), 'the processes of the stage to end', 10_000);
    stage.backend?.db.close();
  } finally {
    for (const [name, value] of Object.entries(stage.saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(stage.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
