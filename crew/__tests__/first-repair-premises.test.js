import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { git, writeFiles } from '../test-support/repo.js';
import { fileURLToPath } from 'node:url';
import { mergeRun } from '../test-support/merge.js';
import { profile } from '../test-support/profile.js';
import { readCommand } from '../src/service/protocol.js';
import { createReporting } from '../src/reporter.js';
import { reporterPrompt, firstPrompt } from '../src/prompts.js';
import { update } from '../src/board/rows.js';
import { quality } from '../src/quality.js';

const cases = [
  { name:'`Swap` PostgreSQL for SQLite', outcome:'fail' },
  { name:'Substitute SQLite for PostgreSQL', outcome:'fail' },
  { name:'Use SQLite in lieu of PostgreSQL', outcome:'fail' },
  { name:'Swap PostgreSQL for SQLite', outcome:'pass' },
];
const premise = { key:'history.correction', rule:'A trimmed conversation must retain a later correction or withhold', cases };
const repair = { title:'Handle corrections', goal:'Keep the corrected database choice', covers:['T1'], paths:['fix/'], depends_on:[],
  classification:'integration', reason:'The history lost the correction after six exchanges' };
const review = { assumption:'Plain swap covers all changes', change:'Preserve corrections at source', callers:'packet and advisory' };
let run;
afterEach(() => { run?.close(); run = null; });

async function reporter(options) {
  run = await mergeRun(options);
  const { board, runId, worktree } = run;
  board.addReporter(runId, { config:profile().members[0], worktree });
  board.setRun(runId, {status:'reporting'});
  const session = createReporting({board,runId});
  await session.begin();
  return params => session.pieceAdd({runId, memberId:'reporter'}, {...repair,...params});
}

it('requires the first executable premise before assigning a product repair and keeps scope changes separate', async () => {
  const add = await reporter();
  const before = run.board.read(run.runId).pieces;
  const rejection = await add({}).catch(error => error);
  expect(run.board.read(run.runId).pieces).toEqual(before);
  expect(rejection).toBeInstanceOf(Error);
  expect(rejection.message).toMatch(/premise/i);
  await expect(add({classification:'unresolved', findings:[{ category:'product', checkId:'T1', revision:run.commit,
    path:'src/a.js', line:null, originalIds:[] }]})).rejects.toThrow(/premise/i);
  await expect(add({classification:'specification'})).resolves.toMatchObject({id:'P3'});
  expect(run.board.read(run.runId).pieces).toHaveLength(4);
});

it('requires one original fail, a distinct adjacent case and a valid control at the protocol edge', () => {
  const input = value => readCommand('piece.add', {...repair,premise:value}).args;
  expect(input(premise).premise).toEqual(premise);
  const [a,b,,control] = cases;
  for (const value of [null, {...premise, key:'bad id'}, {...premise,rule:''}, {...premise,cases:null},
    {...premise,cases:[a,b]}, {...premise,cases:[a,a,control]}, {...premise,cases:[a,{...a,name:a.name.toUpperCase()},control]},
    {...premise,cases:[control,a,b]}, {...premise,cases:[a,b,a]}, {...premise,cases:[a,b,{...control,outcome:'ready'}]},
    {...premise,cases:[a,b,{name:null,outcome:'pass'}]}, {...premise,review:{...review,change:null}},
    {...premise,review:{...review,callers:'none'}}, {...premise,review:{...review,assumption:' '}}]) {
    expect(() => input(value)).toThrow(/premise/i);
  }
});

it('refuses a self-reported pass before merging and rechecks persisted cases after a restart', async () => {
  const add = await reporter();
  const {id} = await add({premise});
  const {board,who,runId,db} = run;
  board.setRun(runId,{status:'working'});
  run.build(id,{'fix/packet.js':'// left the three defects in place'});
  expect(board.status(who).repairProof).toContain('history.correction');
  await expect(run.finish('Tests passed')).rejects.toThrow(/proof/i);
  expect(run.integration()).toBe(run.commit);
  expect(run.piece(id).status).toBe('claimed');
  update(db,'events',{kind:'repair_rule',subject:id},{detail:JSON.stringify({...premise,key:null})});
  expect(() => board.status(who)).toThrow(/repair_rule|premise/);
});

it('requires a diagnosis before an automatic standalone final-check repair and preserves full checks', async () => {
  run = await mergeRun({ checks:['exit 42'] });
  const {board,who,runId} = run;
  const id = board.addRepair(runId,'Failed check',{passed:false,command:'npm test',ended:'exit 1',output:'Assertion error'});
  board.claim(who,{id});
  await expect(run.finish()).rejects.toThrow(/premise/i);
  const {args} = readCommand('premise',{premise});
  expect(board.premise(who,args).repairProof).toContain(premise.key);
  expect(() => board.premise(who,args)).toThrow(/already/i);
  await expect(run.finish()).rejects.toThrow(/proof/i);
});

