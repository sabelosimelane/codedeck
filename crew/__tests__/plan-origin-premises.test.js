import { afterEach, beforeEach, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { readRows, update } from '../src/board/rows.js';
import { readUnits } from '../src/board/units.js';
import { quality } from '../src/quality.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';

const workflowRunId = '12345678-1234-4000-8000-000000000001';
const query = { workflowRunId, crewRunId: null };
const link = { workflowRunId, stepIndex: 0, attempt: 6 };
const claims = ['a','b','c'].map(ch => ch.repeat(64));
const markers = claims.map((id,i) => 'REPAIR_ISSUE ' + id + ' C' + i).join('\n');
const ordinary = planned('server', ['B1'], ['src/']);
const docs = { title:'Deliver documentation', goal:'Record the result', classification:'missing', reason:'No documentation was assigned',
  paths:['docs/delivery.md'], depends_on:[], covers:['B1'] };
const origin = { pieceId:'P0', owner:{ memberId:'m1', provider:'claude', model:'opus', stepIndex:0, attempt:6 } };
let run, board, runId, db, ms;
const start = (member, origin = link) => board.startTurn(runId, member, origin);
const stop = (member, number=1) => board.endTurn(runId, member, number, { outcome:'ok', exitCode:0, conversationId:null,
  totals:{tokens:false,cost:false}, tokens:null, costUsd:null });
const plan = (pieces=[ordinary], scope='phase', actor='m1', split='P0', tied=false) => {
  ms++;
  const turn = start(actor);
  board.claim(run.as(actor), { id:split });
  ms++;
  board.planAdd(run.as(actor), {scope, reason:'requested', pieces});
  if (!tied) ms++;
  stop(actor,turn);
};
const briefing = brief => ({ brief, found:readUnits({ brief, worktree:board.read(runId).run.run_worktree }) });
const add = (fields={}) => {
  ms++;
  return board.pieceAdd(run.as('reporter'), { ...docs, ...fields }).id;
};
const read = id => quality(run.home,query).pieces.find(p=>p.pieceId===id);
const historical = (count=1) => update(db, 'events', { kind:'plan',subject:'P0' }, { detail:count+' pieces' });
function followUp() {
  board.rebrief(runId,briefing(markers));
  plan(['implementation','implementation','test','test'].map((activity,i)=>({
    ...planned('work'+i,['B1'],['src/'+i+'.js']),activity,issueIds:i===0||i===3 ? claims.slice(0,2) : claims.slice(2),
  })), 'follow_up');
}
beforeEach(()=>{
  ms = 1;
  const now = () => new Date(ms);
  run = scriptedRun({now});
  ({ runId,db } = run);
  board = createBoard({db, home:run.home, currentLink:()=>link, now});
  board.addReporter(runId, { config:{name:'reporter', provider:'claude', model:'opus', effort:null, count:1}, worktree:run.home });
  board.rebrief(runId,briefing('Build from this brief.'));
});
afterEach(()=>run.close());

it('Verify 3 historical P5 docs were missing from P0 at Develop 6 despite all three issues already having builders', ()=>{
  followUp();
  historical(4);
  start('reporter');
  const id = add({ activity:'documentation', issueIds:claims });
  expect(id).toBe('P5');
  ms++; stop('reporter');
  board.claim(run.as('m2'),{id});
  start('m2');
  ms++;
  board.merged(runId,{ piece:id, commit:'a'.repeat(40), submitted:'e'.repeat(40), changedFiles:docs.paths, changes:[], summary:'done' });
  stop('m2');
  // A later task on the same document must not retroactively change the split.
  board.pieceAdd(run.as('m1'), { ...planned('later',['B1'],docs.paths), issueIds:[claims[0]], activity:'implementation' });
  const before = dump(db);
  expect(read(id)).toMatchObject({ internal:true, followUp:true, attribution:{classification:'missing',checkId:null},
    planOrigin:origin, owner:{memberId:'m2'}, requester:{memberId:'reporter'} });
  expect(quality(run.home,[query])[0].pieces.find(p=>p.pieceId===id).planOrigin).toEqual(origin);
  expect(dump(db)).toEqual(before);
});

it('pins the exact planner even on a same-millisecond close, and uses a new split and member on the next round', ()=>{
  plan([ordinary],'phase','m1','P0',true);
  const first = add();
  const [decision] = readRows(db,'events',{kind:'plan'});
  expect(JSON.parse(decision.detail)).toEqual({count:1,turn:1});
  expect(read(first).planOrigin).toEqual(origin);
  const old = board.read(runId).run;
  board.setRun(runId,{status:'reported'});
  board.newRound(runId,{ ...briefing('Another brief.'),profile:old.profile,projectConfig:old.project_config });
  plan([ordinary],'phase','m2','P3');
  const second = add();
  expect(read(second).planOrigin).toMatchObject({ pieceId:'P3',owner:{memberId:'m2',attempt:6} });
  expect(read(first).planOrigin).toEqual(origin);
});

it('uses a historical turn pin even when the older claim predates assignment snapshots', ()=>{
  plan();
  historical();
  update(db,'events',{kind:'claim',subject:'P0'},{detail:''});
  const [member] = readRows(db,'members',{id:'m1'});
  update(db,'members',{id:'m1'},{ config:{...member.config,model:'different'} });
  expect(read(add()).planOrigin).toEqual(origin);
});

it.each(['overlap','same-activity','check','finding','implementation','amended','uncertain'])('does not blame a planner for %s work', scenario=>{
  followUp();
  const fields = { activity:'documentation',issueIds:claims };
  if (scenario==='overlap') fields.paths=['src/1.js'];
  if (scenario==='same-activity') fields.activity='test';
  if (scenario==='check') fields.checkId='B1';
  if (scenario==='implementation') fields.activity='implementation';
  if (scenario==='amended') board.pieceAmend(run.as('m1'), { id:'P1', paths:['other.js'] });
  if (scenario==='uncertain') fields.classification='unresolved';
  if (scenario==='finding') fields.findings=[{category:'scope',checkId:'C1',revision:'b'.repeat(40),path:'docs/delivery.md',line:1,originalIds:[]}];
  expect(read(add(fields))).not.toHaveProperty('planOrigin');
});

it('leaves an assigned phase unit with its existing assignment, even on another path', ()=>{
  board.rebrief(runId,briefing('Read docs/todo.md'));
  plan([planned('work',['T1','T2'],['src/'])]);
  board.claim(run.as('m2'),{id:'P1'});
  expect(read(add({covers:['T1']}))).not.toHaveProperty('planOrigin');
  expect(read('P1')).not.toHaveProperty('planOrigin');
});

it.each(['no active turn','duplicate','claim','turn','foreign workflow','changed identity','later brief'])(
  'leaves responsibility unknown for %s', scenario=>{
    if (scenario==='no active turn') {
      board.claim(run.as('m1'),{id:'P0'});
      board.planAdd(run.as('m1'),{scope:'phase',reason:'split',pieces:[ordinary]});
      start('m1');
    } else plan();
    const id = add();
    if (scenario==='duplicate') board.record(runId,'plan','P0','1 pieces');
    if (scenario==='claim') update(db,'events',{kind:'claim',subject:'P0'},{actor:'m2'});
    if (scenario==='turn') update(db,'events',{kind:'turn_origin'},{kind:'old'});
    if (scenario==='later brief') {
      board.rebrief(runId,briefing('New scope.'));
      const later=add({paths:['new.md']});
      expect(read(later)).not.toHaveProperty('planOrigin');
      return;
    }
    if (scenario==='foreign workflow'||scenario==='changed identity') {
      const [entry] = readRows(db,'events',{kind:'claim',subject:'P0'});
      const patch = scenario==='foreign workflow' ? {workflowRunId:runId} : {model:'other'};
      update(db,'events',{id:entry.id},{detail:JSON.stringify({...JSON.parse(entry.detail),...patch})});
    }
    const row = quality(run.home,{workflowRunId:null,crewRunId:runId}).pieces.find(p=>p.pieceId===id);
    expect(row).not.toHaveProperty('planOrigin');
  });

it('declines ambiguous historical planner turns', ()=>{
  start('m1');
  stop('m1');
  plan();
  historical();
  const id=add();
  update(db,'turns',{member_id:'m1',number:1},{ended_at:new Date(ms).toISOString()});
  expect(read(id)).not.toHaveProperty('planOrigin');
});

it('refuses malformed persisted planning counts and turn numbers without exposing their contents', ()=>{
  plan();
  add();
  for (const patch of [{count:null},{count:0},{count:1.3},{count:31},{turn:0},{turn:1.2},{turn:'private'},{extra:1}]) {
    update(db,'events',{kind:'plan'},{ detail:JSON.stringify({count:1,turn:1,...patch}) });
    expect(()=>quality(run.home,query)).toThrow(/events row.*plan/);
    expect(()=>quality(run.home,query)).not.toThrow(/private/);
  }
});

it('does not use a same-workflow fixer to hide a foreign requester on a reused board', ()=>{
  plan();
  start('reporter', { ...link,workflowRunId:runId });
  const id = add();
  ms++;
  stop('reporter');
  board.claim(run.as('m2'),{id});
  start('m2');
  ms++;
  board.merged(runId,{ piece:id, commit:'a'.repeat(40), submitted:'e'.repeat(40), changedFiles:docs.paths, changes:[], summary:'done' });
  stop('m2');
  const row = read(id);
  expect(row.owner.memberId).toBe('m2');
  expect(row).not.toHaveProperty('planOrigin');
});

it('keeps an explicit repair with its original piece', ()=>{
  plan();
  board.claim(run.as('m2'),{id:'P1'});
  board.merged(runId,{ piece:'P1', commit:'a'.repeat(40), submitted:'e'.repeat(40), changedFiles:['src/a.js'], changes:[], summary:'done' });
  const id = add({classification:'implementation',repairs:['P1']});
  expect(read(id).originalIds).toEqual(['P1']);
  expect(read(id)).not.toHaveProperty('planOrigin');
});

it('rejects a split with two simultaneous active planner turns before accepting any pieces', ()=>{
  start('m1'); stop('m1');
  start('m1');
  board.claim(run.as('m1'),{id:'P0'});
  update(db,'turns',{member_id:'m1',number:1},{ended_at:null,outcome:null});
  const before = dump(db);
  expect(()=>board.planAdd(run.as('m1'),{scope:'phase',reason:'split',pieces:[ordinary]}))
    .toThrow(/multiple active turns/);
  expect(dump(db)).toEqual(before);
});
