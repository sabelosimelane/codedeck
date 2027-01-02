import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { readRows, update } from '../src/board/rows.js';
import { readUnits } from '../src/board/units.js';
import { quality } from '../src/quality.js';
import { readCommand } from '../src/service/protocol.js';
import { dump, planned, scriptedRun } from '../test-support/board.js';

const workflowRunId = '12345678-1234-4000-8000-000000000001';
const link = { workflowRunId, stepIndex: 1, attempt: 3 };
const issueIds = ['a','b','c','d','e'].map(c => c.repeat(64));
const checks = ['flow#1', 'flow:2', 'policy_B3', 'docs.md', '@remaining-tasks'];
const markers = issueIds.map((id, i) => 'REPAIR_ISSUE ' + id + ' ' + checks[i]);
const brief = markers.join('\r\n');
const fields = (activity, ...keys) => ({ activity, issueIds: keys.map(key => issueIds[key]) });
const mapping = [fields('implementation', 0), fields('test', 1), fields('implementation', 2),
  fields('documentation', 3), fields('test', 0, 1), fields('evidence', 4)];
const work = planned('follow', ['B1'], ['src/unrelated.js']);
const pieces = mapping.map((item, i) => ({ ...work, key: 'task' + i, paths: ['separate/file' + i], ...item }));
const plan = { scope: 'follow_up', reason: 'requested by verifier', pieces };
const added = { title: 'Added', goal: 'More evidence', covers: ['B1'], paths: ['src/other.js'], depends_on: [] };
let run, db, board, runId, builder, reporter;
const params = (text = brief, pin = link) => ({ brief: text, link: pin,
  found: readUnits({ brief: text, worktree: board.read(runId).run.run_worktree }) });
const rows = () => quality(run.home, { workflowRunId, crewRunId: null }).pieces;
const prepare = () => {
  board.rebrief(runId, params());
  board.claim(builder, { id: 'P0' });
};
beforeEach(() => {
  run = scriptedRun();
  ({ db, runId } = run);
  board = createBoard({ db, home: run.home, currentLink: () => link });
  builder = run.as('m1');
  reporter = run.as('reporter');
});
afterEach(() => run.close());

it('persists five exact issues on six pieces including P62 tests and P63 evidence without matching file names', () => {
  prepare();
  update(db, 'counters', { name: 'piece' }, { next: 58 });
  const command = readCommand('plan.add', plan);
  board.planAdd(builder, command.args);
  board.rebrief(runId, params([...markers].reverse().join('\n')));
  board.rebrief(runId, params('Continue the requested repairs.'));
  const restored = createBoard({ db, home: run.home, currentLink: () => link });
  expect(restored.status(builder).repairIssues).toEqual(issueIds.map((issueId,i) => ({ issueId, checkId: checks[i] })));
  expect(rows()).toHaveLength(6);
  for (const [i, expected] of mapping.entries()) {
    expect(rows().find(piece => piece.pieceId === 'P' + (58 + i))).toMatchObject({
      ...expected, workflowRunId, followUp: true, paths: pieces[i].paths,
    });
  }
  restored.claim(builder, { id:'P62' });
  restored.merged(runId,{ piece:'P62', commit:'c'.repeat(40), submitted:'d'.repeat(40),
    changes:[], changedFiles:['test/elsewhere.test.js'], summary:'Confirmed both fixes' });
  expect(rows().find(p=>p.pieceId==='P62')).toMatchObject({ ...mapping[4],paths:['test/elsewhere.test.js'] });
  expect(rows()).toEqual(quality(run.home, [{workflowRunId,crewRunId:null}])[0].pieces);
  expect(quality(run.home, {workflowRunId:runId,crewRunId:null}).pieces).toEqual([]);
});

it('rejects missing assignments, uncovered issues, foreign IDs and phase scope atomically', () => {
  prepare();
  const before = dump(db);
  for (const bad of [{ ...plan, scope:'phase' }, { ...plan, pieces:pieces.slice(1,4) },
    { ...plan, pieces:[work] }, { ...plan, pieces:[{...work, activity:'test', issueIds:['f'.repeat(64)]}] }]) {
    expect(() => board.planAdd(builder, bad)).toThrow(/issue|follow_up/i);
    expect(dump(db)).toEqual(before);
  }
  board.planAdd(builder, plan);
  expect(() => board.pieceDrop(builder, { id:'P6' })).toThrow(/issue/i);
  board.pieceDrop(builder, { id:'P5' });
  expect(rows()).toHaveLength(5);
  expect(() => board.pieceAmend(builder, { id:'P1', ...fields('test', 1) })).toThrow(/issue|activity/);
});