it('keeps red before the plan and green at handoff in the workflow checkout', () => {
  const fields = { workflow:true, brief:'Executable repair proof v1 sample\nCASE abc', held:{kind:'split',id:'P0'},
    memberId:'m1',runWorktree:'/project',envNames:[],phase:{source:null,later:[]},claimable:[],messages:[],units:[],summaries:[],checks:[],notes:[],
    runId:'00000000-0000-4000-8000-000000000001',internalRepairs:0 };
  expect(firstPrompt(fields)).toMatch(/red.*before.*plan/i);
  expect(reporterPrompt(fields)).toMatch(/green.*before.*report/i);
  expect(reporterPrompt({...fields,workflow:false})).not.toMatch(/green.*before.*report/i);
});

it('requires structural review and the whole regression union on a first repeat, with the original owner and proof retained', async () => {
  const add = await reporter({ inWorkflow: () => true });
  const {id} = await add({premise});
  const {board,runId,who,member,db,home} = run;
  board.setRun(runId,{status:'working'});
  board.claim(who,{id});
  // The same boundary observed in the completed run. The implementation is deliberately
  // small so this exercises real red and green receipts without needing the feature branch.
  const forms = cases.map(item => item.name);
  const source = "const test = require('node:test'), assert=require('node:assert/strict');\n" +
    JSON.stringify(forms)+".forEach((form,i)=>test('correction'+i,()=>assert.equal(require('./packet.cjs')(form),true)));";
  writeFiles(member,{'fix/packet.test.cjs':source,'fix/packet.cjs':"module.exports = value => value.startsWith('Swap ');"});
  const tokens = [...board.status(who).repairProof.matchAll(/^CASE ([\w-]+) /gm)].map(m=>m[1]);
  expect(tokens).toHaveLength(4);
  const file = 'fix/packet.test.cjs';
  const execute = phase => tokens.forEach((token,i) => execFileSync(process.execPath,
    [fileURLToPath(new URL('../../repair-proof/index.mjs',import.meta.url)),phase,token,file,'correction'+i,'--',process.execPath,
      '--test','--test-reporter=tap','--test-name-pattern=correction'+i,file], {cwd:member,stdio:'pipe'}));
  await expect(run.finish()).rejects.toThrow(/uncommitted/);
  execute('red');
  writeFiles(member,{'fix/packet.cjs':"module.exports = value => value.includes('SQLite');"});
  execute('green');
  git(member,'add','fix');
  git(member,'commit','-qm','fix');
  await run.finish();
  expect(run.piece(id).summary).toContain('Crew-verified repair history.correction | 4 passed');
  const result = () => quality(home,{crewRunId:runId,workflowRunId:null}).pieces.find(piece=>piece.pieceId===id);
  expect(result().proof).toEqual({ruleId:premise.key,testMs:expect.any(Number),cases:cases.map(({name,outcome})=>({name,before:outcome,after:'pass',durationMs:expect.any(Number)}))});
  expect(result().initialOwner.memberId).toBe(who.memberId);
  board.setRun(runId,{status:'reporting'});
  const reporting = createReporting({board,runId});
  await reporting.begin();
  const repeat = {...premise,cases:[{name:'Prefer SQLite to PostgreSQL',outcome:'fail'},cases[0],cases[3]]};
  const reopen = spec => reporting.pieceAdd({runId,memberId:'reporter'},{...repair,covers:['T2'],paths:['new/'],premise:spec});
  await expect(reopen(repeat)).rejects.toThrow(/design review.*history.correction.*P3/i);
  const second = await reopen({...repeat,review});
  board.setRun(runId,{status:'working'});
  board.claim(who,{id:second.id});
  const proof = board.status(who).repairProof;
  expect(proof).toContain('Substitute SQLite for PostgreSQL');
  expect(proof).toContain('Prefer SQLite to PostgreSQL');
  expect([...proof.matchAll(/^CASE /gm)]).toHaveLength(5);
  update(db,'events',{kind:'repair_proof'},{detail:JSON.stringify({ruleId:premise.key,testMs:-1,revision:'x'})});
  expect(result).toThrow(/repair_proof/);
},20_000);

