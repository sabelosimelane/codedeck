import { createHash } from 'node:crypto';
import { obligationsFile } from '../../shared/adaptive-workflow.mjs';


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordOwnerDeferral } from '../pipelines/owner-deferrals.js';
import Database from 'better-sqlite3';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { computeActions } from '../pipelines/run-machine.js';
import { createRunStore } from '../pipelines/run-store.js';
import { createRunEngine } from '../pipelines/run-engine.js';
import { createDecisionStore } from '../pipelines/decision-store.js';
import { createAnswerStore } from '../pipelines/answer-store.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { repairObligations } from '../pipelines/verification-requests.js';
import { verifierIssueId } from '../pipelines/verifier-issue-id.js';
import { notePath, readNote } from '../pipelines/run-notes.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';

const TIMEOUTS = { agentReadySeconds: 120, resetSettleSeconds: 15, finalSignalIdleSeconds: 24, lostPromptSeconds: 30, stallWarningMinutes: 15 };
const NOTES = '.codedeck/runs/abcdef12';
const agent = { id: 'c410a1b2-3456-4789-8abc-def012345678', name: 'codex', launchCommand: 'codex', resetCommand: '/clear' };
const node = (name, role, extra = {}) => ({ kind: 'node', name, role, askOwner: false, readOnly: false, approval: false, prompt: `${name} the phase just built`, repeat: { mode: 'once' }, agent, ...extra });
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' };