it('links developer and reporter additions, including test and documentation repairs, while leaving automatic failures unresolved', () => {
  prepare();
  board.planAdd(builder, plan);
  board.addReporter(runId, { config: { name:'reporter', provider:'claude', model:'opus', effort:null, count:1 }, worktree:run.home });
  const cause = { classification:'missing', reason:'Required docs missing' };
  for (const who of [builder,reporter]) {
    const input = who === reporter ? { ...added, ...cause } : added;
    for (const fields of [{}, { activity:'test',issueIds:[] }, { activity:'test',issueIds:['0'.repeat(64)] }]) {
      expect(() => board.pieceAdd(who, {...input,...fields})).toThrow(/issue/i);
    }
  }
  board.pieceAdd(builder, { ...added, ...fields('test', 1, 2) });
  board.pieceAdd(reporter, { ...added, ...cause, ...fields('documentation', 3) });
  board.addRepair(runId, 'Repair failed check', { command:'false', passed:false, ended:'exit 1', output:'' });
  expect(rows().find(p=>p.pieceId==='P7')).toMatchObject({ internal:false, ...fields('test',1,2) });
  expect(rows().find(p=>p.pieceId==='P8')).toMatchObject({ internal:true, attribution:cause, ...fields('documentation',3) });
  const service = rows().find(p=>p.pieceId==='P9');
  expect(service).toMatchObject({ internal:true, attribution:{ classification:'unresolved' } });
  expect(service).not.toHaveProperty('issueIds');
  expect(service).not.toHaveProperty('activity');
});

it('validates issue IDs and activities as a pair on transport and board writes', () => {
  prepare();
  board.planAdd(builder, plan);
  const ids = [issueIds[0]];
  const wrong = [{ issueIds:ids }, { activity:'test' },
    ...[null, 12, 'TEST', '', 'testing'].map(activity => ({ activity, issueIds:ids })),
    ...[null, [], 'abc', [1], [null], ['A'.repeat(64)], ['0'.repeat(63)], [...ids,...ids]].map(issueIds=>({ activity:'test', issueIds }))];
  for (const value of wrong) {
    expect(() => readCommand('piece.add', { ...added, ...value })).toThrow(/issueIds|activity/);
    expect(() => readCommand('plan.add', { ...plan,pieces:[{ ...work,...value }] })).toThrow(/issueIds|activity/);
    expect(() => board.pieceAdd(builder, { ...added, ...value })).toThrow(/issueIds|activity/);
  }
  expect(readCommand('piece.add',{ ...added,...fields('test',0) }).args).toMatchObject(fields('test',0));
  expect(() => readCommand('piece.amend',{ id:'P1', ...fields('test',0) })).toThrow(/issueIds|activity/);
  const result = spawnSync(process.execPath, ['bin/crew.cjs','piece','add','--issue-ids',issueIds.join(','),'--activity','test'],{env:{}});
  expect(result.status).toBe(4);
});

it('accepts issue declarations at the start and on the next round without carrying over prior IDs', () => {
  const old = board.read(runId).run;
  board.setRun(runId,{status:'finished'});
  runId = board.createRun({runWorktree:old.run_worktree,gitDir:old.git_dir,profile:old.profile,projectConfig:old.project_config,
    tree:old.last_applied_tree,commit:old.integration_commit});
  board.startRound(runId,params(markers[0]));
  board.addMember(runId, { config:{name:'builder',provider:'claude',model:'opus',effort:null,count:1},worktree:run.home });
  builder = {runId,memberId:'m1'};
  expect(board.status(builder).repairIssues).toEqual([{issueId:issueIds[0],checkId:checks[0]}]);
  board.setRun(runId,{status:'reported'});
  board.newRound(runId,{ ...params(markers[1]), profile:old.profile,projectConfig:old.project_config });
  expect(board.status(builder).repairIssues).toEqual([{issueId:issueIds[1],checkId:checks[1]}]);
  board.claim(builder,{id:'P1'});
  expect(() => board.planAdd(builder,{...plan,pieces:[pieces[0]]})).toThrow(/issue/i);
  board.planAdd(builder,{...plan,pieces:[pieces[1]]});
  expect(rows()[0]).toMatchObject({round:2,...fields('test',1)});
});

