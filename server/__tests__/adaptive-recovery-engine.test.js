import { createHash } from 'node:crypto';
import { obligationsFile } from '../../shared/adaptive-workflow.mjs';
import { AUTONOMOUS_REPAIR_HOLD_ANSWER, MAX_AUTONOMOUS_HOLD_RETRIES } from '../../shared/pipeline-definitions.mjs';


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
import { proofInstructions } from '../../repair-proof/index.mjs';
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

function setup({ recoveryHolds, attachBackground, readExecutionState, readScreen, dialogPollMs, onNoteRead, db = new Database(':memory:'), resolveHostTools, reviewProtocol, prevNotes = true, fingerprintSources, listRunPlaces, readProgress, readProgressCount, now } = {}) {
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
    replayScreen: vi.fn(),
    exportState: () => started && ({status:'running',phase:'waiting',pass:1,identifier:'abc',
      passIdentifiers:['abc'],issuedIdentifiers:['abc'],request:started.request}),
  }));
  const engine = createRunEngine({
    verificationLockDir: path.join(dir, '.git', 'verification-lock'),
    readAgentPluginsOff: () => [],
    resolveHostTools,
    runStore,
    createWorktree: vi.fn(async () => ({ baseCommit: 'a'.repeat(40) })),
    startSession, recoveryHolds, ...(now && {now}),
    attachBackground: attachBackground ?? vi.fn(() => ({ write, release() {} })),
    createWorkflow: (...args) => Object.assign(createWorkflow(...args), { readTimeoutsFrom() {} }),
    classifyReadiness: () => 'ready',
    readExecutionState: readExecutionState ?? (async () => ({ executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true })),
    readScreen: readScreen ?? (async () => ['[[CDW:abc:QUESTIONS]]', '1. Allow a fresh repair?', 'Recommended: Proceed.', '[[CDW:abc:NEEDS_INPUT]]']),
    readProgressCount: readProgressCount ?? (async () => null),
    decisionStore: createDecisionStore(db),
    answerStore: createAnswerStore(db),
    noteStore,
    readNote(options) {
      const pending = readNote(options).then(note => { onNoteRead?.(); return note; }).finally(() => pendingNotes.delete(pending));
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
    ...(dialogPollMs === undefined ? {} : { dialogPollMs }),
    ...(reviewProtocol ? { reviewProtocol } : {}),
    ...(fingerprintSources ? { fingerprintSources } : {}),
    ...(readProgress ? { readProgress } : {}),
    ...(listRunPlaces ? { listRunPlaces } : {}),
  });
  engines.push({ engine, runStore });
  return { db, runStore, noteStore, engine, write, startSession, started: () => started };
}

