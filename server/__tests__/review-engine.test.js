import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordOwnerDeferral } from '../pipelines/owner-deferrals.js';
import { createHash } from 'node:crypto';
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
import { verificationRequests } from '../pipelines/verification-requests.js';
import { createNoteStore } from '../pipelines/note-store.js';
import { createReviewStore } from '../pipelines/review-store.js';
import { createPhaseRoundStore } from '../pipelines/phase-round-store.js';
import { createRunProgressReader } from '../pipelines/run-progress.js';
import { sourceFingerprint } from '../pipelines/repair-evidence.js';
import { initialReviewPath, notePath, readNote } from '../pipelines/run-notes.js';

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

function setup({ verificationDeliveries, db = new Database(':memory:'), resolveHostTools, reviewProtocol, prevNotes = true, fingerprintSources, listRunPlaces, readProgress, readProgressCount } = {}) {
  if (!databases.includes(db)) databases.push(db);
  const runStore = createRunStore(db,{interruptOnStart:false});
  let started = null;
  const createWorkflow = vi.fn(({notify}) => ({
    start(request, options) { started = { request, options, notify }; },
    setAudit() {},
    stop() {},
    snapshot: () => ({ status: 'running', active: true, error: null, requestId: started?.request.requestId ?? null, iteration: 1, limitReached: false }),
    reattach(saved,options) { started = {request:saved.request,options,notify}; },
    exportState: () => started && ({status:'running',phase:'waiting',pass:1,identifier:'abc',
      passIdentifiers:['abc'],issuedIdentifiers:['abc'],request:started.request}),
  }));
  const engine = createRunEngine({
    readAgentPluginsOff: () => [],
    resolveHostTools,
    runStore,
    createWorktree: vi.fn(async () => ({ baseCommit: 'a'.repeat(40) })),
    startSession: vi.fn(async () => 'Demo-1'),
    attachBackground: vi.fn(() => ({ write() {}, release() {} })),
    createWorkflow: (...args) => Object.assign(createWorkflow(...args), { readTimeoutsFrom() {} }),
    classifyReadiness: () => 'ready',
    readExecutionState: async () => ({ executionReason: 'agent_prompt_idle', foregroundCommand: 'node', lines: ['› '], profile: { promptVisible: () => true, skillPrefix: '/' }, isAlive: true, entryExists: true }),
    readScreen: async () => [],
    readProgressCount: readProgressCount ?? (async () => null),
    decisionStore: createDecisionStore(db),
    answerStore: createAnswerStore(db),
    noteStore: createNoteStore(db), verificationDeliveries,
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
  return { db, runStore, engine, started: () => started };
}

function createRun(runStore, { requirements = [{ id: 'AC-1', excerpt: 'Saved items are listed' }], renamed = false, snapshot = true, capability = 'independent', combined = false, testing = false, delivery = false, commit = false, cap = 3, progressFile = null, suite = false, owner = null, sources = [], approval = false, host = 'local', roundsPerPhase = null , dependencies, decisions } = {}) {
  const steps = combined
    ? [node('Develop', 'Developer'), node('Review & Test', 'Tester', { reviewCapability: 'combined', repeat: { mode: 'loop_back', toStepIndex: 0, max: 3 } })]
    : [node('Develop', 'Developer'), node('Review', 'Reviewer', capability ? { reviewCapability: capability } : {})];
  if (testing) {
    if (combined) steps[1].testCapability = 'test-v1';
    else steps[1] = node('Test', 'Tester', {testCapability:'test-v1', repeat:{mode:'loop_back',toStepIndex:0,max:3}});
  }
  if (renamed) steps[1].name = "Contrôle";
  if (suite) steps[1].suiteCapability = 'changed-repositories-v1';
  if (delivery) steps[1].repeat.max = cap;
  if (roundsPerPhase) steps[1].repeat.roundsPerPhase = roundsPerPhase;
  if (commit) steps.push(node('Commit', 'Committer', {commitCapability:'commit-v1',approval}));
  const definition = { ...(delivery ? {closureCapability:'delivery-v1'} : {}), workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', workflowName: 'Feature', workflowRevision: 1, agentsDecide: false, progressFile: testing ? progressFile : 'docs/todo.md', notesDir: NOTES, steps };
  return runStore.create({
    host, requestId: 'req-1', workflowId: definition.workflowId, project: 'Demo', input: 'docs/todo.md', status: 'pending', stopReason: null,
    currentStepIndex: 1, error: null, definition,
    steps: [{ status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 },
      ...steps.slice(1).map(() => ({ status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, detail: null, startedAt: null, finishedAt: null, elapsedMs: 0 }))],
    homePath: dir, worktreePath: dir, worktreeBranch: 'main', baseCommit: delivery ? execFileSync('git',['-C',dir,'rev-parse','HEAD']).toString().trim() : null, worktreeState: 'external', worktreeDetail: null,
    inputRequest: null, taskId: null, finishedAt: null,
    ...(snapshot ? { qualitySnapshot: { digest: 'c'.repeat(64), body: { version: 1, sources, requirements,
      dependencies: dependencies ?? (owner ? [{id:'external',label:'Remote',critical:true,available:false,check:'test remote'}] : []),
      decisions: decisions ?? (owner === 'defer' ? [{id:'external',action:'defer',value:'Later',reason:'offline'}] : []) } } } : {}),
  });
}

describe('A03 through the run engine: the composed prompt and the session lifecycle', () => {
  it('keeps a combined step\'s own REPAIR format when it reviews independently, withholding only earlier conclusions', async () => {
    const ctx = setup({ fingerprintSources: vi.fn(async () => 'f'.repeat(64)),
      listRunPlaces: async r => ({ current: 'app', worktrees: [{ repository: 'app', path: r.worktreePath, baseCommit: null }], readOnly: [] }) });
    const run = createRun(ctx.runStore, { combined: true });
    ctx.engine.start(run.id);
    await vi.waitFor(() => { const r = ctx.runStore.get(run.id); if (r.status === 'error' || r.status === 'failed') throw new Error('RUNERR ' + r.error); expect(ctx.started()).not.toBeNull(); }, { timeout: 3000 });
    const { request } = ctx.started();
    expect(request.command.indexOf('Independent Review & Test')).toBe(0);
    expect(request.command).toContain('Keep each REPAIR line on one line');
    expect(request.command).toContain('signal CONTINUE with no REPAIR lines');
    expect(request.command).not.toContain('Read the latest Test findings');
  });

  it('composes the independent brief ahead of the step prompt, withholds earlier conclusions, and hands over in two parts in one pass', async () => {
    const ctx = setup();
    const run = createRun(ctx.runStore);
    ctx.engine.start(run.id);
    await vi.waitFor(() => expect(ctx.started()).not.toBeNull(), { timeout: 5000 });
    const { request, options } = ctx.started();
    const scope = ctx.runStore.quality.readRunHistory(run.id).events.find(e => e.kind === 'scope');
    expect(scope.body).toMatchObject({ scope: 'whole_change', reason: 'all_ticked', independent: true, context: 'fresh' });
    const digest = scope.body.candidateDigest;
    // The brief comes first, the step's own instructions after it.
    expect(request.command.indexOf(`INITIAL 1 ${digest}`)).toBeGreaterThanOrEqual(0);
    expect(request.command.indexOf('Independent Review')).toBe(0);
    expect(request.command.indexOf('Review the phase just built')).toBeGreaterThan(request.command.indexOf('AC-1'));
    // The run's tracked todo is part of the candidate: Review is told to keep its notes out of it.
    expect(request.command).toContain('Leave the tracked todo file docs/todo.md unchanged throughout Review');
    expect(request.command.indexOf('Leave the tracked todo file')).toBeLessThan(request.command.indexOf('Review the phase just built'));
    expect(request.guidance).not.toContain('README.md before you start');
    expect(request.command + request.guidance).not.toContain('Test PASS');

    // Part one: the first judgement is recorded, then the earlier notes are sent in the same pass.
    writeFileSync(path.join(dir, initialReviewPath(run.definition, 1)), `INITIAL 1 ${digest}\nNO FINDINGS\n`);
    await expect(options.confirmSignal(1, 'COMPLETE')).resolves.toMatchObject({ ok: false, followUp: true, correction: expect.stringContaining(`${NOTES}/README.md`) });
    // Part two: reconciliation.
    writeFileSync(path.join(dir, NOTES, '01-review.md'), 'Agreed with Develop after checking.\nRECONCILED 1\nNO FINDINGS\n');
    await expect(options.confirmSignal(1, 'COMPLETE')).resolves.toEqual({ ok: true });
    expect(ctx.runStore.quality.readRunHistory(run.id).events.map(e => e.kind)).toEqual(['scope', 'initial_review', 'reconciliation']);

    // No extra step, no extra round, no extra attempt.
    const after = ctx.runStore.get(run.id);
    expect(after.steps).toHaveLength(2);
    expect(after.steps[1]).toMatchObject({ attempt: 1, roundsCompleted: 0 });
  });

  it('keeps phase-scope behaviour on an early phase: README pointer, no brief, no two-part handoff', async () => {
    writeFileSync(path.join(dir, 'docs/todo.md'), '## Phase 1: Store\n- [ ] save\n## Phase 2: Show\n- [ ] list\n');
    const ctx = setup();
    const run = createRun(ctx.runStore);
    ctx.engine.start(run.id);
    await vi.waitFor(() => expect(ctx.started()).not.toBeNull(), { timeout: 5000 });
    const { request, options } = ctx.started();
    expect(request.command.startsWith('Review the phase just built')).toBe(true);
    expect(request.guidance).toContain('README.md before you start');
    writeFileSync(path.join(dir, NOTES, '01-review.md'), 'phase review');
    await expect(options.confirmSignal(1, 'COMPLETE')).resolves.toEqual({ ok: true });
  });

  it('leaves a run started before the capability, or without a launch snapshot, exactly as before', async () => {
    for (const variant of [{ capability: null }, { snapshot: false }]) {
      const ctx = setup();
      const run = createRun(ctx.runStore, variant);
      ctx.engine.start(run.id);
      await vi.waitFor(() => expect(ctx.started()).not.toBeNull(), { timeout: 5000 });
      expect(ctx.started().request.command.startsWith('Review the phase just built')).toBe(true);
      expect(ctx.runStore.quality.readRunHistory(run.id).events).toEqual([]);
    }
  });

  it.each([true, false])('words the test brief for the round the review is, repairs %s', async repairs => {
    writeFileSync(path.join(dir, '.git/info/exclude'), '.codedeck/\n');
    const parts = { resolveHostTools: () => ({ fs, execFile }), reviewProtocol: { appliesTo: () => true, confirm: vi.fn(),
      prepare: async () => ({ independent: true, repairs, brief: 'REVIEW BRIEF', scope: { scope: 'whole_change' } }) } };
    const ctx = setup(parts);
    const run = createRun(ctx.runStore, { combined: true, testing: true, delivery: true });
    ctx.engine.start(run.id);
    await vi.waitFor(() => expect(ctx.started()).not.toBeNull(), { timeout: 5000 });
    const { command } = ctx.started().request;
    expect(command.startsWith('Independent brief SHA-256:')).toBe(repairs);
    const brief = repairs ? await fs.readFile(path.join(dir,NOTES,'handoff-brief-1-1.txt'),'utf8') : command;
    expect(brief.startsWith('REVIEW BRIEF')).toBe(true);
    if (repairs) expect(command).not.toContain('REVIEW BRIEF');
    expect(command).toMatch(/TEST-PROOF 1 [a-f0-9]{64}/);
    const instructions = brief + '\n' + command;
    expect(instructions.includes('test the repairs and what they affect')).toBe(repairs);
    expect(instructions.includes('Target the repairs and what they affect.')).toBe(repairs);
    expect(instructions.includes('Reconcile the whole change.')).toBe(!repairs);
    expect(instructions.includes('First derive adverse cases from the owner request')).toBe(!repairs);
    // A backend restart in the middle of the round takes the run back.
    const restarted = setup({ ...parts, db: ctx.db });
    expect((await restarted.engine.reconcileOnStartup()).reattached).toEqual([run.id]);
  });

  it('asks the protocol before the other signal checks and passes its answer through', async () => {
    const reviewProtocol = {
      appliesTo: vi.fn(() => true),
      prepare: vi.fn(async () => ({ independent: false, brief: null, scope: { scope: 'phase' } })),
      confirm: vi.fn(async () => ({ ok: false, reason: 'first judgement missing', correction: 'write it' })),
    };
    const ctx = setup({ reviewProtocol });
    const run = createRun(ctx.runStore);
    ctx.engine.start(run.id);
    await vi.waitFor(() => expect(ctx.started()).not.toBeNull(), { timeout: 5000 });
    expect(reviewProtocol.prepare).toHaveBeenCalledWith(expect.objectContaining({ stepIndex: 1, attempt: 1, context: 'fresh' }));
    await expect(ctx.started().options.confirmSignal(1, 'COMPLETE')).resolves.toEqual({ ok: false, reason: 'first judgement missing', correction: 'write it' });
    expect(reviewProtocol.confirm).toHaveBeenCalledWith(expect.objectContaining({ stepIndex: 1, attempt: 1, pass: 1, signal: 'COMPLETE' }));
  });
});

describe('Phase 4 through the engine', () => {
  const proof = {checkId:'AC-1',risk:'recovery',scenario:'Save twice',assertion:'One record',expectedFailure:'Duplicate',
    observed:'One record',outcome:'pass',procedure:'Run save test',evidence:'app.js',disposition:null,contract:null,baseline:null,repair:null};
  async function launch(combined = false, params = {}) {
    writeFileSync(path.join(dir,'.git/info/exclude'), '.codedeck/\n');
    if (params.suite || params.closing) writeFileSync(path.join(dir,'app.js'),'changed');
    const ctx = setup({
      verificationDeliveries:params.verificationDeliveries,
      ...(params.renamed || params.fingerprint ? {fingerprintSources:async()=> "a".repeat(64)} : {}),
      ...(params.channel ? {resolveHostTools:()=>({fs,execFile})} : {}),
      ...(params.readProgressCount ? {readProgressCount:params.readProgressCount} : {}),
      ...(params.closing ? {
        readProgress:r=>createRunProgressReader().read({worktreePath:dir,progressFile:r.definition.progressFile}),
        fingerprintSources:(run,{excludeProgress}={})=>sourceFingerprint([{repository:'app',path:dir}],execFile,
          excludeProgress ? {path:dir,file:run.definition.progressFile} : null),
        listRunPlaces:async r=>({current:'app',readOnly:[],worktrees:[
          {repository:'app',path:dir,repositoryPath:dir,branch:'main',baseCommit:r.baseCommit}]}),
      } : {}),
    });
    const run = createRun(ctx.runStore, {testing:true,combined,...params});
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started()).not.toBeNull(),{timeout:3000});
    const {request,options} = ctx.started();
    const header = request.command.match(/TEST-PROOF 1 [a-f0-9]{64}/)?.[0];
    expect(header).toBeTruthy();
    expect(request.command).toContain('AC-1');
    const independent = request.command.includes('Independent brief SHA-256:')
      ? await fs.readFile(path.join(dir,NOTES,'handoff-brief-1-1.txt'),'utf8') : request.command;
    expect(independent).toContain('retry-before');
    const file = path.join(dir,NOTES,combined?'01-review-test.md':'01-test.md');
    function write(item,extra = '') {
      writeFileSync(file,header+'\nPROOF '+JSON.stringify(item)+'\n'+(params.delivery && !combined ? 'RECONCILED 1\n' : '')+extra);
    }
    function first(item = proof, finding = 'NO FINDINGS', matrix = coverage) {
      const lines = combined ? [independent.match(/INITIAL 1 [a-f0-9]{64}/)[0],finding] : [];
      lines.push(matrix);
      lines.push(header,'PROOF '+JSON.stringify(item));
      writeFileSync(path.join(dir,initialReviewPath(run.definition,1)),lines.join('\n'));
    }
    const checks = () => ctx.runStore.quality.listEvents(run.id).filter(e=>e.kind==='check');
    return {ctx,run,write,first,checks,confirm:signal=>options.confirmSignal(1,signal),file,header,request};
  }
  it.each([false,true])('dispatches many critical dependencies intact by pinning their data with the brief, combined %s',async combined=>{
    const dependencies = Array.from({length:17},(_,i)=>({id:'dep-'+i,label:'Record the state of the remote service '.repeat(18)+i,critical:true,available:false,check:'Probe the local stand-in '.repeat(12)+i}));
    const decisions = dependencies.map(dep=>({id:dep.id,action:'defer',value:'Check it after release '.repeat(6),reason:'offline'}));
    const {ctx,run,request,header}=await launch(combined,{delivery:true,commit:true,channel:true,large:true,dependencies,decisions});
    expect(request.command.length).toBeLessThanOrEqual(16384);
    expect(request.command).toContain('Independent Test '+header.slice(11));
    expect(request.command).not.toContain('Dependency data: ');
    const brief=await fs.readFile(path.join(dir,NOTES,'handoff-brief-1-1.txt'),'utf8');
    for (const dep of dependencies)
      expect(brief).toContain('Dependency data: '+JSON.stringify({id:dep.id,check:dep.check,label:dep.label,choice:decisions.find(d=>d.id===dep.id)}));
    expect(request.command).toContain(createHash('sha256').update(brief).digest('hex'));
    // A backend restart must take the run back with its dependency data in the pinned file.
    const restarted=setup({db:ctx.db,resolveHostTools:()=>({fs,execFile})});
    expect((await restarted.engine.reconcileOnStartup()).reattached).toEqual([run.id]);
  });
  it('dispatches final repository suites only after the phased plan is ready', async () => {
    writeFileSync(path.join(dir, 'docs/todo.md'), '## Phase 1: Store\n- [x] save\n## Phase 2: Show\n- [ ] list\n');
    const {request,first,confirm}=await launch(false,{delivery:true,commit:true,suite:true,progressFile:'docs/todo.md'});
    expect(request.command).toContain('Target this phase');
    expect(request.command).not.toContain('<full-suite command>');
    first();
    expect((await confirm('CONTINUE')).correction).toContain('Intermediate phase');
  });

  it('keeps a few critical dependencies inline in the command',async()=>{
    const {request}=await launch(false,{delivery:true,commit:true,channel:true,owner:'defer'});
    expect(request.command).toContain('Dependency data: '+JSON.stringify({id:'external',check:'test remote',label:'Remote',choice:{id:'external',action:'defer',value:'Later',reason:'offline'}}));
  });
  it.each([false,true])('dispatches oversized independent criteria intact and pins them across restart, combined %s',async combined=>{
    const requirements = Array.from({length:70},(_,i)=>({id:'AC-'+(i+1),excerpt:'Long criterion '.repeat(21)+i}));
    const {ctx,run,request,first,confirm,header}=await launch(combined,{delivery:true,commit:true,channel:true,large:true,requirements});
    expect(request.command.length).toBeLessThanOrEqual(16384);
    expect(request.command).toContain('Independent Test '+header.slice(11));
    expect(request.command).toContain('Verification snapshot: '+ 'c'.repeat(64));
    const file=path.join(dir,NOTES,'handoff-brief-1-1.txt');
    const brief=await fs.readFile(file,'utf8');
    expect(brief).toContain('Acceptance criteria: '+JSON.stringify(requirements));
    expect(brief).not.toContain('Test PASS');
    expect(request.command).toContain(NOTES+'/handoff-brief-1-1.txt');
    expect(request.command).toContain(createHash('sha256').update(brief).digest('hex'));
    first();
    if (combined) expect(brief).toContain('Original requirements:');
    const restarted=setup({db:ctx.db,resolveHostTools:()=>({fs,execFile})});
    expect((await restarted.engine.reconcileOnStartup()).reattached).toEqual([run.id]);
    writeFileSync(file,brief.replace('Long criterion','Fake criterion'));
    await expect(restarted.started().options.confirmSignal(1,'COMPLETE')).rejects.toThrow(/brief changed/i);
    await expect(confirm('COMPLETE')).rejects.toThrow(/brief changed/i);
    expect(ctx.runStore.quality.listEvents(run.id).some(e=>e.kind==='initial_test')).toBe(false);
  });
  it.each(['retry','changed again','limit'])('recovers only verified pre-evidence session notes within Test budget — %s',async mode=>{
    const {ctx,run,request,first,checks,confirm}=await launch(false,{delivery:true,commit:true,progressFile:'docs/todo.md',cap:mode==='limit'?1:3});
    first();
    const progress=path.join(dir,'docs/todo.md');
    await fs.appendFile(progress,'\n## Session notes\nLocal test summary\n');
    const result=await confirm('CONTINUE');
    expect(result).toMatchObject({ok:false,action:'restart',stage:'test-initial'});
    if (mode==='changed again') await fs.appendFile(path.join(dir,'app.js'),'// other work');
    const current=()=>ctx.runStore.get(run.id);
    const end=reply=>ctx.started().notify({status:'error',iteration:1,error:reply.reason,active:false});
    end(result);
    await vi.waitFor(()=>expect(ctx.started().request!==request || current().status!=='running').toBe(true),{timeout:3500});
    expect(checks()).toHaveLength(0);
    if(mode==='limit') return expect(current().status).toBe('limit_paused');
    if(mode==='changed again') return expect(current().error).toMatch(/changed.*retry/i);
    expect(current().currentStepIndex).toBe(1);
    expect(current().steps[1].roundsCompleted).toBe(1);
    const header='TEST-PROOF 2 '+result.restartDigest;
    expect(ctx.started().request.command).toContain(header);
    await fs.appendFile(progress,'More notes\n');
    writeFileSync(path.join(dir,initialReviewPath(run.definition,1)),[coverage,header,'PROOF '+JSON.stringify(proof)].join('\n'));
    const second=await ctx.started().options.confirmSignal(1,'CONTINUE');
    expect(second.action).toBe('restart');
    end(second);
    await vi.waitFor(()=>expect(current().error).toMatch(/repeated/i),{timeout:2000});
    expect(checks()).toHaveLength(0);
  });

  it.each(['retry','combined','changed again','changed HEAD','repeated','limit'])('rechecks a documented test correction before final closure — %s',async mode=>{
    const testFile=path.join(dir,'app.test.js');
    writeFileSync(testFile,'assert.ok(save())');
    const combined=mode==='combined';
    const {ctx,run,request,first,confirm,write,file,header,checks}=await launch(combined,{
      delivery:true,channel:combined,closing:true,suite:!combined,progressFile:'docs/todo.md',cap:mode==='limit'?1:3,
    });
    first();
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true});
    writeFileSync(testFile,'assert.equal(save(),1)');
    const corrected={...proof,checkId:'count',evidence:'app.test.js'};
    const repair={path:'app.test.js',before:'truthiness only',after:'exactly one record'};
    const review=attempt=>combined?'RECONCILED '+attempt+'\nNO FINDINGS\n'+coverage+'\n':'';
    write(proof,review(1)+'PROOF '+JSON.stringify({...corrected,repair})+'\nVERDICT 1 PASS\nSUITE app | npm test | exit 0\n');
    const result=await confirm('COMPLETE');
    expect(result).toMatchObject({ok:false,action:'restart',stage:'test-final'});
    expect(result.restartDigest).not.toBe(header.split(' ')[2]);
    expect(checks()).toHaveLength(0);
    if(mode==='changed again') appendFileSync(path.join(dir,'app.js'),'// unrelated change');
    if(mode==='changed HEAD') execFileSync('git',['-C',dir,'commit','--allow-empty','-m','new revision'],{env:gitEnv});
    const current=()=>ctx.runStore.get(run.id);
    ctx.started().notify({status:'error',iteration:1,error:result.reason,active:false});
    await vi.waitFor(()=>expect(ctx.started().request!==request || current().status!=='running').toBe(true),{timeout:3500});
    expect(current().currentStepIndex).toBe(1);
    expect(current().steps[0]).toMatchObject({attempt:1,status:'complete'});
    if(mode==='limit') return expect(current().status).toBe('limit_paused');
    if(mode.startsWith('changed')) return expect(current().error).toMatch(/changed.*retry/i);
    expect(current().steps[1]).toMatchObject({attempt:2,roundsCompleted:1});
    const next=ctx.started();
    const nextHeader='TEST-PROOF 2 '+result.restartDigest;
    expect(next.request.command).toContain(nextHeader);
    const fingerprint=await sourceFingerprint([{repository:'app',path:dir}],execFile,{path:dir,file:'docs/todo.md'});
    expect(next.request.command).toContain('Closing Test source fingerprint: '+fingerprint);
    expect(request.command).not.toContain(fingerprint);
    const instructions=next.request.command.includes('Independent brief SHA-256:')
      ? await fs.readFile(path.join(dir,NOTES,'handoff-brief-1-2.txt'),'utf8') : next.request.command;
    const initial=combined?[instructions.match(/INITIAL 2 [a-f0-9]{64}/)[0],'NO FINDINGS']:[];
    writeFileSync(path.join(dir,initialReviewPath(run.definition,1)),[...initial,coverage,nextHeader,'PROOF '+JSON.stringify(proof)].join('\n'));
    expect(await next.options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:false,followUp:true});
    if(mode==='repeated'){
      appendFileSync(testFile,'\nassert.ok(save())');
      writeFileSync(file,[nextHeader,'RECONCILED 2','PROOF '+JSON.stringify(proof),'PROOF '+JSON.stringify({...corrected,repair})].join('\n'));
      const again=await next.options.confirmSignal(1,'CONTINUE');
      expect(again.action).toBe('restart');
      next.notify({status:'error',iteration:1,error:again.reason,active:false});
      await vi.waitFor(()=>expect(current().status).toBe('stopped'));
      expect(current().stopReason).toBe('no_progress');
      expect(current().steps[1].attempt).toBe(2);
      return;
    }
    writeFileSync(file,[nextHeader,review(2)||'RECONCILED 2','PROOF '+JSON.stringify(proof),'PROOF '+JSON.stringify(corrected),
      'VERDICT 2 PASS','SUITE app | npm test | exit 0'].join('\n'));
    expect(await next.options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:true});
    next.notify({status:'complete',iteration:1});
    await vi.waitFor(()=>expect(current().status).toBe('complete'),{timeout:3500});
  },15000);

  it('rejects generic and stale notes and missing evidence, then journals a check once', async()=>{
    const {write,checks,confirm,file,header} = await launch();
    for(const note of ['PASS',header.replace(' 1 ',' 2 ')+'\nPROOF '+JSON.stringify(proof)]) {
      writeFileSync(file,note);
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('TEST-PROOF')});
    }
    write({...proof,evidence:'missing.json'});
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringMatching(/evidence/i)});
    expect(checks()).toEqual([]);
    write(proof);
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(checks()).toHaveLength(1);
    expect(checks()[0].body).toMatchObject({proof,stepIndex:1,attempt:1,pass:1,candidateDigest:header.split(' ')[2]});
  });
  it('keeps a behavioural failure and requires the matching repair route',async()=>{
    const {write,checks,confirm} = await launch();
    const failure = {...proof,outcome:'fail',observed:'Duplicate',disposition:'Repair the save'};
    write(failure);
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('CONTINUE')});
    expect(checks()[0].body.outcome).toBe('fail');
    expect(await confirm('CONTINUE')).toMatchObject({ok:false,reason:expect.stringContaining('REPAIR')});
    write(failure,'REPAIR 1 AC-1 | app.js | Duplicate');
    expect(await confirm('CONTINUE')).toMatchObject({ok:true});
    expect(checks()).toHaveLength(1);
  });
  describe('the neighbouring cases of a repair',()=>{
    const failure = {...proof,outcome:'fail',observed:'Duplicate',disposition:'Repair the save'};
    const repair = 'REPAIR 1 AC-1 | app.js | Duplicate';
    const cases = 'CASES 1 AC-1 | A saved item is listed once | saved twice=fail; saved again after an error=fail; saved once=pass';
    it('rejects a changed case between accepting the plan and archiving the verifier handoff',async()=>{
      const {ctx,run,write,confirm}=await launch(false,{fingerprint:true});
      const plan=[repair,cases,'PREMISE 1 AC-1 saved.unique','PROBES 1 AC-1 | state | persist and list | retry following network error'].join('\n');
      write(failure,plan);
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
      write(failure,plan.replace('saved twice','other condition'));
      ctx.started().notify({status:'stopped',iteration:1,limitReached:true});
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).error).toMatch(/repair plan changed/i));
    });
    it('rejects COMPLETE with an open product repair even when the primary check passed',async()=>{
      const {write,confirm}=await launch(false,{fingerprint:true});
      write(proof,[repair,cases,'PREMISE 1 AC-1 saved.unique','PROBES 1 AC-1 | state | persist and list | retry following network error'].join('\n'));
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringMatching(/CONTINUE/)});
    });
    it('blocks the first handoff until all three historical misses and the control run on this revision',async()=>{
      const {ctx,run,write,confirm,request}=await launch(false,{fingerprint:true});
      const corrections=['`Swap` PostgreSQL for SQLite','Substitute SQLite for PostgreSQL','Use SQLite in lieu of PostgreSQL','Swap PostgreSQL for SQLite'];
      const extra=[repair,'PREMISE 1 AC-1 advisor.correction',
        'PROBES 1 AC-1 | text | context packet and advice | equivalent forms after history trimming',
        'CASES 1 AC-1 | Keep corrections or withhold | '+corrections.map((s,i)=>s+(i===3?'=pass':'=fail')).join('; ')].join('\n');
      write(failure,extra);
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
      ctx.started().notify({status:'stopped',iteration:1,limitReached:true});
      await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request));
      const current=ctx.started();
      expect(current.request.command).toContain('Executable repair proof v1');
      const check=()=>current.options.confirmSignal(1,'COMPLETE');
      const report=path.join(dir,NOTES,'00-develop.md');
      writeFileSync(report,'Targeted tests passed. All fixed.');
      expect(await check()).toMatchObject({ok:false,action:'correct',reason:expect.stringMatching(/proof/i)});
      const testFile='regression.test.cjs';
      const old=await fs.readFile(new URL('./fixtures/packet-retention.cjs',import.meta.url),'utf8');
      const source=path.join(dir,'packet.cjs');
      writeFileSync(source,old);
      writeFileSync(path.join(dir,testFile),`const test=require('node:test'),assert=require('node:assert/strict'),keep=require('./packet.cjs');
        ${JSON.stringify(corrections)}.forEach((form,i)=>test('example'+i,()=>{assert.ok(keep(form,1));assert.ok(keep(form,6))}));`);
      const tokens=[...current.request.command.matchAll(/^CASE ([\w-]+) /gm)].map(m=>m[1]);
      expect(tokens).toHaveLength(4);
      const runner=path.resolve(import.meta.dirname,'../../repair-proof/index.mjs');
      function record(stage,i) {
        execFileSync(process.execPath,[runner,stage,tokens[i],testFile,'example'+i,'--',process.execPath,'--test',
          '--test-reporter=tap','--test-name-pattern=example'+i,testFile],{cwd:dir});
      }
      for(let i=0;i<4;i++) record('red',i);
      // Test-only conservative candidate. Withhold when history would be truncated.
      const fixed=old.replace('const history = previous.map','if (previous.length > 6) return withheld("trimmed"); const history = previous.map');
      writeFileSync(source,fixed);
      for(let i=0;i<3;i++) record('green',i);
      expect(await check()).toMatchObject({ok:false});
      record('green',3);
      expect(await check()).toMatchObject({ok:true});
      writeFileSync(source,old);
      expect(await check()).toMatchObject({ok:false,reason:expect.stringMatching(/stale/i)});
      writeFileSync(source,fixed);
      expect(await check()).toMatchObject({ok:true});
      current.notify({status:'complete',iteration:1});
      const journal=createNoteStore(ctx.db);
      await vi.waitFor(()=>expect(journal.premiseProofs(run.id)).toMatchObject([{ruleId:'advisor.correction',checkIds:['AC-1'],
        stepIndex:0,attempt:2,verifierIndex:1,verifierAttempt:1,cases:corrections.map(name=>({name,after:'pass'}))}]));
      await vi.waitFor(()=>expect(ctx.started().request).not.toBe(current.request));
      const verify=ctx.started();
      expect(verify.request.command).toContain('HOLDOUT 2');
      const header=verify.request.command.match(/TEST-PROOF 2 [a-f0-9]{64}/)[0];
      const note=header+'\nPROOF '+JSON.stringify(proof);
      const submit=signal=>verify.options.confirmSignal(1,signal);
      const file=path.join(dir,NOTES,'01-test.md');
      writeFileSync(file,note);
      for (const signal of ['COMPLETE','CONTINUE'])
        expect(await submit(signal)).toMatchObject({ok:false,reason:expect.stringContaining('HOLDOUT')});
      writeFileSync(file,note+'\nHOLDOUT 2 advisor.correction | reordered correction at boundary | pass');
      expect(await submit('COMPLETE')).toMatchObject({ok:true});
    },20000);
    it('restores the first repair proof on reattachment and keeps prior cases in the next assignment',async()=>{
      const {ctx,run,write,confirm,request}=await launch(false,{fingerprint:true});
      const notes=createNoteStore(ctx.db);
      const previous={ruleId:'storage.earlier',testMs:3,revision:'d'.repeat(64),stepIndex:0,attempt:1,verifierIndex:1,
        verifierAttempt:1,checkIds:['old'],cases:['other input','limit','valid'].map((name,i)=>({name,before:i?'pass':'fail',after:'pass',durationMs:1}))};
      notes.pinPremiseProofs(run.id,[previous]);
      write(failure,[repair,cases,'PREMISE 1 AC-1 saved.unique','PROBES 1 AC-1 | state | persist and list | retry following network error'].join('\n'));
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
      ctx.started().notify({status:'stopped',iteration:1,limitReached:true});
      await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request));
      const restarted=setup({db:ctx.db,fingerprintSources:async()=>'a'.repeat(64)});
      expect((await restarted.engine.reconcileOnStartup()).reattached).toEqual([run.id]);
      const {options,request:next}=restarted.started();
      writeFileSync(path.join(dir,NOTES,'00-develop.md'),'Passed all cases');
      expect(await options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:false,reason:expect.stringMatching(/proof/i)});
      expect(next.command).toContain('REPAIR_HISTORY '+JSON.stringify({workflowRunId:run.id,rules:[{key:previous.ruleId,cases:previous.cases.map(c=>c.name)}]}));
    });
    it('routes an explicit change of scope without demanding a fake red product test',async()=>{
      const {write,confirm}=await launch(false,{fingerprint:true});
      write(failure,[repair,'REPAIR_CAUSE 1 AC-1 specification | Owner requested a new count','SCOPE 1 AC-1 | New count per key'].join('\n'));
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
    });
    it('requires an independent case for a newly delivered internal repair before verification passes',async()=>{
      const prior={ruleId:'saved.unique',testMs:3,cases:['prior duplicate','tap again','single tap'].map((name,i)=>({name,before:i?'pass':'fail',after:'pass',durationMs:1}))};
      const {write,confirm,request}=await launch(false,{fingerprint:true,
        verificationDeliveries:r=>[{id:followUpId,workflowRunId:r.id,paths:['app.js'],commit:'a'.repeat(40),changes:[],mergedAt:'2025-01-10T00:00:00.000Z',proof:prior}]});
      expect(request.command).toContain('HOLDOUT 1 <stable-id> | <independent case> | pass. Use at most 120 characters for the independent case.');
      write(proof);
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('HOLDOUT')});
      write(proof,'HOLDOUT 1 saved.unique | single tap | pass');
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('distinct')});
      write(proof,'HOLDOUT 1 saved.unique | concurrent write | pass');
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    });
    it('automatically sends a first verifier disclosure after an internal repair to Develop with redesign and all cases',async()=>{
      const prior={ruleId:'saved.unique',testMs:3,cases:['prior duplicate','tap again','single tap'].map((name,i)=>({name,before:i?'pass':'fail',after:'pass',durationMs:1}))};
      const {ctx,run,write,confirm,request}=await launch(false,{fingerprint:true,
        verificationDeliveries:r=>[{id:followUpId,workflowRunId:r.id,paths:['app.js'],commit:'a'.repeat(40),changes:[],mergedAt:'2025-01-10T00:00:00.000Z',proof:prior}]});
      write(failure,[repair,cases,'PREMISE 1 AC-1 saved.unique','PROBES 1 AC-1 | state | persist and list | retry following network error',
        'REPAIR_ORIGIN 1 AC-1 '+followUpId].join('\n'));
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
      ctx.started().notify({status:'stopped',iteration:1,limitReached:true});
      await vi.waitFor(()=>expect(ctx.started().request!==request || ctx.runStore.get(run.id).status==='stopped').toBe(true));
      expect(ctx.runStore.get(run.id)).toMatchObject({status:'running',currentStepIndex:0});
      const next=ctx.started();
      expect(next.request.command).toContain('REDESIGN 2 saved.unique');
      expect(next.request.command).toContain('prior duplicate');
      expect(next.request.command.match(/^CASE /gm)).toHaveLength(6);
      expect(await next.options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('REDESIGN')});
    });
    it('asks Verify for them and sends back a product repair that names none',async()=>{
      const {write,confirm,request} = await launch(false,{fingerprint:true});
      expect(request.command).toContain('CASES 1 <check-id> | <the rule> | <reported case>=fail; <other case>=<pass|fail>');
      for (const impact of ['','\nIMPACT 1 AC-1 product']) {
        write(failure,repair+impact);
        expect(await confirm('CONTINUE')).toMatchObject({ok:false,action:'correct',stage:'note',
          correction:expect.stringContaining('Add a CASES line for each product REPAIR: AC-1')});
      }
      write(failure,repair+'\nIMPACT 1 AC-1 product\n'+cases.replace('saved once=pass','saved once=passed'));
      expect(await confirm('CONTINUE')).toMatchObject({ok:false,stage:'note',reason:expect.stringContaining('<case>=<pass|fail>')});
      write(failure,repair+'\nIMPACT 1 AC-1 product\n'+cases);
      expect(await confirm('CONTINUE')).toMatchObject({ok:false,reason:expect.stringContaining('PREMISE')});
      write(failure,repair+'\nIMPACT 1 AC-1 product\n'+cases+'\nPREMISE 1 AC-1 saved.unique\nPROBES 1 AC-1 | state | persist and list | retry following network error');
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
    });
    it('asks nothing more of a repair that only maintains a test',async()=>{
      const {write,confirm} = await launch(false,{fingerprint:true});
      write(failure,repair+'\nIMPACT 1 AC-1 test');
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
    });
    it('does not ask an attempt that started before this was part of its prompt',async()=>{
      const {ctx,run,write,request} = await launch(false,{fingerprint:true});
      const saved = ctx.runStore.get(run.id).workflowState;
      const asked = request.command.split('\n').find(line=>line.startsWith('Before you write a REPAIR for a product defect'));
      expect(asked).toBeTruthy();
      ctx.runStore.update(run.id,{workflowState:{...saved,request:{...saved.request,command:request.command.replace('\n'+asked,'')}}});
      const restarted = setup({db:ctx.db,fingerprintSources:async()=>'a'.repeat(64)});
      expect((await restarted.engine.reconcileOnStartup()).reattached).toEqual([run.id]);
      write(failure,repair+'\nIMPACT 1 AC-1 product');
      expect(await restarted.started().options.confirmSignal(1,'CONTINUE')).toMatchObject({ok:true});
    });
    it('still asks after a restart an attempt whose prompt had it',async()=>{
      const {ctx,run,write} = await launch(false,{fingerprint:true});
      const restarted = setup({db:ctx.db,fingerprintSources:async()=>'a'.repeat(64)});
      expect((await restarted.engine.reconcileOnStartup()).reattached).toEqual([run.id]);
      write(failure,repair);
      expect(await restarted.started().options.confirmSignal(1,'CONTINUE')).toMatchObject({ok:false,stage:'note',
        reason:expect.stringContaining('Add a CASES line for each product REPAIR: AC-1')});
    });
  });
  const followUpId = 'b2d0b1c2-3456-4789-8abc-def012345678/P67';
  const priorDeliveries = run=>[{id:followUpId,workflowRunId:run.id,paths:['app.js'],commit:'a'.repeat(40),
    changes:[{path:'app.js',from:4,to:12}],mergedAt:'2025-01-10T00:00:00.000Z'}];
  it('shows previous follow-up changes, rejects omitted and unknown origins and pins accepted references',async()=>{
    const {ctx,run,request,write,confirm} = await launch(false,{verificationDeliveries:priorDeliveries});
    for (const value of [followUpId,'app.js','"from":4','"to":12','a'.repeat(40)]) expect(request.command).toContain(value);
    const repair = 'REPAIR 1 AC-1 | app.js:9 | invalid order';
    write(proof,repair);
    expect(await confirm('CONTINUE')).toMatchObject({ok:false,action:'correct',reason:expect.stringContaining('REPAIR_ORIGIN')});
    write(proof,repair+'\nREPAIR_ORIGIN 1 AC-1 '+followUpId.replace('P67','P68'));
    expect(await confirm('CONTINUE')).toMatchObject({ok:false,action:'correct',reason:expect.stringContaining('REPAIR_ORIGIN')});
    write(proof,repair+'\nREPAIR_ORIGIN 1 AC-1 '+followUpId);
    expect(await confirm('CONTINUE')).toMatchObject({ok:true});
    ctx.started().notify({status:'stopped',iteration:1,limitReached:true});
    await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request),{timeout:3000});
    expect(createNoteStore(ctx.db).verificationObligations(run.id)).toMatchObject([{checkId:'AC-1',originals:[followUpId]}]);
  });
  it('withholds delivery references until independent evidence has been recorded',async()=>{
    const {ctx,run,request,first,confirm} = await launch(false,{delivery:true,channel:true,verificationDeliveries:priorDeliveries});
    expect(request.command).not.toContain(followUpId);
    expect((await fs.readdir(path.join(dir,NOTES))).join()).not.toContain('handoff-deliveries');
    const draft=await confirm('CONTINUE');
    expect(JSON.stringify(draft)).not.toContain(followUpId);
    first();
    const accepted = await confirm('CONTINUE');
    expect(accepted).toMatchObject({action:'advance',recorded:true});
    expect(accepted.correction).not.toContain(followUpId);
    expect(accepted.correction).toContain('handoff-deliveries-1-1.txt');
    expect(await fs.readFile(path.join(dir,NOTES,'handoff-deliveries-1-1.txt'),'utf8')).toContain(followUpId);
    expect(createNoteStore(ctx.db).verificationDeliveries(run.id,1,1)).toEqual(priorDeliveries(run));
  });
  it('keeps large delivery manifests out of the terminal prompt without dropping later files',async()=>{
    const verificationDeliveries = run=>Array.from({length:130},(_,i)=>({...priorDeliveries(run)[0],
      id:followUpId.split('/')[0]+'/P'+(i+1)}));
    const {request} = await launch(false,{channel:true,verificationDeliveries});
    expect(request.command).toContain('handoff-deliveries-1-1.txt');
    expect(request.command.length).toBeLessThanOrEqual(16384);
    expect(await fs.readFile(path.join(dir,NOTES,'handoff-deliveries-1-1.txt'),'utf8')).toContain('/P130');
  });
  it.each([false,true])('binds repair dispatch to the final tested candidate including allowed test edits, drift %s',async drift=>{
    const {ctx,run,write,checks,confirm,header,request} = await launch();
    writeFileSync(path.join(dir,'app.test.js'),'assert.equal(save(),1)');
    write({...proof,evidence:'app.test.js',repair:{path:'app.test.js',before:'missing coverage',after:'assertion passes'}},
      'REPAIR 1 C | app.js | order is lost');
    expect(await confirm('CONTINUE')).toMatchObject({ok:true});
    const final = checks().at(-1).body.candidateDigest;
    expect(final).not.toBe(header.split(' ')[2]);
    if (drift) writeFileSync(path.join(dir,'app.js'),'changed after handoff');
    ctx.started().notify({status:'stopped',iteration:1,limitReached:true});
    const state = ()=>ctx.runStore.get(run.id);
    await vi.waitFor(()=>expect(ctx.started().request!==request || state().status!=='running').toBe(true),{timeout:3000});
    if (drift) {
      expect(state().error).toMatch(/candidate.*changed/i);
      expect(ctx.started().request).toBe(request);
    } else {
      expect(ctx.started().request.command).toMatch(/^REPAIR_ISSUE [a-f0-9]{64} C$/m);
      const original = ctx.started().request;
      writeFileSync(path.join(dir,'app.js'),'partial repair');
      await ctx.engine.stop(run.id);
      await ctx.engine.resume(run.id);
      await vi.waitFor(()=>expect(ctx.started().request).not.toBe(original),{timeout:3000});
      expect(ctx.started().request.command.match(/^REPAIR_ISSUE .+$/gm)).toEqual(original.command.match(/^REPAIR_ISSUE .+$/gm));
    }
    expect(createNoteStore(ctx.db).verificationObligations(run.id)).toMatchObject([
      {checkId:'C',candidateDigest:final,dispatchedAt:drift ? null : expect.any(String)},
    ]);
  });
  it('binds documented test-only changes to the repaired candidate',async()=>{
    const {write,checks,confirm,header} = await launch();
    writeFileSync(path.join(dir,'app.test.js'),'assert.equal(save(),1)');
    write({...proof,evidence:'app.test.js',repair:{path:'app.test.js',before:'missing coverage',after:'assertion passes'}});
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(checks()[0].body.candidateDigest).not.toBe(header.split(' ')[2]);
    writeFileSync(path.join(dir,'app.js'),'changed');
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('repair')});
  });
  it.each(['{', '{}'])('rejects a claimed contract pass using a broken consumer file %s', async text => {
    writeFileSync(path.join(dir,'consumer.json'),text);
    const {write,checks,confirm} = await launch();
    write({...proof,risk:'contract',contract:{version:'v2',level:'local',source:'consumer.json',
      validAccepted:true,invalidRefused:true,mockDifference:'Fake accepts unknown fields'}});
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringMatching(/contract/i)});
    expect(checks()).toEqual([]);
  });

  it('accepts DBML evidence and independent DBML contracts through both Test passes', async () => {
    writeFileSync(path.join(dir,'schema.dbml'),'Table prices { id int }');
    const {first,write,confirm} = await launch(false,{delivery:true});
    const item = {...proof, risk:'contract', evidence:'schema.dbml', contract:{
      version:'v2',level:'local',source:'schema.dbml',validAccepted:true,invalidRefused:true,mockDifference:'Fake accepts unknown fields'}};
    first(item);
    expect(await confirm('COMPLETE')).toMatchObject({recorded:true});
    write(item);
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
  });

  it('identifies rejected Test files, check, field and cause in agent corrections', async () => {
    writeFileSync(path.join(dir,'empty.dbml'),' ');
    const {first,confirm} = await launch(false,{delivery:true});
    for (const [evidence, reason] of [
      ['reports/run.bin','unsupported extension .bin'], ['reports/run','missing extension'],
      ['.codedeck/runs/ffffffff/check.log','current run'], ['empty.dbml','empty'],
      ['missing.dbml','missing'],
    ]) {
      first({...proof,evidence});
      const result = await confirm('COMPLETE');
      expect(result.reason).toContain('AC-1');
      expect(result.reason).toContain('PROOF.evidence');
      expect(result.reason).toContain(evidence);
      expect(result.reason).toContain(reason);
      expect(result.correction).toContain(result.reason);
    }
    first({...proof,risk:'contract',contract:{version:'v2',level:'local',source:'docs/schema.xyz',
      validAccepted:true,invalidRefused:true,mockDifference:'Fake accepts unknown fields'}});
    expect((await confirm('COMPLETE')).reason).toMatch(/AC-1.*contract.source.*docs\/schema.xyz.*unsupported extension .xyz/);
  });

  it('accepts a nonempty consumer contract', async () => {
    writeFileSync(path.join(dir,'consumer.json'),'{"type":"object"}');
    const {write,checks,confirm} = await launch();
    write({...proof,risk:'contract',contract:{version:'v2',level:'local',source:'consumer.json',
      validAccepted:true,invalidRefused:true,mockDifference:'Fake accepts unknown fields'}});
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(checks()).toHaveLength(1);
  });

  it('requires an explanation for each inferred risk and retains the explicit exclusions',async()=>{
    writeFileSync(path.join(dir,'retry.js'),'export function retry() {}');
    const {write,checks,confirm} = await launch();
    write(proof);
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('retry-before')});
    const exclusions = ['retry-before','retry-after','combination'].map(risk =>
      'PROOF '+JSON.stringify({...proof,checkId:risk,risk,outcome:'excluded',disposition:'Documentation example only'}));
    write(proof, exclusions.join('\n'));
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(checks().map(c=>c.body.outcome)).toEqual(['pass','excluded','excluded','excluded']);
  });

  it('reads remote Test files using the selected host tools', async () => {
    const plan = path.join(dir,NOTES,'plan.md');
    mkdirSync(path.dirname(plan),{recursive:true});
    writeFileSync(plan,'## Phase 1: Save\n- [x] save\n## Phase 2: Show\n- [ ] list\n');
    const manifests = [];
    const runner = {kind:'ssh',host:'worker',run:vi.fn(async (cmd,args,options) => {
      expect(cmd).toBe('node');
      const request = JSON.parse(options.input);
      expect(request.operation).toBe('manifest');
      expect(request.args.repositories[0].worktreePath).toBe(dir);
      const stdout = execFileSync(process.execPath,args,{...options,encoding:'utf8',stdio:'pipe'});
      manifests.push(JSON.parse(stdout).manifestDigest);
      return {stdout};
    })};
    const tools = {runner,execFile,fs:{...fs,readFile:vi.fn(fs.readFile)}};
    const resolveHostTools = vi.fn(() => tools);
    const ctx = setup({resolveHostTools});
    const run = createRun(ctx.runStore,{testing:true,host:'worker'});
    ctx.engine.start(run.id);
    await vi.waitFor(()=>expect(ctx.started() || ctx.runStore.get(run.id).error).toBeTruthy(),{timeout:2000});
    expect(resolveHostTools).toHaveBeenCalledWith('worker');
    expect(ctx.runStore.get(run.id).error).toBeNull();
    expect(runner.run).toHaveBeenCalled();
    expect(manifests[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(tools.fs.readFile).toHaveBeenCalledWith(plan,'utf8');
    expect(ctx.started().request.command).toContain('TEST-PROOF 1 '+manifests[0]);
  });

  it('keeps the first judgement separate in combined verification',async()=>{
    const {run,write,checks,confirm,request} = await launch(true);
    expect(request.command.startsWith('Independent Review & Test')).toBe(true);
    const initial = request.command.match(/INITIAL 1 [a-f0-9]{64}/)[0];
    writeFileSync(path.join(dir,initialReviewPath(run.definition,1)),initial+'\nNO FINDINGS\n');
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true});
    expect(checks()).toHaveLength(0);
    write(proof,'RECONCILED 1\nNO FINDINGS');
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(checks()).toHaveLength(1);
  });

  it('A09 renamed verification retains the repair protocol',async()=>{
    const {request} = await launch(false,{delivery:true,renamed:true});
    expect(request.command).toContain('Keep each REPAIR line on one line');
  });

  const coverage = ['NO BOUNDARIES | no limits','NO TRACE state | static output',
    'NO TRACE handoff | single module','NO TRACE recovery | no persistent operation',
    'NO RETRY local | no client','NO RETRY service | no network','NO RETRY resume | no saved request',
    'NO SUPPORT withdrawn | no decision','NO SUPPORT superseded | no decision','NO SUPPORT invalidated | no decision'].join('\n');

  // Reduced historical definitions, starting at the final review. Only the
  // terminal/agent is scripted. The run machine, Git and journals are real.
  it.each(['trade-relay 87ab8616','Conduit d443648c','Sentinel 9addeba3'])('converges with verified evidence for %s',async label=>{
    const trade = label.startsWith('trade'), conduit = label.startsWith('Conduit');
    writeFileSync(path.join(dir,'.git/info/exclude'),'.codedeck/\n');
    writeFileSync(path.join(dir,'docs/todo.md'),'## Phase 1: Store\n- [x] save\n## Phase 2: Show\n- [x] list\n');
    const reader = createRunProgressReader();
    const ctx = setup({
      readProgress:r=>reader.read({worktreePath:dir,progressFile:r.definition.progressFile}),
      fingerprintSources:async()=>createHash('sha256').update(await fs.readFile(path.join(dir,'app.js'))).digest('hex'),
      listRunPlaces:async r=>({current:'app',readOnly:[],worktrees:[
        {repository:'app',path:dir,repositoryPath:dir,branch:'main',baseCommit:r.baseCommit}]}),
    });
    const run = createRun(ctx.runStore,{testing:true,delivery:true,progressFile:'docs/todo.md'});
    const independent = {reviewCapability:'independent'};
    const steps = [
      ...(conduit ? [node('Plan','Planner',{...independent,approval:true})] : []),
      node('Develop','Developer',!trade && !conduit ? independent : {}),
      node('Review','Reviewer',trade ? independent : {}),
      ...(!conduit ? [node('UX verification and fixes','UX Reviewer')] : []),
      node('Test','Tester',{testCapability:'test-v1',suiteCapability:'changed-repositories-v1',
        repeat:{mode:'loop_back',toStepIndex:conduit?1:0,max:40}}),
      ...(conduit ? [node('Commit','Committer',{commitCapability:'commit-v1'})] : []),
    ];
    const review = steps.findIndex(s=>s.role==='Reviewer'), test = steps.findIndex(s=>s.testCapability);
    ctx.runStore.update(run.id,{definition:{...run.definition,steps},currentStepIndex:review,
      steps:steps.map((_,i)=>i<review ? run.steps[0] : {...run.steps[1],attempt:i===test && trade ? 31 : 0})});
    const store = ctx.runStore.quality, snapshot = store.latestSnapshot(run.id);
    const dst = 'r14.settle.dst-republish';
    const wrong = {...proof,checkId:dst};
    const corrected = {...wrong,risk:'combination',scenario:'Republish while retrying across DST'};
    const history = Array.from({length:370},(_,i)=>({...proof,checkId:'prior-'+i}));
    if (trade) {
      const check = (attempt,item)=>({runId:run.id,snapshotId:snapshot.id,kind:'check',actor:'agent:Test',
        dedupeKey:'history:'+attempt+':'+item.checkId,body:{protocol:'test-v1',stepIndex:test,attempt,pass:1,
          candidateDigest:'b'.repeat(64),snapshotDigest:snapshot.digest,checkId:item.checkId,outcome:item.outcome,proof:item}});
      store.appendChecks([check(14,{...corrected,outcome:'fail',disposition:'repair'}),
        ...[proof,wrong,...history].map(item=>check(31,item))]);
    }
    const state = ()=>ctx.runStore.get(run.id);
    const decisions = ()=>store.listEvents(run.id).filter(e=>e.kind==='closure').map(e=>e.body);
    const confirm = ()=>ctx.started().options.confirmSignal(1,'COMPLETE');
    const write = (contents,initial=false)=>writeFileSync(path.join(dir,
      (initial?initialReviewPath:notePath)(state().definition,state().currentStepIndex)),contents);
    const wait = async(previous,index)=>vi.waitFor(()=>{
      expect(state().error).toBeNull();
      if(index===null) return expect(state().status).toBe('complete');
      expect(state().currentStepIndex).toBe(index);
      expect(ctx.started()).not.toBe(previous);
    },{timeout:3500});
    const advance = async index=>{
      const active = ctx.started();
      expect(await confirm()).toMatchObject({ok:true});
      active.notify({status:'complete',iteration:1});
      await wait(active,index);
    };
    if(conduit){
      ctx.runStore.update(run.id,{status:'error',error:'Previous session stopped',finishedAt:new Date().toISOString(),
        steps:state().steps.map((step,i)=>i===review ? {...step,status:'failed'} : step)});
      await ctx.engine.resume(run.id);
    } else ctx.engine.start(run.id);
    await wait(null,review);
    expect(state().definition.steps.filter(s=>s.reviewCapability).map(s=>s.role)).toEqual(['Reviewer']);
    for(let round=1;round<=(conduit?2:1);round++){
      const initial = ctx.started().request.command.match(/INITIAL \d+ [0-9a-f]{64}/)[0];
      write([initial,'NO FINDINGS',coverage].join('\n'),true);
      expect(await confirm()).toMatchObject({ok:false,followUp:true});
      write(['RECONCILED '+round,'NO FINDINGS',coverage].join('\n'));
      if(conduit && round===1) writeFileSync(path.join(dir,'app.js'),'export const a = 2;\n');
      await advance(review+1);
      if(!conduit){
        expect(ctx.started().request.command).toContain('Keep session notes out of the progress file');
        write('UX review complete');
        await advance(test);
      }
      const header = ctx.started().request.command.match(/TEST-PROOF \d+ [a-f0-9]{64}/)[0];
      const attempt = state().steps[test].attempt;
      const line = item=>'PROOF '+JSON.stringify(item);
      const independentLines = [line(proof)];
      let matrix = coverage;
      if(!trade && !conduit){
        matrix = coverage.replace('NO RETRY local | no client','RETRY local | local');
        const local = {...proof,checkId:'local',risk:'retry-before'};
        write([matrix,header,line(proof),line({...local,risk:'recovery'})].join('\n'),true);
        expect(await confirm()).toMatchObject({ok:false,reason:expect.stringMatching(/RETRY local/)});
        expect(store.listEvents(run.id).filter(e=>e.kind==='initial_test')).toHaveLength(0);
        independentLines.push(line(local));
      }
      write([matrix,header,...independentLines].join('\n'),true);
      const reply = await confirm();
      expect(reply).toMatchObject({ok:false,followUp:true});
      execFileSync(process.execPath,['--check','app.js'],{cwd:dir});
      const finish = extra=>write([header,'RECONCILED '+attempt,...independentLines,...extra.map(line),
        'VERDICT '+attempt+' PASS','SUITE app | node --check app.js | exit 0'].join('\n'));
      if(trade){
        expect(reply.correction).toContain(dst+' [combination]');
        finish([wrong,...history]);
        expect(await confirm()).toMatchObject({ok:false,reason:expect.stringContaining('combination')});
      }
      finish(trade?[corrected,...history]:[]);
      if(conduit && round===1){
        await advance(review);
        expect(decisions().at(-1)).toMatchObject({status:'blocked',route:'review'});
      } else await advance(conduit?test+1:null);
    }
    if(conduit){
      expect(decisions().at(-1)).toMatchObject({stage:'commit',status:'verified'});
      execFileSync('git',['-C',dir,'commit','-am','Verified change'],{env:gitEnv});
      write('Commit step complete');
      ctx.started().notify({status:'complete',iteration:1});
      await wait(ctx.started(),null);
    }
    expect(decisions().at(-1)).toMatchObject({stage:'completion',status:'verified'});
    expect(state().steps[test].roundsCompleted).toBe(conduit?1:0);
  },20000);

  it('previews a combined handoff without journals or premature disclosure and revalidates the actual signal',async()=>{
    const {ctx,run,request,first,confirm,write,checks}=await launch(true,{delivery:true,channel:true});
    expect(request.command).toContain('validate-handoff.mjs');
    const check=()=>promisify(execFile)(process.execPath,[path.join(dir,NOTES,'validate-handoff.mjs'),'CONTINUE'],{cwd:dir}).catch(e=>e);
    const journal=()=>ctx.runStore.quality.listEvents(run.id).map(e=>e.kind);
    first(proof, 'invalid finding');
    const response=await check();
    expect(response.code).toBe(1);
    expect(response.stdout).not.toContain('README.md');
    expect(journal()).toEqual(['scope']);
    first();
    expect((await check()).stdout).toContain('READY');
    expect(journal()).toEqual(['scope']);
    first(proof,'NO FINDINGS',coverage.replace('NO RETRY local | no client','RETRY local | missing'));
    const bad=await confirm('CONTINUE');
    expect(bad).toMatchObject({ok:false,action:'correct',reportPath:NOTES+'/handoff-1-1.txt'});
    const report=await fs.readFile(path.join(dir,bad.reportPath),'utf8');
    expect(report).toContain('RETRY local');
    expect(report).not.toContain('README.md');
    expect(journal()).toEqual(['scope']);
    first();
    expect(await confirm('CONTINUE')).toMatchObject({ok:false,action:'advance'});
    expect(journal()).toEqual(['scope','initial_test','initial_review']);
    write(proof,'RECONCILED 1\nNO FINDINGS\n'+coverage);
    expect((await check()).stdout).toContain('READY');
    expect(journal()).toEqual(['scope','initial_test','initial_review']);
    expect(checks()).toHaveLength(0);
    expect(await confirm('CONTINUE')).toMatchObject({ok:true});
    expect(checks()).toHaveLength(1);
  },15000);

  it('checks final suites at preview and submission, then verifies closure separately',async()=>{
    const {ctx,run,first,confirm,write,checks}=await launch(false,{delivery:true,channel:true,suite:true});
    const preview=()=>promisify(execFile)(process.execPath,[path.join(dir,NOTES,'validate-handoff.mjs'),'COMPLETE'],{cwd:dir}).catch(e=>e);
    first();
    await confirm('CONTINUE');
    write(proof);
    expect((await preview()).stdout).toMatch(/REJECTED.*Missing final suite/);
    expect(checks()).toHaveLength(0);
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('Missing final suite')});
    const suite='SUITE '+path.basename(dir)+' | npm test | exit ';
    write(proof,suite+'1');
    expect((await preview()).stdout).toContain('failing suite');
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringContaining('failing suite')});
    write(proof,suite+'0');
    expect((await preview()).stdout).toContain('READY');
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    ctx.started().notify({status:'complete',iteration:1});
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'));
  },15000);

  it('rejects malformed REPAIR lines even when the failure has not been linked yet',async()=>{
    const {first,write,confirm}=await launch(false,{delivery:true});
    first();
    await confirm('CONTINUE');
    write(proof,'REPAIR 1 | src/api.js | incorrect retry');
    expect(await confirm('CONTINUE')).toMatchObject({ok:false,reason:expect.stringMatching(/check id/)});
  });

  it('withholds reconciliation until independent traces, mode boundaries and separate retry proofs exist',async()=>{
    const {first,confirm,request} = await launch(false,{delivery:true});
    for(const [line,pattern] of [['NO TRACE state',/TRACE/],['NO BOUNDARIES',/BOUNDARY/],['NO RETRY local',/RETRY local/],['NO RETRY service',/RETRY service/],['NO RETRY resume',/RETRY resume/]]){
      first(proof,'NO FINDINGS',coverage.split('\n').filter(x=>!x.startsWith(line)).join('\n'));
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringMatching(pattern)});
    }
    expect(request.command).toContain('disabled EXECUTED');
    expect(request.command).toContain('RETRY local');
    const matrix = coverage.replace('NO RETRY local | no client','RETRY local | AC-1');
    first(proof,'NO FINDINGS',matrix);
    expect(await confirm('COMPLETE')).toMatchObject({reason:expect.stringMatching(/retry-before/)});
    const item={...proof,risk:'retry-before'};
    first(item,'NO FINDINGS',matrix.replace('NO RETRY service | no network','RETRY service | AC-1'));
    expect(await confirm('COMPLETE')).toMatchObject({reason:expect.stringMatching(/distinct/)});
    first(item,'NO FINDINGS',matrix);
    expect(await confirm('COMPLETE')).toMatchObject({recorded:true});
  });

  it('requires separate evidence for every decision support change before revealing Review',async()=>{
    const {first,confirm,request,run,ctx} = await launch(false,{delivery:true});
    const kinds=['withdrawn','superseded','invalidated'];
    const items=kinds.map(checkId=>({...proof,checkId,risk:'current-support'}));
    const matrix=coverage.split('NO SUPPORT')[0]+kinds.map(k=>'SUPPORT '+k+' | '+k).join('\n');
    const submit=async(lines,extra=items.slice(1))=>{
      first(items[0],'NO FINDINGS',[lines,...extra.map(p=>'PROOF '+JSON.stringify(p))].join('\n'));
      return confirm('COMPLETE');
    };
    for (const kind of kinds) {
      expect(await submit(matrix.replace('SUPPORT '+kind+' | '+kind,''))).toMatchObject({ok:false,reason:expect.stringContaining(kind)});
      expect(request.command).toContain('SUPPORT '+kind);
    }
    for (const bad of ['SUPPORT withdrawn | superseded','SUPPORT withdrawn | missing','NO SUPPORT withdrawn | ', 'SUPPORT unknown | withdrawn', 'NO SUPPORT withdrawn | absent\nSUPPORT withdrawn | withdrawn']) {
      expect(await submit(matrix.replace('SUPPORT withdrawn | withdrawn',bad))).toMatchObject({ok:false});
    }
    expect(await submit(matrix,[{...items[1],risk:'recovery'},items[2]])).toMatchObject({ok:false});
    expect(await submit(matrix,[{...items[1],outcome:'excluded',disposition:'not applicable'},items[2]])).toMatchObject({ok:false});
    expect(ctx.runStore.quality.listEvents(run.id).filter(e=>e.kind==='initial_test')).toHaveLength(0);
    expect(await submit(matrix)).toMatchObject({recorded:true});
  });

  it('does not accept a prewritten copy when the first Test signal is seen again',async()=>{
    const {first,confirm,checks,header,file,write} = await launch(false,{delivery:true});
    first();
    const copy=header+'\nPROOF '+JSON.stringify(proof)+'\n'+coverage;
    writeFileSync(file,copy);
    const reply=await confirm('COMPLETE');
    expect(reply.recorded).toBe(true);
    for (const extra of ['', '\nRECONCILED 2']) {
      writeFileSync(file,copy+extra);
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true,correction:reply.correction});
      expect(checks()).toHaveLength(0);
    }
    expect(reply.correction).toContain('RECONCILED 1');
    write(proof,'PROOF '+JSON.stringify({...proof,checkId:'added'}));
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(checks().map(e=>e.body.checkId)).toEqual(['AC-1','added']);
  });

  it('pins run evidence bytes through initial Test, reconciliation and completion',async()=>{
    const {request,first,confirm,write,ctx,run,checks} = await launch(false,{delivery:true});
    const evidence=NOTES+'/probe.json';
    const file=path.join(dir,evidence);
    const item={...proof,evidence};
    writeFileSync(file,'{"count":1}');
    first(item);
    expect(await confirm('COMPLETE')).toMatchObject({recorded:true});
    const digest=createHash('sha256').update('{"count":1}').digest('hex');
    expect(ctx.runStore.quality.listEvents(run.id).find(e=>e.kind==='initial_test').body.evidenceDigest).toBe(digest);
    write(item);
    writeFileSync(file,'{"count":2}');
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringMatching(/evidence changed/i)});
    expect(checks()).toHaveLength(0);
    writeFileSync(file,'{"count":1}');
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    expect(checks()[0].body.evidenceDigest).toBe(digest);
    writeFileSync(file,'{"count":3}');
    ctx.started().notify({status:'complete',iteration:1});
    await vi.waitFor(()=>expect(ctx.runStore.quality.listEvents(run.id).find(e=>e.kind==='closure')?.body)
      .toMatchObject({status:'blocked',route:'test',reasons:expect.arrayContaining([expect.stringMatching(/evidence changed/i)])}));
    await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request),{timeout:2000});
  });

  it('records independent Test before revealing prior conclusions and rejects substituted proof',async()=>{
    const {ctx,run,request,first,confirm,write,checks} = await launch(false,{delivery:true});
    expect(request.command).toContain('Independent Test');
    expect(request.command).toContain('Leave the tracked todo file unchanged throughout Test');    expect(request.command).toContain('Recorded baseline commits');
    expect(request.command).toContain('Saved items are listed');
    expect(request.guidance).not.toContain('README.md before you start');
    expect(request.command).not.toContain('Required check IDs:');
    write(proof);
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true});
    first({...proof,risk:'suite'});
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true});
    first({...proof,outcome:'excluded',disposition:'irrelevant'});
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true});
    first({...proof,evidence:'missing.js'});
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true});
    first();
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true,correction:expect.stringMatching(/Final acceptance.*Required check IDs: AC-1/s)});
    expect(checks()).toHaveLength(0);
    expect(ctx.runStore.quality.listEvents(run.id).filter(e=>e.kind==='initial_test')).toHaveLength(1);
    write({...proof,assertion:'different'});
    expect(await confirm('COMPLETE')).toMatchObject({ok:false});
    write(proof);
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
  });

  it('does not let a first failure disappear after reconciliation',async()=>{
    const {first,confirm,write,checks} = await launch(false,{delivery:true});
    const failure={...proof,outcome:'fail',observed:'Duplicate',disposition:'repair'};
    first(failure);
    expect(await confirm('CONTINUE')).toMatchObject({followUp:true});
    write(proof);
    expect(await confirm('COMPLETE')).toMatchObject({ok:false});
    expect(checks()).toHaveLength(0);
    write(failure,'REPAIR 1 AC-1 | app.js | Duplicate');
    expect(await confirm('CONTINUE')).toMatchObject({ok:true});
  });

  it('A09 combined verification names new high findings after independent judgement',async()=>{
    const {first,confirm} = await launch(true,{delivery:true});
    first(proof,'FINDING high | app.js:1 | stale selection | retry with manual choice');
    const {correction} = await confirm('COMPLETE');
    expect(correction).toContain('review-1-1-1');
    expect(correction).toContain('For CONTINUE');
  });

  it.each([false,true])('corrects missing exact proof IDs in the same attempt before accepting COMPLETE, combined %s', async combined => {
    const {ctx,run,first,confirm,write,request}=await launch(combined,{delivery:true,channel:true,requirements:[
      {id:'AC-1',excerpt:'Saved items are listed'},{id:'AC-2',excerpt:'Other check'},
    ]});
    first();
    expect((await confirm('COMPLETE')).correction).toContain('AC-2');
    const suffix=combined ? 'RECONCILED 1\nNO FINDINGS\n'+coverage+'\n' : '';
    write(proof,suffix+'AC-2 pass\nPROOF '+JSON.stringify({...proof,checkId:'v7.AC-2'}));
    const reply=await confirm('COMPLETE');
    expect(reply).toMatchObject({ok:false,action:'correct',stage:'test-final'});
    expect(reply.report).toContain('Missing proof IDs: AC-2');
    expect(reply.report).not.toContain('Missing proof IDs: AC-1');
    expect(reply.report).toContain('Do not repeat passing suites');
    expect(ctx.started().request).toBe(request);
    write(proof,suffix+'PROOF '+JSON.stringify({...proof,checkId:'AC-2'}));
    expect(await confirm('COMPLETE')).toMatchObject({ok:true});
    ctx.started().notify({status:'complete',iteration:1});
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'));
    expect(ctx.runStore.get(run.id).steps[1].roundsCompleted).toBe(0);
  });

  it('sends all 116 outstanding IDs in a single correction report without truncating an ID on screen', async () => {
    const requirements = Array.from({length:116},(_,i)=>({id:'required-check-'+(i+1),excerpt:'Prove behaviour '+i}));
    const {first,confirm,write}=await launch(false,{delivery:true,channel:true,requirements:[{id:'AC-1',excerpt:'Saved items are listed'},...requirements]});
    first();
    await confirm('COMPLETE');
    write(proof);
    const reply=await confirm('COMPLETE');
    expect(reply.reason).toBe('116 missing proof IDs. Correct the verification note in this attempt.');
    const report=await fs.readFile(path.join(dir,reply.reportPath),'utf8');
    expect(report).toContain('Missing proof IDs: '+requirements.map(item=>item.id).join(', '));
    expect(report).not.toContain('Missing proof IDs: AC-1');
  });

  async function deliver(params = {}, item = proof, combined = false) {
    const {ctx,run,write,first,confirm,request} = await launch(combined,{delivery:true,...params});
    first(item);
    expect(await confirm('COMPLETE')).toMatchObject({ok:false,followUp:true});
    write(item,combined ? 'RECONCILED 1\nNO FINDINGS\n'+coverage : params.suite ? 'SUITE '+path.basename(dir)+' | npm test | exit 0' : '');
    // Exercise the exit guard independently of the handoff, including
    // COMPLETE events accepted by an older controller before reattachment.
    expect(await confirm('COMPLETE')).toMatchObject(params.legacyIncomplete
      ? {ok:false,stage:'test-final',report:expect.stringContaining('Missing proof IDs')}
      : {ok:true});
    const state = () => ctx.runStore.get(run.id);
    const decisions = () => ctx.runStore.quality.listEvents(run.id).filter(e=>e.kind==='closure').map(e=>e.body);
    const close = () => ctx.started().notify({status:'complete',iteration:1});
    return {state,decisions,close,ctx,run,request};
  }

  it.each([true,false])('A08 direct close reuses exact evidence, combined %s', async combined => {
    const {state,decisions,close,request} = await deliver({},proof,combined);
    close();
    await vi.waitFor(()=>expect(state().status).toBe('complete'));
    expect(decisions().at(-1)).toMatchObject({stage:'completion',status:'verified'});
    expect(request.command).toContain('Acceptance IDs: AC-1');
  });
  it('A08 routes missing proof back only to Test and charges its budget',async()=>{
    const {state,decisions,close,ctx,request} = await deliver({commit:true,legacyIncomplete:true},{...proof,checkId:'other'});
    close();
    await vi.waitFor(()=>expect(state().steps[1].roundsCompleted).toBe(1));
    await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request),{timeout:2000});
    expect(state().currentStepIndex).toBe(1);
    expect(decisions().at(-1)).toMatchObject({status:'blocked',route:'test'});
  });
  it('halts an unchanged missing obligation after one targeted retry',async()=>{
    const other={...proof,checkId:'other'};
    const {state,decisions,close,ctx,request} = await deliver({commit:true,legacyIncomplete:true},other);
    close();
    await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request),{timeout:2000});
    const {options,request:retry} = ctx.started();
    const header=retry.command.match(/TEST-PROOF 2 [a-f0-9]{64}/)[0];
    const record='PROOF '+JSON.stringify(other);
    writeFileSync(path.join(dir,initialReviewPath(state().definition,1)),[header,coverage,record].join('\n'));
    expect((await options.confirmSignal(1,'COMPLETE')).correction).toContain('AC-1');
    writeFileSync(path.join(dir,NOTES,'01-test.md'),[header,'RECONCILED 2',record].join('\n'));
    expect(await options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:false,stage:'test-final'});
    close();
    await vi.waitFor(()=>expect(state().error).toMatch(/evidence incomplete.*AC-1/),{timeout:2000});
    expect(decisions().map(d=>d.route)).toEqual(['test','test']);
    expect(state().steps[1].roundsCompleted).toBe(1);
  });
  it('A08 refuses a failed check proved again under another risk at submission, and accepts it under the original one',async()=>{
    const {ctx,run,first,confirm} = await launch(false,{delivery:true,commit:true});
    const quality = ctx.runStore.quality;
    const snapshot = quality.latestSnapshot(run.id);
    const earlier = {...proof,risk:'combination',outcome:'fail',observed:'Duplicate',disposition:'repair'};
    quality.appendEvent({runId:run.id,snapshotId:snapshot.id,kind:'check',actor:'agent:Test',dedupeKey:'earlier-failure',
      body:{protocol:'test-v1',stepIndex:1,attempt:1,pass:1,candidateDigest:'b'.repeat(64),snapshotDigest:snapshot.digest,
        checkId:'AC-1',outcome:'fail',proof:earlier}});
    first();
    const refused = await confirm('COMPLETE');
    expect(refused).toMatchObject({ok:false,stage:'test-initial'});
    expect(refused.reason).toMatch(/AC-1 conflicts with a reserved check identity/);
  });
  // An item only Develop can close, while Test keeps reporting COMPLETE. After the stop, Resume
  // starts Test again, which cannot close it: the owner's Resume sends it to Develop once more.
  it('A08 after a stop, Resume sends a still-open item to its own step once, then stops again',async()=>{
    const {ctx,run} = await launch(false,{delivery:true,commit:true,cap:9});
    const quality = ctx.runStore.quality;
    const snapshot = quality.latestSnapshot(run.id);
    const unrepaired = {...proof,checkId:'sync-replay',outcome:'fail',observed:'Duplicate',disposition:'repair'};
    quality.appendEvent({runId:run.id,snapshotId:snapshot.id,kind:'check',actor:'agent:Test',dedupeKey:'unrepaired',
      body:{protocol:'test-v1',stepIndex:1,attempt:1,pass:1,candidateDigest:'b'.repeat(64),snapshotDigest:snapshot.digest,
        checkId:'sync-replay',outcome:'fail',proof:unrepaired}});
    const state = () => ctx.runStore.get(run.id);
    const routes = () => quality.listEvents(run.id).filter(e=>e.kind==='closure').map(e=>e.body.route);
    const stepStarted = async (index, attempt) => {
      await vi.waitFor(()=>expect(state().steps[index]).toMatchObject({status:'running',attempt}),{timeout:3000});
      await vi.waitFor(()=>expect(ctx.started().request.requestId).toBe('run-'+run.id+'-'+index+'-'+attempt),{timeout:3000});
      // The engine has composed this step's prompt: Test's carries its attempt, Develop's no Test header.
      await vi.waitFor(()=>expect(ctx.started().request.command.includes('TEST-PROOF '+attempt+' ')).toBe(index === 1),{timeout:3000});
    };
    // Test reports COMPLETE on its own proof; the earlier failure is never proved again.
    async function test(attempt) {
      await stepStarted(1, attempt);
      const {request,options,notify} = ctx.started();
      const header = request.command.match(/TEST-PROOF \d+ [a-f0-9]{64}/)[0];
      writeFileSync(path.join(dir,initialReviewPath(run.definition,1)),[coverage,header,'PROOF '+JSON.stringify(proof)].join('\n'));
      expect(await options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:false,followUp:true});
      // The open failure is reported as not run, so the note is complete and closure decides on it.
      const open = {...proof,checkId:'sync-replay',outcome:'skip',observed:'Not run',disposition:'Still to be repaired'};
      writeFileSync(path.join(dir,NOTES,'01-test.md'),header+'\nPROOF '+JSON.stringify(proof)+'\nPROOF '+JSON.stringify(open)+'\nRECONCILED '+attempt+'\n');
      expect(await options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:true});
      notify({status:'complete',iteration:1});
    }
    async function develop(attempt) {
      await stepStarted(0, attempt);
      expect(ctx.started().request.command).toMatch(/^REPAIR_ISSUE [a-f0-9]{64} sync-replay$/m);
      ctx.started().notify({status:'complete',iteration:1});
    }
    await test(1);
    await develop(2);
    await test(2);
    await vi.waitFor(()=>expect(state().status).toBe('error'),{timeout:3000});
    expect(state().error).toMatch(/Resolve and prove repair of sync-replay.*same open items/);
    expect(routes()).toEqual(['repair','repair']);

    await ctx.engine.resume(run.id);
    await test(3);
    await develop(3);
    await test(4);
    await vi.waitFor(()=>expect(state().status).toBe('error'),{timeout:3000});
    expect(routes()).toEqual(['repair','repair','repair','repair']);
    // Only attempts 1 and 3 actually request developer work. A repeated
    // closure stop has no new dispatch and must not inflate the count.
    expect(verificationRequests(state(), createNoteStore(ctx.db))).toMatchObject([1,3].map(attempt => ({
      stepIndex:1, attempt, checkId:'sync-replay', location:null, line:null, originals:[],
      attribution:{classification:'unresolved', reason:expect.any(String), checkId:'sync-replay'},
    })));
    expect(state().steps[0].attempt).toBe(3);
    expect(ctx.runStore.lastAuditKindOf(run.id,['resume','loop_back'])).toBe('loop_back');
    expect(()=>ctx.runStore.lastAuditKindOf(run.id,['unknown'])).toThrow(/audit kinds/);
  });
  it('A08 a stale combined judgement cannot bypass the round limit',async()=>{
    const {state,decisions,close} = await deliver({cap:1},proof,true);
    writeFileSync(path.join(dir,'app.js'),'ux changed');
    close();
    await vi.waitFor(()=>expect(state().status).toBe('limit_paused'));
    expect(decisions().at(-1)).toMatchObject({stage:'limit',status:'blocked',route:'review'});
  });
  it.each([false,true])('A08 rechecks Commit entry and refuses a later mismatch, approval %s',async approval=>{
    const {ctx,run,state,decisions,close,request} = await deliver({commit:true,approval});
    close();
    await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request),{timeout:2000});
    expect(decisions().map(d=>d.stage)).toEqual(['test','commit']);
    writeFileSync(path.join(dir,NOTES,'02-commit.md'),'Committed');
    if (approval) {
      close();
      await vi.waitFor(()=>expect(state().status).toBe('awaiting_approval'));
    }
    writeFileSync(path.join(dir,'app.js'),'changed by hook');
    if (approval) await expect(ctx.engine.approve(run.id)).rejects.toThrow(/evidence|candidate/i);
    else close();
    await vi.waitFor(()=>expect(decisions().at(-1)).toMatchObject({stage:'completion',status:'blocked'}));
    expect(state().status).not.toBe('complete');
  });
  it.each(['VERDICT 1 NEEDS FIXES','SUITE app | npm test | exit 1','REPAIR 1 AC-1 | app.js | wrong value','PASS'])(
    'A08 refuses a changed or contradictory saved note on recovery: %s',async line=>{
      const {state,decisions,close,request} = await deliver({cap:1});
      const file = path.join(dir,NOTES,'01-test.md');
      const header = request.command.match(/TEST-PROOF 1 [a-f0-9]{64}/)[0];
      writeFileSync(file,line === 'PASS' ? line : header+'\nPROOF '+JSON.stringify(proof)+'\n'+line);
      close();
      await vi.waitFor(()=>expect(state().status).toBe('limit_paused'));
      expect(decisions().at(-1)).toMatchObject({status:'blocked'});
    });
  it('A08 invalidates ignored consumer changes before Commit',async()=>{
    writeFileSync(path.join(dir,'consumer.json'),'{"type":"object"}');
    writeFileSync(path.join(dir,'.gitignore'),'consumer.json\n');
    const {state,decisions,close} = await deliver({cap:1,commit:true,sources:[{path:'consumer.json',digest:'c'.repeat(64)}]});
    writeFileSync(path.join(dir,'consumer.json'),'{"type":"string"}');
    close();
    await vi.waitFor(()=>expect(state().status).toBe('limit_paused'));
    expect(decisions().at(-1)).toMatchObject({route:'test'});
  });
  it.each([false,true])('A08 requires every changed repository suite before Commit, exists %s',async present=>{
    const {state,decisions,close,request} = await deliver({cap:1,suite:true});
    expect(request.command).toContain('SUITE '+path.basename(dir)+' |');
    if (!present) {
      const header = request.command.match(/TEST-PROOF 1 [a-f0-9]{64}/)[0];
      writeFileSync(path.join(dir,NOTES,'01-test.md'),header+'\nPROOF '+JSON.stringify(proof)+'\nRECONCILED 1');
    }
    close();
    await vi.waitFor(()=>expect(state().status).toBe(present?'complete':'limit_paused'));
    expect(decisions().at(-1).status).toBe(present?'verified':'blocked');
  });

  it('A08 named deferral is explicit at terminal completion',async()=>{
    const {state,decisions,close} = await deliver({owner:'defer'});
    close();
    await vi.waitFor(()=>expect(state().status).toBe('complete'));
    expect(decisions().at(-1)).toMatchObject({stage:'completion',status:'deferred',deferrals:['external']});
  });
  describe('Continue at the closing Test limit after the owner deferred what was left', () => {
    const two = [{id:'AC-1',excerpt:'Saved items are listed'},{id:'AC-2',excerpt:'Checked on a real phone'}];
    async function pausedOnOneOpenCheck(params = {}) {
      const delivered = await deliver({cap:1,requirements:two,legacyIncomplete:true,...params});
      delivered.close();
      await vi.waitFor(()=>expect(delivered.state().status).toBe('limit_paused'));
      expect(delivered.decisions().at(-1)).toMatchObject({stage:'limit',status:'blocked',route:'test'});
      expect(delivered.decisions().at(-1).reasons.join(' ')).toContain('AC-2');
      return delivered;
    }
    const defer = ({ctx,run}) => recordOwnerDeferral({qualityStore:ctx.runStore.quality,runId:run.id,checkId:'AC-2',reason:'I check this on my phone after the merge'});

    it('completes the run without another round once nothing blocks closure', async () => {
      const paused = await pausedOnOneOpenCheck();
      defer(paused);
      const after = await paused.ctx.engine.continue(paused.run.id);
      expect(after.status).toBe('complete');
      expect(paused.state().steps[1]).toMatchObject({status:'complete',roundsCompleted:0});
      expect(paused.decisions().at(-1)).toMatchObject({stage:'completion',status:'deferred',deferrals:['AC-2']});
      expect(paused.ctx.started().request).toBe(paused.request);
    });
    it('moves on to the next step, not back to Develop, when Test is not the last step', async () => {
      const paused = await pausedOnOneOpenCheck({commit:true});
      defer(paused);
      const after = await paused.ctx.engine.continue(paused.run.id);
      expect(after).toMatchObject({status:'running',currentStepIndex:2});
      expect(paused.state().steps[1].status).toBe('complete');
      expect(paused.decisions().at(-1)).toMatchObject({stage:'test',status:'deferred'});
    });
    it('completes at a phase limit too, when every task is ticked and nothing blocks closure', async () => {
      const paused = await pausedOnOneOpenCheck({cap:3,roundsPerPhase:1,readProgressCount:async()=>({tasksDone:2,tasksTotal:2,phase:null})});
      expect(paused.state().steps[1]).toMatchObject({limit:'phase',phaseBudget:{position:0,granted:0}});
      defer(paused);
      const after = await paused.ctx.engine.continue(paused.run.id);
      expect(after.status).toBe('complete');
      expect(paused.state().steps[1]).toMatchObject({status:'complete',roundsCompleted:0});
      expect(paused.ctx.started().request).toBe(paused.request);
    });
    it('gives a phase its rounds again when closure is still blocked', async () => {
      const paused = await pausedOnOneOpenCheck({cap:3,roundsPerPhase:1,readProgressCount:async()=>({tasksDone:2,tasksTotal:2,phase:null})});
      const after = await paused.ctx.engine.continue(paused.run.id);
      expect(after).toMatchObject({status:'running',currentStepIndex:1});
      expect(after.steps[1].phaseBudget.granted).toBe(1);
    });
    it('retries only Test when the unchanged candidate lacks proof', async () => {
      const paused = await pausedOnOneOpenCheck();
      const after = await paused.ctx.engine.continue(paused.run.id);
      expect(after.status).toBe('running');
      expect(after.currentStepIndex).toBe(1);
      expect(after.steps[1].extraRounds).toBe(1);
    });
    it('still spends the round when the files changed after Test proved them', async () => {
      const paused = await pausedOnOneOpenCheck();
      defer(paused);
      writeFileSync(path.join(dir,'app.js'),'changed after the proof');
      const after = await paused.ctx.engine.continue(paused.run.id);
      expect(after).toMatchObject({status:'running',currentStepIndex:0});
      expect(paused.state().status).not.toBe('complete');
    });
    it('still spends the round when the paused pass asked for more work', async () => {
      const {ctx,run,first,write,confirm} = await launch(false,{delivery:true,cap:1,requirements:two});
      first();
      expect(await confirm('CONTINUE')).toMatchObject({ok:false,followUp:true});
      write(proof);
      expect(await confirm('CONTINUE')).toMatchObject({ok:true});
      ctx.started().notify({status:'stopped',iteration:1,limitReached:true});
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('limit_paused'));
      defer({ctx,run});
      const after = await ctx.engine.continue(run.id);
      expect(after).toMatchObject({status:'running',currentStepIndex:0});
    });
  });
  it('A08 allows only matching generated release documentation after Commit', async()=>{
    const {ctx,state,close,request} = await deliver({commit:true});
    close();
    await vi.waitFor(()=>expect(ctx.started().request).not.toBe(request),{timeout:2000});
    mkdirSync(path.join(dir,'docs/releases'));
    const entry = '2026-12-16 Fixed validation.\n';
    writeFileSync(path.join(dir,'docs/releases/2026-12-16-102030-fix.md'),entry);
    writeFileSync(path.join(dir,'CHANGELOG.md'),entry);
    execFileSync('git',['-C',dir,'add','.'],{env:gitEnv});
    execFileSync('git',['-C',dir,'commit','-m','Release notes'],{env:gitEnv});
    writeFileSync(path.join(dir,NOTES,'02-commit.md'),'Committed');
    close();
    await vi.waitFor(()=>expect(state().status).toBe('complete'));
  });
  describe('a check no agent could settle never makes the run wait',()=>{
    const skipped={...proof,checkId:'AC-2',scenario:'Save on the bench device',outcome:'skip',observed:'Not run',disposition:'Needs a device on the bench'};
    const requirements=[{id:'AC-1',excerpt:'Saved items are listed'},{id:'AC-2',excerpt:'Saved items reach the bench device'}];
    const also='PROOF '+JSON.stringify(skipped)+'\n';
    const unverified=[{id:'AC-2',outcome:'skip',reason:'Needs a device on the bench'}];
    const audits=(ctx,run,kind)=>ctx.db.prepare('SELECT COUNT(*) AS n FROM pipeline_run_audit WHERE runId=? AND kind=?').get(run.id,kind).n;
    const closure=(ctx,run)=>ctx.runStore.quality.listEvents(run.id).findLast(e=>e.kind==='closure').body;
    const doItYourself={ok:false,action:'correct',correction:expect.stringMatching(/AC-2 \(skip\).*verify.*yourself/s)};
    async function reconciled(){
      const launched=await launch(false,{delivery:true,requirements});
      const {run,first,write,confirm}=launched;
      first();
      appendFileSync(path.join(dir,initialReviewPath(run.definition,1)),'\n'+also);
      expect(await confirm('COMPLETE')).toMatchObject({recorded:true});
      write(proof,also);
      return launched;
    }
    async function completes({ctx,run}){
      ctx.started().notify({status:'complete',iteration:1});
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'),{timeout:3000});
    }
    it('sends the tester back once to verify it itself, then closes and lists it for after the run',async()=>{
      const launched=await reconciled();
      const {ctx,run,request,confirm}=launched;
      expect(await confirm('COMPLETE')).toMatchObject(doItYourself);
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      await completes(launched);
      expect(ctx.runStore.get(run.id).steps[1]).toMatchObject({status:'complete',attempt:1});
      expect(closure(ctx,run)).toMatchObject({status:'deferred',route:null,reasons:[],deferrals:[],unverified});
      expect([audits(ctx,run,'stop'),audits(ctx,run,'loop_back'),audits(ctx,run,'needs_input')]).toEqual([0,0,0]);
      expect(ctx.started().request).toBe(request);
    },15000);
    it('counts it as verified when the tester then manages to run it',async()=>{
      const launched=await reconciled();
      const {ctx,run,write,confirm}=launched;
      expect(await confirm('COMPLETE')).toMatchObject(doItYourself);
      write(proof,'PROOF '+JSON.stringify({...skipped,outcome:'pass',observed:'Saved through the simulator',disposition:null})+'\n');
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      await completes(launched);
      expect(closure(ctx,run)).toMatchObject({status:'verified',deferrals:[]});
      expect(closure(ctx,run)).not.toHaveProperty('unverified');
    },15000);
    it('has an outside dependency nobody decided on proved by the tester, or lists it, without a repair round',async()=>{
      const launched=await launch(false,{delivery:true,owner:'missing'});
      const {ctx,run,first,write,confirm}=launched;
      first();
      expect(await confirm('COMPLETE')).toMatchObject({recorded:true});
      write(proof);
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,stage:'test-final',report:expect.stringContaining('external')});
      write(proof,'PROOF '+JSON.stringify({...skipped,checkId:'external'})+'\n');
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,correction:expect.stringMatching(/external \(skip\).*verify.*yourself/s)});
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      await completes(launched);
      expect(ctx.runStore.get(run.id).steps[1].roundsCompleted).toBe(0);
      expect(closure(ctx,run)).toMatchObject({status:'deferred',unverified:[{id:'external',outcome:'skip'}]});
    },15000);
    it('never starts another round of Develop for it',async()=>{
      const launched=await reconciled();
      const {ctx,run,confirm}=launched;
      expect(await confirm('CONTINUE')).toMatchObject(doItYourself);
      expect(await confirm('CONTINUE')).toMatchObject({ok:false,action:'correct',correction:expect.stringMatching(/Nothing is left to repair.*AC-2.*Signal COMPLETE/s)});
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      await completes(launched);
      expect(audits(ctx,run,'loop_back')).toBe(0);
      expect(closure(ctx,run)).toMatchObject({status:'deferred',unverified});
    },15000);
    // What an earlier version stored when it paused the run for the owner.
    async function pausedEarlier(reasons=['Provide current passing proof for AC-2 (latest claim: skip)'],route='test'){
      const launched=await reconciled();
      const {ctx,run,confirm}=launched;
      await confirm('COMPLETE');
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      await completes(launched);
      const quality=ctx.runStore.quality;
      const {candidateDigest}=closure(ctx,run);
      quality.appendEvent({runId:run.id,snapshotId:quality.latestSnapshot(run.id).id,kind:'closure',actor:'server',dedupeKey:'earlier-version',
        body:{version:1,stepIndex:1,attempt:1,stage:'completion',candidateDigest,status:'blocked',route,reasons,deferrals:[]}});
      ctx.runStore.update(run.id,{status:'stopped',stopReason:'no_progress',currentStepIndex:1,
        steps:ctx.runStore.get(run.id).steps.map((step,i)=>i===1?{...step,status:'stopped',ownerChecks:['AC-2']}:step)});
      return launched;
    }
    it('closes on Resume, without another pass, a run an earlier version had paused for the owner',async()=>{
      const {ctx,run,request}=await pausedEarlier();
      await ctx.engine.resume(run.id);
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'),{timeout:3000});
      expect(ctx.started().request).toBe(request);
      expect(Object.hasOwn(ctx.runStore.get(run.id).steps[1],'ownerChecks')).toBe(false);
      expect(closure(ctx,run)).toMatchObject({status:'deferred',unverified});
    },15000);
    it('lets the owner finish a stopped run with its items still open, never as a verified run',async()=>{
      const {ctx,run,request}=await pausedEarlier();
      expect(computeActions(ctx.runStore.get(run.id)).finish).toBe(true);
      const finished=await ctx.engine.finish(run.id);
      expect(finished).toMatchObject({status:'complete',stopReason:null,error:null});
      expect(finished.steps[1]).toMatchObject({status:'limit_accepted',attempt:1});
      expect(Object.hasOwn(finished.steps[1],'ownerChecks')).toBe(false);
      expect(ctx.started().request).toBe(request);
      expect(audits(ctx,run,'finish_open')).toBe(1);
      expect(closure(ctx,run).status).toBe('blocked');
      await expect(ctx.engine.finish(run.id)).rejects.toMatchObject({code:'ACTION_REFUSED'});
    },15000);
    it('refuses to finish a run that is still working',async()=>{
      const {ctx,run}=await launch(false,{delivery:true,requirements});
      await expect(ctx.engine.finish(run.id)).rejects.toMatchObject({code:'ACTION_REFUSED'});
      expect(ctx.runStore.get(run.id).status).toBe('running');
    },15000);
  });
  describe('a full suite that already failed before the change',()=>{
    const failure='2 tests fail: export.retry, export.timeout';
    const requirements=[{id:'AC-1',excerpt:'Saved items are listed'},{id:'AC-2',excerpt:'Full suite with npm test'}];
    const loops=(ctx,run)=>ctx.db.prepare("SELECT COUNT(*) AS n FROM pipeline_run_audit WHERE runId=? AND kind='loop_back'").get(run.id).n;
    async function verified(combined=false,id='AC-2'){
      const launched=await launch(combined,{delivery:true,closing:true,progressFile:'docs/todo.md',
        requirements:requirements.filter(item=>item.id==='AC-1'||item.id===id)});
      const {run,first,confirm}=launched;
      const evidence=NOTES+'/evidence/suite.json';
      const suite={...proof,checkId:id,risk:'suite',scenario:'Run the full suite',assertion:'Every test passes',expectedFailure:'A test fails',
        observed:failure,outcome:'baseline',procedure:'npm test',evidence,disposition:'Both tests fail the same way on the base',
        baseline:{base:run.baseCommit,checkId:id,environment:'local',failure}};
      mkdirSync(path.join(dir,NOTES,'evidence'),{recursive:true});
      writeFileSync(path.join(dir,evidence),JSON.stringify({base:run.baseCommit,checkId:id,procedure:'npm test',failure,
        environment:'local',candidateEnvironment:'local'}));
      first();
      const reconciliation=await confirm('COMPLETE');
      expect(reconciliation).toMatchObject({ok:false,correction:expect.stringContaining('also fails on the recorded base')});
      return {...launched,suite};
    }
    const lines='VERDICT 1 PASS\nSUITE app | npm test | exit 1\n';
    it.each([['COMPLETE',false],['CONTINUE',false],['COMPLETE',true],['CONTINUE',true]])(
      'closes after %s and lists it for the owner when the request names the suite, combined review %s',async(signal,combined)=>{
      const {ctx,run,request,write,confirm,suite}=await verified(combined);
      write(proof,'PROOF '+JSON.stringify(suite)+'\n'+lines+(combined?'RECONCILED 1\nNO FINDINGS\n'+coverage:''));
      if(signal==='CONTINUE') expect(await confirm(signal)).toMatchObject({ok:false,action:'correct',correction:expect.stringMatching(/AC-2.*Signal COMPLETE/s)});
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      ctx.started().notify({status:'complete',iteration:1});
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'),{timeout:3000});
      expect(ctx.runStore.quality.listEvents(run.id).findLast(e=>e.kind==='closure').body).toMatchObject({status:'deferred',deferrals:[],
        unverified:[{id:'AC-2',outcome:'baseline',reason:'Both tests fail the same way on the base'}]});
      expect(loops(ctx,run)).toBe(0);
      expect(ctx.started().request).toBe(request);
    },15000);
    it.each([false,true])('closes by itself when no requirement names the suite, and lists the failure, combined review %s',async combined=>{
      const {ctx,run,write,confirm,suite}=await verified(combined,'suite.app');
      write(proof,'PROOF '+JSON.stringify(suite)+'\n'+lines+(combined?'RECONCILED 1\nNO FINDINGS\n'+coverage:''));
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      ctx.started().notify({status:'complete',iteration:1});
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'),{timeout:3000});
      expect(ctx.runStore.quality.listEvents(run.id).findLast(e=>e.kind==='closure').body)
        .toMatchObject({status:'verified',deferrals:[],knownFailures:[{id:'suite.app',observed:failure}]});
    },15000);
    it('asks for COMPLETE instead of starting Develop again over that failure alone',async()=>{
      const {ctx,run,write,confirm,suite}=await verified(false,'suite.app');
      write(proof,'PROOF '+JSON.stringify(suite)+'\n'+lines);
      expect(await confirm('CONTINUE')).toMatchObject({ok:false,action:'correct',correction:expect.stringMatching(/suite\.app.*COMPLETE/s)});
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      ctx.started().notify({status:'complete',iteration:1});
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'),{timeout:3000});
      expect(loops(ctx,run)).toBe(0);
    },15000);
    it('releases on Resume a run that an earlier version had paused over that failure',async()=>{
      const {ctx,run,request,write,confirm,suite}=await verified(false,'suite.app');
      write(proof,'PROOF '+JSON.stringify(suite)+'\n'+lines);
      expect(await confirm('COMPLETE')).toMatchObject({ok:true});
      ctx.started().notify({status:'complete',iteration:1});
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'),{timeout:3000});
      // Put back what that version stored: the same attempt, blocked and waiting for the owner.
      const quality=ctx.runStore.quality;
      const {candidateDigest}=quality.listEvents(run.id).findLast(e=>e.kind==='check').body;
      quality.appendEvent({runId:run.id,snapshotId:quality.latestSnapshot(run.id).id,kind:'closure',actor:'server',dedupeKey:'earlier-version',
        body:{version:1,stepIndex:1,attempt:1,stage:'completion',candidateDigest,status:'blocked',route:'test',
          reasons:['Provide current passing proof for suite.app (latest claim: baseline)'],deferrals:[]}});
      ctx.runStore.update(run.id,{status:'stopped',stopReason:'no_progress',currentStepIndex:1,
        steps:ctx.runStore.get(run.id).steps.map((step,i)=>i===1?{...step,status:'stopped',ownerChecks:['suite.app']}:step)});
      expect(ctx.runStore.get(run.id).status).toBe('stopped');
      await ctx.engine.resume(run.id);
      await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'),{timeout:3000});
      expect(ctx.started().request).toBe(request);
    },15000);
    it('refuses to close on the failing suite without that proof, and names the form to use',async()=>{
      const {write,confirm,suite}=await verified();
      write(proof,'PROOF '+JSON.stringify({...suite,outcome:'skip',baseline:null})+'\n'+lines);
      expect(await confirm('COMPLETE')).toMatchObject({ok:false,reason:expect.stringMatching(/failing suite.*outcome baseline/)});
    },15000);
  });
  it.each([false,true])('A08 restores Test confirmation after restart, changed inputs %s',async changed=>{
    const {ctx,run,write,first,confirm} = await launch(false,{delivery:true});
    first();
    expect(await confirm('COMPLETE')).toMatchObject({followUp:true});
    if (changed) writeFileSync(path.join(dir,'app.js'),'changed during downtime');
    const restarted = setup({db:ctx.db});
    const result = await restarted.engine.reconcileOnStartup();
    if (changed) {
      expect(result.interrupted).toEqual([run.id]);
      return;
    }
    expect(result.reattached).toEqual([run.id]);
    write(proof);
    const {options,notify} = restarted.started();
    expect(await options.confirmSignal(1,'COMPLETE')).toMatchObject({ok:true});
    notify({status:'complete',iteration:1});
    await vi.waitFor(()=>expect(ctx.runStore.get(run.id).status).toBe('complete'));
  });
});