it('refuses malformed or duplicate declarations and changes to a pinned workflow or its repair set', () => {
  for (const text of ['REPAIR_ISSUE', 'REPAIR_ISSUE invalid opaque', markers[0]+' extra', markers[0]+'\n'+markers[0],
    'REPAIR_ISSUE '+issueIds[0]+' '+'c'.repeat(257), 'REPAIR_ISSUE '+issueIds[0]+' @unknown']) {
    expect(() => board.rebrief(runId,params(text))).toThrow(/REPAIR_ISSUE|issue/i);
  }
  prepare();
  board.planAdd(builder,plan);
  for (const input of [params(markers[1]),params(brief.replace('flow#1','other')),params(brief,{ ...link,workflowRunId:runId }),
    params('Continue.',null)]) {
    expect(() => board.rebrief(runId,input)).toThrow(/issue|workflow/i);
  }
  expect(rows()).toHaveLength(6);
});

it('leaves standalone and unmarked legacy follow-ups unlinked and refuses fabricated IDs', () => {
  for (const input of [params(brief,null),params('  '+markers[0])]) {
    board.rebrief(runId,input);
    expect(board.status(builder)).not.toHaveProperty('repairIssues');
  }
  board.claim(builder,{id:'P0'});
  expect(() => board.planAdd(builder,plan)).toThrow(/issue/i);
  board.planAdd(builder,{...plan,pieces:[work]});
  expect(() => board.pieceAdd(builder,{...added,...fields('test',0)})).toThrow(/issue/i);
  const [row] = quality(run.home,{workflowRunId:null,crewRunId:runId}).pieces;
  expect(row).not.toHaveProperty('activity');
  expect(row).not.toHaveProperty('issueIds');
});

it('fails closed on lost, malformed, reassigned and duplicate issue records without leaking private data', () => {
  prepare();
  board.planAdd(builder,plan);
  for (const [kind, changes] of [
    ['repair_round',{detail:'{}'}], ['repair_round',{subject:'0'}], ['repair_round',{actor:'m1'}],
    ['repair_issue',{detail:'private'}], ['repair_issue',{kind:'lost'}], ['repair_issue',{actor:'m1'}],
    ['piece_activity',{detail:'{}'}], ['piece_activity',{actor:'service'}], ['piece_activity',{subject:'P2'}],
    ['piece_issue',{detail:'f'.repeat(64)}], ['piece_issue',{actor:'service'}], ['piece_issue',{kind:'lost'}],
  ]) {
    const [row] = readRows(db,'events',{kind});
    expect(row).toBeDefined();
    update(db,'events',{id:row.id},changes);
    expect(rows).toThrow(/issue|activity|repair_round|repair_issue/i);
    expect(rows).not.toThrow(/private/);
    update(db,'events',{id:row.id},row);
  }
});

it('rejects orphaned or duplicated evidence on replay even when every stored ID exists', () => {
  prepare();
  board.planAdd(builder,plan);
  const [first,second] = readRows(db,'events',{kind:'piece_issue',subject:'P5'});
  update(db,'events',{id:second.id},{detail:first.detail});
  expect(rows).toThrow(/issue/i);
  update(db,'events',{id:second.id},second);
  update(db,'events',{kind:'piece_issue',subject:'P6'},{detail:first.detail});
  expect(rows).toThrow(/issue/i);
});

it('allows more issue IDs than pieces or a single event can hold', () => {
  const ids = Array.from({length:110},(_,i)=>i.toString(16).padStart(64,'0'));
  board.rebrief(runId,params(ids.map(id=>'REPAIR_ISSUE '+id+' check-'+id).join('\n')));
  board.claim(builder,{id:'P0'});
  const many = { ...work, activity:'test', issueIds:ids };
  board.planAdd(builder,readCommand('plan.add',{...plan,pieces:[many]}).args);
  expect(rows()[0].issueIds).toEqual(ids);
});

it('refuses a marked dispatch over a legacy plan instead of inventing links', () => {
  board.claim(builder,{id:'P0'});
  board.planAdd(builder,{...plan,pieces:[work]});
  expect(() => board.rebrief(runId,params())).toThrow(/issue/i);
  expect(board.status(builder)).not.toHaveProperty('repairIssues');
});

it('keeps evidence the reporter added away from the product when its paths are changed', () => {
  prepare();
  board.planAdd(builder, plan);
  board.addReporter(runId, { config: board.read(runId).run.profile.members[0], worktree: board.read(runId).run.run_worktree });
  const { id } = board.pieceAdd(reporter, { ...added, paths: ['docs/proof.md'], ...fields('evidence', 4), classification: 'verification', reason: 'The proof is missing' });
  expect(() => board.pieceAmend(builder, { id, paths: ['src/other.js'] })).toThrow(/Evidence changes only tests, fixtures and documents, and src\/other\.js/);
  expect(board.pieceAmend(builder, { id, paths: ['test/other.test.js'] }).paths).toEqual(['test/other.test.js']);
});