it('blocks the workflow split until all cases are red-tested in the run checkout and refuses stale evidence', async () => {
  const { createBoard } = await import('../src/board/board.js');
  const { readUnits } = await import('../src/board/units.js');
  const { planned } = await import('../test-support/board.js');
  const { proofInstructions } = await import('../../repair-proof/index.mjs');
  run = await mergeRun();
  const { db,home,worktree,runId,who } = run;
  const link = {workflowRunId:'12345678-0000-4000-8000-000000000001',stepIndex:1,attempt:2};
  const board = createBoard({db,home,currentLink:()=>link});
  const rules = [{key:premise.key,cases}];
  const id = 'workflow.v1';
  const notesDir = '.codedeck/runs/12345678';
  const prompt = proofInstructions(id,rules,notesDir);
  const brief = 'Read docs/todo.md and build its next phase.\nExecutable repair proof v1 ' + id + '\nREPAIR_PLAN '
    + JSON.stringify({id,rules,notesDir}) + '\n' + prompt;
  const runState = run.run();
  board.setRun(runId,{status:'reported'});
  board.newRound(runId,{brief,found:readUnits({brief,worktree}),profile:runState.profile, projectConfig:runState.project_config});
  const split = board.read(runId).pieces.find(piece=>piece.kind==='split');
  board.claim(who,{id:split.id});
  const plan = () => board.planAdd(who,{scope:'follow_up',reason:'Fix correction retention',pieces:[planned('a',['B1'],['a/'])]});
  expect(plan).toThrow(/red|proof/i);
  const file = notesDir + '/repair-tests/history.test.cjs';
  writeFiles(worktree,{[file]:"const test=require('node:test'), assert=require('node:assert/strict');\n"
    +JSON.stringify(cases.map(item=>item.name))+".forEach((form,i)=>test('prompt'+i,()=>assert.ok(form.startsWith('Swap '))));"});
  const red = () => [...prompt.matchAll(/^CASE ([\w-]+) /gm)].forEach((m,i)=>execFileSync(process.execPath,
    [fileURLToPath(new URL('../../repair-proof/index.mjs',import.meta.url)),'red',m[1],file,'prompt'+i,'--',process.execPath,
      '--test','--test-reporter=tap','--test-name-pattern=prompt'+i,file],{cwd:worktree,stdio:'pipe'}));
  red();
  writeFiles(worktree,{'changed.txt':'changed'});
  expect(plan).toThrow(/stale/i);
  red();
  expect(plan().pieces).toEqual({a:'P4'});
},20_000);

const origin = {workflowRunId:'abcde012-0000-4000-8000-000000000001',stepIndex:2,attempt:4};
const priorRule = {key:premise.key,cases:['deleted correction','renamed correction','untouched correction']};
const past = {workflowRunId:origin.workflowRunId,rules:[priorRule]};
const historyLine = value => 'REPAIR_HISTORY ' + JSON.stringify(value);

async function newBoard() {
  const { scriptedRun, BRIEF, planned } = await import('../test-support/board.js');
  const { createBoard } = await import('../src/board/board.js');
  const { readUnits } = await import('../src/board/units.js');
  run = scriptedRun();
  const { db,home,runId,as } = run;
  const restore = () => createBoard({db,home,currentLink:()=>origin});
  const board = restore();
  const worktree = board.read(runId).run.run_worktree;
  const rebrief = (line,link=origin) => {
    const brief = BRIEF + line;
    return board.rebrief(runId,{brief,link,found:readUnits({brief,worktree})});
  };
  function plan() {
    board.claim(as('m1'),{id:'P0'});
    board.planAdd(as('m1'),{scope:'phase',reason:'build',pieces:[planned('new',['T1','T2'],['src/'])]});
    board.addReporter(runId,{config:profile().members[0],worktree});
  }
  return {restore,rebrief,plan};
}

it('carries a solo or earlier board repair into a fresh board, including after a restart and replacement brief', async () => {
  const {restore,rebrief,plan} = await newBoard();
  const extra = Array.from({length:30},(_,i)=>'prior scenario '+i+' '+ 'x'.repeat(90));
  const external = {...past,rules:[{...priorRule,cases:[...priorRule.cases,...extra,cases[0].name]},
    {key:'unrelated.rule',cases:['outside this repair','adjacent','control']}]};
  rebrief(historyLine(external));
  plan();
  rebrief('Continue the current assignment.');
  const {as,db,runId} = run;
  const add = spec => restore().pieceAdd(as('reporter'),{...repair,premise:spec});
  expect(()=>add(premise)).toThrow(/design review.*history.correction.*workflow/i);
  const {id} = add({...premise,review});
  restore().claim(as('m1'),{id});
  const guidance = () => restore().status(as('m1')).repairProof;
  const proof = guidance();
  expect(proof).toContain('deleted correction');
  expect(proof).toContain(extra.at(-1));
  expect(proof).not.toContain('outside this repair');
  expect(proof.match(/^CASE /gm)).toHaveLength(cases.length + priorRule.cases.length + extra.length);
  expect(proof.match(/^CASE .*red=fail /gm)).toHaveLength(3);
  const chunks = db.prepare("SELECT * FROM events WHERE kind='repair_history_part' AND run_id=? ORDER BY id").all(runId);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every(item=>item.detail.length<=2000)).toBe(true);
  update(db,'events',{id:chunks.at(-1).id},{detail:'changed'});
  expect(guidance).toThrow(/REPAIR_HISTORY/);
});

