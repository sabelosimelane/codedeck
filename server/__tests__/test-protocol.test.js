import { describe, it, expect } from 'vitest';
import { applicableRisks, prepareTest, validateTestChanges, baselineProblem, baselineMatches, closingNoteProblem, isKnownSuiteFailure } from '../pipelines/test-protocol.js';

const repo = {
  repository: 'app', baseCommit: 'b'.repeat(40), headCommit: 'a'.repeat(40),
  committedFiles: [], stagedFiles: [], unstagedFiles: [], untrackedFiles: [],
};
const changed = path => [{ ...repo, unstagedFiles: [{ path, digest: 'f'.repeat(64) }] }];
const snapshot = {requirements:[{id:'A06', excerpt:'Retry manual choice after persistence'}]};
it('combines risks from changed boundaries, requirements and support across repositories', () => {
  expect(applicableRisks(snapshot,[...changed('contracts/report.json'),...changed('permissions.js')]))
    .toEqual(expect.arrayContaining(['contract','retry-before','retry-after','permissions','combination']));
  expect(applicableRisks({requirements:[{excerpt:'Withdraw support when the catalogue is disabled'}]},[repo]))
    .toEqual(expect.arrayContaining(['current-support','disabled','boundary']));
  expect(applicableRisks({},changed('format.js'))).not.toContain('contract');
});
it.each(['app.js','tests/unsafe.js','contracts/api.json'])('refuses product edits in Test: %s',file=>{
  expect(()=>validateTestChanges([repo],changed(file),[],false)).toThrow(/Test/);
});
it('allows only documented unlocked test repairs on the same revision',()=>{
  const path = 'report.test.js';
  const proof = {repair:{path,before:'missing',after:'asserted'}};
  expect(()=>validateTestChanges([repo],changed(path),[proof],false)).not.toThrow();
  expect(()=>validateTestChanges([repo],changed(path),[],false)).toThrow(/repair/);
  expect(()=>validateTestChanges([repo],changed(path),[proof],true)).toThrow(/read.only/);
  expect(()=>validateTestChanges([repo],changed(path),[proof],false,[path])).toThrow(/locked/);
  expect(()=>validateTestChanges([repo],[repo],[proof],false)).toThrow(/repair/);
  expect(()=>validateTestChanges([repo],[{...repo,headCommit:'b'.repeat(40)}],[],false)).toThrow(/revision/);
});
it('requires matching base, procedure, environment, check and failure for baseline claims',()=>{
  const proof = {checkId:'A04',procedure:'suite',observed:'wrong result',
    baseline:{checkId:'A04',failure:'wrong result',environment:'node22',base:repo.baseCommit}};
  const receipt = {...proof.baseline,procedure:'suite'};
  expect(baselineMatches(proof,[repo],receipt,'node22')).toBe(true);
  for(const field of Object.keys(receipt)) expect(baselineMatches(proof,[repo],{...receipt,[field]:'other'},'node22')).toBe(false);
  expect(baselineMatches(proof,[repo],receipt,'node23')).toBe(false);
  expect(baselineMatches(proof,[{...repo,baseCommit:null}],receipt,'node22')).toBe(false);
});

const baselineProof = {checkId:'legacy.disable', procedure:'round3', observed:'failure text',
  baseline:{environment:'node22', base:repo.baseCommit}};
const receipt = {base:repo.baseCommit, checkId:'legacy.disable', procedure:'round3', failure:'failure text',
  environment:'node22', candidateEnvironment:'node22'};
it('names every baseline discrepancy without leaking receipt or proof contents', () => {
  expect(baselineProblem(baselineProof,[repo],receipt)).toBeNull();
  const problem = baselineProblem(baselineProof,[{...repo,baseCommit:null}],
    {...receipt, procedure:'private command', failure:'private failure', candidateEnvironment:'private environment'});
  expect(problem).toContain('legacy.disable');
  expect(problem).toContain('PROOF.baseline.base must match a recorded repository baseCommit');
  expect(problem).toContain('receipt.procedure must match PROOF.procedure');
  expect(problem).toContain('receipt.failure must match PROOF.observed');
  expect(problem).toContain('receipt.candidateEnvironment must match receipt.environment');
  expect(problem).toContain('rerun');
  expect(problem).not.toMatch(/private|round3|failure text|node22|receipt.checkId/);
});
it.each(Object.keys(receipt))('identifies missing and mismatched receipt.%s', field => {
  const missing = {...receipt};
  delete missing[field];
  expect(baselineProblem(baselineProof,[repo],missing)).toContain('receipt.'+field+' is missing');
  expect(baselineProblem(baselineProof,[repo],{...receipt,[field]:'other'})).toContain('receipt.'+field+' must match');
});
it.each([null, [], 'invalid'])('rejects non-object baseline evidence %j', value => {
  expect(baselineProblem(baselineProof,[repo],value)).toMatch(/legacy.disable.*JSON object/);
});
it('points the Tester to recorded commits only when its base is wrong', () => {
  const other = 'c'.repeat(40);
  const problem = baselineProblem(baselineProof,[{baseCommit:other},{baseCommit:'private'}, {baseCommit:null}],receipt);
  expect(problem).toContain(other);
  expect(problem).not.toContain('private');
  expect(baselineProblem(baselineProof,[repo],{...receipt, procedure:'other'})).not.toContain(repo.baseCommit);
});

