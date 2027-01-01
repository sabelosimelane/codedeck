/**
 * CodeDeck drives a crew as one agent (Crew spec §10, §15): the real run engine, the real terminal
 * runtime and status parser, and a tmux server of its own. The crew program runs as a process with
 * a scripted driver in place of members, so no agent is started.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createCrewSettings } from '../crew-settings.js';
import { createCrewSettingsRouter } from '../routes/crew-settings.js';
import { findAgentProfile } from '../agent-profiles/index.js';
import { INITIAL_COLS, INITIAL_ROWS } from '../mobile-session-start.js';
import { classify as classifyAgentReadiness } from '../pipelines/agent-readiness.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { sourceFingerprint } from '../pipelines/repair-evidence.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createRunStore } from '../pipelines/run-store.js';
import { listDirtyPaths, resolveHomeRepoPath } from '../pipelines/run-worktree.js';
import { createTerminalInFolder } from '../pipelines/terminal-folder.js';
import { createProgramStatusRecords } from '../program-status/records.js';
import { createPaneStatusWatcher } from '../program-status/watcher.js';
import { createTerminalRuntime } from '../terminal-runtime.js';
import { createTerminalWorkflow } from '../terminal-workflow.js';
import { attachBackgroundSession, backgroundSessionAvailable } from '../ws-handler.js';

const execFileAsync = promisify(execFile);
const STAND_IN = fileURLToPath(new URL('../../crew/test-support/stand-in.mjs', import.meta.url));
const CREW_BIN = fileURLToPath(new URL('../../crew/bin/codedeck-crew.mjs', import.meta.url));
const STAND_IN_AGENT = fileURLToPath(new URL('../../crew/test-support/stand-in-agent.mjs', import.meta.url));
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const RUN_ID = '0c9e4b1a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOTES = `.codedeck/runs/${RUN_ID.slice(0, 8)}`;

function available(command, args) {
  try {
    execFileSync(command, args, { stdio: 'pipe' });
    return true;
  } catch {
    // Not installed here: the live tests are skipped.
    return false;
  }
}
const describeLive = available('git', ['--version']) && available('tmux', ['-V']) ? describe : describe.skip;
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function until(check, what, ms = 30_000, describeState = () => '') {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}\n${await describeState()}`);
}

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A repository, a tmux server of its own, the status watcher and the runtime, as the server wires them. */
async function workspace() {
  const base = mkdtempSync(path.join('/tmp', 'cd-crew-'));
  const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX };
  delete process.env.TMUX;
  process.env.TMUX_TMPDIR = base;
  const records = createProgramStatusRecords();
  const reports = [];
  const watcher = createPaneStatusWatcher({
    socketPath: path.join(base, 'status.sock'),
    runTmux: args => execFileAsync('tmux', args, { encoding: 'utf8' }),
    records: { ...records, apply: (pane, report, at) => { reports.push(report); return records.apply(pane, report, at); } },
  });
  await watcher.start();
  const runtime = createTerminalRuntime('tmux', { programStatus: watcher });
  cleanups.push(async () => {
    await watcher.close();
    try {
      execFileSync('tmux', ['kill-server'], { stdio: 'pipe' });
    } catch (error) {
      if (!/no server running|error connecting/.test(String(error.stderr))) throw error;
    }
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  const home = path.join(base, 'ledger');
  mkdirSync(home);
  git(home, ['init', '-q']);
  git(home, ['config', 'user.email', 'crew@test.local']);
  git(home, ['config', 'user.name', 'Crew Test']);
  writeFileSync(path.join(home, '.gitignore'), '.codedeck/\n');
  writeFileSync(path.join(home, 'README.md'), '# ledger\n');
  git(home, ['add', '.']);
  git(home, ['commit', '-qm', 'init']);

  const scriptFile = path.join(base, 'script.json');
  const logFile = path.join(base, 'log.jsonl');
  const script = turns => writeFileSync(scriptFile, JSON.stringify({ log: logFile, turns }));
  const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  const command = `${process.execPath} ${STAND_IN} ${scriptFile}`;
  return { base, home, runtime, watcher, reports, script, log, command };
}

/** A run of the real engine whose every step is done by the crew in one terminal. */
async function liveRun(ws, { steps = ['Build'], team = null, notesDir = null, worktree = null, baseCommit = null, readAgentPluginsOff = () => [] } = {}) {
  const { home, runtime, command } = ws;
  const db = new Database(':memory:');
  const runs = createRunStore(db);
  const noteStore = createNoteStore(db);
  const answerStore = createAnswerStore(db);
  const homePath = await resolveHomeRepoPath({ projectPath: home, execFile });
  const runPath = worktree ?? homePath;
  const checkout = { repository: 'ledger', path: runPath, repositoryPath: homePath, branch: git(runPath, ['rev-parse', '--abbrev-ref', 'HEAD']), baseCommit: baseCommit ?? git(runPath, ['rev-parse', 'HEAD']) };
  // A step is its name, or its name with the prompt, repeat and agent it has of its own.
  const given = steps.map(step => (typeof step === 'string' ? { name: step } : step));
  const agent = { id: '0c9e4b1a-cccc-4ccc-8ccc-cccccccccccc', name: 'crew', launchCommand: command, resetCommand: '/clear' };
  runs.create({
    id: RUN_ID, requestId: 'crew-live', workflowId: '0c9e4b1a-bbbb-4bbb-8bbb-bbbbbbbbbbbb', project: 'ledger', input: '',
    status: 'pending', stopReason: null, currentStepIndex: 0, error: null,
    definition: {
      workflowId: '0c9e4b1a-bbbb-4bbb-8bbb-bbbbbbbbbbbb', workflowName: 'Crew', workflowRevision: 1,
      agentsDecide: false, progressFile: null, notesDir,
      steps: given.map(step => ({
        kind: 'node', role: '', askOwner: false, readOnly: false, approval: false, name: step.name,
        prompt: step.prompt ?? `do the ${step.name} step`, repeat: step.repeat ?? { mode: 'once' }, agent: step.agent ?? agent,
      })),
    },
    steps: steps.map(() => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 })),
    homePath, worktreePath: runPath, worktreeBranch: checkout.branch,
    baseCommit: checkout.baseCommit, worktreeState: 'external', worktreeDetail: null,
    inputRequest: null, taskId: null, finishedAt: null,
  }, team && { team, mixed: false, workload: 'a'.repeat(64) });

  const started = [];
  const readings = [];
  const screenOf = async (sessionId) => {
    const snapshot = runtime.captureSessionSnapshot(sessionId, 400);
    if (snapshot.historyGuaranteed !== true) throw new Error('screen capture failed');
    return snapshot.data.replace(/\r/g, '').split('\n');
  };
  const executionState = async (sessionId) => {
    let text;
    const execution = await runtime.getSessionExecutionStateAsync(sessionId, { onSnapshot: (snapshot) => { text = snapshot; } });
    const lines = typeof text === 'string' ? text.replace(/\r/g, '').split('\n') : [];
    return { ...execution, lines };
  };

  /** One backend process. `end()` stops it dead: nothing it holds reads or writes a terminal again. */
  function backend() {
    let dead = false;
    const sessions = new Map();
    const deleted = new Set();
    const engine = createRunEngine({
      readAgentPluginsOff,
      readTimeouts: () => TIMEOUTS,
      runStore: runs, noteStore, answerStore,
      decisionStore: createDecisionStore(db), reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db),
      restartAgentTerminal: (sessionId, cwd) => runtime.respawnMainPaneAsync(sessionId, cwd),
      typeIntoTerminal: (sessionId, text) => runtime.typeLineAsync(sessionId, text),
      terminalInFolder: createTerminalInFolder(sessionId => runtime.inspectPaneAsync(sessionId)),
      inspectTerminal: sessionId => runtime.inspectPaneAsync(sessionId),
      listWorktreeTerminals: () => [],
      setTerminalMuted: () => true,
      readProgressCount: async () => null,
      listRunPlaces: async () => ({ current: checkout.repository, worktrees: [checkout], readOnly: [] }),
      fingerprintSources: () => sourceFingerprint([checkout], execFile),
      readScreen: screenOf,
      createWorktree: async () => { throw new Error('an existing worktree is never created'); },
      removeWorktree: async () => { throw new Error('an existing worktree is never removed'); },
      listDirtyPaths: async ({ worktreePath }) => listDirtyPaths({ worktreePath, execFile }),
      startSession: async ({ cwd }) => {
        const sessionId = `ledger-${started.length + 1}`;
        runtime.createDetachedSession({ cwd, cols: INITIAL_COLS, rows: INITIAL_ROWS, sessionId });
        started.push(sessionId);
        return sessionId;
      },
      attachBackground: (sessionId, { cwd } = {}) => attachBackgroundSession(sessionId, sessions, runtime, deleted, { cwd }),
      terminalAvailable: sessionId => backgroundSessionAvailable(sessionId, sessions, runtime, deleted),
      createWorkflow: ({ write, notify }) => createTerminalWorkflow({ write, notify, resetTimeoutMs: 15000, handoffIdleMs: 24000 }),
      classifyReadiness: classifyAgentReadiness,
      readExecutionState: async (sessionId) => {
        if (dead) return new Promise(() => {});
        const state = await executionState(sessionId);
        readings.push({ at: Date.now(), reason: state.executionReason });
        return {
          executionReason: state.executionReason, foregroundCommand: state.foregroundCommand, lines: state.lines,
          profile: findAgentProfile({ foregroundCommand: state.foregroundCommand, lines: state.lines }),
          isAlive: sessions.get(sessionId)?.alive !== false, entryExists: true,
        };
      },
      readinessPollMs: 100, launchEnterDelayMs: 50, dialogPollMs: 200,
    });
    const end = () => {
      dead = true;
      // The session owns its loop engine: cut its output and the engine's ear on it, as a process that ended would.
      for (const entry of sessions.values()) {
        if (!entry.workflow) continue;
        entry.workflow.output = () => {};
        entry.workflowObservers.length = 0;
      }
    };
    return { engine, end };
  }

  const first = backend();
  const audits = () => db.prepare('SELECT kind FROM pipeline_run_audit WHERE runId=? ORDER BY id').all(RUN_ID).map(row => row.kind);
  const describeRun = async () => {
    const run = runs.get(RUN_ID);
    const screen = started[0] ? (await screenOf(started[0])).join('\n') : '(no terminal)';
    return `status=${run.status} error=${run.error} audits=${audits().join(',')} log=${JSON.stringify(ws.log())}\n${screen}`;
  };
  const waitForRun = (statuses, ms) => until(() => statuses.includes(runs.get(RUN_ID).status) && runs.get(RUN_ID), `the run to be ${statuses}`, ms, describeRun);
  const waitForLog = (check, what) => until(() => check(ws.log()), what, 30_000, describeRun);
  cleanups.push(async () => {
    if (['running', 'needs_input'].includes(runs.get(RUN_ID).status)) await first.engine.stop(RUN_ID);
    first.end();
  });
  const sent = log => log.filter(entry => ['brief', 'correction', 'answer'].includes(entry.type));
  return { runs, engine: first.engine, backend, end: first.end, started, readings, audits, screenOf, executionState, waitForRun, waitForLog, sent, noteStore, answerStore, describeRun };
}

