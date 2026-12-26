import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BRIEF, planned, scriptedRun } from '../test-support/board.js';
import { readUnits } from '../src/board/units.js';
import { update } from '../src/board/rows.js';
import { quality } from '../src/quality.js';

const workflowRunId = '12345678-1234-4000-8000-000000000001';
const query = {workflowRunId,crewRunId:null};
const commit = 'a'.repeat(40), baseTree = 'b'.repeat(40), fixed = 'c'.repeat(40);
let run, file, review;
const read = () => quality(run.home, query);
function save(value) { writeFileSync(file, JSON.stringify(value)); }
beforeEach(()=>{
  run = scriptedRun();
  const {runId,board,home} = run;
  const form = planned('form',['T1','T2'],['src/form.js']);
  run.split([form,planned('other',['T2'],['src/other.js'])]);
  for (const piece of ['P1','P2']) {
    board.claim(run.as('m2'),{id:piece});
    board.merged(runId,{piece,commit,submitted: '2'.repeat(40), changes: [], changedFiles:[],summary:'accepted'});
  }
  board.setRun(runId,{status:'finished',last_applied_tree:baseTree});
  const { run: old,members } = board.read(runId);
  const worktree = old.run_worktree;
  const successorId = board.createRun({runWorktree:worktree,gitDir:old.git_dir,profile:old.profile,
    projectConfig:old.project_config,tree:baseTree,commit:'d'.repeat(40)});
  board.startRound(successorId,{brief:BRIEF,found:readUnits({brief:BRIEF,worktree})});
  board.addMember(successorId,{config:members[0].config,worktree:members[0].worktree});
  const actor = {runId:successorId,memberId:'m1'};
  board.startTurn(successorId,'m1',{workflowRunId,stepIndex:0,attempt:3});
  board.claim(actor,{id:'P0'});
  board.planAdd(actor,{scope:'phase',reason:'phase',pieces:[form]});
  board.addReporter(successorId,{config:{...members[0].config,name:'reporter'},worktree:path.join(home,'root')});
  const {id} = board.pieceAdd({...actor,memberId:'reporter'},{title:'repair',classification:'unresolved',reason:'Source unproven',depends_on:[],goal:'fix',covers:['T1'],paths:['src/fix.js']});
  board.claim(actor,{id});
  board.merged(successorId,{piece:id,commit:fixed,submitted: '2'.repeat(40), changes: [], changedFiles:['src/fix.js'],summary:'accepted'});
  const ref = runId+'/P1';
  review = {version:1,workflowRunId,predecessors:[{runId,successorId,commit,baseTree,stepIndex:0,attempt:1}],
    repairs:[{id:successorId+'/'+id,commit:fixed,origins:[{id:ref,commit}],findings:[
      {checkId:'reader',category:'integration',revision:'d'.repeat(40),path:'src/form.js',line:null,originalIds:[ref]},
    ]}]};
  file = path.join(home,'quality-reviews',workflowRunId+'.json');
  mkdirSync(path.dirname(file));
});
afterEach(()=>run.close());
it('P10 replays all accepted predecessor work exactly once without inventing turns or editing history',()=>{
  const before=read();
  const count=run.db.prepare('select total_changes()').pluck().get();
  expect(before.pieces).toHaveLength(2);
  save(review);
  const after=read();
  expect(after.pieces).toHaveLength(4);
  expect(after.pieces.filter(p=>p.inherited)).toHaveLength(2);
  expect(after.pieces.find(p=>p.inherited)).toMatchObject({effortMs:null,owner:{memberId:'m2',model:'opus',attempt:1}});
  expect(after.pieces.find(p=>p.internal).attribution).toEqual({classification:'unresolved',reason:'Source unproven',checkId:null});
  expect(after.pieces.find(p=>p.internal).findingEvidence).toEqual({method:'reviewed',findings:review.repairs[0].findings});
  expect(after.pieces.find(p=>p.inherited)).toMatchObject({
    units:['T1','T2'],commit,changes:[],initialOwner:null,attribution:null,
  });
  expect(after.closed).toBe(before.closed);
  expect(after.unresolved).toBe(before.unresolved);
  expect(quality(run.home,[query])).toEqual([after]);
  expect(run.db.prepare('select total_changes()').pluck().get()).toBe(count);
});
it('never transfers a pinned foreign assignment into the reviewed workflow when no turn started',()=>{
  save(review);
  const origin = {workflowRunId:'12345678-1234-4000-8000-000000000099', stepIndex:0, attempt:1,
    provider:'claude', model:'opus', effort:null};
  update(run.db,'events',{run_id:run.runId,kind:'claim',subject:'P1'},{detail:JSON.stringify(origin)});
  expect(read).toThrow(/unlinked predecessor/);
});
it('rejects damaged, duplicate, foreign and stale historical links at the review boundary',()=>{
  const invalid = value => { save(value); expect(read).toThrow(); };
  writeFileSync(file,'{');
  expect(read).toThrow(/review/);
  for (const [target, keys] of [[review,['version','workflowRunId','repairs','predecessors']],
    [review.predecessors[0],['runId','successorId','commit','baseTree','stepIndex','attempt']],
    [review.repairs[0],['id','commit','origins','findings']],[review.repairs[0].origins[0],['id','commit']]]) {
    for (const field of keys) {
      const prior = target[field];
      target[field]=null;
      invalid(review);
      target[field]=prior;
    }
  }
  const pred = review.predecessors[0], fix = review.repairs[0];
  for(const patch of [{commit:fixed},{baseTree:fixed},{attempt:4},{successorId:workflowRunId},{stepIndex:1}])
    invalid({...review,predecessors:[{...pred,...patch}]});
  for(const patch of [{id:pred.runId+'/P1'},{commit},{origins:[]},{origins:[{...fix.origins[0],commit:fixed}]},
    {findings:[]},{findings:[{...fix.findings[0],line:-1}]}])
    invalid({...review,repairs:[{...fix,...patch}]});
  invalid({...review,predecessors:[pred,pred]});
  invalid({...review,repairs:[fix,fix]});
  update(run.db,'crew_runs',{id:pred.runId},{run_worktree:path.join(run.home,'elsewhere')});
  invalid(review);
});

it('keeps reviewed origins when a verifier follow-up starts a new round without the phase document',()=>{
  const {successorId} = review.predecessors[0];
  const {board} = run;
  save(review);
  const before = read();
  const {run:current} = board.read(successorId);
  expect(current.phase_source).toBe('docs/todo.md');
  board.setRun(successorId,{status:'reported'});
  const brief = 'Repair the verifier findings.';
  board.newRound(successorId,{brief,found:readUnits({brief,worktree:current.run_worktree}),
    profile:current.profile,projectConfig:current.project_config});
  expect(board.read(successorId).run.phase_source).toBeNull();
  expect(read().pieces).toEqual(before.pieces);
});
