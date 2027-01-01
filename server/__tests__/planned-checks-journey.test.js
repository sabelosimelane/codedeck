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

async function setup() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cd-checks-')));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'rota');
  const todo = path.join(home, 'docs/todos/export.md');
  mkdirSync(path.dirname(todo), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', home, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  writeFileSync(todo, `# Export\n\n${Array.from({ length: PHASES }, (_, i) => `## Phase ${i + 1}: Part ${i + 1}\n- [ ] Build it\n- [ ] Test it\n`).join('\n')}`);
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
  const sent = [];
  const checkedAfter = [];
  /** The checker's first judgement and, once CodeDeck asks to reconcile it, its full note: every check passes. */
  const verifyNote = (run, command) => {
    const pinned = command.match(/^Read (\.codedeck\/runs\/\S+\/handoff-brief-\S+\.txt) in full first\./m)?.[1];
    const brief = `${pinned ? readFileSync(path.join(home, pinned), 'utf8') : ''}\n${command}`;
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
    return () => writeFileSync(path.join(home, notePath(run.definition, 1)), `${[`RECONCILED ${attempt}`, ...(review ? ['NO FINDINGS'] : []), ...lines, `VERDICT ${attempt} PASS`, 'SUITE rota | node --test | exit 0'].join('\n')}\n`);
  };
  const createWorkflow = ({ notify }) => {
    let reconcile = null;
    const say = (signal) => setTimeout(() => loop.output(`[[CDW:${loop.signalIdentifier()}:${signal}]]`), 500);
    const verdict = () => (finished() === PHASES ? 'COMPLETE' : 'CONTINUE');
    let pasted = '';
    const loop = createTerminalWorkflow({ notify, resetTimeoutMs: 15000, handoffIdleMs: 24000, write(text) {
      // An agent acts on what stands in its input when Enter comes, not while it is pasted.
      if (text !== '\r') { pasted += text; return; }
      const data = pasted;
      pasted = '';
      if (data.includes('/clear')) setTimeout(() => loop.output('new conversation\r\n> '), 200);
      if (reconcile && /Independent Test evidence recorded|sent for reconciliation/.test(data)) { reconcile(); reconcile = null; say(verdict()); return; }
      if (!data.includes('Iteration identifier')) return;
      const name = /do (Develop|Verify)/.exec(data)[1];
      const [run] = stores.runStore.list();
      sent.push(name);
      if (name === 'Develop') {
        tickPhase();
        writeFileSync(path.join(home, notePath(run.definition, 0)), `# Built ${finished()} phases\n`);
        say('CONTINUE');
      } else {
        checkedAfter.push(finished());
        reconcile = verifyNote(run, data);
        say(verdict());
      }
    } });
    return loop;
  };
  const progressReader = createRunProgressReader();
  let sessions = 0;
  const idle = { executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true };
  const findProject = name => (name === 'Demo' ? { name: 'Demo', path: home, host: 'local' } : null);
  const hostTools = { fs, execFile, pathExists: async target => existsSync(target) };
  const places = createRunPlaces({ taskStore: stores.taskStore, findProject, execFile, resolveHostTools: () => hostTools });
  const readProgress = run => readRunProgress({ run, workflowProgressFile: null, progressReader });
  const engine = createRunEngine({
    ...stores, readAgentPluginsOff: () => [], readTimeouts: () => TIMEOUTS, createWorktree: async () => ({ baseCommit: git('rev-parse', 'HEAD') }),
    startSession: async () => `Demo-${sessions += 1}`, attachBackground: () => ({ write() {}, release() {} }), createWorkflow,
    classifyReadiness: () => 'ready', readExecutionState: async () => idle, readScreen: async () => [],
    readProgress, readProgressCount: async run => loopProgressCount(await readProgress(run)),
    writeBrief: async () => null, prepareNotes: ({ host: _host, ...options }) => prepareNotes({ ...options, fs, execFile }), resolveHostTools: () => hostTools, fingerprintSources: async () => createHash('sha256').update(readFileSync(todo)).digest('hex'),
    listRunPlaces: places,
    readNote: ({ host: _host, ...options }) => readNote({ ...options, fs }),
    removeWorktree: async () => ({ ok: true }), listDirtyPaths: async () => [], pathExists: async () => true, terminalAvailable: () => true,
    setTerminalMuted: () => true, listWorktreeTerminals: () => [], restartAgentTerminal: async () => {}, typeIntoTerminal: async () => {},
    inspectTerminal: async () => ({}), terminalInFolder: async () => true, setTimeout: (...args) => setTimeout(...args), now: () => new Date().toISOString(),
    readinessPollMs: 1000, dialogPollMs: 600000, launchEnterDelayMs: 100,
  });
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
      seen.add(stores.runStore.get(id).status);
    }
    vi.useRealTimers();
    return seen;
  };
  const start = body => request(app).post(`${BASE}/runs`).send({ requestId: 'rota-1', project: 'Demo', input: 'todos/export.md', teamId: team.id, worktreePath: home, ...body });
  return { app, ...stores, nodes, start, work, sent, checkedAfter, finished };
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
});