describeLive('a crew as one agent of the run engine', () => {
  it('is launched, seen ready, prompted, left quiet for 90 seconds, and its COMPLETE accepted with one prompt sent', async () => {
    const ws = await workspace();
    ws.script([{ workMs: 90_000, report: 'complete' }]);
    const live = await liveRun(ws);
    live.engine.start(RUN_ID).catch(error => { throw error; });
    await live.waitForLog(log => log.length > 0, 'the prompt to reach the crew');
    const promptedAt = Date.now();
    const run = await live.waitForRun(['complete', 'error', 'stopped'], 150_000);

    expect(run).toMatchObject({ status: 'complete', error: null });
    expect(Date.now() - promptedAt).toBeGreaterThanOrEqual(89_000);
    const [brief, ...rest] = live.sent(ws.log());
    expect(brief).toMatchObject({ type: 'brief', round: 'new' });
    expect(brief.text).toContain('do the Build step');
    expect(brief.text).toContain(`Iteration identifier: ${brief.identifier}`);
    expect(rest).toEqual([]);
    // The crew drops a repeat of the current identifier, so the engine's own record counts the sends.
    expect(live.audits().filter(kind => kind === 'prompt_submitted')).toHaveLength(1);
    // Never read as idle while working: every reading between the prompt and the report.
    const during = live.readings.filter(reading => reading.at > promptedAt + 1000 && reading.at < promptedAt + 89_000);
    expect(during.length).toBeGreaterThan(100);
    expect([...new Set(during.map(reading => reading.reason))]).toEqual(['agent_working']);
    expect(live.audits()).not.toContain('prompt_unclaimed');
    expect(live.audits()).not.toContain('disposition_requested');
    expect(live.started).toEqual(['ledger-1']);
  }, 240_000);

  it('takes a correction, and its signal under the new identifier is accepted', async () => {
    const ws = await workspace();
    // The first step must leave a note. Ending without one makes the engine send a correction.
    ws.script([
      { workMs: 500, report: 'complete' },
      { workMs: 500, report: 'complete', write: [{ path: `${NOTES}/00-build.md`, content: '# Built\n\nThe step is done.\n' }] },
      { workMs: 500, report: 'complete' },
    ]);
    const live = await liveRun(ws, { steps: ['Build', 'Check'], notesDir: NOTES });
    live.engine.start(RUN_ID).catch(error => { throw error; });
    const run = await live.waitForRun(['complete', 'error', 'stopped'], 90_000);

    expect(run).toMatchObject({ status: 'complete', error: null });
    const [brief, correction, next, ...rest] = live.sent(ws.log());
    expect([brief.type, correction.type, next.type, rest.length]).toEqual(['brief', 'correction', 'brief', 0]);
    expect(correction.identifier).not.toBe(brief.identifier);
    expect(correction.text).toContain(`using the iteration identifier ${correction.identifier}`);
    expect(live.audits()).toContain('evidence_correction');
  }, 150_000);

  it('asks the owner, takes the answer, and its signal under the new identifier is accepted', async () => {
    const ws = await workspace();
    const questions = [{ question: 'Which ledger should the export read?', options: ['the current one', 'the archive'], recommended: '(a) it is complete' }];
    ws.script([{ workMs: 500, ask: questions }, { workMs: 500, report: 'complete' }]);
    const live = await liveRun(ws);
    live.engine.start(RUN_ID).catch(error => { throw error; });
    const asked = await live.waitForRun(['needs_input', 'error', 'complete']);
    expect(asked.status).toBe('needs_input');
    await until(() => live.runs.get(RUN_ID).inputRequest?.questions, 'the questions to be read', 15_000, live.describeRun);
    const read = JSON.stringify(live.runs.get(RUN_ID).inputRequest);
    for (const text of ['Which ledger should the export read?', 'the archive', '(a) it is complete']) expect(read).toContain(text);

    await live.engine.answer(RUN_ID, 'The archive.');
    const run = await live.waitForRun(['complete', 'error', 'stopped']);

    expect(run).toMatchObject({ status: 'complete', error: null });
    const [brief, answer, ...rest] = live.sent(ws.log());
    expect([brief.type, answer.type, rest.length]).toEqual(['brief', 'answer', 0]);
    expect(answer.text).toContain('The archive.');
    expect(answer.identifier).not.toBe(brief.identifier);
    // The engine would accept the earlier identifier too, so the screen says which one was printed.
    const screen = (await live.screenOf(live.started[0])).join('\n');
    expect(screen).toContain(`[[CDW:${answer.identifier}:COMPLETE]]`);
  }, 120_000);

  it('finds a signal given while the backend was down, after it restarts', async () => {
    const ws = await workspace();
    const go = path.join(ws.base, 'go');
    ws.script([{ workMs: 0, until: go, report: 'complete' }]);
    const live = await liveRun(ws);
    live.engine.start(RUN_ID).catch(error => { throw error; });
    await live.waitForLog(log => log.length > 0, 'the prompt to reach the crew');
    await until(() => live.runs.get(RUN_ID).workflowState?.promptSubmitted, 'the pass to be recorded');
    const { identifier } = live.runs.get(RUN_ID).workflowState;

    live.end();
    writeFileSync(go, '');
    await until(async () => (await live.screenOf(live.started[0])).join('\n').includes(`${identifier}:COMPLETE`), 'the signal on the screen');
    expect(live.runs.get(RUN_ID).status).toBe('running');

    const restarted = live.backend();
    cleanups.push(async () => restarted.end());
    expect(await restarted.engine.reconcileOnStartup()).toEqual({ reattached: [RUN_ID], interrupted: [] });
    const run = await live.waitForRun(['complete', 'error', 'stopped']);

    expect(run).toMatchObject({ status: 'complete', error: null });
    expect(live.sent(ws.log())).toHaveLength(1);
  }, 120_000);

  it('after Stop, Resume waits for the crew to be ready and then starts a new round', async () => {
    const ws = await workspace();
    const go = path.join(ws.base, 'go');
    ws.script([{ workMs: 0, until: go, report: 'complete' }, { workMs: 500, report: 'complete' }]);
    const live = await liveRun(ws);
    const done = live.engine.start(RUN_ID);
    await live.waitForLog(log => log.length > 0, 'the prompt to reach the crew');
    await live.engine.stop(RUN_ID);
    await done;

    await live.engine.resume(RUN_ID);
    await new Promise(resolve => setTimeout(resolve, 5000));
    expect(live.sent(ws.log())).toHaveLength(1);
    expect(live.runs.get(RUN_ID)).toMatchObject({ status: 'running', error: null });
    writeFileSync(go, '');
    const run = await live.waitForRun(['complete', 'error', 'stopped'], 60_000);

    expect(run).toMatchObject({ status: 'complete', error: null });
    expect(ws.log().map(entry => entry.type)).toEqual(['brief', 'reported', 'brief', 'reported']);
    expect(live.sent(ws.log()).map(entry => entry.round)).toEqual(['new', 'new']);
    expect(live.started).toEqual(['ledger-1']);
  }, 120_000);
});

