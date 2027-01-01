import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promises as fs, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { BUILT_IN_ROLES } from '../../shared/workflow-templates.mjs';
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
import { createRunPlaces } from '../pipelines/run-places.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createRunProgressReader, loopProgressCount, readRunProgress } from '../pipelines/run-progress.js';
import { initialReviewPath, notePath, prepare as prepareNotes, readNote } from '../pipelines/run-notes.js';
import { createTerminalWorkflow } from '../terminal-workflow.js';

// From the saved workflow and the start request to the last check, over the real stores, routes, Git,
// engine and todo file. Only the agents are scripted: each Develop pass ticks the next open phase.
const BASE = '/api/pipelines';
const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const PHASES = 7;
const inARow = count => Array.from({ length: count }, (_, index) => index + 1);
// The engine reads real files and runs real Git while its clock is faked: the clock moves on only when
// no such work is open, so a busy machine never makes a limit pass too early.
const openWork = () => process.getActiveResourcesInfo().some(name => name === 'ProcessWrap' || name.startsWith('FSReq'));
async function settle() {
  for (let quiet = 0; quiet < 5;) {
    await new Promise(resolve => { setImmediate(resolve); });
    quiet = openWork() ? 0 : quiet + 1;
  }
}
const cleanup = [];
afterEach(async () => {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(5000);
  vi.useRealTimers();
  cleanup.splice(0).reverse().forEach(undo => undo());
});