let dir;
const databases = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'a03-engine-'));
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { env: gitEnv });
  mkdirSync(path.join(dir, 'docs'));
  writeFileSync(path.join(dir, 'docs/todo.md'), '## Phase 1: Store\n- [x] save\n## Phase 2: Show\n- [x] list\n');
  writeFileSync(path.join(dir, 'app.js'), 'export const a = 1;\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { env: gitEnv });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { env: gitEnv });
});
const engines = [];
const pendingNotes = new Set();
afterEach(async () => {
  for (const { engine, runStore } of engines.splice(0)) for (const run of runStore.list()) if (computeActions(run).stop) await engine.stop(run.id);
  // Completion is published before the final note sweep finishes using SQLite.
  while (pendingNotes.size) {
    await Promise.all([...pendingNotes]);
    await new Promise(resolve => setImmediate(resolve));
  }
  databases.splice(0).forEach(db => db.close());
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

function setup({ recoveryHolds, db = new Database(':memory:'), resolveHostTools, reviewProtocol, prevNotes = true, fingerprintSources, listRunPlaces, readProgress, readProgressCount, now } = {}) {
  if (!databases.includes(db)) databases.push(db);
  const runStore = createRunStore(db,{interruptOnStart:false, ...(now && {now})});
  const noteStore = createNoteStore(db);
  let started = null;
  let workflowStatus = 'running';
  const write = vi.fn();
  const startSession = vi.fn(async () => 'Demo-1');
  const createWorkflow = vi.fn(({notify}) => ({
    start(request, options) {
      started = { request, options, signal(status, limitReached = false) {
        workflowStatus = status;
        notify({status, iteration:1, limitReached});
      } };
    },
    signalIdentifier: () => 'abc',
    answerText: text => text,
    input() {},
    setAudit() {},
    stop() {},
    snapshot: () => ({ status: workflowStatus, active: true, error: null, requestId: started?.request.requestId ?? null, iteration: 1, limitReached: false }),
    reattach(saved,options) { started = {request:saved.request,options,notify}; },
    exportState: () => started && ({status:'running',phase:'waiting',pass:1,identifier:'abc',
      passIdentifiers:['abc'],issuedIdentifiers:['abc'],request:started.request}),
  }));
  const engine = createRunEngine({
    readAgentPluginsOff: () => [],
    resolveHostTools,
    runStore,
    createWorktree: vi.fn(async () => ({ baseCommit: 'a'.repeat(40) })),
    startSession, recoveryHolds, ...(now && {now}),
    attachBackground: vi.fn(() => ({ write, release() {} })),
    createWorkflow: (...args) => Object.assign(createWorkflow(...args), { readTimeoutsFrom() {} }),
    classifyReadiness: () => 'ready',
    readExecutionState: async () => ({ executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true }),
    readScreen: async () => ['[[CDW:abc:QUESTIONS]]', '1. Allow a fresh repair?', 'Recommended: Proceed.', '[[CDW:abc:NEEDS_INPUT]]'],
    readProgressCount: readProgressCount ?? (async () => null),
    decisionStore: createDecisionStore(db),
    answerStore: createAnswerStore(db),
    noteStore,
    readNote(options) {
      const pending = readNote(options).finally(() => pendingNotes.delete(pending));
      pendingNotes.add(pending);
      return pending;
    },
    reviewStore: createReviewStore(db), phaseRoundStore: createPhaseRoundStore(db),
    writeBrief: vi.fn(async () => `${NOTES}/brief.md`),
    prepareNotes: vi.fn(async () => {
      if (prevNotes) {
        mkdirSync(path.join(dir, NOTES), { recursive: true });
        writeFileSync(path.join(dir, NOTES, '00-develop.md'), 'Develop: all good, Test PASS');
      }
    }),
    terminalAvailable: () => true,
    listWorktreeTerminals: () => [],
    setTerminalMuted: () => true,
    restartAgentTerminal: vi.fn(async () => {}),
    typeIntoTerminal: vi.fn(async () => {}),
    inspectTerminal: vi.fn(async () => ({})),
    terminalInFolder: vi.fn(async () => true),
    readTimeouts: () => TIMEOUTS,
    readinessPollMs: 5,
    launchEnterDelayMs: 1,
    ...(reviewProtocol ? { reviewProtocol } : {}),
    ...(fingerprintSources ? { fingerprintSources } : {}),
    ...(readProgress ? { readProgress } : {}),
    ...(listRunPlaces ? { listRunPlaces } : {}),
  });
  engines.push({ engine, runStore });
  return { db, runStore, noteStore, engine, write, startSession, started: () => started };
}

function makeRun(runStore, {adaptive = true, verify = false, sameAgent = false, developerSession = null, verifierSession = null, formerSessions = [], returning = false, intent = 'deliver'} = {}) {
  const obligations = [{id:'O1', source:{path:'request',digest:'a'.repeat(64),line:1,section:null}, occurrence:1, text:'Show the total', phase:null}];
  const definition = {
    workflowId:'a2d0b1c2-3456-4789-8abc-def012345678', workflowName:'Feature', workflowRevision:1,
    agentsDecide:true, progressFile:null, notesDir:NOTES,
    steps:[node('Develop','Developer'), node('Verify','Tester',{
      agent:sameAgent ? agent : {...agent, id:'b210a1b2-3456-4789-8abc-def012345678', name:'reviewer'},
      repeat:{mode:'loop_back',toStepIndex:0,max:3},
    })],
    ...(adaptive && {adaptive:{
      policy:'adaptive-v1', intent, obligations,
      obligationsDigest: createHash('sha256').update(obligationsFile({intent,progressFile:null,obligations})).digest('hex'),
      profile:{name:'builders',revision:'b'.repeat(64),limits:{active:1,total:1,minutes:60,turnMinutes:30,turnsPerPiece:8,tokens:null}},
    }}),
  };
  const step = {status:'pending',sessionId:null,priorSessionIds:[],attempt:0,iteration:0,roundsCompleted:0,detail:null,startedAt:null,finishedAt:null,elapsedMs:0};
  return runStore.create({
    host:'local',requestId:'req-1',workflowId:definition.workflowId,project:'Demo',input:'docs/todo.md',
    status:'pending',stopReason:null,currentStepIndex:verify ? 1 : 0,error:null,definition,
    steps:[{...step,status:verify ? 'complete' : 'pending',attempt:verify ? 1 : 0,sessionId:developerSession,priorSessionIds:formerSessions}, {...step,sessionId:verifierSession,...(returning && {status:'complete',attempt:2,roundsCompleted:2})}],
    ...(returning && {
      qualitySnapshot:{digest:'c'.repeat(64),body:{version:1,requirements:[],dependencies:[],decisions:[]}},
      objective:{version:'objective-v1',continuesRunId:null},
    }),
    homePath:dir,worktreePath:dir,worktreeBranch:'main',baseCommit:null,worktreeState:'external',worktreeDetail:null,inputRequest:null,taskId:null,finishedAt:null,
  });
}

describe('adaptive recovery in the run engine', () => {
  it.each([
    ['same agent', {sameAgent:true}],
    ['reassigned agent in a former Develop terminal', {formerSessions:['Demo-3'],verifierSession:'Demo-3'}],
    ['reassigned agent in a newly selected Develop terminal', {developerSession:'Demo-1'}],
  ].flatMap(([label, options]) => ['deliver','diagnose'].map(intent => [label, intent, {...options,intent}])))(
    'blocks Verify with %s before sending its prompt (%s)', async (_label, _intent, options) => {
    const ctx=setup();
    const run=makeRun(ctx.runStore,{verify:true,...options});
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id).error).toEqual(expect.stringMatching(/independent verification/i)));
    expect(ctx.started()).toBeNull();
  });

  it.each(['deliver','diagnose'])('does not reattach a %s Verify in a terminal Develop had', async intent => {
    const ctx=setup();
    const run=makeRun(ctx.runStore,{verify:true,intent,developerSession:'Demo-2',verifierSession:'Demo-3'});
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()).not.toBeNull());
    const running=ctx.runStore.get(run.id);
    // The first engine lets go of the run; the store then reads as a backend that died in this step.
    await ctx.engine.stop(run.id);
    ctx.runStore.update(run.id,{status:'running',stopReason:null,finishedAt:null,workflowState:running.workflowState,
      steps:running.steps.map((step,index)=>index === 0 ? {...step,priorSessionIds:['Demo-3']} : step)});

    const restarted=setup({db:ctx.db});
    const summary=await restarted.engine.reconcileOnStartup();

    expect(summary.interrupted).toEqual([run.id]);
    expect(restarted.runStore.get(run.id).error).toMatch(/independent verification/i);
    expect(restarted.started()).toBeNull();
  });

  it('allows the saved non-adaptive workflow to Verify in its original shared terminal', async () => {
    const ctx=setup();
    const run=makeRun(ctx.runStore,{verify:true,adaptive:false,sameAgent:true,developerSession:'Demo-3',verifierSession:'Demo-3'});
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()?.request.command).toContain('Verify the phase just built'));
    expect(ctx.started().request.command).not.toContain('REPAIR_RECOVERY');
  });

  it.each([[true],[false]])('rebuilds the accepted repair brief after restarting the engine (adaptive=%s)', async adaptive => {
    const ctx=setup();
    const run=makeRun(ctx.runStore,{adaptive,returning:true});
    const content=[
      'REPAIR 2 AC-1 | app.js | Duplicate records are published',
      'PREMISE 2 AC-1 saved.once',
      'PROBES 2 AC-1 | state | persist and export | retry before the last write',
      'CASES 2 AC-1 | Save once | repeated save=fail; replay before export=fail; first save=pass',
      'HOLDOUT 2 resolved.rule | independent case | pass',
    ].join('\n');
    const step={stepIndex:1,stepName:'Verify',attempt:2,candidateDigest:null};
    ctx.noteStore.add({runId:run.id,stepIndex:1,stepName:'Verify',attempt:2,pass:1,status:'written',summary:'Repair',content});
    ctx.noteStore.pinVerification(run.id,repairObligations(content,step));

    function checkPrompt(command) {
      const issueId=verifierIssueId(run.id,1,2,'AC-1');
      expect(command).toContain('REPAIR_ISSUE '+issueId+' AC-1');
      expect(command).toContain('Executable repair proof v1');
      const line=command.split('\n').find(line=>line.startsWith('REPAIR_RECOVERY '));
      if (adaptive) {
        expect(line).toBeDefined();
        expect(JSON.parse(line.slice('REPAIR_RECOVERY '.length))).toMatchObject({
          workflowRunId:run.id,objectiveId:run.id,stepIndex:1,attempt:2,
          rules:[{key:'saved.once',issueIds:[issueId]}],verified:['resolved.rule'],
        });
      } else expect(line).toBeUndefined();
      return line;
    }
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()?.request).toBeDefined());
    const first=checkPrompt(ctx.started().request.command);
    await ctx.engine.stop(run.id);
    const restarted=setup({db:ctx.db});
    await restarted.engine.resume(run.id);
    await vi.waitFor(()=>expect(restarted.started()?.request).toBeDefined());
    expect(checkPrompt(restarted.started().request.command)).toBe(first);
  });

  it('leaves the recovery question with the owner when no hold reader is wired', async () => {
    const ctx=setup();
    const run=makeRun(ctx.runStore);
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()).not.toBeNull());
    ctx.write.mockClear();
    ctx.started().signal('needs_input');
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('needs_input'));
    expect(ctx.write).not.toHaveBeenCalled();
  });

  it.each([
    ['open hold', async () => [{questionId:'Q1'}]],
    ['failed hold read', async () => { throw new Error('journal unavailable'); }],
  ])('leaves Develop input with the owner on %s', async (_label, read) => {
    const recoveryHolds=vi.fn(read);
    const ctx=setup({recoveryHolds});
    const run=makeRun(ctx.runStore);
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()).not.toBeNull());
    ctx.write.mockClear();
    ctx.started().signal('needs_input');
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('needs_input'));
    expect(recoveryHolds).toHaveBeenCalledWith(run.id);
    expect(ctx.write).not.toHaveBeenCalled();
  });

  it.each([
    ['adaptive product', true, false, 'running'],
    ['adaptive mixed product and maintenance', true, true, 'stopped'],
    ['saved non-adaptive product', false, false, 'stopped'],
  ])('routes a repeated %s report through the correct stop guard', async (_label, adaptive, mixed, status) => {
    const fingerprint='e'.repeat(64);
    const ctx=setup({fingerprintSources:async()=>fingerprint});
    const run=makeRun(ctx.runStore,{verify:true,adaptive,returning:true});
    const report = attempt => [
      `REPAIR ${attempt} AC-1 | app.js | Duplicate records are published`,
      `PREMISE ${attempt} AC-1 saved.once`,
      `PROBES ${attempt} AC-1 | state | persist and export | retry before the last write`,
      `CASES ${attempt} AC-1 | Save once | repeated save=fail; replay before export=fail; first save=pass`,
      ...(mixed ? [`REPAIR ${attempt} AC-2 | app.js | Update fixture description`, `IMPACT ${attempt} AC-2 evidence`] : []),
    ].join('\n');
    ctx.runStore.update(run.id,{steps:run.steps.map((step,index)=>index === 1 ? {...step,status:'pending',attempt:1,roundsCompleted:1} : step)});
    ctx.noteStore.add({runId:run.id,stepIndex:1,stepName:'Verify',attempt:1,pass:1,status:'written',summary:'Repair',content:report(1)});
    const findings=['AC-1 | app.js | Duplicate records are published',...(mixed ? ['AC-2 | app.js | Update fixture description'] : [])];
    const key=createHash('sha256').update(JSON.stringify([fingerprint,findings])).digest('hex');
    ctx.runStore.recordAudit(run.id,'loop_back',[key,...findings].join('\n'));

    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()?.request.command).toContain('Keep each REPAIR line'));
    writeFileSync(path.join(dir,notePath(run.definition,1)),report(2));
    ctx.started().signal('stopped',true);
    if (status === 'running') {
      await vi.waitFor(()=>expect(ctx.started()?.request.command).toContain('REPAIR_RECOVERY'));
      expect(ctx.runStore.get(run.id)).toMatchObject({status,currentStepIndex:0});
    } else {
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id)).toMatchObject({status,stopReason:'no_progress'}));
    }
  });

  it('keeps the 90-minute active budget ahead of ledger dispatch', async () => {
    let time='2026-12-27T10:00:00.000Z';
    const ctx=setup({now:()=>time,fingerprintSources:async()=>'e'.repeat(64)});
    const run=makeRun(ctx.runStore,{verify:true,returning:true});
    // Verify starts this fixture as a fresh step. The previous repair marker
    // belongs to the saved earlier round, and the clock advances during Verify.
    ctx.runStore.update(run.id,{steps:run.steps.map((step,index)=>index === 1 ? {...step,status:'pending',attempt:0,roundsCompleted:0} : step)});
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()?.request.command).toContain('Keep each REPAIR line'));
    writeFileSync(path.join(dir,notePath(run.definition,1)),[
      'REPAIR 1 AC-1 | app.js | Duplicate records are published',
      'PREMISE 1 AC-1 saved.once',
      'PROBES 1 AC-1 | state | persist and export | retry before the last write',
      'CASES 1 AC-1 | Save once | repeated save=fail; replay before export=fail; first save=pass',
    ].join('\n'));
    time='2026-12-27T11:30:01.000Z';
    ctx.started().signal('stopped',true);
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id)).toMatchObject({status:'stopped',stopReason:'no_progress'}));
    expect(ctx.runStore.get(run.id).steps[0].detail).toContain('Verification and rework budget reached');
    expect(ctx.started().request.command).not.toContain('REPAIR_RECOVERY');
  });

  it('keeps explicit Stop authoritative while the hold lookup is pending', async () => {
    const holds=Promise.withResolvers();
    const recoveryHolds=vi.fn(()=>holds.promise);
    const ctx=setup({recoveryHolds});
    const run=makeRun(ctx.runStore);
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()).not.toBeNull());
    ctx.write.mockClear();
    ctx.started().signal('needs_input');
    await vi.waitFor(()=>expect(recoveryHolds).toHaveBeenCalledWith(run.id));
    const stopped=ctx.engine.stop(run.id);
    holds.resolve([]);
    await stopped;
    expect(ctx.runStore.get(run.id)).toMatchObject({status:'stopped'});
    expect(ctx.write).not.toHaveBeenCalled();
  });

  it.each([
    ['adaptive with no hold', {adaptive:true}, []],
    ['saved non-adaptive', {adaptive:false}, [{questionId:'Q1'}]],
    ['independent Verify', {verify:true}, [{questionId:'Q1'}]],
  ])('continues the existing answer flow for %s', async (_label, options, holds) => {
    const recoveryHolds=vi.fn(async()=>holds);
    const ctx=setup({recoveryHolds});
    const run=makeRun(ctx.runStore,options);
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()).not.toBeNull());
    ctx.write.mockClear();
    ctx.started().signal('needs_input');
    await vi.waitFor(()=>expect(ctx.write).toHaveBeenCalledWith('\r'));
    expect(recoveryHolds).toHaveBeenCalledTimes(options.adaptive && !options.verify ? 1 : 0);
  });
});
