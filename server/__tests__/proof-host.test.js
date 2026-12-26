import { expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHostExecFile } from '../host-exec.js';
import { writeHandoffFile } from '../pipelines/run-notes.js';
import { proofInstructions, verifyProof } from '../../repair-proof/index.mjs';
import { proofScript, verifyOnHost } from '../pipelines/proof-host.js';

const notesDir = '.codedeck/runs/abcd0123';
const script = fileURLToPath(new URL('../../repair-proof/index.mjs',import.meta.url));
const request = {
  id:'example-1', notesDir, rules:[{key:'history',cases:[
    {name:"Quote ' `Swap` $(exit 6)",outcome:'fail'},
    {name:'other representation',outcome:'pass'},
    {name:'valid short history',outcome:'pass'},
  ]}],
};
const remote = {host:'example',worktreePath:'/project',definition:{notesDir}};
const result = {
  revision:'a'.repeat(64), durationMs:90,
  cases:request.rules[0].cases.map(item=>({...item,key:'history',before:item.outcome,after:'pass',durationMs:30})),
};
const mock = value => () => ({execFile(cmd,args,opts,done) { done(null,JSON.stringify(value)); }});

async function workspace() {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),"proof 'space-"));
  await fs.mkdir(path.join(cwd,notesDir),{recursive:true});
  execFileSync('git',['init','-q'],{cwd});
  return {...remote,worktreePath:cwd};
}

it('provides the local script directly, provisions the same content only in the scoped remote folder', async () => {
  const run = await workspace();
  const resolver = vi.fn(()=>({fs}));
  expect(await proofScript({...run,host:'local'},null)).toBe(script);
  const name = await proofScript(run,resolver);
  expect(resolver).toHaveBeenCalledWith(run.host);
  expect(name).toBe(path.join(run.worktreePath,notesDir,'repair-proof.mjs'));
  expect(await fs.readFile(name,'utf8')).toEqual(await fs.readFile(script,'utf8'));
  await expect(writeHandoffFile(fs,run.worktreePath,notesDir,'other-proof.mjs','test')).rejects.toThrow(/filename/);
  const link = await workspace();
  await fs.symlink(script,path.join(link.worktreePath,notesDir,'repair-proof.mjs'));
  await expect(proofScript(link,resolver)).rejects.toThrow(/unsafe|provision/i);
});

it('checks receipts asynchronously on both hosts, ignoring any handoff script edits or shell syntax in cases', async () => {
  const run = await workspace();
  const local = {...run,host:'local'};
  const cwd = run.worktreePath;
  const runner = {kind:'ssh',run:vi.fn(promisify(execFile))};
  const resolver = () => ({fs,execFile:createHostExecFile(runner)});
  const shipped = await proofScript(run,resolver);
  const alias = path.join(cwd,notesDir,'linked-script.mjs');
  await fs.symlink(shipped,alias);
  const tokens = [...proofInstructions(request.id,request.rules,notesDir).matchAll(/^CASE ([\w-]+) /gm)].map(m=>m[1]);
  await expect(verifyOnHost(local,null,request)).rejects.toThrow(/missing red receipt/);
  await expect(verifyOnHost(run,resolver,request)).rejects.toThrow(/missing red receipt/);
  await fs.writeFile(path.join(cwd,'cases.cjs'),`
    const test=require('node:test'),assert=require('node:assert/strict');
    for (let i=0;i<3;i++) test('case'+i,()=>assert.ok(i>=require('./limit.cjs')));`);
  for (const stage of ['red','green']) {
    await fs.writeFile(path.join(cwd,'limit.cjs'),'module.exports = '+(stage==='red'?1:0));
    for (const [i,token] of tokens.entries()) {
      const name = 'case'+i;
      execFileSync(process.execPath,[alias,stage,token,'cases.cjs',name,'--',process.execPath,
        '--test','--test-reporter=tap','--test-name-pattern='+name,'cases.cjs'],{cwd});
    }
  }
  await fs.writeFile(shipped,'throw Error("verification executed the notes script")');
  const expected = verifyProof({cwd,...request});
  expect(await verifyOnHost(local,null,request)).toEqual(expected);
  expect(await verifyOnHost(run,resolver,request)).toEqual(expected);
  expect(runner.run.mock.calls.at(-1)[1][1]).not.toContain(request.rules[0].cases[0].name);
  await fs.writeFile(path.join(cwd,'limit.cjs'),'module.exports = 2');
  await expect(verifyOnHost(run,resolver,request)).rejects.toThrow(/stale/);
});

it('validates all result fields and matches every required case, duration and actual outcome',async()=>{
  expect(await verifyOnHost(remote,mock(result),request)).toEqual(result);
  const [first,...rest] = result.cases;
  for (const bad of [null,{}, {...result,extra:1},{...result,revision:'short'},{...result,durationMs:-1},
    {...result,durationMs:89},{...result,cases:null},{...result,cases:rest},{...result,cases:[null,...rest]},
    ...[{key:'other'},{name:'unknown'},{outcome:'pass'},{before:'pass'},{after:'fail'},{durationMs:null},
      {durationMs:-1},{extra:1}].map(change => ({...result,cases:[{...first,...change},...rest]}))]) {
    await expect(verifyOnHost(remote,mock(bad),request)).rejects.toThrow(/response/i);
  }
});

it('rejects invalid host and assignment scope or missing host capabilities before execution',async()=>{
  const resolver = vi.fn();
  for (const bad of [null,{}, {...remote,host:''}, {...remote,host:42}, {...remote,worktreePath:'relative'},
    {...remote,worktreePath:'/project\ncommand'}, {...remote,definition:null},{...remote,definition:{notesDir:'..'}}]) {
    await expect(proofScript(bad,resolver)).rejects.toThrow(/run|worktree|host|notesDir/i);
  }
  for (const bad of [null,{}, {...request,id:'invalid id'}, {...request,rules:[]},
    {...request,notesDir:'.codedeck/runs/00000000'}]) {
    await expect(verifyOnHost(remote,resolver,bad)).rejects.toThrow(/proof|notes|scope/i);
  }
  expect(resolver).not.toHaveBeenCalled();
  await expect(verifyOnHost(remote,null,request)).rejects.toThrow(/host/i);
  await expect(verifyOnHost(remote,()=>({}),request)).rejects.toThrow(/execFile/i);
  await expect(proofScript(remote,()=>({fs:{}}))).rejects.toThrow(/fs/i);
});

it('never leaks transport, command, output or host error details',async()=>{
  const failed = () => { throw Error('private example'); };
  for (const resolver of [failed,()=>({execFile:failed}),()=>({execFile(cmd,args,opts,done){
    done(Error('private example'),'host private example','sensitive example');
  }}),()=>({execFile(cmd,args,opts,done){done(null,'private output');}}),mock({error:'Repair proof: private example'})]) {
    await expect(verifyOnHost(remote,resolver,request)).rejects.toThrow(/^((?!private|sensitive).)*$/);
  }
});