function makeRun(runStore, {adaptive = true, verify = false, sameAgent = false, developerSession = null, verifierSession = null, formerSessions = [], returning = false, intent = 'deliver', progressFile = null, max = 3, noProgressRounds, agentsDecide = true, askOwner = false} = {}) {
  const obligations = [{id:'O1', source:{path:'request',digest:'a'.repeat(64),line:1,section:null}, occurrence:1, text:'Show the total', phase:null}];
  const definition = {
    workflowId:'a2d0b1c2-3456-4789-8abc-def012345678', workflowName:'Feature', workflowRevision:1,
    agentsDecide, progressFile, notesDir:NOTES,
    steps:[node('Develop','Developer', { askOwner }), node('Verify','Tester',{
      agent:sameAgent ? agent : {...agent, id:'b210a1b2-3456-4789-8abc-def012345678', name:'reviewer'},
      repeat:{mode:'loop_back',toStepIndex:0,max,...(noProgressRounds !== undefined && {noProgressRounds})},
    })],
    ...(adaptive && {adaptive:{
      policy:'adaptive-v1', intent, obligations,
      obligationsDigest: createHash('sha256').update(obligationsFile({intent,progressFile,obligations})).digest('hex'),
      profile:{name:'builders',revision:'b'.repeat(64),limits:{active:1,total:1,minutes:60,turnMinutes:30,turnsPerPiece:8,tokens:null}},
    }}),
  };
  const step = {status:'pending',sessionId:null,priorSessionIds:[],attempt:0,iteration:0,roundsCompleted:0,detail:null,startedAt:null,finishedAt:null,elapsedMs:0};
  return runStore.create({
    host:'local',requestId:'req-1',workflowId:definition.workflowId,project:'Demo',input:'docs/todo.md',
    status:'pending',stopReason:null,currentStepIndex:verify ? 1 : 0,error:null,definition,
    steps:[{...step,status:verify ? 'complete' : 'pending',attempt:verify ? 1 : 0,sessionId:developerSession,priorSessionIds:formerSessions}, {...step,sessionId:verifierSession,...(returning && {status:'complete',attempt:2,roundsCompleted:2})}],
    ...((returning || progressFile !== null) && {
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
    const assignedPlan=command=>command.split('\n').find(line=>line.startsWith('REPAIR_PLAN '));
    const original=assignedPlan(ctx.started().request.command);
    expect(original).toBeDefined();
    await ctx.engine.stop(run.id);
    const restarted=setup({db:ctx.db});
    await restarted.engine.resume(run.id);
    await vi.waitFor(()=>expect(restarted.started()?.request).toBeDefined());
    expect(checkPrompt(restarted.started().request.command)).toBe(first);
    expect(assignedPlan(restarted.started().request.command)).toBe(original);
  });

  it('rechecks a legacy resumed handoff with original red receipts and current greens before launching only Verify', async () => {
    const ctx=setup();
    const {runStore,noteStore}=ctx;
    // startSession returns Demo-1 for Develop. Verify must return to its own terminal.
    const {id}=makeRun(runStore,{returning:true,verifierSession:'Demo-3'});
    const content=[
      'REPAIR 2 AC-1 | app.js | Duplicate records are published',
      'PREMISE 2 AC-1 saved.once',
      'PROBES 2 AC-1 | state | persist and export | retry before the last write',
      'CASES 2 AC-1 | Save once | repeated save=fail; replay before export=fail; first save=pass',
    ].join('\n');
    const step={stepIndex:1,stepName:'Verify',attempt:2,candidateDigest:null};
    noteStore.add({runId:id,stepIndex:1,stepName:'Verify',attempt:2,pass:1,status:'written',summary:'Repair',content});
    noteStore.pinVerification(id,repairObligations(content,step));
    ctx.engine.start(id);
    await vi.waitFor(()=>expect(ctx.started()?.request).toBeDefined());
    const plan=JSON.parse(ctx.started().request.command.split('\n').find(line=>line.startsWith('REPAIR_PLAN ')).slice(12));
    await ctx.engine.stop(id);
    const cases=assignment=>[...proofInstructions(assignment,plan.rules,NOTES).matchAll(/^CASE (\S+) /gm)].map(m=>m[1]);
    const tokens=cases(plan.id);
    expect(tokens).toHaveLength(3);
    const runner=path.resolve(import.meta.dirname,'../../repair-proof/index.mjs');
    const file='repair.test.cjs';
    const source=path.join(dir,'save.cjs');
    writeFileSync(source,'module.exports=false');
    writeFileSync(path.join(dir,file),`const test=require('node:test'), assert=require('node:assert/strict');
      [0,1,2].forEach(i=>test('example'+i,()=>assert.ok(i===2 || require('./save.cjs'))));`);
    function record(stage) {
      tokens.forEach((token,i)=>execFileSync(process.execPath,[runner,stage,token,file,'example'+i,'--',
        process.execPath,'--test','--test-reporter=tap','--test-name-pattern=example'+i,file],{cwd:dir}));
    }
    record('red');
    writeFileSync(source,'module.exports=true');
    record('green');
    // The old engine consumed CONTINUE on attempt 2, then looked for attempt 2 receipts.
    const failedToken=cases(plan.id.replace('.0.1.','.0.2.'))[0];
    const error='Repair proof: missing red receipt for '+failedToken;
    const note='DELIVERED 2 AC-1';
    const report=path.join(dir,NOTES,'00-develop.md');
    noteStore.add({runId:id,stepIndex:0,stepName:'Develop',attempt:2,pass:1,status:'written',summary:'Done',content:note});
    const [dev,verify]=runStore.get(id).steps;
    runStore.update(id,{status:'error',stopReason:null,error,steps:[
      {...dev,status:'failed',iteration:1,attempt:2,elapsedMs:4500},{...verify,status:'pending'},
    ]});
    runStore.recordAudit(id,'signal_accepted','CONTINUE');
    runStore.recordAudit(id,'error',error);
    const recovery=setup({db:ctx.db});
    writeFileSync(report,note+' changed');
    await expect(recovery.engine.resume(id)).rejects.toThrow(/handoff note/);
    writeFileSync(report,note);
    appendFileSync(path.join(dir,'docs/register.md'),'updated rule');
    await expect(recovery.engine.resume(id)).rejects.toThrow(/stale repair proof/);
    expect(recovery.started()).toBeNull();
    expect(runStore.get(id)).toMatchObject({status:'error',error});
    expect(noteStore.premiseProofs(id)).toHaveLength(0);
    record('green');
    const resumed=await recovery.engine.resume(id);
    expect(resumed).toMatchObject({status:'running',error:null,currentStepIndex:1});
    expect(resumed.steps[0]).toMatchObject({status:'complete',attempt:2,elapsedMs:4500});
    expect(noteStore.premiseProofs(id)).toMatchObject([{ruleId:'saved.once',attempt:2}]);
    await vi.waitFor(()=>expect(recovery.started()?.request.command,runStore.get(id).error).toContain('Verify the phase'));
    expect(runStore.get(id).steps.map(s=>s.sessionId)).toEqual(['Demo-1','Demo-3']);
    expect(recovery.started().request.command).not.toContain('REPAIR_PLAN ');
  },20000);

  const CLEANUP_FAULT='The cleanup incorrectly removed a checkout during a concurrent update';
  function startRepeatedRepair(rules,reason=CLEANUP_FAULT,previousAttempt=0) {
    const resolveHostTools=()=>({fs,execFile});
    const ctx=setup({resolveHostTools});
    const run=makeRun(ctx.runStore,{returning:true});
    const probes=(rule,attempt)=>['merge','sweep','finish','close task','close repo','close run'].map(action=>
      `${rule} during ${action} with ${attempt===1?'an interrupted cleanup':'a changed parent directory'} in the companion checkout`);
    for (const attempt of [1,2]) {
      const content=rules.flatMap(rule=>[
        `REPAIR ${attempt} ${rule} | server/tasks/worktree-removal.js | ${reason}`,
        `PREMISE ${attempt} ${rule} ${rule}`,
        `PROBES ${attempt} ${rule} | state | merge and sweep | replace the home copy during removal`,
        `CASES ${attempt} ${rule} | ${rule} | `+probes(rule,attempt).map((name,i)=>name+(i?'=pass':'=fail')).join('; '),
      ]).join('\n');
      const step={stepIndex:1,stepName:'Verify',attempt,candidateDigest:null};
      ctx.runStore.update(run.id,{currentStepIndex:1,steps:[run.steps[0],{...run.steps[1],attempt,roundsCompleted:attempt}]});
      ctx.runStore.recordAudit(run.id,'loop_back');
      ctx.noteStore.add({runId:run.id,stepIndex:1,stepName:'Verify',attempt,pass:1,status:'written',summary:'Repair',content});
      ctx.noteStore.pinVerification(run.id,repairObligations(content,step));
    }
    ctx.noteStore.pinPremiseProofs(run.id,rules.map(ruleId=>({
      ruleId,testMs:6,revision:'d'.repeat(64),stepIndex:0,attempt:1,verifierIndex:1,verifierAttempt:1,checkIds:[ruleId],
      cases:probes(ruleId,1).map((name,i)=>({name,before:i?'pass':'fail',after:'pass',durationMs:1})),
    })));
    const steps=ctx.runStore.get(run.id).steps;
    steps[0].attempt=previousAttempt;
    ctx.runStore.update(run.id,{currentStepIndex:0,steps});
    ctx.engine.start(run.id);
    return {ctx,run,resolveHostTools,probes};
  }

  it('rechecks a corrected control after transfer retries without reapplying the repair', async () => {
    const {ctx,run,resolveHostTools}=startRepeatedRepair(['KeepWork'], CLEANUP_FAULT, 1);
    const {runStore,noteStore}=ctx;
    const {id}=run;
    await vi.waitFor(()=>expect(ctx.started()?.request).toBeDefined());
    const brief=await fs.readFile(path.join(dir,NOTES,'handoff-brief-0-2.txt'),'utf8');
    const plan=JSON.parse(brief.split('\n').find(line=>line.startsWith('REPAIR_PLAN ')).slice(12));
    await ctx.engine.stop(id);
    const tokens=[...proofInstructions(plan.id,plan.rules,NOTES).matchAll(/^CASE (\S+) /gm)].map(m=>m[1]);
    expect(tokens).toHaveLength(12);
    const runner=path.resolve(import.meta.dirname,'../../repair-proof/index.mjs');
    const file='guard.test.cjs';
    const source=path.join(dir,'guard.cjs');
    writeFileSync(path.join(dir,file),`const test=require('node:test'),assert=require('node:assert/strict');
      ${JSON.stringify(tokens)}.forEach((t,i)=>test('case'+i,()=>assert.ok(t.startsWith('P') || require('./guard.cjs'))));`);
    for (const stage of ['red','green']) {
      writeFileSync(source,'module.exports='+(stage==='green'));
      tokens.forEach((token,i)=>execFileSync(process.execPath,[runner,stage,token,file,'case'+i,'--',
        process.execPath,'--test','--test-reporter=tap','--test-name-pattern=^case'+i+'$',file],{cwd:dir}));
    }
    const key='KeepWork@server/tasks/worktree-removal.js';
    const control='REGRESSION 2 '+key+' | control';
    const original=['DELIVERED 2 KeepWork','REDESIGN 2 KeepWork | single repo | shared guard | all cleanups',
      'DESIGN 2 '+key+' | ownership race | check before each removal',
      ...[1,2].flatMap(round=>Array.from({length:6},(_,i)=>{
        const label=round+(i ? '.'+(i+1) : '');
        return 'REGRESSION 2 '+key+' | '+label+' | case '+label+' | passed';
      })),control+' | case 1 | passed'].join('\n');
    const corrected=original.replace(control+' | case 1',control+' | retained clean checkout');
    const report=path.join(dir,NOTES,'00-develop.md');
    noteStore.add({runId:id,stepIndex:0,stepName:'Develop',attempt:2,pass:1,status:'written',summary:'Done',content:original});
    const [dev,verify]=runStore.get(id).steps;
    const fail=(attempt,iteration,error)=>runStore.update(id,{status:'error',stopReason:null,error,steps:[
      {...dev,status:'failed',iteration,attempt},{...verify,status:'pending',sessionId:'Demo-3'},
    ]});
    const duplicate='Give a distinct passing test or case for '+control;
    fail(2,1,duplicate);
    runStore.recordAudit(id,'signal_accepted','CONTINUE');
    runStore.recordAudit(id,'error',duplicate);
    const error='Repair transfer requires unchanged original source';
    for (const attempt of [3,4]) {
      fail(attempt,0,error);
      runStore.recordAudit(id,'resume');
      runStore.recordAudit(id,'step_running');
      runStore.recordAudit(id,'error',error);
    }
    const recovery=setup({db:ctx.db,resolveHostTools});
    writeFileSync(report,corrected.replace('ownership race','unrelated edit'));
    await expect(recovery.engine.resume(id)).rejects.toThrow(/control/);
    writeFileSync(report,corrected);
    writeFileSync(source,'module.exports=false');
    await expect(recovery.engine.resume(id)).rejects.toThrow(/stale repair proof/);
    expect(noteStore.lastContent(id,0)).toBe(original);
    expect(recovery.started()).toBeNull();
    writeFileSync(source,'module.exports=true');
    let reads=0;
    const racing=setup({db:ctx.db,resolveHostTools,onNoteRead(){
      if (++reads===2) runStore.update(id,{error});
    }});
    await expect(racing.engine.resume(id)).rejects.toThrow(/changed during Resume/);
    expect(noteStore.lastContent(id,0)).toBe(original);
    const resumed=await recovery.engine.resume(id);
    expect(resumed).toMatchObject({status:'running',error:null,currentStepIndex:1});
    expect(noteStore.lastContent(id,0)).toBe(corrected);
    expect(noteStore.developerHandoffs(id)).toMatchObject([{attempt:2,pass:1,checkIds:['KeepWork']}]);
    await vi.waitFor(()=>expect(recovery.started()?.request.command,runStore.get(id).error).toContain('Verify the phase'));
  },30000);

  it.each([1,6])('dispatches only a pointer for %i repair rules even when machine records exceed the terminal limit', async count => {
    const {ctx,run}=startRepeatedRepair(Array.from({length:count},(_,i)=>'ProtectWorktreeRule'+i));
    await vi.waitFor(()=>expect(ctx.started()?.request,ctx.runStore.get(run.id).error).toBeDefined());
    const checks=ctx.noteStore.verificationObligations(run.id).filter(row=>row.attempt===2);
    expect(checks).toHaveLength(count);
    const {command}=ctx.started().request;
    expect(command).toMatch(/^Repair brief SHA-256: /);
    expect(command.length).toBeLessThan(500);
    expect(command).not.toMatch(/REPAIR_|ProtectWorktreeRule/);
    expect(checks.every(row=>row.dispatchedAt!==null)).toBe(true);
    const text=await fs.readFile(path.join(dir,NOTES,'handoff-brief-0-1.txt'),'utf8');
    expect(text.match(/^REPAIR_ISSUE /gm)).toHaveLength(count);
  });

  it('keeps an oversized repeated repair within the terminal budget without losing regression or proof instructions', async () => {
    const rules=['PreserveIgnoredFiles','RequireMergedCheckout','KeepActiveWorktrees'];
    const {ctx,run,resolveHostTools,probes}=startRepeatedRepair(rules);
    await vi.waitFor(()=>expect(ctx.started()?.request,ctx.runStore.get(run.id).error).toBeDefined());
    const {command}=ctx.started().request;
    expect(command.length).toBeLessThanOrEqual(16384);
    const file=NOTES+'/handoff-brief-0-1.txt';
    const brief=await fs.readFile(path.join(dir,file),'utf8');
    const digest=text=>createHash('sha256').update(text).digest('hex');
    expect(command).toContain('Repair brief SHA-256: '+digest(brief)+'\nRead '+file);
    expect(brief).not.toContain('handoff-deliveries-');
    expect(brief).toContain('Executable repair proof v1');
    for (const field of ['REPAIR_PLAN','REPAIR_HISTORY','REPAIR_RECOVERY']) {
      const record=brief.split('\n').find(line=>line.startsWith(field+' '));
      expect(JSON.parse(record.slice(field.length+1)).rules.map(item=>item.key).sort()).toEqual([...rules].sort());
    }
    for (const rule of rules) {
      expect(brief).toContain('REPAIR_ISSUE '+verifierIssueId(run.id,1,2,rule)+' '+rule);
      expect(brief).toContain(rule+' | server/tasks/worktree-removal.js | The cleanup incorrectly removed a checkout');
      expect(brief).toContain('DESIGN 1 '+rule+'@server/tasks/worktree-removal.js');
      expect(brief).toContain('REGRESSION 1 '+rule+'@server/tasks/worktree-removal.js | control');
      for (const [i,name] of [...probes(rule,2),...probes(rule,1)].entries()) {
        expect(brief).toContain('Recorded case '+JSON.stringify(name));
        expect(brief).toContain(rule+' red='+(i?'pass':'fail')+' '+JSON.stringify(name));
      }
    }
    const restarted=setup({db:ctx.db,resolveHostTools});
    expect((await restarted.engine.reconcileOnStartup()).reattached).toEqual([run.id]);
    appendFileSync(path.join(dir,file),'Changed after restart');
    await expect(restarted.started().options.confirmSignal(1,'COMPLETE')).rejects.toThrow(/brief changed/i);
    await expect(ctx.started().options.confirmSignal(1,'COMPLETE')).rejects.toThrow(/brief changed/i);
  });

  it('preserves descriptions repeated in the recovery record when they alone exceed the command limit', async () => {
    const rules=['PreserveIgnoredFiles','RequireMergedCheckout','KeepActiveWorktrees','KeepUnpushedBranches'];
    const reason=(CLEANUP_FAULT+'. ').repeat(12).trim();
    const {ctx,run,probes}=startRepeatedRepair(rules,reason);
    await vi.waitFor(()=>expect(ctx.started()?.request,ctx.runStore.get(run.id).error).toBeDefined());
    const {command}=ctx.started().request;
    expect(command.length).toBeLessThanOrEqual(16384);
    expect(command).not.toContain('REPAIR_RECOVERY');
    const payload=await fs.readFile(path.join(dir,NOTES,'handoff-brief-0-1.txt'),'utf8');
    const record=JSON.parse(payload.split('\n').find(line=>line.startsWith('REPAIR_RECOVERY ')).slice('REPAIR_RECOVERY '.length));
    expect(record).toMatchObject({version:1,workflowRunId:run.id,stepIndex:1,attempt:2});
    expect(record.rules.map(rule=>rule.key).sort()).toEqual([...rules].sort());
    const brief=await fs.readFile(path.join(dir,NOTES,'handoff-brief-0-1.txt'),'utf8');
    for (const rule of record.rules) {
      expect(rule.risk).toBe(reason);
      expect(rule.issueIds).toEqual([verifierIssueId(run.id,1,2,rule.key)]);
      expect(rule.cases.map(item=>item.name)).toEqual(expect.arrayContaining(probes(rule.key,2)));
      expect(brief).toContain(rule.key+' | server/tasks/worktree-removal.js | '+reason);
    }
    expect(ctx.noteStore.verificationObligations(run.id).filter(row=>row.attempt===2).every(row=>row.dispatchedAt!==null)).toBe(true);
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
    ['failed hold read', {}, async () => { throw new Error('journal unavailable'); }],
    ['open hold when agents do not decide', { agentsDecide: false }, async () => [{ questionId: 'Q1', generation: 1, state: 'open' }]],
    ['open hold on askOwner step', { askOwner: true }, async () => [{ questionId: 'Q1', generation: 1, state: 'open' }]],
  ])('leaves Develop input with the owner on %s', async (_label, options, read) => {
    const recoveryHolds=vi.fn(read);
    const ctx=setup({recoveryHolds});
    const run=makeRun(ctx.runStore, options);
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()).not.toBeNull());
    ctx.write.mockClear();
    ctx.started().signal('needs_input');
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('needs_input'));
    if (options.agentsDecide !== false && !options.askOwner) expect(recoveryHolds).toHaveBeenCalledWith(run.id);
    expect(ctx.write).not.toHaveBeenCalled();
  });

  it('handles a repair hold autonomously when agents decide and stops cleanly once bounded retries are exhausted', async () => {
    // The board's own test (adaptive-recovery-prompts.test.js) proves that it takes these exact words as an answer.
    expect(AUTONOMOUS_REPAIR_HOLD_ANSWER).toBe('Try once more with a different approach: re-read the failing cases, callers and earlier attempts from scratch, change the root-cause fix instead of repeating a failed approach, or revert to the earlier behaviour if the change cannot satisfy the rule.');
    let generation = 1;
    const recoveryHolds = vi.fn(async () => [{
      boardId: 'board-1',
      questionId: `board-1:Q${generation + 2}`,
      ruleId: 'R2',
      key: 'rules.inline.edit.keeps.opened.version',
      generation,
      state: 'open',
      reason: generation === 1 ? 'specialist_failed' : 'owner_attempt_failed',
      question: 'Repair blocked: R2 — rules.inline.edit.keeps.opened.version',
      options: ['Try again with my instructions (describe what to change)'],
    }]);
    const ctx = setup({ recoveryHolds });
    const run = makeRun(ctx.runStore, { agentsDecide: true });
    ctx.engine.start(run.id);
    await vi.waitFor(() => expect(ctx.started()).not.toBeNull());
    ctx.write.mockClear();

    // First hold (generation 1): auto-answered with a concrete recovery instruction, never paused for the owner.
    ctx.started().signal('needs_input');
    await vi.waitFor(() => expect(ctx.write).toHaveBeenCalledWith('\r'));
    const written = ctx.write.mock.calls.map(([chunk]) => chunk).join('');
    expect(written).toContain(AUTONOMOUS_REPAIR_HOLD_ANSWER);
    expect(ctx.runStore.get(run.id).status).toBe('running');

    // Second hold after the bounded autonomous retry fails (generation 2): stops cleanly without asking the owner.
    generation = MAX_AUTONOMOUS_HOLD_RETRIES + 1;
    ctx.write.mockClear();
    ctx.started().signal('needs_input');
    await vi.waitFor(() => expect(ctx.runStore.get(run.id).status).toBe('stopped'));
    const finalRun = ctx.runStore.get(run.id);
    expect(finalRun.stopReason).toBe('no_progress');
    expect(finalRun.steps[0].detail).toContain('R2 (rules.inline.edit.keeps.opened.version)');
    expect(ctx.write).not.toHaveBeenCalled();
  });

  it('bounds autonomous repair hold retries even when the same generation is re-asked', async () => {
    const recoveryHolds = vi.fn(async () => [{
      boardId: 'board-1',
      questionId: 'board-1:Q3',
      ruleId: 'R2',
      key: 'rules.inline.edit.keeps.opened.version',
      generation: 1,
      state: 'open',
      question: 'Repair blocked: R2 — rules.inline.edit.keeps.opened.version',
      options: ['Try again with my instructions (describe what to change)'],
    }]);
    const ctx = setup({ recoveryHolds });
    const run = makeRun(ctx.runStore, { agentsDecide: true });
    ctx.engine.start(run.id);
    await vi.waitFor(() => expect(ctx.started()).not.toBeNull());
    ctx.write.mockClear();

    ctx.started().signal('needs_input');
    await vi.waitFor(() => expect(ctx.write).toHaveBeenCalledWith('\r'));
    expect(ctx.runStore.get(run.id).status).toBe('running');

    ctx.write.mockClear();
    ctx.started().signal('needs_input');
    await vi.waitFor(() => expect(ctx.runStore.get(run.id).status).toBe('stopped'));
    expect(ctx.runStore.get(run.id).stopReason).toBe('no_progress');
    expect(ctx.write).not.toHaveBeenCalled();
  });

  it('stops the terminal workflow when autonomous repair hold retries are exhausted so Resume succeeds', async () => {
    const recoveryHolds = vi.fn(async () => [{
      boardId: 'board-1',
      questionId: 'board-1:Q5',
      ruleId: 'R1',
      key: 'start.transaction.recheck',
      generation: MAX_AUTONOMOUS_HOLD_RETRIES + 1,
      state: 'open',
      reason: 'owner_attempt_failed',
      question: 'Repair blocked: R1 — start.transaction.recheck',
      options: ['Try again with my instructions (describe what to change)'],
    }]);
    let observer = null;
    let status = 'idle';
    let startCalls = 0;
    const sharedWorkflow = {
      start() {
        if (['running', 'resetting', 'needs_input'].includes(status)) {
          throw new Error('A workflow is already running in this terminal.');
        }
        startCalls += 1;
        status = 'running';
      },
      signalIdentifier: () => 'abc',
      answerText: text => text,
      input() {},
      setAudit() {},
      readTimeoutsFrom() {},
      stop() {
        status = 'stopped';
        observer?.({ status: 'stopped', iteration: 1, limitReached: false });
      },
      snapshot: () => ({ status, active: ['running', 'resetting', 'needs_input'].includes(status), error: null, requestId: 'r1', iteration: 1, limitReached: false }),
      exportState: () => null,
    };
    const ctx = setup({
      recoveryHolds,
      attachBackground: vi.fn(() => ({
        workflow: sharedWorkflow,
        observe(fn) { observer = fn; },
        write: vi.fn(),
        release() { observer = null; },
      })),
    });
    const run = makeRun(ctx.runStore, { agentsDecide: true });
    ctx.engine.start(run.id);
    await vi.waitFor(() => expect(startCalls).toBe(1));

    status = 'needs_input';
    observer({ status: 'needs_input', iteration: 1, limitReached: false });
    await vi.waitFor(() => expect(ctx.runStore.get(run.id).status).toBe('stopped'));
    expect(status).toBe('stopped');

    await ctx.engine.resume(run.id);
    await vi.waitFor(() => expect(startCalls).toBe(2));
    expect(ctx.runStore.get(run.id).status).toBe('running');
    expect(ctx.runStore.get(run.id).error).toBeNull();
    ctx.engine.stop(run.id);
  });

  it.each([
    ['fresh step transition error', false, 'notify'],
    ['fresh step dialog watch error', false, 'dialog'],
    ['reattached step transition error', true, 'notify'],
    ['reattached step dialog watch error', true, 'dialog'],
  ])('stops the active terminal workflow on %s so Resume succeeds', async (_label, reattached, fault) => {
    let observer = null;
    let status = 'idle';
    let startCalls = 0;
    let saved = null;
    const sharedWorkflow = {
      start(request) {
        if (['running', 'resetting', 'needs_input'].includes(status)) {
          throw new Error('A workflow is already running in this terminal.');
        }
        startCalls += 1;
        status = 'running';
        saved = { status: 'running', phase: 'waiting', pass: 1, identifier: 'abc', passIdentifiers: ['abc'], issuedIdentifiers: ['abc'], request };
      },
      reattach(state) {
        if (['running', 'resetting', 'needs_input'].includes(status)) {
          throw new Error('A workflow is already running in this terminal.');
        }
        status = state.status;
      },
      replayScreen: vi.fn(),
      signalIdentifier: () => 'abc',
      answerText: text => text,
      input() {},
      setAudit() {},
      readTimeoutsFrom() {},
      stop() {
        status = 'stopped';
        observer?.({ status: 'stopped', iteration: 1, limitReached: false });
      },
      snapshot: () => ({ status, active: ['running', 'resetting', 'needs_input'].includes(status), error: null, requestId: saved?.request.requestId ?? 'r1', iteration: 1, limitReached: false }),
      exportState: () => saved,
    };
    const attachBackground = vi.fn(() => ({
      workflow: sharedWorkflow,
      observe(fn) { observer = fn; },
      write: vi.fn(),
      release() { observer = null; },
    }));
    let failDialog = false;
    let failScreen = false;
    const readExecutionState = async () => {
      if (failDialog) {
        failDialog = false;
        throw new Error('dialog poll failed');
      }
      return { executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true };
    };
    const readScreen = async () => {
      if (failScreen) {
        failScreen = false;
        throw new Error('screen read failed');
      }
      return ['[[CDW:abc:QUESTIONS]]', '1. Allow a fresh repair?', 'Recommended: Proceed.', '[[CDW:abc:NEEDS_INPUT]]'];
    };

    const first = setup({ attachBackground, readExecutionState, readScreen, dialogPollMs: 5 });
    const run = makeRun(first.runStore, { agentsDecide: false });
    first.engine.start(run.id);
    await vi.waitFor(() => expect(startCalls).toBe(1));

    let activeEngine = first.engine;
    let activeStore = first.runStore;
    if (reattached) {
      status = 'idle';
      observer = null;
      const second = setup({ db: first.db, attachBackground, readExecutionState, readScreen, dialogPollMs: 5 });
      const reconciled = await second.engine.reconcileOnStartup();
      expect(reconciled.reattached).toEqual([run.id]);
      activeEngine = second.engine;
      activeStore = second.runStore;
    }

    if (fault === 'dialog') failDialog = true;
    if (fault === 'notify') {
      failScreen = true;
      status = 'needs_input';
      observer({ status: 'needs_input', iteration: 1, limitReached: false });
    }

    await vi.waitFor(() => expect(activeStore.get(run.id).status).toBe('error'));
    expect(status).toBe('stopped');

    await activeEngine.resume(run.id);
    await vi.waitFor(() => expect(startCalls).toBe(2));
    expect(activeStore.get(run.id).status).toBe('running');
    expect(activeStore.get(run.id).error).toBeNull();
    activeEngine.stop(run.id);
  });

  it.each([
    ['adaptive product', true, false, 'running'],
    ['adaptive mixed product and maintenance', true, true, 'stopped'],
    ['saved non-adaptive product', false, false, 'stopped'],
  ])('routes a repeated %s report through the correct stop guard', async (_label, adaptive, mixed, status) => {
    const fingerprint='e'.repeat(64);
    const ctx=setup({fingerprintSources:async()=>fingerprint,resolveHostTools:()=>({fs,execFile})});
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
    expect(ctx.started().request.command).not.toContain('Duplicate records are published');
    expect(ctx.started().request.command).not.toContain('Focused checks this round: AC-1');
    const payload = await fs.readFile(path.join(dir,NOTES,'handoff-brief-1-2.txt'),'utf8');
    expect(payload).toContain('Duplicate records are published');
    expect(payload).toContain('Focused checks this round: AC-1');
    writeFileSync(path.join(dir,notePath(run.definition,1)),report(2));
    ctx.started().signal('stopped',true);
    if (status === 'running') {
      await vi.waitFor(()=>expect(ctx.started()?.request.command).toContain('handoff-brief-0-2.txt'));
      expect(await fs.readFile(path.join(dir,NOTES,'handoff-brief-0-2.txt'),'utf8')).toContain('REPAIR_RECOVERY');
      expect(ctx.runStore.get(run.id)).toMatchObject({status,currentStepIndex:0});
    } else {
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id)).toMatchObject({status,stopReason:'no_progress'}));
    }
  });

  it('keeps the 180-minute active budget ahead of ledger dispatch', async () => {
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
    time='2026-12-27T13:00:01.000Z';
    ctx.started().signal('stopped',true);
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id)).toMatchObject({status:'stopped',stopReason:'active_time_budget'}));
    expect(ctx.runStore.get(run.id).steps[0].detail).toContain('Verification and rework budget reached');
    expect(ctx.started().request.command).not.toContain('REPAIR_RECOVERY');
  });

  it.each([
    ['allows half an hour more while fewer rules fail, each of them for the first time', ['AC-1','AC-2','AC-3'], 'AC-4', false],
    ['allows nothing more when a rule fails again', ['AC-1','AC-2','AC-3'], 'AC-1', true],
    ['allows half an hour more when fresh non-repeating findings appear', ['AC-1'], 'AC-4', false],
  ])('%s', async (_label, before, found, stops) => {
    const repair=(attempt,check)=>[
      `REPAIR ${attempt} ${check} | app.js | Duplicate records are published`,
      `PREMISE ${attempt} ${check} saved.${check}`,
      `PROBES ${attempt} ${check} | state | persist and export | retry before the last write`,
      `CASES ${attempt} ${check} | Save once | repeated save=fail; replay before export=fail; first save=pass`,
    ];
    let time='2026-12-27T10:00:00.000Z';
    const ctx=setup({now:()=>time,fingerprintSources:async()=>'e'.repeat(64)});
    const run=makeRun(ctx.runStore,{verify:true,returning:true});
    ctx.runStore.update(run.id,{steps:run.steps.map((step,index)=>index === 1 ? {...step,status:'pending',attempt:1,roundsCompleted:1} : step)});
    const earlier=before.flatMap(check=>repair(1,check)).join('\n');
    const step={stepIndex:1,stepName:'Verify',attempt:1,candidateDigest:null};
    ctx.noteStore.add({runId:run.id,stepIndex:1,stepName:'Verify',attempt:1,pass:1,status:'written',summary:'Repair',content:earlier});
    ctx.noteStore.pinVerification(run.id,repairObligations(earlier,step));
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()?.request.command).toContain('Keep each REPAIR line'));
    writeFileSync(path.join(dir,notePath(run.definition,1)),repair(2,found).join('\n'));
    const verifying=ctx.started();
    time='2026-12-27T13:00:01.000Z';
    verifying.signal('stopped',true);
    if (stops) {
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id)).toMatchObject({status:'stopped',stopReason:'active_time_budget'}));
      expect(ctx.runStore.get(run.id).steps[1].attempt).toBe(2);
    } else {
      await vi.waitFor(()=>expect(ctx.started()).not.toBe(verifying));
      expect(ctx.runStore.get(run.id)).toMatchObject({status:'running',stopReason:null,currentStepIndex:0});
    }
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

  function recordRepairProof(command, attempt, checkId) {
    const planLine = command.split('\n').find(line => line.startsWith('REPAIR_PLAN '));
    const plan = JSON.parse(planLine.slice('REPAIR_PLAN '.length));
    const tokens = [...proofInstructions(plan.id, plan.rules, NOTES).matchAll(/^CASE (\S+) /gm)].map(m => m[1]);
    const runner = path.resolve(import.meta.dirname, '../../repair-proof/index.mjs');
    const file = 'repair.test.cjs';
    const source = path.join(dir, 'save.cjs');
    writeFileSync(source, 'module.exports=false');
    writeFileSync(path.join(dir, file), `const test=require('node:test'), assert=require('node:assert/strict');
      [0,1,2].forEach(i=>test('example'+i,()=>assert.ok(i===2 || require('./save.cjs'))));`);
    const runStage = stage => tokens.forEach((token, i) => execFileSync(process.execPath, [
      runner, stage, token, file, 'example' + i, '--',
      process.execPath, '--test', '--test-reporter=tap', '--test-name-pattern=example' + i, file,
    ], { cwd: dir }));
    runStage('red');
    writeFileSync(source, `module.exports=${attempt}`);
    runStage('green');
    writeFileSync(path.join(dir, NOTES, '00-develop.md'), `DELIVERED ${attempt} ${checkId}\n`);
  }

  it('stops with no_progress when ledger-bounded adaptive repairs repeat across open plan phases', async () => {
    let fingerprint = 0;
    const ctx = setup({
      fingerprintSources: async () => String(++fingerprint).padStart(64, '0'),
      readProgressCount: async () => ({ tasksDone: 2, tasksTotal: 5 }),
    });
    const run = makeRun(ctx.runStore, {
      verify: true, adaptive: true, developerSession: 'Demo-10', verifierSession: 'Demo-20',
      progressFile: 'docs/todo.md', max: 6, noProgressRounds: 2,
    });
    const report = (attempt, checkId, premise, holdouts) => [
      `REPAIR ${attempt} ${checkId} | app.js | Requirement O1: defect ${attempt}`,
      `PREMISE ${attempt} ${checkId} ${premise}`,
      `PROBES ${attempt} ${checkId} | state | persist and export | retry case ${attempt}`,
      `CASES ${attempt} ${checkId} | Save once ${attempt} | fail a ${attempt}=fail; fail b ${attempt}=fail; ok ${attempt}=pass`,
      ...holdouts.map(rule => `HOLDOUT ${attempt} ${rule} | independent neighbor for ${rule} | pass`),
    ].join('\n');
    ctx.engine.start(run.id);

    const rounds = [
      [1, 'AC-1', 'saved.once', []],
      [2, 'AC-2', 'saved.twice', ['saved.once']],
      [3, 'AC-3', 'saved.thrice', ['saved.once', 'saved.twice']],
    ];
    for (const [attempt, checkId, premise, holdouts] of rounds) {
      await vi.waitFor(() => expect(ctx.started()?.request.command).toContain(`REPAIR ${attempt} `));
      writeFileSync(path.join(dir, notePath(run.definition, 1)), report(attempt, checkId, premise, holdouts));
      ctx.started().signal('stopped', true);
      await vi.waitFor(() => expect(ctx.runStore.get(run.id).currentStepIndex).toBe(0));
      expect(ctx.runStore.get(run.id)).toMatchObject({ status: 'running', stopReason: null, currentStepIndex: 0 });
      await vi.waitFor(() => expect(ctx.started()?.request.command).toContain('REPAIR_RECOVERY'));
      expect(ctx.engine.health(run.id).noProgress).toBe(false);
      recordRepairProof(ctx.started().request.command, ctx.runStore.get(run.id).steps[0].attempt, checkId);
      ctx.started().signal('complete');
    }

    // Round 4: repairs pass cleanly (no REPAIR lines) — must still loop back to Develop for the next phase.
    await vi.waitFor(() => expect(ctx.started()?.request.command).toContain('REPAIR 4 '));
    writeFileSync(path.join(dir, notePath(run.definition, 1)), [
      '# Phase verified cleanly; ready for next phase',
      'HOLDOUT 4 saved.once | independent neighbor for saved.once | pass',
      'HOLDOUT 4 saved.twice | independent neighbor for saved.twice | pass',
      'HOLDOUT 4 saved.thrice | independent neighbor for saved.thrice | pass',
    ].join('\n'));
    ctx.started().signal('stopped', true);
    await vi.waitFor(() => expect(ctx.runStore.get(run.id).currentStepIndex).toBe(0));
    expect(ctx.runStore.get(run.id)).toMatchObject({ status: 'running', stopReason: null, currentStepIndex: 0 });
    await vi.waitFor(() => expect(ctx.started()?.request.command).toContain('Develop the phase just built'));
    expect(ctx.engine.health(run.id).noProgress).toBe(false);
  }, 20000);

  it('still stops a non-adaptive phased run after two repair rounds without a new ticked task', async () => {
    let fingerprint = 0;
    const ctx = setup({
      fingerprintSources: async () => String(++fingerprint).padStart(64, '0'),
      readProgressCount: async () => ({ tasksDone: 2, tasksTotal: 5 }),
    });
    const run = makeRun(ctx.runStore, {
      verify: true, adaptive: false, developerSession: 'Demo-10', verifierSession: 'Demo-20',
      progressFile: 'docs/todo.md', max: 6, noProgressRounds: 2,
    });
    const report = (attempt, checkId, premise, holdouts) => [
      `REPAIR ${attempt} ${checkId} | app.js | Requirement O1: defect ${attempt}`,
      `PREMISE ${attempt} ${checkId} ${premise}`,
      `PROBES ${attempt} ${checkId} | state | persist and export | retry case ${attempt}`,
      `CASES ${attempt} ${checkId} | Save once ${attempt} | fail a ${attempt}=fail; fail b ${attempt}=fail; ok ${attempt}=pass`,
      ...holdouts.map(rule => `HOLDOUT ${attempt} ${rule} | independent neighbor for ${rule} | pass`),
    ].join('\n');
    ctx.engine.start(run.id);

    const rounds = [
      [1, 'AC-1', 'saved.once', []],
      [2, 'AC-2', 'saved.twice', ['saved.once']],
      [3, 'AC-3', 'saved.thrice', ['saved.once', 'saved.twice']],
    ];
    for (const [attempt, checkId, premise, holdouts] of rounds) {
      await vi.waitFor(() => expect(ctx.started()?.request.command).toContain(`REPAIR ${attempt} `));
      writeFileSync(path.join(dir, notePath(run.definition, 1)), report(attempt, checkId, premise, holdouts));
      ctx.started().signal('stopped', true);
      if (attempt < 3) {
        await vi.waitFor(() => expect(ctx.started()?.request.command).toContain('REPAIR_PLAN '));
        recordRepairProof(ctx.started().request.command, ctx.runStore.get(run.id).steps[0].attempt, checkId);
        ctx.started().signal('complete');
      }
    }
    await vi.waitFor(() => expect(ctx.runStore.get(run.id)).toMatchObject({ status: 'stopped', stopReason: 'no_progress', currentStepIndex: 0 }));
    expect(ctx.runStore.get(run.id).steps[1].roundsCompleted).toBe(3);
  }, 20000);

  it('still stops an adaptive phased run when rounds loop without ledger-bounded repairs or new ticks', async () => {
    let fingerprint = 0;
    const ctx = setup({
      fingerprintSources: async () => String(++fingerprint).padStart(64, '0'),
      readProgressCount: async () => ({ tasksDone: 2, tasksTotal: 5 }),
    });
    const run = makeRun(ctx.runStore, {
      verify: true, adaptive: true, developerSession: 'Demo-10', verifierSession: 'Demo-20',
      progressFile: 'docs/todo.md', max: 6, noProgressRounds: 2,
    });
    ctx.engine.start(run.id);

    for (const attempt of [1, 2, 3]) {
      await vi.waitFor(() => expect(ctx.started()?.request.command).toContain(`REPAIR ${attempt} `));
      writeFileSync(path.join(dir, notePath(run.definition, 1)), `# Round ${attempt} passed with no findings\n`);
      ctx.started().signal('stopped', true);
      if (attempt < 3) {
        await vi.waitFor(() => expect(ctx.started()?.request.command).toContain('Develop the phase just built'));
        ctx.started().signal('complete');
      }
    }
    await vi.waitFor(() => expect(ctx.runStore.get(run.id)).toMatchObject({ status: 'stopped', stopReason: 'no_progress', currentStepIndex: 0 }));
    expect(ctx.runStore.get(run.id).steps[1].roundsCompleted).toBe(3);
  }, 20000);
});