it('refuses malformed or mismatched workflow history, including attempts to replace a pinned rule', async () => {
  const {rebrief} = await newBoard();
  const rules = (...items) => ({...past,rules:items});
  for (const invalid of [null,{}, {...past,workflowRunId:null}, {...past,workflowRunId:run.runId},
    {...past,extra:1},rules(),rules(null),rules({...priorRule,key:'bad key'}),rules({...priorRule,cases:'test'}),
    rules({...priorRule,cases:['a','b',null]}),rules({...priorRule,cases:['one','two','one']}),
    rules({...priorRule,cases:['one','two']}),rules({...priorRule,cases:['x'.repeat(121),'y','z']}),
    rules(priorRule,priorRule)]) {
    expect(()=>rebrief(historyLine(invalid))).toThrow(/REPAIR_HISTORY/);
  }
  expect(()=>rebrief('REPAIR_HISTORY invalid')).toThrow(/REPAIR_HISTORY/);
  expect(()=>rebrief([historyLine(past),historyLine(past)].join('\n'))).toThrow(/REPAIR_HISTORY/);
  rebrief(historyLine(past));
  expect(()=>rebrief(historyLine(rules({...priorRule,key:'other'})))).toThrow(/REPAIR_HISTORY/);
  expect(()=>rebrief('continue',null)).toThrow(/REPAIR_HISTORY/);
  expect(()=>rebrief(historyLine(past))).not.toThrow();
});