/** `failAt` is the attempt of Verify that finds an open task in `reopen`; at `restartAt` the backend restarts before the verdict. */
async function setup({ failAt = null, reopen = null, restartAt = null, atLimit = null, numbers = inARow(PHASES), firstPass = 1, onFinalPlanRead = null } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-checks-')));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'rota');
  const todo = path.join(home, 'docs/todos/export.md');
  mkdirSync(path.dirname(todo), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', home, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  writeFileSync(todo, `# Export\n\n${numbers.map(n => `## Phase ${n}: Part ${n}\n- [ ] Build it\n- [ ] Test it\n`).join('\n')}`);
  git('add', '.');
  git('-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-m', 'base');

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
  const builder = stores.agentStore.create({ name: 'Builder', launchCommand: 'codex', resetCommand: '/clear' });
  const checker = stores.agentStore.create({ name: 'Checker', launchCommand: 'claude', resetCommand: '/clear' });
  const team = stores.teamStore.create({ name: 'Rota team', members: BUILT_IN_ROLES.map(role => ({ role: role.name, agentId: role.name === 'Tester' ? checker.id : builder.id })) });
  stores.settingsStore.update({ setupAgentId: builder.id, setupEffort: null, defaultBaseBranch: null, timeouts: TIMEOUTS, revision: 1 });

  const finished = () => readFileSync(todo, 'utf8').split('## Phase').slice(1).filter(text => !text.includes('[ ]')).length;
  const tickPhase = () => {
    const parts = readFileSync(todo, 'utf8').split(/(?=## Phase)/);
    const next = parts.findIndex(text => text.includes('[ ]'));
    parts[next] = parts[next].replaceAll('[ ]', '[x]');
    writeFileSync(todo, parts.join(''));
  };
  const untickPhase = (number) => {
    const parts = readFileSync(todo, 'utf8').split(/(?=## Phase)/);
    parts[number] = parts[number].replace('[x]', '[ ]');
    writeFileSync(todo, parts.join(''));
  };
  if (atLimit) {
    // The plan changes in the last moment of the wait for what is still open at the limit.
    const { quality } = stores.runStore;
    const { appendEvent } = quality;
    quality.appendEvent = event => { const stored = appendEvent(event); if (event.kind === 'closure' && event.body.stage === 'limit') untickPhase(atLimit); return stored; };
  }
  const sent = [];
  const briefs = [];
  const checkedAfter = [];
  const corrections = [];
  /** The checker's first judgement and, once CodeDeck asks to reconcile it, its full note: every proof passes. */
  const verifyNote = (run, command) => {
    const pinned = command.match(/^Read (\.codedeck\/runs\/\S+\/handoff-brief-\S+\.txt) in full first\./m)?.[1];
    const brief = `${pinned ? readFileSync(path.join(home, pinned), 'utf8') : ''}\n${command}`;
    briefs.push({ command, brief });
    const header = brief.match(/^TEST-PROOF \d+ [a-f0-9]{64}$/m)[0];
    const review = brief.match(/\bINITIAL \d+ [a-f0-9]{64}\b/)?.[0];
    const reason = 'The todo has no such path';
    const proof = more => `PROOF ${JSON.stringify({ checkId: 'rota', risk: 'boundary', scenario: 'The phases built so far', assertion: 'Their tasks are done', expectedFailure: 'A task is open',
      observed: 'All of them are ticked', outcome: 'pass', procedure: 'Read the todo', evidence: 'docs/todos/export.md', disposition: null, contract: null, baseline: null, repair: null, ...more })}`;
    const risks = (brief.match(/^Required risk categories [^:]*: (.*)$/m)?.[1] ?? '').split(', ').filter(risk => risk && risk !== 'boundary');
    const lines = [header, ...['state', 'recovery', 'handoff'].map(kind => `NO TRACE ${kind} | ${reason}`), `NO BOUNDARIES | ${reason}`, ...['local', 'service', 'resume'].map(kind => `NO RETRY ${kind} | ${reason}`),
      ...['withdrawn', 'superseded', 'invalidated'].map(kind => `NO SUPPORT ${kind} | ${reason}`), proof({}), ...risks.map(risk => proof({ checkId: `none-${risk}`, risk, outcome: 'excluded', observed: reason, disposition: reason }))];
    const { attempt } = run.steps[1];
    writeFileSync(path.join(home, initialReviewPath(run.definition, 1)), `${[...(review ? [review, 'NO FINDINGS'] : []), ...lines].join('\n')}\n`);
    // A planned check is told of its result line and not of the full suite; the final one the other way round.
    const planned = brief.includes(`CHECK ${attempt} PASSED or CHECK ${attempt} REPAIRS`);
    return () => {
      if (attempt === failAt) untickPhase(reopen);
      writeFileSync(path.join(home, notePath(run.definition, 1)), `${[`RECONCILED ${attempt}`, ...(review ? ['NO FINDINGS'] : []), ...lines, `VERDICT ${attempt} PASS`,
        planned ? `CHECK ${attempt} ${attempt === failAt ? 'REPAIRS' : 'PASSED'}` : 'SUITE rota | node --test | exit 0'].join('\n')}\n`);
    };
  };
  // What outlives the backend: the checker's own work, and whether it waits with its verdict for the restart.
  let reconcile = null;
  let waiting = false;
  let backend = 0;
  let sayVerdict = null;
  const createWorkflow = ({ notify }) => {
    const mine = backend;
    const isUp = () => mine === backend;
    const say = (signal) => setTimeout(() => loop.output(`[[CDW:${loop.signalIdentifier()}:${signal}]]`), 500);
    const verdict = () => (finished() === numbers.length ? 'COMPLETE' : 'CONTINUE');
    let pasted = '';
    const loop = createTerminalWorkflow({ notify: snapshot => { if (isUp()) notify(snapshot); }, resetTimeoutMs: 15000, handoffIdleMs: 24000, write(text) {
      if (!isUp()) return;
      // An agent acts on what stands in its input when Enter comes, not while it is pasted.
      if (text !== '\r') { pasted += text; return; }
      const data = pasted;
      pasted = '';
      if (data.includes('/clear')) setTimeout(() => loop.output('new conversation\r\n> '), 200);
      // Act on the complete report the terminal points to, including a late reopening.
      const reference = /Read the complete handoff instructions in (\.codedeck\/runs\/[a-f0-9]{8}\/handoff-1-\d+\.txt) and address them\./.exec(data)?.[1];
      const report = reference && readFileSync(path.join(home, reference), 'utf8');
      if (reconcile && report && /Independent Test evidence recorded|sent for reconciliation/.test(report)) { reconcile(); reconcile = null; say(verdict()); return; }
      if (report?.includes('changed after its signal was accepted') || report?.includes('is missing; it has to say CHECK')) {
        const [run] = stores.runStore.list();
        corrections.push(stores.runStore.turns.listChecks(run.id).length);
        writeFileSync(path.join(home, notePath(run.definition, 1)), `${readFileSync(path.join(home, initialReviewPath(run.definition, 1)), 'utf8')}RECONCILED ${run.steps[1].attempt}\nVERDICT ${run.steps[1].attempt} PASS\nCHECK ${run.steps[1].attempt} PASSED\n`);
        say(verdict());
        return;
      }
      if (!data.includes('Iteration identifier')) return;
      const pinned = data.match(/^Read (\.codedeck\/runs\/\S+\/handoff-brief-\S+\.txt) in full first\./m)?.[1];
      const name = /do (Develop|Verify)/.exec(pinned ? `${data}\n${readFileSync(path.join(home, pinned), 'utf8')}` : data)[1];
      const [run] = stores.runStore.list();
      sent.push(name);
      if (name === 'Develop') {
        for (let i = 0; i < (sent.length === 1 ? firstPass : 1); i += 1) tickPhase();
        writeFileSync(path.join(home, notePath(run.definition, 0)), `# Built ${finished()} phases\n`);
        say('CONTINUE');
      } else {
        checkedAfter.push(finished());
        reconcile = verifyNote(run, data);
        if (run.steps[1].attempt === restartAt) waiting = true;
        else say(verdict());
      }
    } });
    sayVerdict = () => say(verdict());
    return loop;
  };
  const progressReader = createRunProgressReader();
  let sessions = 0;
  const idle = { executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true };
  const findProject = name => (name === 'Demo' ? { name: 'Demo', path: home, host: 'local' } : null);
  const hostTools = { fs, execFile, pathExists: async target => existsSync(target) };
  const places = createRunPlaces({ taskStore: stores.taskStore, findProject, execFile, resolveHostTools: () => hostTools });
  let noteReadsAfterWritten = 0;
  let hookedFinal = false;
  const readProgress = async run => {
    const noteFile = run.definition.notesDir ? path.join(home, notePath(run.definition, 1)) : null;
    if (onFinalPlanRead && !hookedFinal && run.currentStepIndex === 1 && noteFile && existsSync(noteFile) && (noteReadsAfterWritten += 1) === 3) {
      hookedFinal = true;
      onFinalPlanRead({ home, todo, run, noteFile, untickPhase });
    }
    return readRunProgress({ run, workflowProgressFile: null, progressReader });
  };
  const boot = (mine = backend) => createRunEngine({
    ...stores, readAgentPluginsOff: () => [], readTimeouts: () => TIMEOUTS, createWorktree: async () => ({ baseCommit: git('rev-parse', 'HEAD') }),
    startSession: async () => `Demo-${sessions += 1}`, attachBackground: () => ({ write() {}, release() {} }), createWorkflow,
    classifyReadiness: () => 'ready', readExecutionState: async () => idle, readScreen: async () => [],
    readProgress, readProgressCount: async run => loopProgressCount(await readProgress(run)),
    writeBrief: async () => null, prepareNotes: ({ host: _host, ...options }) => prepareNotes({ ...options, fs, execFile }), resolveHostTools: () => hostTools,
    fingerprintSources: async () => createHash('sha256').update(readFileSync(todo)).digest('hex'),
    listRunPlaces: places,
    readNote: ({ host: _host, ...options }) => readNote({ ...options, fs }),
    removeWorktree: async () => ({ ok: true }), listDirtyPaths: async () => [], pathExists: async () => true, terminalAvailable: () => true,
    setTerminalMuted: () => true, listWorktreeTerminals: () => [], restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {},
    inspectTerminal: async () => ({}), terminalInFolder: async () => true, setTimeout: (act, ms) => setTimeout(() => { if (mine === backend) act(); }, ms), now: () => new Date().toISOString(),
    readinessPollMs: 1000, dialogPollMs: 600000, launchEnterDelayMs: 100,
  });
  const engine = boot();
  /** The backend goes down in the middle of a check and comes up again on the same database; the agent then gives its verdict. */
  const restarts = [];
  const restart = async () => {
    waiting = false;
    backend += 1;
    restarts.push(await boot().reconcileOnStartup());
    sayVerdict();
  };
  const scheduled = [];
  const taskService = createTaskService({ taskStore: stores.taskStore, findProject, execFile, pathExists: async target => existsSync(target), startSession: vi.fn(),
    isRunWorking: () => false, listRuns: () => stores.runStore.list(), reservedWorktreePaths: () => new Set() });
  const app = await loopbackTestServer(express().use(createPipelinesRouter({ db, ...stores, taskService, findProject, engine, closeRunTerminals: async () => ({ closed: [], notClosed: [] }),
    scheduleStart: start => scheduled.push(start), attachmentStagingRoot: path.join(root, 'staging') })));
  const nodes = [
    { name: 'Develop', role: 'Developer', prompt: 'do Develop {input}', repeat: { mode: 'until_complete', max: 10 } },
    { name: 'Verify', role: 'Tester', prompt: 'do Verify {input}', repeat: { mode: 'loop_back', to: 'Develop', max: 40 } },
  ];
  /** Runs what Start scheduled until the run rests. Time is faked only here; file and HTTP access stay real. */
  const work = async (id) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const seen = new Set();
    scheduled.splice(0).forEach(start => start());
    const resting = ['complete', 'error', 'stopped', 'limit_paused', 'needs_input', 'awaiting_approval'];
    for (let i = 0; i < 4000 && !resting.includes(stores.runStore.get(id).status); i += 1) {
      await vi.advanceTimersByTimeAsync(500);
      await settle();
      if (waiting) await restart();
      seen.add(stores.runStore.get(id).status);
    }
    vi.useRealTimers();
    return seen;
  };
  const start = body => request(app).post(`${BASE}/runs`).send({ requestId: 'rota-1', project: 'Demo', input: 'todos/export.md', teamId: team.id, worktreePath: home, ...body });
  return { app, ...stores, nodes, start, work, sent, briefs, checkedAfter, corrections, finished, restarts };
}

describe('a run with planned checks, from the saved workflow to its last check', () => {
  it.each([
    [1, 'for this run', [1, 2, 3, 4, 5, 6, 7]], [3, 'by default', [3, 6, 7]], [20, 'in the workflow', [7]],
  ])('N = %i, set %s: the checker sees the work after %j phases', async (everyPhases, where, expected) => {
    const ctx = await setup();
    const saved = await request(ctx.app).post(`${BASE}/workflows`).send({ name: 'Paced', agentsDecide: false, progressFile: 'docs/{input}', nodes: ctx.nodes,
      ...(where === 'in the workflow' && { checks: { everyPhases, verifyRepairs: true } }) });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const started = await ctx.start({ workflowId: saved.body.id, ...(where === 'for this run' && { checks: { everyPhases } }) });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body.checks).toEqual({ everyPhases, verifyRepairs: true, builtSinceCheck: 0, nextKind: everyPhases === 20 ? 'final' : 'planned' });

    const seen = await ctx.work(started.body.id);

    const ended = await request(ctx.app).get(`${BASE}/runs/${started.body.id}`);
    expect(ended.body, ended.body.error).toMatchObject({ status: 'complete', checks: { everyPhases, builtSinceCheck: 0, nextKind: null } });
    expect(ctx.checkedAfter).toEqual(expected);
    expect(ctx.sent.filter(name => name === 'Develop')).toHaveLength(PHASES);
    expect(ctx.finished()).toBe(PHASES);
    for (const status of ['limit_paused', 'stopped', 'needs_input']) expect(seen).not.toContain(status);
    expect(ctx.runStore.turns.list(started.body.id).map(turn => turn.builtPhases.map(phase => phase.number))).toEqual([[1], [2], [3], [4], [5], [6], [7]]);
  }, 20000);

  it('records a failed check, passed ones and one a restart came into, and never waits for the owner', async () => {
    const ctx = await setup({ failAt: 2, reopen: 3, restartAt: 3 });
    const saved = await request(ctx.app).post(`${BASE}/workflows`).send({ name: 'Paced', agentsDecide: false, progressFile: 'docs/{input}', nodes: ctx.nodes, checks: { everyPhases: 2, verifyRepairs: true } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const started = await ctx.start({ workflowId: saved.body.id });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const { id } = started.body;

    const seen = await ctx.work(id);

    const ended = await request(ctx.app).get(`${BASE}/runs/${id}`);
    expect(ended.body, ended.body.error).toMatchObject({ status: 'complete', checks: { builtSinceCheck: 0, nextKind: null } });
    expect(ctx.restarts).toMatchObject([{ reattached: [id], interrupted: [] }]);
    for (const status of ['limit_paused', 'stopped', 'needs_input']) expect(seen).not.toContain(status);
    expect(ctx.checkedAfter).toEqual([2, 4, 6, 7]);
    const turns = ctx.runStore.turns.list(id);
    const repair = turns.find(turn => turn.finishedBefore.length === 3 && turn.phase.number === 3 && turn.turn > 4);
    const checks = ctx.runStore.turns.listChecks(id);
    const numbers = list => list.map(phase => phase.number);
    expect(checks.map(check => [check.attempt, check.kind, check.result, numbers(check.covered), numbers(check.reopened)])).toEqual([
      [1, 'planned', 'passed', [1, 2], []], [2, 'planned', 'repairs', [3, 4], [3]], [3, 'planned', 'passed', [3, 4, 5, 6], []], [4, 'final', 'passed', [1, 2, 3, 4, 5, 6, 7], []]]);
    // The turn that repaired the phase answers for it from then on.
    expect(checks[1].reopened).toEqual([{ position: 3, number: 3, title: 'Part 3', turn: 3, tasks: 1 }]);
    expect(checks[2].covered.map(phase => phase.turn)).toEqual([repair.turn, 4, 6, 7]);
    const [, verify] = ctx.runStore.get(id).steps;
    expect(verify).toMatchObject({ roundsCompleted: 3, checksPassed: 2 });
    expect(Object.hasOwn(verify, 'check')).toBe(false);
    expect(ended.body.steps[1].roundsCompleted).toBe(1);
  }, 20000);

  it('stores a check that uses up the limit as the plan is after the open work was looked at', async () => {
    const ctx = await setup({ failAt: 1, reopen: 1, atLimit: 2 });
    ctx.nodes[1].repeat.max = 1;
    const saved = await request(ctx.app).post(`${BASE}/workflows`).send({ name: 'Paced', agentsDecide: false, progressFile: 'docs/{input}', nodes: ctx.nodes, checks: { everyPhases: 2, verifyRepairs: true } });
    const started = await ctx.start({ workflowId: saved.body.id });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await ctx.work(started.body.id);
    const run = ctx.runStore.get(started.body.id);
    expect(run, run.error).toMatchObject({ status: 'limit_paused' });
    expect(ctx.finished()).toBe(0);
    expect(ctx.runStore.turns.listChecks(run.id)).toMatchObject([{ result: 'repairs', covered: [{ number: 1 }, { number: 2 }], reopened: [{ number: 1, tasks: 1 }, { number: 2, tasks: 1 }] }]);
  }, 20000);

  it('sends a check of 400 phases whose numbers are not in a row, with the exact list in its brief', async () => {
    const numbers = Array.from({ length: 401 }, (_, index) => index * 2 + 1);
    const ctx = await setup({ numbers, firstPass: 400 });
    const saved = await request(ctx.app).post(`${BASE}/workflows`).send({ name: 'Paced', agentsDecide: false, progressFile: 'docs/{input}', nodes: ctx.nodes, checks: { everyPhases: 20, verifyRepairs: true } });
    const started = await ctx.start({ workflowId: saved.body.id });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await ctx.work(started.body.id);
    const run = ctx.runStore.get(started.body.id);
    expect(run, run.error).toMatchObject({ status: 'complete' });
    expect(ctx.checkedAfter).toEqual([400, 401]);
    const [{ command, brief }] = ctx.briefs;
    expect(command).toContain('the 400 phases listed after "Covered phases of this check:"');
    expect(/^Covered phases of this check: (.*)$/m.exec(brief)[1].match(/\d+/g).map(Number)).toEqual(numbers.slice(0, 400));
    expect(ctx.runStore.turns.listChecks(run.id)[0].covered.map(phase => phase.number)).toEqual(numbers.slice(0, 400));
  }, 20000);

  it('pins the whole list of 1400 sparse phases for an independent check at N 3, on real files', async () => {
    const numbers = Array.from({ length: 1401 }, (_, index) => 1000000000 + index * 3);
    const ctx = await setup({ numbers, firstPass: 1400 });
    const saved = await request(ctx.app).post(`${BASE}/workflows`).send({ name: 'Paced', agentsDecide: false, progressFile: 'docs/{input}', nodes: ctx.nodes, checks: { everyPhases: 3, verifyRepairs: true } });
    const started = await ctx.start({ workflowId: saved.body.id });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await ctx.work(started.body.id);
    const run = ctx.runStore.get(started.body.id);
    expect(run, run.error).toMatchObject({ status: 'complete' });
    const [{ command, brief }] = ctx.briefs;
    expect(command).toContain('Independent brief SHA-256: ');
    expect(command).not.toContain('Covered phases brief SHA-256');
    expect(/^Covered phases of this check: (.*)$/m.exec(brief)[1].match(/\d+/g).map(Number)).toEqual(numbers.slice(0, 1400));
    expect(ctx.runStore.turns.listChecks(run.id)[0].covered.map(phase => phase.number)).toEqual(numbers.slice(0, 1400));
  }, 30000);

  it('pins the step prompt with an independent check brief when 400 sparse phases and a 15758-character prompt would overflow, and survives restart', async () => {
    const numbers = Array.from({ length: 401 }, (_, index) => 1000000000 + index * 3);
    const ctx = await setup({ numbers, firstPass: 400, restartAt: 1 });
    const input = 'Z'.repeat(100);
    ctx.nodes[1].prompt = `do Verify ${'{input}'.repeat(157)}${'Z'.repeat(48)}`;
    const expectedPrompt = `do Verify ${input.repeat(157)}${'Z'.repeat(48)}`;
    expect(expectedPrompt).toHaveLength(15758);
    const saved = await request(ctx.app).post(`${BASE}/workflows`).send({ name: 'Paced', agentsDecide: false, progressFile: 'docs/todos/export.md', nodes: ctx.nodes, checks: { everyPhases: 3, verifyRepairs: true } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const started = await ctx.start({ workflowId: saved.body.id, input });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await ctx.work(started.body.id);
    const run = ctx.runStore.get(started.body.id);
    expect(run, run.error).toMatchObject({ status: 'complete' });
    expect(run.definition.steps[1].prompt).toBe(expectedPrompt);
    expect(ctx.restarts).toEqual([{ reattached: [run.id], interrupted: [] }]);
    const [{ command, brief }] = ctx.briefs;
    const sentCommand = command.replace(/^\x1b\[200~/, '').split('\n\nCodeDeck workflow instruction')[0];
    expect(sentCommand.length).toBeLessThanOrEqual(16384);
    expect(sentCommand).toContain('Independent brief SHA-256: ');
    expect(sentCommand).toContain('TEST-PROOF ');
    expect(sentCommand).toContain('Verification snapshot: ');
    expect(brief).toContain(expectedPrompt);
    expect(/^Covered phases of this check: (.*)$/m.exec(brief)[1].match(/\d+/g).map(Number)).toEqual(numbers.slice(0, 400));
    expect(ctx.runStore.turns.listChecks(run.id)[0].covered.map(phase => phase.number)).toEqual(numbers.slice(0, 400));
  }, 30000);

  it('reopens on real files when the accepted note is removed during the final plan read', async () => {
    let removed = false;
    const ctx = await setup({
      numbers: [1, 2, 3],
      onFinalPlanRead: ({ noteFile }) => {
        removed = true;
        rmSync(noteFile);
      },
    });
    const saved = await request(ctx.app).post(`${BASE}/workflows`).send({ name: 'Paced', agentsDecide: false, progressFile: 'docs/{input}', nodes: ctx.nodes, checks: { everyPhases: 2, verifyRepairs: false } });
    const started = await ctx.start({ workflowId: saved.body.id });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await ctx.work(started.body.id);
    const run = ctx.runStore.get(started.body.id);
    expect(removed).toBe(true);
    expect(ctx.corrections).toEqual([0]);
    expect(run, run.error).toMatchObject({ status: 'complete' });
    expect(ctx.runStore.turns.listChecks(run.id)).toMatchObject([{ attempt: 1, kind: 'planned', result: 'passed' }, { attempt: 2, kind: 'final', result: 'passed' }]);
    expect(run.steps[1]).toMatchObject({ checksPassed: 1 });
  }, 20000);
});
