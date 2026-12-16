import { it, expect } from 'vitest';
import { applicableRisks, validateTestChanges, baselineMatches } from '../pipelines/test-protocol.js';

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
