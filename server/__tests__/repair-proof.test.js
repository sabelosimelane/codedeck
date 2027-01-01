import { expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proofInstructions, verifyProof, validateRed } from '../../repair-proof/index.mjs';

const cli = fileURLToPath(new URL('../../repair-proof/index.mjs', import.meta.url));
const id = 'workflow-1.3';
const notesDir = '.codedeck/runs/ab1200ce';
const cases = [
  { name: 'reported example', outcome: 'fail' },
  { name: 'second caller', outcome: 'fail' },
  { name: 'valid control', outcome: 'pass' },
];
const rules = [{key:'input.retention', cases}];
const source = 'module.exports = number => number >= 0';
const test = `const test = require('node:test'), assert = require('node:assert/strict');
const include = require('./impl.cjs');
for (let i=0; i < 3; i++) test('boundary'+i, () => assert.equal(include(i), true));
test('setup', () => { throw Error('private setup message'); });
test('noop', { skip:true }, () => {});
`;

function fixture() {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'focused-proof-'));
  const git = (...args) => execFileSync('git', args, {cwd});
  git('init', '-q');
  const write = (file, value) => writeFileSync(path.join(cwd, file), value);
  write('impl.cjs', 'module.exports = number => number > 1');
  write('case.test.cjs', test);
  mkdirSync(path.join(cwd, notesDir), { recursive:true });
  const tokens = [...proofInstructions(id, rules, notesDir).matchAll(/^CASE ([\w-]+) /gm)].map(m=>m[1]);
  const verify = (extra = {}) => verifyProof({cwd,id,rules,notesDir,...extra});
  function run(stage, i, name = 'boundary'+i, file = 'case.test.cjs', command = [
    process.execPath,'--test','--test-reporter=tap','--test-name-pattern='+name,file,
  ]) {
    const result = spawnSync(process.execPath,[cli,stage,tokens[i],file,name,'--', ...command],{cwd, encoding:'utf8'});
    if (result.status !== 0) throw new Error(result.stderr);
  }
  function complete() {
    for (let i=0; i<3; i++) run('red', i);
    write('impl.cjs', source);
    for (let i=0; i<3; i++) run('green', i);
  }
  const receipt = (stage, i) => '.git/repair-proof/'+tokens[i]+'.'+stage+'.json';
  return {cwd,git,write,verify,run,complete,receipt};
}

