import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { openHandoffChannel } from '../pipelines/handoff-channel.js';

const exec = promisify(execFile);
const notesDir = '.codedeck/runs/abcdef12';
let root, folder, opts;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(),'handoff-'));
  folder = path.join(root,notesDir);
  await fs.mkdir(folder,{recursive:true});
  opts = { worktreePath:root,notesDir,stepIndex:3,attempt:2,fs,inspectRunners:true };
});
afterEach(async () => { await fs.rm(root,{recursive:true,force:true}); });

it.each([['CONTINUE',true],['COMPLETE',false]])('runs the CLI against the active validator with %s, without trusting an older reply',async(signal,ok)=>{
  const channel = await openHandoffChannel(opts);
  const validate = vi.fn(async()=>ok ? {ok:true} : {ok:false,action:'correct',reason:'RETRY local',report:'Missing retry proof\nMissing support proof'});
  await fs.writeFile(path.join(folder,'handoff-response.txt'),'old\nREADY\n');
  const child = exec(process.execPath,[path.join(folder,'validate-handoff.mjs'),signal],{cwd:root}).catch(e=>e);
  await vi.waitFor(async()=>{await channel.poll(validate); expect(validate).toHaveBeenCalledWith(signal)});
  await channel.poll(validate);
  expect(validate).toHaveBeenCalledTimes(1);
  const result=await child;
  if(ok) expect(result.stdout).toContain('READY');
  else {
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Missing support proof');
  }
});
it('preserves large reports without terminal escape characters, protects linked targets and scopes by attempt',async()=>{
  const channel=await openHandoffChannel(opts);
  const body='x'.repeat(9500)+'\u001b\nRETRY local';
  const report=await channel.publish({ok:false,reason:'invalid',correction:'repair',report:body});
  expect(report.reportPath).toBe(notesDir+'/handoff-3-2.txt');
  const file=path.join(root,report.reportPath);
  expect(await fs.readFile(file,'utf8')).toContain('x'.repeat(9500)+'\nRETRY local');
  const other=path.join(root,'unrelated');
  await fs.writeFile(other,'unchanged');
  await fs.rename(file,file+'.old');
  await fs.symlink(other,file);
  await expect(channel.publish({ok:false,reason:'invalid',correction:'fix'})).rejects.toThrow(/unsafe/i);
  expect(await fs.readFile(other,'utf8')).toBe('unchanged');
});
it.each([['notesDir','../foo'],['notesDir',null],['worktreePath','relative'],['stepIndex',-1],['attempt',0],['fs',null]])('rejects invalid %s',async(key,value)=>{
  await expect(openHandoffChannel({...opts,[key]:value})).rejects.toThrow(key);
});
it('refuses a malformed request and a link before invoking any validation',async()=>{
  const channel=await openHandoffChannel(opts);
  const check=vi.fn();
  const file=path.join(folder,'handoff-request.txt');
  await fs.writeFile(file,'COMPLETE');
  await expect(channel.poll(check)).rejects.toThrow(/request/);
  await fs.rename(file,file+'.old');
  await fs.symlink(file+'.old',file);
  await expect(channel.poll(check)).rejects.toThrow(/unsafe/i);
  expect(check).not.toHaveBeenCalled();
});
it('flags missing declared Vitest inside the worktree and never installs it',async()=>{
  await fs.mkdir(path.join(root,'frontend'));
  await fs.writeFile(path.join(root,'frontend/package.json'),JSON.stringify({devDependencies:{vitest:'1'}}));
  const channel=await openHandoffChannel(opts);
  expect(channel.guidance).toContain('frontend/node_modules/.bin/vitest');
  expect(channel.guidance).toContain('Record an essential check you cannot run as skipped, with what you tried. Never substitute a skip for a pass.');
  expect(channel.guidance).not.toContain('NEEDS_INPUT');
});
it('redacts sensitive patterns and rejects ambiguous server responses and invalid callbacks',async()=>{
  const channel=await openHandoffChannel(opts);
  const reply=await channel.publish({ok:false,reason:'Invalid Bearer synthetic-value',report:'secret=synthetic-value'});
  expect(await fs.readFile(path.join(root,reply.reportPath),'utf8')).not.toContain('synthetic-value');
  expect(reply.reason).not.toContain('synthetic-value');
  await expect(channel.poll(null)).rejects.toThrow(/validator/);
  await expect(channel.publish({ok:false,action:'accept',reason:'why'})).rejects.toThrow(/action/);
  await expect(channel.publish({ok:false,reason:'why',stage:null})).rejects.toThrow(/stage/);
  await expect(channel.publish({ok:false,reason:'why',report:'x'.repeat(1048576)})).rejects.toThrow(/size/);
});
it('avoids reopening the same request on every observation tick',async()=>{
  const read=vi.fn(fs.open);
  const channel=await openHandoffChannel({...opts,fs:{...fs,open:read}});
  await fs.writeFile(path.join(folder,'handoff-request.txt'),'3-2 aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa COMPLETE');
  await channel.poll(async()=>({ok:true}));
  read.mockClear();
  await channel.poll(async()=>({ok:true}));
  expect(read).not.toHaveBeenCalled();
});
it.each(['{malformed example','null','[]','{"dependencies":false}','{"devDependencies":{"jest":null}}','{"dependencies":{"vitest":""}}'])('rejects invalid local runner manifest by identity without echoing its contents %#',async body=>{
  await fs.writeFile(path.join(root,'package.json'),body);
  await expect(openHandoffChannel(opts)).rejects.toThrow(/^Invalid runner manifest package.json$/);
});