it('accepts a failure shown on the commit that holds changes moved from Main', () => {
  const movedCommit = 'd'.repeat(40);
  const moved = {...repo, movedCommit};
  const proof = {...baselineProof, disposition:'Moved from Main: totals are wrong', baseline:{...baselineProof.baseline, base:movedCommit}};
  const evidence = {...receipt, base:movedCommit};
  expect(baselineProblem(proof,[moved],evidence)).toBeNull();
  expect(baselineProblem(proof,[{...repo,movedCommit:null}],evidence)).toContain('PROOF.baseline.base must match');
  expect(baselineProblem({...proof,baseline:{...proof.baseline,base:'e'.repeat(40)}},[moved],evidence)).toContain(movedCommit);
  // The receipt still has to come from the commit the proof names.
  expect(baselineProblem(proof,[moved],receipt)).toContain('receipt.base must match');
});
it('requires a failure in moved changes to say so, because the owner reads the disposition', () => {
  const movedCommit = 'd'.repeat(40);
  const proof = {...baselineProof, disposition:'Totals are wrong', baseline:{...baselineProof.baseline, base:movedCommit}};
  expect(baselineProblem(proof,[{...repo,movedCommit}],{...receipt,base:movedCommit})).toContain('PROOF.disposition must start with "Moved from Main: "');
  expect(baselineProblem({...baselineProof,disposition:'Older failure'},[{...repo,movedCommit}],receipt)).toBeNull();
});

const suiteProof = {checkId:'full-suite',risk:'suite',scenario:'Run the full suite',assertion:'Every test passes',
  expectedFailure:'A test fails',observed:'2 tests fail: export.retry, export.timeout',outcome:'baseline',procedure:'npm test',
  evidence:'.codedeck/runs/aaaaaaaa/evidence/suite.json',disposition:'Both tests fail the same way on the base',contract:null,
  baseline:{base:repo.baseCommit,checkId:'full-suite',environment:'local',failure:'2 tests fail: export.retry, export.timeout'},repair:null};
const failingNote = (proof = suiteProof, extra = '') =>
  'VERDICT 1 PASS\nPROOF '+JSON.stringify(proof)+'\nSUITE app | npm test | exit 1\n'+extra;
const closing = (content, repositories = [repo], step = {}) => closingNoteProblem(content,1,step,{repositories});

it('lets a note close on a failing suite only with proof that the same suite fails on its base', () => {
  expect(closing(failingNote())).toBeNull();
  expect(closing(failingNote(),[repo],{suiteCapability:'changed-repositories-v1'})).toBeNull();
  const movedCommit = 'd'.repeat(40);
  const moved = {...suiteProof,disposition:'Moved from Main: two tests fail',baseline:{...suiteProof.baseline,base:movedCommit}};
  expect(closing(failingNote(moved),[{...repo,movedCommit}])).toBeNull();
});
it.each([
  ['there is no proof','VERDICT 1 PASS\nSUITE app | npm test | exit 1'],
  ['the proof ran another command',failingNote({...suiteProof,procedure:'npm test -- export'})],
  ['the proof is for another risk',failingNote({...suiteProof,risk:'recovery'})],
  ['the base is not one of this repository',failingNote({...suiteProof,baseline:{...suiteProof.baseline,base:'e'.repeat(40)}})],
  ['the suite was skipped',failingNote({...suiteProof,outcome:'skip',baseline:null})],
  ['the suite is flaky',failingNote({...suiteProof,outcome:'flaky',baseline:null})],
  ['the suite failed',failingNote({...suiteProof,outcome:'fail',baseline:null})],
  ['another suite also failed',failingNote(suiteProof,'SUITE app | npm run e2e | exit 1')],
  ['the suite belongs to another repository',failingNote().replace('SUITE app','SUITE mobile')],
])('still blocks a failing suite when %s', (_, content) => {
  expect(closing(content)).toMatch(/failing suite.*outcome baseline/);
});
it('does not take the base of one repository as proof for the suite of another', () => {
  const mobile = {...repo,repository:'mobile',baseCommit:'c'.repeat(40)};
  expect(closing(failingNote().replace('SUITE app','SUITE mobile'),[repo,mobile])).toMatch(/failing suite/);
});
it('still asks for the repair of a note that proves its suite and lists a repair', () => {
  expect(closing(failingNote(suiteProof,'REPAIR 1 list.order | app.js | wrong order'))).toMatch(/outstanding repairs/);
});
it('refuses to judge a suite from incomplete input', () => {
  const suite = {repository:'app',command:'npm test',exitCode:1};
  expect(isKnownSuiteFailure(suite,[suiteProof],[repo])).toBe(true);
  expect(() => isKnownSuiteFailure({...suite,repository:''},[suiteProof],[repo])).toThrow(/suite.repository/);
  expect(() => isKnownSuiteFailure({...suite,command:null},[suiteProof],[repo])).toThrow(/suite.command/);
  expect(() => isKnownSuiteFailure({...suite,exitCode:'1'},[suiteProof],[repo])).toThrow(/suite.exitCode/);
  expect(() => isKnownSuiteFailure(suite,null,[repo])).toThrow(/proofs/);
  expect(() => isKnownSuiteFailure(suite,[suiteProof],null)).toThrow(/repositories/);
});