it('collects focused baseline failures, a pass control and green results bound to current contents', () => {
  const {git,write,verify,complete} = fixture();
  expect(() => verify()).toThrow(/missing.*red/i);
  complete();
  const proof = verify();
  expect(proof.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(proof.durationMs).toBeGreaterThan(0);
  expect(proof.cases).toMatchObject(cases.map(({name,outcome})=>({
    key:rules[0].key, name, outcome, before:outcome, after:'pass',
  })));
  expect(proof.cases.reduce((total,row)=>total+row.durationMs,0)).toBe(proof.durationMs);
  write(notesDir+'/develop.md','Updated handoff');
  git('add','case.test.cjs','impl.cjs');
  git('-c','user.name=Test','-c','user.email=test@example.org','-c','commit.gpgSign=false','commit','-qm','fix');
  expect(verify()).toEqual(proof);
  expect(() => verify({id:'other'})).toThrow(/missing/i);
  expect(() => verify({rules:[{key:'other',cases}]})).toThrow(/missing/i);
  expect(() => verify({rules:[{...rules[0], cases:[...cases,{name:'new', outcome:'pass'}]}]})).toThrow(/missing/i);
  write('impl.cjs', source+'\n');
  expect(() => verify()).toThrow(/stale/i);
  write('impl.cjs', source);
  write('untracked','extra');
  expect(() => verify()).toThrow(/stale/i);
});

it('rejects unexecuted, skipped, non-assertion and mismatched results without echoing private output', () => {
  const {run, verify} = fixture();
  expect(() => run('green', 0)).toThrow(/red/i);
  expect(() => run('red',0,'setup')).toThrow(/assertion/i);
  expect(() => run('red',0,'setup')).not.toThrow(/private setup message/);
  expect(() => run('red',2,'noop')).toThrow(/pass/i);
  expect(() => run('red',2,'absent')).toThrow(/pass/i);
  expect(() => run('red',2,'boundary2','case.test.cjs',['true'])).toThrow(/test file|pass/i);
  expect(() => run('red',0,'boundary2')).toThrow(/assertion/i);
  expect(() => run('red',2,'boundary1')).toThrow(/pass/i);
  expect(() => run('red',0,'boundary0','../invalid')).toThrow(/test file/i);
  expect(() => run('typo',0)).toThrow(/stage/i);
  expect(() => verify()).toThrow(/red/i);
});

it('requires unchanged tests and commands, a changed implementation and a distinct test per case', () => {
  const {write,run,verify} = fixture();
  run('red',0);
  run('red',1,'boundary0');
  run('red',2);
  expect(() => run('green',2)).toThrow(/unchanged/i);
  write('impl.cjs',source);
  expect(() => run('green',0,'boundary1')).toThrow(/command|selector/i);
  write('case.test.cjs',test+'\n');
  expect(() => run('green',0)).toThrow(/test file changed.*separate unchanged test/i);
  write('case.test.cjs',test);
  run('green',0);
  run('green',1,'boundary0');
  run('green',2);
  expect(() => verify()).toThrow(/distinct/i);
});

it('explains how to verify a repair to the test itself without changing the proof test', () => {
  const instructions = proofInstructions(id,rules);
  expect(instructions).toMatch(/test itself.*separate unchanged test.*named test/i);
  expect(instructions).toMatch(/expected assertion failure.*skip.*setup/i);
  expect(instructions).toMatch(/all red.*all green/i);
});

it('can prove a test-only repair by independently running the named assertions against both revisions', () => {
  const { write, run, verify } = fixture();
  const target = expected => `const test = require('node:test'), assert = require('node:assert/strict');
    const actual = ['ideas', 'media', 'research'];
    const expected = ${JSON.stringify(expected)};
    for (const i of [1, 2]) test('loaded'+i, () => assert.equal(actual[i],expected[i]));`;
  write('inventory.test.cjs', target(['ideas', 'research']));
  write('check.cjs', `const test = require('node:test'), assert = require('node:assert/strict');
    const { spawnSync } = require('node:child_process');
    for (const i of [1, 2]) test('inventory'+i, () => {
      const name = 'loaded'+i;
      const result = spawnSync(process.execPath, ['--test','--test-reporter=tap','--test-name-pattern='+name,'inventory.test.cjs'],
        {encoding:'utf8', env:{PATH:process.env.PATH}});
      if (result.error || result.signal || result.stdout.includes('# SKIP') || result.stdout.includes('# TODO'))
        throw Error('Invalid inventory run');
      const line = result.stdout.split('\\n').find(s => s.endsWith(' - '+name));
      if (result.status === 1 && line?.startsWith('not ok ') && result.stdout.includes('ERR_ASSERTION'))
        assert.fail('Outdated inventory at position '+i);
      if (result.status !== 0 || !line?.startsWith('ok ')) throw Error('Named check did not pass');
    });`);
  const check = stage => {
    run(stage,0,'inventory1','check.cjs');
    run(stage,1,'inventory2','check.cjs');
    run(stage,2);
  };
  check('red');
  write('inventory.test.cjs', target(['ideas','media','research']));
  check('green');
  expect(verify().cases.map(c => [c.before,c.after])).toEqual([['fail','pass'],['fail','pass'],['pass','pass']]);
});

it('rejects mixed green executions and invalidates a case on a subsequent failed attempt', () => {
  const {write,run,verify,complete} = fixture();
  complete();
  write('impl.cjs',source+'\n');
  run('green',0);
  expect(() => verify()).toThrow(/stale/i);
  write('impl.cjs',source);
  run('green',0);
  expect(verify().cases).toHaveLength(3);
  write('impl.cjs','module.exports = () => false');
  expect(() => run('green',0)).toThrow(/pass/i);
  write('impl.cjs',source);
  expect(() => verify()).toThrow(/green/i);
});

it('validates every saved field and rejects swapped and incomplete receipts', () => {
  const {cwd,write,verify,complete,receipt} = fixture();
  complete();
  const file = receipt('green',0);
  const json = readFileSync(path.join(cwd,file),'utf8');
  expect(json).not.toContain('boundary0');
  expect(json).not.toContain('private setup message');
  for (const field of Object.keys(JSON.parse(json))) {
    const row = JSON.parse(json);
    delete row[field];
    write(file,JSON.stringify(row));
    expect(() => verify(),field).toThrow(/receipt/i);
  }
  write(file,readFileSync(path.join(cwd,receipt('green',2))));
  expect(() => verify()).toThrow(/receipt/i);
  write(file,'{');
  expect(() => verify()).toThrow(/receipt/i);
});

it('requires a concrete, fully specified, bounded contract, scoped to a worktree', () => {
  expect(proofInstructions(id,rules)).toContain(cli);
  for (const bad of [null, '', 'a/b', 'a'.repeat(161), 4]) {
    expect(() => proofInstructions(bad,rules)).toThrow(/id/i);
  }
  for (const bad of [null, [], [null], [{}], [rules[0],rules[0]], [{key:'!invalid',cases}],
    [{key:'yes',cases:null}], [{key:'yes',cases:cases.slice(0,2)}],
    ...[null, {}, {name:1,outcome:'fail'}, {name:'',outcome:'fail'}, cases[0], {name:'x',outcome:'none'}]
      .map(value => [{key:'yes',cases:[...cases,value]}]),
    ...['pass','fail'].map(outcome=>[{key:'yes',cases:cases.map(c=>({...c,outcome}))}])]) {
    expect(() => proofInstructions(id,bad)).toThrow(/rule|case/i);
  }
  expect(() => proofInstructions(id,rules,'..')).toThrow(/notesDir/);
  expect(() => verifyProof({cwd:'.',id,rules})).toThrow(/cwd/);
});

it('checks the full red baseline before assignment without requiring a green claim', () => {
  const {cwd,write,run} = fixture();
  const validate = () => validateRed({cwd,id,rules,notesDir});
  run('red',0);
  expect(() => validate()).toThrow(/missing.*red/i);
  run('red',1);
  run('red',2);
  expect(validate().cases.map(c=>c.before)).toEqual(['fail','fail','pass']);
  write('impl.cjs',source);
  expect(() => validate()).toThrow(/stale/i);
});

it('pins tests stored inside run notes and rejects a whole suite submitted as a single test', () => {
  const {cwd,write,run} = fixture();
  const file = notesDir+'/repair.test.cjs';
  write(file,test.replace('./impl.cjs','../../../impl.cjs'));
  expect(() => run('red',0,'boundary0',file,[process.execPath,'--test','--test-reporter=tap',file]))
    .toThrow(/single|focused/i);
  for (let i=0; i<3; i++) run('red',i,'boundary'+i,file);
  const validate = () => validateRed({cwd,id,rules,notesDir});
  expect(validate().cases).toHaveLength(3);
  write(file,'// changed');
  expect(() => validate()).toThrow(/stale/i);
});

it('allows only an absolute, safely quoted executable path on a remote host', () => {
  expect(proofInstructions(id,rules,notesDir,"/project/a b's/handoff.mjs")).toContain("'/project/a b'\\''s/handoff.mjs'");
  for (const bad of [null, '', '../relative', '/path\ninjection']) {
    expect(() => proofInstructions(id,rules,notesDir,bad)).toThrow(/script/i);
  }
});

it('requires the original case to fail and rejects null/malformed verification envelopes', () => {
  expect(() => proofInstructions(id,[{key:'original',cases:cases.toReversed()}])).toThrow(/original/i);
  for (const bad of [null,undefined,'path']) expect(() => verifyProof(bad)).toThrow(/request/i);
});

it('does not follow a symlink replacing an indexed directory outside the worktree', () => {
  const {cwd,write,git,run} = fixture();
  const outside = mkdtempSync(path.join(os.tmpdir(),'external-fixture-'));
  const local = path.join(cwd,'folder');
  mkdirSync(local);
  write('folder/item','tracked');
  git('add','folder/item');
  renameSync(local,path.join(cwd,'moved'));
  writeFileSync(path.join(outside,'item'),'other');
  symlinkSync(outside,local);
  expect(() => run('red',0)).toThrow(/outside|symlink/i);
});
