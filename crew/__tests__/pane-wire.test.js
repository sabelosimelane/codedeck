import { describe, expect, it } from 'vitest';
import { launchPacket, readFrame, parentSession, panePid, requirePane } from '../src/terminal/pane-wire.js';

const packet = { command:'codex', args:['exec'], env:{PATH:'/opt/bin'}, prompt:'test', member:'m1', role:'builder', model:'example' };
describe('worker terminal boundary',()=>{
  it.each([
    ['command','unknown'], ['args',null], ['args',[false]], ['env',null], ['env',{PATH:null}], ['env',{'bad=key':'value'}],
    ['prompt',''], ['member','m0'], ['role','other'], ['model','x\nsecret'], ['env',{}],
  ])('refuses invalid launch %s',(key,value)=>{
    expect(()=>launchPacket({...packet,[key]:value})).toThrow(new RegExp(key,'i'));
  });
  it.each(['agy', 'cursor-agent', 'grok'])('accepts the registered %s command', command => {
    expect(launchPacket({ ...packet, command }).command).toBe(command);
  });
  it('accepts a member launch',()=>expect(launchPacket(packet)).toEqual(packet));
  it.each(['{}','null','bad','["out",3]','["err","?"]','["exit",-1]','["exit",false]','["other",2]'])('refuses invalid output %s',line=>{
    expect(()=>readFrame(line)).toThrow(/frame/);
  });
  it.each([null, undefined, '', 'bad name', 'x:y', 'x\n', 'x'.repeat(240)])('rejects invalid parent session %j', name => {
    expect(() => parentSession(name)).toThrow(/parent session/);
  });
  it.each(['','0','-1','2x','2\n3','1'])('refuses invalid pane pid %s',pid=>{
    expect(()=>panePid(pid)).toThrow(/pid/);
  });
  it.each([undefined,null,'', 'x','%0;'])('requires an identified parent terminal %s',pane=>{
    expect(()=>requirePane(pane)).toThrow(/pane/);
  });
});
