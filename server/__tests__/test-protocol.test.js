import { it, expect } from 'vitest';
import { applicableRisks, validateTestChanges, baselineProblem, baselineMatches } from '../pipelines/test-protocol.js';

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