describeLive('what CodeDeck reads from a crew terminal', () => {
  it('reads ready, working and asking through its own status parser and classifier, never blocked', async () => {
    const ws = await workspace();
    ws.script([
      { workMs: 17_000, ask: [{ question: 'Which ledger?', recommended: 'the current one' }] },
      { workMs: 3000, report: 'complete' },
    ]);
    const state = () => ws.runtime.getSessionExecutionStateAsync('ps-crew');
    const send = (...keys) => execFileSync('tmux', ['send-keys', '-t', '=ps-crew:0.0', ...keys]);
    const paste = (text) => {
      execFileSync('tmux', ['load-buffer', '-b', 'prompt', '-'], { input: text });
      execFileSync('tmux', ['paste-buffer', '-p', '-d', '-b', 'prompt', '-t', '=ps-crew:0.0']);
      send('Enter');
    };
    const becomes = (reason, what) => until(async () => {
      const read = await state();
      return read.agentCli === 'crew' && read.executionReason === reason && read;
    }, what);
    execFileSync('tmux', ['new-session', '-d', '-s', 'ps-crew', '-c', ws.home, '-x', '120', '-y', '40'], { stdio: 'pipe' });
    // The first read pipes the pane; a report from the shell shows the pipe is connected.
    await state();
    await until(async () => {
      send("printf '\\033]7501;state=done\\033\\\\'", 'Enter');
      await new Promise(resolve => setTimeout(resolve, 200));
      return ws.reports.length > 0;
    }, 'the status pipe');
    await new Promise(resolve => setTimeout(resolve, 500));
    ws.reports.length = 0;
    const states = () => ws.reports.map(report => report.state);

    send(ws.command, 'Enter');
    expect(await becomes('agent_prompt_idle', 'ready')).toMatchObject({ executionStatus: 'idle', needsInput: false });
    await until(() => states().length === 1, 'the ready report');

    paste('do the work\nIteration identifier: 1a2b3c4d-1');
    await until(() => states().at(-1) === 'working', 'the working report');
    expect(await becomes('agent_working', 'working')).toMatchObject({ executionStatus: 'running', statusSource: 'program', needsInput: false });

    expect(await becomes('agent_prompt_idle', 'asking')).toMatchObject({ executionStatus: 'idle', needsInput: false });
    await until(() => states().at(-1) === 'idle', 'the asking report');

    paste('the current one');
    await until(() => states().at(-1) === 'working', 'the working report after the answer');
    await becomes('agent_prompt_idle', 'ready again');
    await until(() => states().at(-1) === 'idle', 'the last report');

    // ready, working at once and again after 15 seconds, asking, working, ready.
    expect(states()).toEqual(['idle', 'working', 'working', 'idle', 'working', 'idle']);
    expect([...new Set(ws.reports.map(report => report.app))]).toEqual(['crew']);
    expect(ws.log().filter(entry => entry.type === 'brief').map(entry => entry.text)).toEqual(['do the work\nIteration identifier: 1a2b3c4d-1']);
  }, 90_000);
});