it('rejects unsafe independent brief text and unsafe replacement files',async()=>{
  const channel=await openHandoffChannel(opts);
  for (const invalid of [null,' ','unsafe\x1b','a'.repeat(1048577)]) {
    await expect(channel.pinBrief(invalid)).rejects.toThrow(/brief|size/i);
  }
  await channel.pinBrief('original');
  await channel.verifyBrief();
  const file=path.join(folder,'handoff-brief-3-2.txt');
  await fs.link(file,path.join(folder,'other'));
  await expect(channel.verifyBrief()).rejects.toThrow(/unsafe/i);
});

it('refuses a malformed saved brief identity or a changed brief on restart',async()=>{
  const channel=await openHandoffChannel(opts);
  for (const invalid of ['bad',null,'a'.repeat(63)]) {
    await expect(channel.restoreBrief(invalid)).rejects.toThrow(/digest/i);
  }
  await channel.pinBrief('original');
  await expect(channel.restoreBrief('b'.repeat(64))).rejects.toThrow(/brief changed/i);
});

it('pins a complete repair brief without independent-review restrictions and checks it again on restart',async()=>{
  const channel = await openHandoffChannel(opts);
  const text = 'DESIGN 2 saved.once@file.js | reason | change\n' + 'REGRESSION 2 saved.once@file.js | 1 | replay | passed\n'.repeat(350);
  const hash = createHash('sha256').update(text).digest('hex');
  const reference = await channel.pinRepairBrief(text);
  expect(reference).toContain('Repair brief SHA-256: '+hash+'\nRead '+notesDir+'/handoff-brief-3-2.txt in full before editing.');
  expect(reference).not.toContain('Do not read earlier notes');
  const restarted = await openHandoffChannel(opts);
  await expect(restarted.restoreBrief(hash)).resolves.toBe(text);
  await fs.writeFile(path.join(folder,'handoff-brief-3-2.txt'),'changed');
  await expect(restarted.verifyBrief()).rejects.toThrow(/brief changed/i);
  await expect(channel.restoreBrief(hash)).rejects.toThrow(/brief changed/i);
});

it('pins a list of covered phases without independent-review restrictions and checks it again on restart',async()=>{
  const channel = await openHandoffChannel(opts);
  const text = 'Covered phases of this check: Phases '+Array.from({length:2000},(_,i)=>i*3+1).join(', ');
  const hash = createHash('sha256').update(text).digest('hex');
  const reference = await channel.pinCoverage(text);
  expect(reference).toContain('Covered phases brief SHA-256: '+hash+'\nRead '+notesDir+'/handoff-brief-3-2.txt in full first.');
  expect(reference).not.toMatch(/Independent brief|Do not read earlier notes/);
  const restarted = await openHandoffChannel(opts);
  await expect(restarted.restoreBrief(hash)).resolves.toBe(text);
  await fs.writeFile(path.join(folder,'handoff-brief-3-2.txt'),'changed');
  await expect(channel.verifyBrief()).rejects.toThrow(/brief changed/i);
  await expect(channel.pinCoverage(' ')).rejects.toThrow(/brief/i);
});

it('pins step prompt and covered phases together when includesPrompt is true, and verifies on restart',async()=>{
  const channel = await openHandoffChannel(opts);
  const text = 'do Verify '.padEnd(15758,'Z')+'\n\nCovered phases of this check: Phases '+Array.from({length:400},(_,i)=>1000000000+i*3).join(', ');
  const hash = createHash('sha256').update(text).digest('hex');
  const reference = await channel.pinCoverage(text, { includesPrompt: true });
  expect(reference).toContain('Covered phases brief SHA-256: '+hash+'\nRead '+notesDir+'/handoff-brief-3-2.txt in full first.');
  expect(reference).toContain('step prompt');
  expect(reference).not.toMatch(/Independent brief|Do not read earlier notes/);
  const restarted = await openHandoffChannel(opts);
  await expect(restarted.restoreBrief(hash)).resolves.toBe(text);
  await fs.writeFile(path.join(folder,'handoff-brief-3-2.txt'),'tampered');
  await expect(restarted.verifyBrief()).rejects.toThrow(/brief changed/i);
  await expect(channel.pinCoverage(text, { includesPrompt: 'yes' })).rejects.toThrow(/includesPrompt/);
});

it.each([null,' ','unsafe\x1b','x'.repeat(1048577)])('refuses invalid repair brief %#',async text=>{
  const channel = await openHandoffChannel(opts);
  await expect(channel.pinRepairBrief(text)).rejects.toThrow(/brief|size/i);
});