describe('the brief of a planned check', () => {
  const prepare = plannedCheck => {
    const step = {kind:'node',name:'Verify',agent:{name:'tester'},testCapability:'test-v1',suiteCapability:'changed-repositories-v1',readOnly:true,repeat:{mode:'loop_back'}};
    const run = {id:'example',host:'local',worktreePath:'/fixture',input:'docs/todo.md',
      definition:{steps:[step],notesDir:'.codedeck/runs/aaaaaaaa',progressFile:'docs/todo.md',closureCapability:'delivery-v1'}};
    const phases = [{number:1,title:'Store',done:1,total:1},{number:2,title:'Show',done:1,total:1},{number:3,title:'Export',done:0,total:1}];
    return prepareTest({run,stepIndex:0,attempt:1,plannedCheck,
      store:{latestSnapshot:()=>({id:'s',digest:'d'.repeat(64),body:{requirements:[]}}),readRunHistory:()=>({events:[]})},
      buildManifest:async()=>({complete:true,manifestDigest:'f'.repeat(64),repositories:[{...repo,worktreePath:'/fixture',inputFiles:[]}]}),
      readPlan:async()=>({status:'phased',required:true,phases}),readStepNote:async()=>({status:'missing'})});
  };
  const covered = [{position:1,number:1,title:'Store',turn:1},{position:2,number:2,title:'Show',turn:2}];
  it('targets the covered phases with their tests and the builds, without the full suite', async () => {
    const test = await prepare({kind:'planned',covered,finished:covered});
    expect(test.intermediate).toBe(true);
    expect(test.brief).toContain('Phase 1: Store, Phase 2: Show');
    expect(test.brief).toMatch(/build or type check of each changed package/);
    expect(test.brief).toMatch(/Do not run the full suite/);
    expect(test.brief).not.toMatch(/Phase 3|SUITE fixture/);
    const instructions = await test.reconcile();
    expect(instructions).toContain('Phase 1: Store, Phase 2: Show');
    expect(instructions).not.toMatch(/Final acceptance|verify this phase/);
  });
  it('targets the work since the last passed check when it covers no phase', async () => {
    const test = await prepare({kind:'planned',covered:[],finished:covered});
    expect(test.intermediate).toBe(true);
    const instructions = await test.reconcile();
    for (const text of [test.brief, instructions]) {
      expect(text).toContain('the work and the repairs made since the last passed check');
      expect(text).toMatch(/build or type check of each changed package/);
      expect(text).not.toMatch(/this phase|those phases|these phases|covered phases|Phase \d|\(\)/);
    }
    expect(test.brief).toMatch(/Do not run the full suite/);
    expect(instructions).not.toMatch(/Final acceptance/);
  });
  it.each([['no phase', []], ['a phase', covered]])('asks for a failure path of what the check covers, not of one phase: %s', async (_, phases) => {
    expect((await prepare({kind:'planned',covered:phases,finished:covered})).firstBrief).toContain('For what this check covers, exercise a realistic failure path');
    expect((await prepare(undefined)).firstBrief).toContain('For this phase or change, exercise a realistic failure path');
  });
  it('leaves the brief as it was without a planned check', async () => {
    expect((await prepare(undefined)).brief).toContain('Target this phase and affected interactions.');
  });
});
