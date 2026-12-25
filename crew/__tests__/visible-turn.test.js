import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { adapterOf } from '../src/adapters/index.js';
import { runTurn } from '../src/turns.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

let folder, socket, env, controller;
const tmux = (...args) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], {encoding:'utf8'}).trim();
beforeEach(() => {
  folder = temporaryFolder('/tmp');
  socket = path.join(folder.root,'tmux');
  controller = new AbortController();
  tmux('new-session','-d','-s','test','-x','144','-y','32',process.execPath,'-e','setInterval(()=>{},5000)');
  const pane = tmux('display-message','-pt','test','#{pane_id}');
  env = { PATH: folder.root + ':' + process.env.PATH, TMUX: socket + ',1,0', TMUX_PANE: pane };
  writeFiles(folder.root, {claude:`#!${process.execPath}
    const fs=require('node:fs');
    const data=fs.readFileSync(0,'utf8');
    console.log(JSON.stringify({type:'system',subtype:'init',text:data}));
    console.error('private diagnostics');
    fs.writeFileSync('pid',String(process.pid));
    const loop=setInterval(()=>{
      if(!fs.existsSync('finish'))return;
      clearInterval(loop);
      console.log(JSON.stringify({type:'result',subtype:'success',session_id:'saved',is_error:false}));
    },25);
  `, 'm1/start':'','m2/start':''});
  chmodSync(path.join(folder.root,'claude'),0o755);
});
afterEach(() => {
  controller.abort();
  spawnSync('tmux',['-S',socket,'kill-server']);
  folder.remove();
});
const take = (id, more={}) => runTurn({
  adapter:adapterOf('claude'),model:'opus',effort:null,conversationId:null,prompt:'private test prompt',
  cwd:path.join(folder.root,id),env,signal:controller.signal,visible:true,role:'builder',
  logFile:path.join(folder.root,'members',id,'1-turn-1.log'),timeoutMs:8000,...more,
});
const waitUntil = async fn => {
  for(let i=0;i<120;i++){
    if(fn())return;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  throw new Error('Timed out waiting for test agent');
};
describe('automatic worker terminals', () => {
  it('runs both agents on distinct visible TTYs while the coordinator stays selected',async()=>{
    const jobs=['m1','m2'].map(id=>take(id));
    try {
      await waitUntil(()=>['m1','m2'].every(id=>existsSync(path.join(folder.root,id,'pid'))));
      const panes=tmux('list-panes','-a','-F','#{pane_id} #{pane_tty} #{session_name}').split('\n');
      expect(panes).toHaveLength(3);
      expect(tmux('list-panes','-t','test').split('\n')).toHaveLength(1);
      const terminals=new Set();
      for(const id of ['m1','m2']){
        const pid=readFileSync(path.join(folder.root,id,'pid'),'utf8');
        const tty=execFileSync('ps',['-o','tty=','-p',pid],{encoding:'utf8'}).trim().replace(/^\/dev\//,'');
        terminals.add(tty);
        const pane=panes.find(line=>line.includes('/dev/'+tty+' '));
        expect(pane).toMatch(new RegExp(' test-worker-'+id+'-[a-f0-9]{8}$'));
        const screen=tmux('capture-pane','-p','-t',pane.split(' ')[0]);
        expect(screen).toContain(id);
        expect(screen).toContain('builder');
        expect(screen).toContain('opus');
        expect(screen).not.toContain('private');
        writeFileSync(path.join(folder.root,id,'finish'),'');
      }
      expect(terminals.size).toBe(2);
      for(const job of await Promise.all(jobs)) expect(job).toMatchObject({outcome:'ok',conversationId:'saved'});
      expect(readFileSync(path.join(folder.root,'members/m1/1-turn-1.log'),'utf8')).toContain('private diagnostics');
      await waitUntil(()=>tmux('list-sessions').split('\n').length===1);
    } finally {controller.abort();await Promise.allSettled(jobs);}
  });
  it('ends the pane and its worker on interruption',async()=>{
    const job=take('m1');
    await waitUntil(()=>existsSync(path.join(folder.root,'m1/pid')));
    const pid=Number(readFileSync(path.join(folder.root,'m1/pid'),'utf8'));
    controller.abort();
    expect((await job).outcome).toBe('stopped');
    await waitUntil(()=>tmux('list-sessions').split('\n').length===1);
    expect(()=>process.kill(pid,0)).toThrow();
  });
  it.each([['visible',1],['role','reviewer'],['role','unknown'],['env',{TMUX_PANE:'invalid'}]])('refuses invalid %s before launch',async(field,value)=>{
    await expect(take('m1',{[field]:value,timeoutMs:200, ...(field==='env'?{env:{...env,...value}}:{})})).rejects.toThrow(/visible|role|pane/i);
  });
});