it('does not generate a conflicting crew-internal repair_rule on evidence or workflow REPAIR_PLAN pieces and checks workflow green proofs', async () => {
  const { requireProductPremise, checkWorkflowGreenProofs, parseWorkflowRepairPlan } = await import('../src/board/repair-proof.js');
  // Evidence-only pieces must never require a product premise
  const evidence = { activity: 'evidence', repairs: ['P1'], paths: ['docs/proof.md', 'src/login.test.js', 'test/fixtures/'] };
  expect(() => requireProductPremise(evidence)).not.toThrow();
  // The label is no way around the rules for a repair of the product.
  for (const change of [{ paths: ['docs/proof.md', 'src/login.js'] }, { paths: ['src/'] }, { classification: 'implementation' }, { classification: 'integration' },
    { repairs: undefined, findings: [{ category: 'product' }] }]) {
    expect(() => requireProductPremise({ ...evidence, ...change }), JSON.stringify(change)).toThrow(/evidence.*--activity implementation/i);
  }
  expect(() => requireProductPremise({ ...evidence, premise })).toThrow(/evidence.*without --premise/i);

  const { createBoard } = await import('../src/board/board.js');
  const { readUnits } = await import('../src/board/units.js');
  const { planned } = await import('../test-support/board.js');
  const { proofInstructions } = await import('../../repair-proof/index.mjs');
  run = await mergeRun();
  const { db, home, worktree, runId, who } = run;
  const link = { workflowRunId: '12345678-0000-4000-8000-000000000009', stepIndex: 1, attempt: 2 };
  const board = createBoard({ db, home, currentLink: () => link });
  const rules = [{ key: premise.key, cases }];
  const id = 'workflow.v2';
  const notesDir = '.codedeck/runs/12345678';
  const prompt = proofInstructions(id, rules, notesDir);
  const brief = 'Read docs/todo.md and build its next phase.\nExecutable repair proof v1 ' + id + '\nREPAIR_PLAN '
    + JSON.stringify({ id, rules, notesDir }) + '\n' + prompt;
  expect(parseWorkflowRepairPlan(brief)?.id).toBe(id);

  const runState = run.run();
  board.setRun(runId, { status: 'reported' });
  board.newRound(runId, { brief, found: readUnits({ brief, worktree }), profile: runState.profile, projectConfig: runState.project_config });
  const split = board.read(runId).pieces.find(piece => piece.kind === 'split');
  board.claim(who, { id: split.id });

  const file = notesDir + '/repair-tests/history.test.cjs';
  writeFiles(worktree, {
    [file]: "const test=require('node:test'), assert=require('node:assert/strict');\n"
      + JSON.stringify(cases.map(item => item.name)) + ".forEach((form,i)=>test('prompt'+i,()=>assert.ok(form.startsWith('Swap '))));",
  });
  const tokens = [...prompt.matchAll(/^CASE ([\w-]+) /gm)].map(m => m[1]);
  const runProof = stage => tokens.forEach((tok, i) => execFileSync(process.execPath,
    [fileURLToPath(new URL('../../repair-proof/index.mjs', import.meta.url)), stage, tok, file, 'prompt' + i, '--', process.execPath,
      '--test', '--test-reporter=tap', '--test-name-pattern=prompt' + i, file], { cwd: worktree, stdio: 'pipe' }));
  runProof('red');
  board.planAdd(who, { scope: 'follow_up', reason: 'Fix correction retention', pieces: [planned('a', ['B1'], ['a/'])] });

  // Before green receipts exist, checkWorkflowGreenProofs reports ok: false with exact error
  const beforeGreen = checkWorkflowGreenProofs(brief, worktree);
  expect(beforeGreen.ok).toBe(false);
  expect(beforeGreen.error).toMatch(/missing green receipt/i);

  // Reporter adding a follow-up piece for the same workflow REPAIR_PLAN rule does NOT create a conflicting crew repair_rule
  board.addReporter(runId, { config: runState.profile.members[0], worktree });
  const reporter = { runId, memberId: 'reporter' };
  const added = board.pieceAdd(reporter, {
    title: 'Follow-up fix', goal: 'Complete the workflow repair', covers: ['B1'], paths: ['a/'], depends_on: [],
    classification: 'integration', reason: 'Workflow case still failing in run checkout', premise,
  });
  const crewRuleEvents = db.prepare("SELECT * FROM events WHERE run_id=? AND kind='repair_rule' AND subject=?").all(runId, added.id);
  expect(crewRuleEvents).toHaveLength(0);

  // A rule this workflow had repaired before still needs its design reviewed, also when the workflow holds the proof.
  const again = { title: 'Repair it again', goal: 'Complete the workflow repair', covers: ['B1'], paths: ['c/'], depends_on: [],
    classification: 'integration', reason: 'The rule fails again', premise };
  const { insert } = await import('../src/board/rows.js');
  const { createHash } = await import('node:crypto');
  const history = JSON.stringify({ workflowRunId: link.workflowRunId, rules: [{ key: premise.key, cases: cases.map(item => item.name) }] });
  const store = (kind, detail) => insert(db, 'events', { run_id: runId, at: '2026-01-02T03:04:05.000Z', actor: 'service', kind, subject: String(run.run().round), detail });
  store('repair_history', createHash('sha256').update(history).digest('hex'));
  store('repair_history_part', history);
  expect(() => board.pieceAdd(reporter, again)).toThrow(/Design review required/);
  const review = { assumption: 'Old forms had gone', change: 'One parser for all', callers: 'The form and the import' };
  expect(board.pieceAdd(reporter, { ...again, premise: { ...premise, review } }).id).toMatch(/^P/);

  // After source change + green receipts in run worktree, checkWorkflowGreenProofs returns ok: true
  writeFiles(worktree, { 'a/fix.js': 'export const fixed = true;\n' });
  writeFiles(worktree, {
    [file]: "const test=require('node:test'), assert=require('node:assert/strict');\n"
      + JSON.stringify(cases.map(item => item.name)) + ".forEach((form,i)=>test('prompt'+i,()=>assert.ok(true)));",
  });
  // Keep fixture unchanged for red->green match: restore original test that reads a/fix.js
  writeFiles(worktree, {
    [file]: "const fs=require('node:fs'), test=require('node:test'), assert=require('node:assert/strict');\n"
      + JSON.stringify(cases.map(item => item.name)) + ".forEach((form,i)=>test('prompt'+i,()=>assert.ok(form.startsWith('Swap ') || fs.existsSync('a/fix.js'))));",
  });
  // Re-record red without a/fix.js, then add a/fix.js and record green
  const { unlinkSync } = await import('node:fs');
  const { join } = await import('node:path');
  unlinkSync(join(worktree, 'a/fix.js'));
  runProof('red');
  writeFiles(worktree, { 'a/fix.js': 'export const fixed = true;\n' });
  runProof('green');
  const afterGreen = checkWorkflowGreenProofs(brief, worktree);
  expect(afterGreen.ok).toBe(true);
  expect(afterGreen.cases).toHaveLength(cases.length);
}, 20_000);