const PLAN = '## Phase 1: Login\n- [ ] Add the form\n- [ ] Check the password\n\n## Phase 2: Logout\n- [ ] Add the button\n';

/**
 * The real crew program over a linked worktree, with a scripted `claude` as its only agent. The
 * launch command sets HOME and PATH itself, so that no shell start-up file can put a real agent
 * or the owner's crew folder first.
 */
async function realCrew(ws, { mode = 'build' } = {}) {
  const pair = mode === 'pair';
  const adaptive = mode === 'adaptive';
  const count = pair ? 2 : 1;
  const broad = path.join(ws.base, 'broad-checks');
  writeFileSync(path.join(ws.home, 'broad.test.cjs'), `require('node:fs').appendFileSync(${JSON.stringify(broad)}, 'ran\\n');\n`);
  if (pair || adaptive) writeFileSync(path.join(ws.home, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', build: 'node broad.test.cjs' } }));
  else writeFileSync(path.join(ws.home, 'crew.json'), JSON.stringify({ version: 1, checks: { piece: ['node broad.test.cjs'] } }));
  mkdirSync(path.join(ws.home, 'docs'), { recursive: true });
  writeFileSync(path.join(ws.home, 'docs', 'todo.md'), adaptive ? '## Phase 1: Old\n- [x] Done\n' : pair ? PLAN.split('## Phase 2')[0] : PLAN);
  git(ws.home, ['add', '.']);
  git(ws.home, ['commit', '-qm', 'plan']);
  const worktree = path.join(ws.base, 'fix');
  git(ws.home, ['worktree', 'add', '-q', '-b', 'feature/fix', worktree]);

  const user = path.join(ws.base, 'u');
  const bin = path.join(ws.base, 'bin');
  mkdirSync(path.join(user, '.codedeck-crew'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(path.join(user, '.codedeck-crew', 'profiles.json'), JSON.stringify({ version: 1, profiles: { standard: {
    staffing: 'fixed', members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: null, count }], reporter: 'builder',
    skipPermissions: true, limits: { active: count, total: count, minutes: 60, turnMinutes: 5, turnsPerPiece: 8, tokens: null },
  } } }));
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${STAND_IN_AGENT}" "$@"\n`, { mode: 0o755 });
  const log = path.join(ws.base, 'turns.jsonl');
  // A script, because a saved agent's launch command is short.
  const launcher = path.join(ws.base, 'crew.sh');
  const flags = adaptive ? ' --auto-checks --policy adaptive-v2 --intent deliver' : pair ? ' --auto-checks' : '';
  writeFileSync(launcher, `#!/bin/sh\nexec env HOME='${user}' PATH='${bin}:${path.dirname(process.execPath)}:${process.env.PATH}' STANDIN_LOG='${log}' STANDIN_MODE='${mode}' STANDIN_FOCUSED=1 '${process.execPath}' '${CREW_BIN}' run --profile standard${flags}\n`, { mode: 0o755 });
  const turns = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  const read = name => readFileSync(path.join(worktree, name), 'utf8');
  const agent = { id: '0c9e4b1a-cccc-4ccc-8ccc-cccccccccccc', name: 'crew', launchCommand: launcher, resetCommand: '/clear' };
  const origins = () => {
    const board = new Database(path.join(user, '.codedeck-crew', 'crew.db'), { readonly: true, fileMustExist: true });
    try {
      return board.prepare("SELECT subject,detail FROM events WHERE kind='turn_origin' ORDER BY id").all()
        .map(row => ({ subject: row.subject, ...JSON.parse(row.detail) }));
    } finally {
      board.close();
    }
  };
  const service = createCrewSettings({ env: { ...process.env, HOME: user } });
  function expectFocused(count) {
    expect(existsSync(broad), 'Crew ran a repository-wide check or build').toBe(false);
    const results = readFileSync(log + '.focused', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(results).toHaveLength(count);
    for (const { round, member, tested, refused } of results) {
      expect(refused).toBeTruthy();
      expect(tested).toMatch(/^node --test (?:src|repairs)\/\w+\/P\d+\.test\.cjs \| 1 passed$/);
      expect(turns().some(row => row.member === member && row.round === round && row.prompt.includes('--tested'))).toBe(true);
      const reporter = turns().find(row => row.member === 'reporter' && row.round === round);
      expect(reporter.prompt).toContain(tested);
      expect(reporter.prompt).not.toMatch(/passed on every piece|passed on the merged work/);
    }
    return results;
  }
  return { worktree, turns, read, agent, origins, service, expectFocused };
}

/** The crew's data lives in the repository's folder, so its processes end before the folder goes. */
const endTerminals = sessions => cleanups.push(async () => {
  for (const session of sessions) {
    try {
      execFileSync('tmux', ['kill-session', '-t', `=${session}`], { stdio: 'pipe' });
    } catch (error) {
      if (!/can't find session|no server running|error connecting/.test(String(error.stderr))) throw error;
    }
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
});

function expectPlugins(turns, plugins) {
  expect(turns.map(turn => turn.member)).toContain('reporter');
  for (const { argv, prompt } of turns) {
    expect(prompt).not.toMatch(/CodeDeck workflow plugins off:|remember@claude-plugins-official/);
    expect(argv.filter(arg => arg === '--settings')).toHaveLength(plugins.length ? 1 : 0);
    if (plugins.length) expect(JSON.parse(argv[argv.indexOf('--settings') + 1])).toEqual({
      enabledPlugins: Object.fromEntries(plugins.map(id => [id, false])),
    });
  }
}

describeLive('the crew program as a step of the run engine', () => {
  it('resumes a crew waiting on quota in the same terminal with the newly saved provider', async () => {
    const ws = await workspace();
    const crew = await realCrew(ws, { mode: 'adaptive' });
    writeFileSync(path.join(ws.base, 'bin', 'agy'), `#!${process.execPath}
process.stdin.resume().on('end', () => {
  console.log(JSON.stringify({ event: 'error', error: 'Individual quota reached.' }));
  process.exitCode = 3;
});
`, { mode: 0o755 });
    const { revision, profiles } = await crew.service.read();
    const standard = { ...profiles.standard, staffing: 'self' };
    const limited = { ...standard.members[0], provider: 'agy', model: 'small' };
    const saved = await crew.service.save({ enabled: true, revision, profiles: { standard: { ...standard, members: [limited] } } });
    const text = 'Build the export';
    const digest = value => createHash('sha256').update(value).digest('hex');
    const source = { path: 'request', digest: digest(text), line: 1, section: null };
    const data = JSON.stringify({ version: 1, intent: 'deliver', progressFile: null, obligations: [
      { id: 'O1', text, occurrence: 1, phase: null, source },
    ] });
    mkdirSync(path.join(crew.worktree, NOTES), { recursive: true });
    writeFileSync(path.join(crew.worktree, NOTES, 'obligations.json'), data);
    const prompt = `${text}\nOBLIGATIONS ${NOTES}/obligations.json sha256=${digest(data)}`;
    const live = await liveRun(ws, { worktree: crew.worktree, steps: [{ name: 'Develop', prompt, agent: crew.agent }] });
    endTerminals(live.started);
    const done = live.engine.start(RUN_ID);
    await until(async () => live.started.length && (await live.screenOf(live.started[0])).some(line => line.includes('Waiting for quota.')),
      'the quota wait', 20_000, live.describeRun);
    await live.engine.stop(RUN_ID);
    await done;
    await crew.service.save({ enabled: true, revision: saved.revision, profiles: { standard } });
    await live.engine.resume(RUN_ID);
    const run = await live.waitForRun(['complete', 'error', 'stopped', 'needs_input'], 30_000);
    expect(run).toMatchObject({ status: 'complete', error: null });
    expect(live.started).toEqual(['ledger-1']);
    expect(crew.origins().map(row => [row.provider, row.attempt])).toEqual([['agy', 1], ['claude', 2], ['claude', 2]]);
  }, 60_000);

  it('uses distinct worktrees and only focused developer tests with automatic repository checks enabled', async () => {
    const ws = await workspace();
    const crew = await realCrew(ws, { mode: 'pair' });
    const team = { id: '0c9e4b1a-dddd-4ddd-8ddd-dddddddddddd', name: 'Delivery', revision: 5 };
    const assignment = { source: 'team', teamId: team.id, teamRevision: team.revision, agentRevision: 2 };
    const plugins = ['remember@claude-plugins-official', 'second@other'];
    const live = await liveRun(ws, { team, worktree: crew.worktree, readAgentPluginsOff: () => plugins, steps: [
      { name: 'Develop', prompt: 'Build the next phase of docs/todo.md.', agent: { ...crew.agent, assignment } },
    ] });
    endTerminals(live.started);
    live.engine.start(RUN_ID).catch(error => { throw error; });
    const run = await live.waitForRun(['complete', 'error', 'stopped', 'needs_input'], 90_000);
    expect(run).toMatchObject({ status: 'complete', error: null });
    expect(live.started).toEqual(['ledger-1']);
    const workers = crew.turns().filter(turn => ['m1', 'm2'].includes(turn.member));
    expect(new Set(workers.map(turn => turn.member))).toEqual(new Set(['m1', 'm2']));
    expectPlugins(crew.turns(), plugins);
    expect(new Set(workers.map(turn => turn.cwd)).size).toBe(2);
    const origins = crew.origins();
    expect(new Set(origins.map(row => row.subject.split(':')[1]))).toEqual(new Set(['m1','m2','reporter']));
    for (const origin of origins) expect(origin).toMatchObject({
      workflowRunId: RUN_ID, stepIndex: 0, attempt: 1, provider: 'claude', model: 'opus', effort: null,
    });
    expect(workers[0].prompt).not.toContain('CodeDeck workflow attempt:');
    expect(new Set(crew.expectFocused(2).map(row => row.member))).toEqual(new Set(['m1', 'm2']));
    const api = request(express().use(createCrewSettingsRouter({ service: crew.service, pipelineRunStore: live.runs })));
    const endpoint = '/api/crew-performance/effort';
    const { body } = await api.get(endpoint).query({ workflowRunId: RUN_ID }).expect(200);
    expect(new Set(body.data.map(row => row.memberId))).toEqual(new Set(['m1', 'm2', 'reporter']));
    for (const row of body.data) expect(row).toMatchObject({
      workflowRunId: RUN_ID, stepIndex: 0, attempt: 1, agentId: crew.agent.id, agentRevision: 2,
      teamId: team.id, teamName: team.name, teamRevision: team.revision, originTeamId: team.id,
    });
    const byCrew = await api.get(endpoint).query({ crewRunId: body.data[0].crewRunId }).expect(200);
    expect(byCrew.body.data).toEqual(body.data);
    const summary = await api.get('/api/crew-performance').expect(200);
    for (const key of ['closed', 'unresolved', 'effortMs', 'errorMs']) {
      expect(body.data.reduce((total, row) => total + row[key], 0)).toBe(summary.body.data[0][key]);
    }
    expect(crew.read('docs/todo.md')).not.toContain('[ ]');
    expect(existsSync(path.join(crew.worktree, 'crew.json'))).toBe(false);
  }, 110_000);

  it('builds a phase, takes a verify step’s test and repairs without starting the next phase, then builds it', async () => {
    const ws = await workspace();
    const crew = await realCrew(ws);
    let plugins = ['remember@claude-plugins-official'];
    const go = path.join(ws.base, 'go');
    const note = text => [{ path: `${NOTES}/01-test.md`, content: `# Tested\n\n${text}\n` }];
    ws.script([
      { workMs: 500, report: 'continue', write: [...note([
        'REPAIR 1 login-hash | verify.test.txt | the new test fails',
        'IMPACT 1 login-hash product',
        'CASES 1 login-hash | a password is checked by its hash | none: no other input reaches it',
      ].join('\n')), { path: 'verify.test.txt', content: 'added by verify\n' }] },
      { workMs: 0, until: go, report: 'continue', write: note('The repairs hold. Phase 2 remains.') },
      { workMs: 500, report: 'complete', write: note('Everything holds.') },
    ]);
    const check = { id: '0c9e4b1a-dddd-4ddd-8ddd-dddddddddddd', name: 'check', launchCommand: ws.command, resetCommand: '/clear' };
    const head = git(crew.worktree, ['rev-parse', 'HEAD']);
    const live = await liveRun(ws, {
      notesDir: NOTES, worktree: crew.worktree, readAgentPluginsOff: () => plugins,
      steps: [
        { name: 'Build', prompt: 'Build the next phase of docs/todo.md.', agent: crew.agent },
        { name: 'Test', prompt: 'Test the phase of docs/todo.md that was built.', agent: check, repeat: { mode: 'loop_back', toStepIndex: 0, max: 5 } },
      ],
    });
    endTerminals(live.started);
    live.engine.start(RUN_ID).catch(error => { throw error; });

    // The verify step's second pass waits: what the repair round left is read now.
    await until(() => ws.log().filter(entry => entry.type === 'brief').length === 2, 'the second verify pass', 90_000, live.describeRun);
    const repaired = crew.turns();
    expectPlugins(repaired.filter(turn => turn.round === 1), plugins);
    expectPlugins(repaired.filter(turn => turn.round === 2), plugins);
    plugins = [];
    expect(repaired.filter(turn => turn.member === 'm1').map(turn => turn.round)).toEqual([1, 2]);
    // The repair prompt is CodeDeck's own, and it arrived with the plan pointing at Phase 2.
    const repairPrompt = repaired.find(turn => turn.member === 'm1' && turn.round === 2).prompt;
    expect(repairPrompt).toContain('Address these checks');
    expect(repairPrompt).toContain('login-hash | verify.test.txt');
    expect(repairPrompt).toContain('Phase 2: Logout');
    // AC 26: the test the verify step added is in the member's worktree in the next round.
    expect(repaired.find(turn => turn.member === 'm1' && turn.round === 2).files).toContain('verify.test.txt');
    // AC 25: repairs only. No task of Phase 2 is ticked and nothing of it is built.
    expect(crew.read('docs/todo.md')).toBe(PLAN.replace('[ ] Add the form', '[x] Add the form').replace('[ ] Check', '[x] Check'));
    expect(existsSync(path.join(crew.worktree, 'repairs', '2'))).toBe(true);
    expect(readdirSync(path.join(crew.worktree, 'src')).sort()).toEqual(['T1', 'T2']);

    writeFileSync(go, '');
    const run = await live.waitForRun(['complete', 'error', 'stopped'], 90_000);

    expect(run).toMatchObject({ status: 'complete', error: null });
    expect(crew.turns().filter(turn => turn.member === 'm1').map(turn => turn.round)).toEqual([1, 2, 3]);
    expectPlugins(crew.turns().filter(turn => turn.round === 3), []);
    expect(crew.read('docs/todo.md')).toBe(PLAN.replaceAll('[ ]', '[x]'));
    expect(live.started).toEqual(['ledger-1', 'ledger-2']);
    // AC 9: the task's branch is where it was, and the work is uncommitted.
    expect(git(crew.worktree, ['rev-parse', 'HEAD'])).toBe(head);
    expect(git(crew.worktree, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature/fix');
    expect(git(crew.worktree, ['diff', '--cached', '--name-only'])).toBe('');
    const uncommitted = git(crew.worktree, ['status', '--porcelain', '-uall']);
    for (const file of ['docs/todo.md', 'verify.test.txt', 'repairs/2/', 'src/T1/']) expect(uncommitted).toContain(file);
    // The engine read the note the crew's reporter wrote.
    expect(live.noteStore.lastContent(RUN_ID, 0)).toContain('# Built by the crew, round 3');
    const results = crew.expectFocused(4);
    expect(results.map(row => row.round)).toEqual([1, 1, 2, 3]);
    expect(live.noteStore.lastContent(RUN_ID, 0)).toContain(results.at(-1).tested);
    expect(crew.origins().filter(row => row.subject.includes(':m1:')).map(row => [row.workflowRunId, row.stepIndex, row.attempt]))
      .toEqual([[RUN_ID, 0, 1], [RUN_ID, 0, 2], [RUN_ID, 0, 3]]);
    expect(live.audits()).not.toContain('prompt_unclaimed');
  }, 300_000);

  it('puts a member’s question in the form the brief describes, and takes the answer back', async () => {
    const ws = await workspace();
    const crew = await realCrew(ws, { mode: 'ask' });
    const live = await liveRun(ws, { worktree: crew.worktree, steps: [{ name: 'Build', prompt: 'Build the next phase of docs/todo.md.', agent: crew.agent }] });
    endTerminals(live.started);
    live.engine.start(RUN_ID).catch(error => { throw error; });
    await live.waitForRun(['needs_input', 'error', 'complete'], 90_000);
    await until(() => live.runs.get(RUN_ID).inputRequest?.questions, 'the questions to be read', 15_000, live.describeRun);
    const read = live.runs.get(RUN_ID).inputRequest.questions;
    for (const text of ['Which ledger should the export read?', 'the archive', '(a) it is complete']) expect(read).toContain(text);

    await live.engine.answer(RUN_ID, 'The archive.');
    const run = await live.waitForRun(['complete', 'error', 'stopped'], 90_000);

    expect(run).toMatchObject({ status: 'complete', error: null });
    expect(crew.turns().filter(turn => turn.member === 'm1')[1].prompt).toContain('The archive.');
    crew.expectFocused(2);
  }, 200_000);
});
