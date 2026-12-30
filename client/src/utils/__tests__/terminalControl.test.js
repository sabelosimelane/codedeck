import { describe, it, expect, vi } from 'vitest';
import { createTerminalControl, describeControlStatus } from '../terminalControl';
function setup(onError=vi.fn()) {
 const sent=[]; const ws={readyState:1,send: v=>sent.push(JSON.parse(v))};
 const c=createTerminalControl({dimensions:()=>({cols:80,rows:24}),onState:vi.fn(),onError});
 c.connect(ws); c.session({attachmentId:'a',controllerId:null,controlRevision:0,cols:120,rows:30});
 return {c,ws,sent};
}
describe('terminal control fencing',()=>{
 it('does not report discarded input to an idle observer on suggestion resize or disconnect',()=>{
  const error=vi.fn();
  const {c,sent}=setup(error);
  c.ready();
  c.state({controllerId:'b',controlRevision:1,cols:80,rows:22,requestId:null});
  c.state({controllerId:null,controlRevision:2,cols:80,rows:24,requestId:null});
  expect(error).not.toHaveBeenCalled();
  expect(sent).toEqual([]);
 });
 it.each([
  ['hover','\x1b[<35;120;6M'],
  ['foreground colour','\x1b]10;rgb:ffff/eeee/0000\x1b\\'],
  ['background colour','\x1b]11;rgb:0000/0000/0000\x1b\\'],
  ['wheel','\x1b[<64;120;6M'],
  ['right click','\x1b[<2;120;6M'],
  ['focus','\x1b[I'],
  ['cursor report','\x1b[12;34R'],
 ])('only the current controller forwards %s, without claiming or queuing it',(_,report)=>{
  const {c,sent}=setup();
  const delivered=vi.fn();
  const state={controllerId:'b',controlRevision:1,cols:80,rows:24,requestId:null};
  c.state(state);
  c.input(report,delivered);
  c.ready();
  expect(c.input(report,delivered)).toBe(false);
  expect(sent).toEqual([]);
  c.input('x');
  expect(sent[0].type).toBe('claim_control');
  c.input(report,delivered);
  c.state({...state,controllerId:'a',controlRevision:2,requestId:sent[0].requestId});
  expect(sent.slice(1)).toEqual([{type:'input',data:'x',controlRevision:2}]);
  expect(delivered).not.toHaveBeenCalled();
  expect(c.input(report,delivered)).toBe(true);
  expect(sent.at(-1)).toEqual({type:'input',data:report,controlRevision:2});
  expect(delivered).toHaveBeenCalledTimes(1);
 });
 it.each(['\x1b[<0;8;9M','\x1b[<35;8;9Mx','\x1b[200~paste\x1b[201~'])('still claims for intentional input %j',data=>{
  const {c,sent}=setup();
  c.ready();
  c.input(data);
  expect(sent[0].type).toBe('claim_control');
 });
 it('still warns when a real input claim goes to a different controller',()=>{
  const error=vi.fn();
  const {c,sent}=setup(error);
  c.ready();
  c.input('draft');
  c.state({controllerId:'b',controlRevision:1,cols:80,rows:22,requestId:sent[0].requestId});
  expect(error).toHaveBeenCalledWith('Control changed before input was sent. Input was discarded.');
  expect(sent).toHaveLength(1);
 });
 it('does not claim on attachment or background recovery',()=>{ const {c,sent}=setup(); c.ready(); expect(sent).toEqual([]); });
 it('claims only after hydration and sends the first intentional input exactly once after acknowledgement',()=>{
  const {c,sent}=setup(); c.input('x'); expect(sent).toEqual([]); c.ready(); expect(sent[0].type).toBe('claim_control');
  const ack={controllerId:'a',controlRevision:1,cols:80,rows:24,requestId:sent[0].requestId}; c.state(ack); c.state(ack);
  expect(sent.filter(x=>x.type==='input')).toEqual([{type:'input',data:'x',controlRevision:1}]);
 });
 it('drops pending input on disconnect and never resends uncertain input',()=>{
  const {c,sent,ws}=setup(); c.ready(); c.input('danger'); const id=sent[0].requestId; c.disconnect();
  c.connect(ws); c.session({attachmentId:'b',controllerId:null,controlRevision:2,cols:80,rows:24}); c.ready();
  c.state({controllerId:'a',controlRevision:1,cols:80,rows:24,requestId:id}); expect(sent.filter(x=>x.type==='input')).toEqual([]);
 });
 it('fences resize and relinquishes control without disconnecting',()=>{
  const {c,sent}=setup(); c.ready(); c.resize(90,40); expect(sent).toEqual([]); c.claim();
  c.state({controllerId:'a',controlRevision:1,cols:80,rows:24,requestId:sent[0].requestId}); c.resize(90,40);
  expect(sent.at(-1)).toEqual({type:'resize',cols:90,rows:40,controlRevision:1});
  c.state({controllerId:'b',controlRevision:2,cols:30,rows:60,requestId:'other'}); expect(c.isController()).toBe(false);
 });
 it.each([null,{}, {attachmentId:'a',controllerId:null,controlRevision:-1,cols:80,rows:24}])('rejects invalid handshakes %j',value=>{const {c}=setup();expect(()=>c.session(value)).toThrow();});
});

it('reports queued input as unsent until the live socket send succeeds',()=>{const {c,sent}=setup();c.ready();const delivered=vi.fn();expect(c.input('draft',delivered)).toBe(false);expect(delivered).not.toHaveBeenCalled();c.state({controllerId:'a',controlRevision:1,cols:80,rows:24,requestId:sent[0].requestId});expect(delivered).toHaveBeenCalledTimes(1);});

describe('what a terminal says about who controls it',()=>{
 it('says nothing when this window controls the terminal, or before the state is known',()=>{
  expect(describeControlStatus({isController:true})).toBeNull();
  expect(describeControlStatus(null)).toBeNull();
 });
 it('says how to take control when another window has it',()=>{
  expect(describeControlStatus({isController:false})).toBe('Viewing · tap or type to take control');
 });
 it('rejects a state that does not say who controls',()=>{
  expect(()=>describeControlStatus({})).toThrow('isController');
  expect(()=>describeControlStatus({isController:'yes'})).toThrow('isController');
 });
});

describe('whether input would be sent at once',()=>{
 it('is true only for a hydrated terminal this window controls on an open socket',()=>{
  const {c,ws,sent}=setup(); expect(c.canSend()).toBe(false);
  c.claim(); expect(c.canSend()).toBe(false);
  c.ready(); expect(c.canSend()).toBe(false);
  c.state({controllerId:'a',controlRevision:1,cols:80,rows:24,requestId:sent[0].requestId}); expect(c.canSend()).toBe(true);
  ws.readyState=2; expect(c.canSend()).toBe(false);
  ws.readyState=1; expect(c.canSend()).toBe(true);
  c.state({controllerId:'b',controlRevision:2,cols:80,rows:24,requestId:'other'}); expect(c.canSend()).toBe(false);
 });
 it('is false for a controller that is not hydrated yet, and after a disconnect',()=>{
  const {c}=setup(); c.session({attachmentId:'a',controllerId:'a',controlRevision:1,cols:80,rows:24});
  expect(c.canSend()).toBe(false); c.ready(); expect(c.canSend()).toBe(true);
  c.disconnect(); expect(c.canSend()).toBe(false);
 });
 it('sends nothing by itself',()=>{const {c,sent}=setup();c.ready();c.canSend();expect(sent).toEqual([]);});
});
