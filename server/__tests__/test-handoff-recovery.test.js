import { expect, it, vi } from 'vitest';
import { prepareTest } from '../pipelines/test-protocol.js';
import { decideClosure } from '../pipelines/closure-decision.js';

const dir = '.codedeck/runs/aaaaaaaa';
const coverage = ['NO TRACE state | pure conversion','NO TRACE handoff | no transfer',
  'NO TRACE recovery | no stored state','NO BOUNDARIES | no numeric limits',
  'NO RETRY local | no client','NO RETRY service | no request','NO RETRY resume | no persistence',
  'NO SUPPORT withdrawn | no decision','NO SUPPORT superseded | no revision','NO SUPPORT invalidated | no conditions'];
const proof = {checkId:'one',risk:'recovery',scenario:'Recovery probe',assertion:'Rejects invalid input',
  expectedFailure:'Missing validation',observed:'Refused',outcome:'pass',procedure:'Run the probe',
  evidence:dir+'/evidence/control.log',disposition:null,contract:null,baseline:null,repair:null};
const line = (fields = {}) => 'PROOF '+JSON.stringify({...proof,...fields});
const dry = {dryRun:true};

async function fixture({delivery=true,readOnly=true,progressFile=null,lockedTests=[],movedCommit=null,plan={status:'absent',required:false,phases:[]}}={}) {
  const step = {kind:'node',name:'Verify',agent:{name:'tester'},testCapability:'test-v1',readOnly,repeat:{mode:'loop_back'}};
  const run = {id:'example',host:'local',worktreePath:'/fixture',input:'x'.repeat(8000),
    definition:{steps:[step],notesDir:dir,progressFile,closureCapability:delivery?'delivery-v1':null}};
  const repository = {worktreePath:run.worktreePath,acceptanceDigest:'a'.repeat(64),repository:'fixture',baseCommit:'b'.repeat(40),headCommit:'a'.repeat(40),movedCommit,
    committedFiles:[],stagedFiles:[],unstagedFiles:[],untrackedFiles:[],inputFiles:[]};
  const manifest = {complete:true,progressRetryDigest:'8'.repeat(64),manifestDigest:'f'.repeat(64),repositories:[repository]};
  const snapshot = {id:'snapshot',digest:'d'.repeat(64),body:{lockedTests,requirements:[{id:'required',excerpt:'Convert a value'}]}};
  const events = [];
  const store = {readRunHistory:()=>({events}),appendChecks:vi.fn(entries=>events.push(...entries)),latestSnapshot:vi.fn(()=>snapshot)};
  const files = new Map([[proof.evidence,'executed']]);
  const bytes = path => Buffer.from(files.get(path.slice(run.worktreePath.length+1)));
  const fs = {
    stat:vi.fn(),realpath:async p=>p,readFile:async p=>bytes(p),
    lstat:async p=>({isFile:()=>true,isSymbolicLink:()=>false,nlink:1,get size(){return bytes(p).length;}}),
    open:async p=>({stat:async()=>({isFile:()=>true,nlink:1,size:bytes(p).length}),
      read:async buf=>({bytesRead:bytes(p).copy(buf)}),close:async()=>{}}),
  };
  const buildManifest = vi.fn(async()=>manifest);
  const test = await prepareTest({run,stepIndex:0,attempt:1,store,buildManifest,fs,
    readPlan:async()=>plan,
    readStepNote:async()=>({status:'present',content:files.get(dir+'/00-verify.md')})});
  function initial(lines=[...coverage,line()]) { files.set(dir+'/00-verify.initial.md',[test.header,...lines].join('\n')); }
  function final(lines=[line()]) { files.set(dir+'/00-verify.md',[test.header,'RECONCILED 1',...lines].join('\n')); }
  initial();
  final();
  return {test,initial,final,events,store,files,buildManifest,manifest,repository,snapshot};
}

it('replays five absent proofs in a single correction even with a long brief, and accepts an honest skip',async()=>{
  const {test,initial,events} = await fixture();
  initial([...coverage.slice(0,4),'RETRY local | local','RETRY service | service','RETRY resume | resume',
    'SUPPORT withdrawn | withdrawn','SUPPORT invalidated | invalid','SUPPORT superseded | superseded',
    line(),line({checkId:'local',risk:'retry-before',outcome:'skip',observed:'Missing test executable',disposition:'Environment blocked'})]);
  const result = await test.capture(1,dry);
  expect(result).toMatchObject({ok:false,action:'correct',stage:'test-initial'});
  for(const id of ['RETRY service','RETRY resume','SUPPORT withdrawn','SUPPORT invalidated','SUPPORT superseded'])
    expect(result.report).toContain(id);
  expect(result.report).not.toContain('RETRY local');
  // Verification never waits for the owner, so no correction sends the tester to them.
  expect(result.report).not.toContain('NEEDS_INPUT');
  expect(result.report).toMatch(/Nobody answers.*outcome skip/);
  expect(result.correction.length).toBeLessThan(2000);
  expect(result.report).not.toMatch(/xxxx|README|Earlier verdict/);
  expect(await test.capture(1)).toEqual(result);
  expect(events).toEqual([]);
});

it('collects independent trace, boundary, malformed, duplicate, unsafe contract and baseline issues without echoing private values',async()=>{
  const {test,initial,events,files}=await fixture();
  files.set('receipt.json','{"failure":"private contents"}');
  initial(['TRACE recovery | malformed','BOUNDARY private contents | x','PROOF {','PROOF {}',line(),line(),
    line({checkId:'wire',risk:'contract',evidence:'unsupported.mq4',contract:{version:'1',level:'local',source:'unsupported.foo',
      validAccepted:true,invalidRefused:true,mockDifference:'Rejects unknowns'}}),
    line({checkId:'prior',outcome:'baseline',disposition:'Earlier failure',evidence:'receipt.json',
      baseline:{checkId:'prior',failure:proof.observed,environment:'local',base:'c'.repeat(40)}})]);
  const result = await test.capture(1);
  expect(result.action).toBe('correct');
  for(const key of ['TRACE recovery','BOUNDARY','line 4','line 5','unique','unsupported.mq4','unsupported.foo','receipt.failure','baseCommit'])
    expect(result.report).toContain(key);
  expect(result.report).not.toContain('private contents');
  expect(events).toEqual([]);
});

it('runs identical gates without advancing, recording or revealing reconciliation in a dry run',async()=>{
  const {test,store,final}=await fixture();
  const before = await test.capture(1,dry);
  expect(before).toMatchObject({ok:false,action:'advance',stage:'test-initial'});
  expect(before.recorded).toBeUndefined();
  expect(JSON.stringify(before)).not.toMatch(/README|RECONCILED|required/);
  expect(store.appendChecks).not.toHaveBeenCalled();
  expect(await test.capture(1)).toMatchObject({action:'advance',recorded:true,correction:expect.stringContaining('RECONCILED')});
  expect(await test.capture(1,dry)).toBeNull();
  expect(await test.confirm(1,'COMPLETE',dry)).toMatchObject({action:'correct',report:expect.stringContaining('Missing proof IDs: required')});
  final([line(),line({checkId:'required'})]);
  expect(await test.confirm(1,'COMPLETE',dry)).toBeNull();
  expect(store.appendChecks).toHaveBeenCalledTimes(1);
  expect(await test.confirm(1,'COMPLETE')).toBeNull();
  expect(store.appendChecks).toHaveBeenCalledTimes(2);
});

it.each([null,{},false,{dryRun:'yes'},{dryRun:false,extra:1}])('rejects invalid dry-run options %# before writes',async opts=>{
  const {test,events}=await fixture();
  await expect(test.capture(1,opts)).rejects.toThrow(/dryRun/);
  await expect(test.confirm(1,'CONTINUE',opts)).rejects.toThrow(/dryRun/);
  expect(events).toEqual([]);
});

it('blocks unexplained drift and rewritten immutable evidence instead of rebaselining them',async()=>{
  const {test,buildManifest,manifest,files,events}=await fixture();
  buildManifest.mockResolvedValueOnce({...manifest,manifestDigest:'d'.repeat(64)});
  expect(await test.capture(1)).toMatchObject({action:'blocked',reason:expect.stringContaining('inputs changed')});
  expect(events).toHaveLength(0);
  expect(await test.capture(1)).toMatchObject({recorded:true});
  files.set(proof.evidence,'edited');
  expect(await test.confirm(1,'CONTINUE')).toMatchObject({action:'blocked',stage:'test-final',reason:expect.stringMatching(/evidence changed/i)});
  expect(events).toHaveLength(1);
});

it('blocks unavailable inputs and read-only violations, propagates unknown errors without offering fabricated repairs',async()=>{
  const {test,buildManifest,manifest,repository,events}=await fixture();
  buildManifest.mockRejectedValueOnce(new Error('storage failed'));
  await expect(test.capture(1)).rejects.toThrow('storage failed');
  buildManifest.mockResolvedValueOnce({...manifest,complete:false});
  expect(await test.capture(1)).toMatchObject({action:'blocked'});
  expect(await test.capture(1)).toMatchObject({recorded:true});
  buildManifest.mockResolvedValueOnce({...manifest,repositories:[{...repository,unstagedFiles:[{path:'app.js',digest:'a'.repeat(64)}]}]});
  expect(await test.confirm(1,'COMPLETE')).toMatchObject({action:'blocked',reason:expect.stringContaining('read-only')});
  expect(events).toHaveLength(1);
});

it('retains negative evidence from real submissions and requires a matching repair per failing check',async()=>{
  const {test,final,events}=await fixture({delivery:false});
  const failing = ['case.one','case.two'].map(checkId=>line({checkId,outcome:'fail',disposition:'Return to developer'}));
  final(failing);
  const result=await test.confirm(1,'COMPLETE',dry);
  expect(result).toMatchObject({action:'correct',stage:'test-final',reason:expect.stringContaining('CONTINUE')});
  expect(result.report).toMatch(/REPAIR.*case.one.*case.two/s);
  expect(events).toEqual([]);
  expect(await test.confirm(1,'COMPLETE')).toEqual(result);
  expect(events.map(e=>e.body.outcome)).toEqual(['fail','fail']);
  final([...failing,'REPAIR 1 case.one | app.js | First case']);
  expect(await test.confirm(1,'CONTINUE',dry)).toMatchObject({reason:expect.stringContaining('case.two')});
  final([...failing,'REPAIR 1 case.one | app.js | First case','REPAIR 1 case.two | app.js | Second case']);
  expect(await test.confirm(1,'CONTINUE',dry)).toBeNull();
});

it.each([null,0,-1,'1',1.5])('requires a positive pass for preflight and actual submissions %#', async pass=>{
  const {test,events}=await fixture();
  await expect(test.capture(pass,dry)).rejects.toThrow(/pass/);
  await expect(test.confirm(pass,'COMPLETE')).rejects.toThrow(/pass/);
  expect(events).toEqual([]);
});

it.each(['UNKNOWN','NEEDS_INPUT','complete',null])('only supports preflight of closing signals %#',async signal=>{
  const {test,events}=await fixture({delivery:false});
  await expect(test.confirm(1,signal,dry)).rejects.toThrow(/signal/);
  expect(events).toEqual([]);
});

it('keeps stale headers and independently malformed final proof lines in a single rejection',async()=>{
  const {test,files,events}=await fixture({delivery:false});
  files.set(dir+'/00-verify.md','TEST-PROOF 2 stale\nPROOF {}\nPROOF {');
  const result=await test.confirm(1,'COMPLETE');
  expect(result.report).toMatch(/Expected TEST-PROOF 1.*line 2.*line 3/s);
  expect(events).toEqual([]);
});

it('does not restart into a modified read-only worktree when initial evidence is collected',async()=>{
  const {test,events,manifest,repository,buildManifest}=await fixture();
  buildManifest.mockResolvedValueOnce({...manifest,manifestDigest:'e'.repeat(64),
    repositories:[{...repository,unstagedFiles:[{path:'app.js',digest:'a'.repeat(64)}]}]});
  expect(await test.capture(1)).toMatchObject({action:'blocked',reason:expect.stringMatching(/read-only/)});
  expect(events).toEqual([]);
});

it.each([
  [false,[],false,'restart'],
  [true,[],false,'blocked'],
  [false,['todo.md'],false,'blocked'],
  [false,[],true,'blocked'],
])('permits fresh attempts only for proven progress commentary %#',async(readOnly,lockedTests,changedSnapshot,action)=>{
  const {test,store,events,manifest,buildManifest}=await fixture({readOnly,lockedTests,progressFile:'todo.md'});
  buildManifest.mockResolvedValueOnce({...manifest,manifestDigest:'4'.repeat(64),repositories:[{...manifest.repositories[0],acceptanceDigest:'d'.repeat(64)}]});
  if(changedSnapshot) store.latestSnapshot.mockReturnValueOnce({id:'changed',digest:'1'.repeat(64)});
  const reply=await test.capture(1);
  expect(reply).toMatchObject({action});
  if (action==='restart') expect(reply).toMatchObject({restartDigest:'4'.repeat(64),restartSnapshotDigest:'d'.repeat(64)});
  else expect(reply.restartDigest).toBeUndefined();
  expect(events).toEqual([]);
});

async function correctedTest(options={}, extra=[]) {
  const ctx=await fixture({readOnly:false,progressFile:'todo.md',...options});
  const {test,repository,buildManifest,manifest,final}=ctx;
  expect(await test.capture(1)).toMatchObject({recorded:true});
  const repair={path:'src/count.test.js',before:'truthiness only',after:'checks exact count'};
  const corrected=line({checkId:'required',repair});
  final([line(),corrected,...extra]);
  const edit={path:repair.path,digest:'b'.repeat(64)};
  const changed={...repository,unstagedFiles:[edit],inputFiles:[edit]};
  const candidate={...manifest,manifestDigest:'4'.repeat(64),repositories:[changed]};
  buildManifest.mockResolvedValue(candidate);
  return {...ctx,corrected,changed,candidate};
}

it.each(['COMPLETE','CONTINUE'])('restarts final verification on a documented test correction via %s without transferring passes',async signal=>{
  const {test,events}=await correctedTest();
  const expected={ok:false,action:'restart',stage:'test-final',restartDigest:'4'.repeat(64),restartSnapshotDigest:'d'.repeat(64)};
  expect(await test.confirm(1,signal,dry)).toMatchObject(expected);
  expect(await test.confirm(1,signal)).toMatchObject(expected);
  expect(events.map(e=>e.kind)).toEqual(['initial_test']);
});

it('explains that a test correction needs fresh verification despite earlier instructions',async()=>{
  const {test}=await correctedTest();
  expect(await test.reconcile()).toMatch(/override.*test.*CONTINUE.*fresh.*suite/i);
});

it.each(['read-only','locked','undocumented','product edit','revision','requirements','deleted','progress','bad evidence',
  'uncompared input','required input','missing input list','invalid input path','invalid input digest','missing edited input'])(
  'does not grant a correction retry for %s',async kind=>{
    const {test,events,store,final,changed,files}=await correctedTest({
      readOnly:kind==='read-only',lockedTests:kind==='locked'?['src/count.test.js']:[],
    });
    if(kind==='undocumented') final();
    if(kind==='product edit') changed.unstagedFiles.push({path:'app.js',digest:'a'.repeat(64)});
    if(kind==='revision') changed.headCommit='f'.repeat(40);
    if(kind==='requirements') store.latestSnapshot.mockReturnValue({id:'other',digest:'0'.repeat(64)});
    if(kind==='deleted') changed.unstagedFiles[0].digest='DELETED';
    if(kind==='progress') changed.acceptanceDigest='e'.repeat(64);
    if(kind==='bad evidence') files.set(proof.evidence,'');
    if(kind==='uncompared input') changed.inputFiles.push({path:'linked.js',digest:'UNCOMPARED'});
    if(kind==='required input') changed.inputFiles.push({path:'ignored/spec.md',digest:'e'.repeat(64)});
    if(kind==='missing input list') delete changed.inputFiles;
    if(kind==='invalid input path') changed.inputFiles.push({path:null,digest:'a'.repeat(64)});
    if(kind==='invalid input digest') changed.inputFiles[0]={path:'src/count.test.js',digest:null};
    if(kind==='missing edited input') changed.inputFiles=[];
    expect(await test.confirm(1,'COMPLETE')).toMatchObject({action:'blocked'});
    expect(events.map(e=>e.kind)).toEqual(['initial_test']);
  });

it('still routes actual failures back to Develop when a test was also corrected',async()=>{
  const failure=line({checkId:'other',outcome:'fail',disposition:'Repair the count'});
  const {test,events}=await correctedTest({},[failure,'REPAIR 1 other | app.js | Wrong count']);
  expect(await test.confirm(1,'CONTINUE')).toBeNull();
  expect(events.some(e=>e.kind==='check' && e.body.outcome==='fail')).toBe(true);
});

it('does not rebaseline changed revisions or lost evidence once initial claims exist',async()=>{
  const {test,files,manifest,repository,buildManifest}=await fixture({readOnly:false,progressFile:'todo.md'});
  expect(await test.capture(1)).toMatchObject({recorded:true});
  buildManifest.mockResolvedValueOnce({...manifest,repositories:[{...repository,headCommit:'f'.repeat(40)}]});
  expect(await test.confirm(1,'CONTINUE')).toMatchObject({action:'blocked',reason:expect.stringMatching(/revision/)});
  files.set(proof.evidence,'');
  expect(await test.confirm(1,'COMPLETE')).toMatchObject({action:'blocked',reason:expect.stringMatching(/Evidence changed/)});
});

it('does not accept malformed REPAIR metadata on an otherwise positive result',async()=>{
  const {test,final,events}=await fixture({delivery:false});
  final([line(),'REPAIR 1 | app.js | Missing check']);
  expect(await test.confirm(1,'CONTINUE',dry)).toMatchObject({action:'correct',reason:expect.stringMatching(/check id/)});
  expect(events).toEqual([]);
});

it('preserves a valid failure when a malformed repair line needs correction',async()=>{
  const {test,final,events}=await fixture({delivery:false});
  final([line({outcome:'fail',disposition:'Return to developer'}),'REPAIR 1 | app.js | Wrong count']);
  expect(await test.confirm(1,'CONTINUE')).toMatchObject({action:'correct',reason:expect.stringMatching(/check id/)});
  expect(events.map(event=>event.body.outcome)).toEqual(['fail']);
});

it('checks the initial HEAD even if a different revision has the same content digest',async()=>{
  const {test,manifest,repository,buildManifest,events}=await fixture();
  buildManifest.mockResolvedValueOnce({...manifest,repositories:[{...repository,headCommit:'d'.repeat(40)}]});
  expect(await test.capture(1)).toMatchObject({action:'blocked',reason:expect.stringContaining('revision')});
  expect(events).toEqual([]);
});

it.each([[true,[]],[false,['todo.md']]])('protects read-only and locked progress inputs during reconciliation %#',async(readOnly,lockedTests)=>{
  const {test,manifest,repository,buildManifest,events}=await fixture({readOnly,lockedTests,progressFile:'todo.md'});
  expect(await test.capture(1)).toMatchObject({recorded:true});
  buildManifest.mockResolvedValueOnce({...manifest,manifestDigest:'4'.repeat(64),
    repositories:[{...repository,acceptanceDigest:'d'.repeat(64)}]});
  expect(await test.confirm(1,'COMPLETE')).toMatchObject({action:'blocked',reason:expect.stringMatching(/read-only|locked/)});
  expect(events).toHaveLength(1);
});

it.each(['validate-handoff.mjs','handoff-0-1.txt','handoff-brief-1-1.txt','handoff-deliveries-1-1.txt','handoff-request.txt','handoff-response.txt'])('rejects controller output %s as evidence of behaviour', async name=>{
  const {files,test,initial,events}=await fixture();
  const evidence=dir+'/'+name;
  files.set(evidence,'READY');
  initial([...coverage,line({evidence})]);
  expect(await test.capture(1)).toMatchObject({ok:false,action:'correct',reason:expect.stringMatching(/handoff/i)});
  expect(events).toEqual([]);
});

const dst = 'r14.settle.dst-republish';
function historicCheck(events, manifest, fields, candidateDigest=manifest.manifestDigest) {
  const item={...proof,...fields};
  events.push({kind:'check',snapshotId:'snapshot',body:{stepIndex:0,protocol:'test-v1',pass:1,attempt:14,
    candidateDigest,snapshotDigest:'d'.repeat(64),checkId:item.checkId,outcome:item.outcome,proof:item}});
}

it('trade-relay 87ab8616 keeps prior failures private, then identifies the exact missing coverage before resubmission',async()=>{
  const {test,events,manifest,final}=await fixture();
  historicCheck(events,manifest,{checkId:dst,risk:'combination',outcome:'fail',disposition:'repair'},'b'.repeat(64));
  historicCheck(events,manifest,{checkId:dst,risk:'recovery'});
  expect(test.firstBrief).not.toContain(dst);
  expect(JSON.stringify(await test.capture(1,dry))).not.toContain(dst);
  const answer=await test.capture(1);
  expect(answer.correction).toContain(dst+' [combination]');
  const count=events.length;
  for (const outcome of ['pass','fail']) {
    final([line(),line({checkId:dst,risk:'recovery',outcome,disposition:outcome==='fail'?'repair':null})]);
    for (const options of [dry,undefined]) {
      expect(await test.confirm(1,'COMPLETE',options)).toMatchObject({action:'correct',
        report:expect.stringMatching(/r14\.settle\.dst-republish.*combination.*recovery/)});
      expect(events).toHaveLength(count);
    }
  }
  final([line(),line({checkId:'required'}),line({checkId:dst,risk:'combination'})]);
  expect(await test.confirm(1,'COMPLETE')).toBeNull();
});

it('does not freeze an incompatible independent check ID into the immutable note',async()=>{
  const {test,events,manifest,initial}=await fixture();
  historicCheck(events,manifest,{checkId:dst,risk:'combination',outcome:'fail',disposition:'repair'});
  initial([...coverage,line({checkId:dst})]);
  const answer=await test.capture(1);
  expect(answer).toMatchObject({action:'correct',stage:'test-initial'});
  expect(answer.report).toContain('distinct');
  expect(answer.report).not.toMatch(/combination|prior failure|outcome.*fail/i);
  expect(events).toHaveLength(1);
});

it('only lists outstanding checks after independent capture, preserving failures, stale inputs and missing evidence',async()=>{
  const {test,events,manifest}=await fixture();
  historicCheck(events,manifest,{checkId:'verified-on-this-candidate',evidence:'app.js'});
  historicCheck(events,manifest,{checkId:'previous-candidate'},'a'.repeat(64));
  historicCheck(events,manifest,{checkId:'artifact-replaced'});
  events.at(-1).body.evidenceDigest='b'.repeat(64);
  const {correction}=await test.capture(1);
  expect(correction).not.toContain('verified-on-this-candidate');
  expect(correction).toContain('previous-candidate');
  expect(correction).toContain('artifact-replaced');
  expect(correction).toContain('CONTINUE');
  expect(correction).toContain('COMPLETE');
});

it.each([0,1,2])('lists unresolved findings and failed checks with %i open phases, deferring unrelated passes while a phase is open',async open=>{
  const plan={status:'phased',required:true,phases:[{number:1,title:'Save',done:open===0?1:0,total:1},{number:2,title:'Show',done:open===2?0:1,total:1}]};
  const {test,events,manifest}=await fixture({plan});
  historicCheck(events,manifest,{checkId:dst,risk:'combination',outcome:'fail',disposition:'repair'});
  historicCheck(events,manifest,{checkId:'old-green'},'a'.repeat(64));
  events.push({kind:'finding',body:{severity:'high',findingKey:'unverified-finding'}});
  const {correction}=await test.capture(1);
  expect(correction).toContain('unverified-finding');
  expect(correction).toContain(dst+' [combination]');
  expect(correction.includes('old-green')).toBe(open===0);
  expect(correction.includes('Tasks of the plan are still unticked')).toBe(open>0);
});

const movedCommit = 'c'.repeat(40);
const movedDefect = {checkId:'badge.order',risk:'duplicates',scenario:'Print two badges at once',assertion:'Badges print in queue order',
  expectedFailure:'Badges swapped',observed:'Second badge printed first',outcome:'baseline',procedure:'Run the badge probe',
  evidence:dir+'/evidence/moved.json',disposition:'Moved from Main: two badges can print out of order',
  baseline:{base:movedCommit,checkId:'badge.order',environment:'local',failure:'Second badge printed first'}};
const movedReceipt = JSON.stringify({base:movedCommit,checkId:'badge.order',procedure:'Run the badge probe',
  failure:'Second badge printed first',environment:'local',candidateEnvironment:'local'});

it('tells Verify to report a defect of code moved from Main to the owner, in both parts of the review',async()=>{
  const {test} = await fixture({movedCommit});
  const {correction} = await test.capture(1);
  for (const brief of [test.firstBrief,correction]) {
    expect(brief).toContain(`git diff ${movedCommit}^ ${movedCommit}`);
    expect(brief).toContain('"Moved from Main: "');
    expect(brief).toMatch(/no FINDING, REPAIR or IMPACT line/);
  }
  const plain = await fixture();
  expect(plain.test.firstBrief).not.toContain('moved from Main');
  expect((await plain.test.capture(1)).correction).not.toContain('moved from Main');
});

it('leaves a defect of moved code to the owner instead of sending it back for repair',async()=>{
  const {test,initial,final,events,files,manifest,snapshot} = await fixture({movedCommit});
  files.set(movedDefect.evidence,movedReceipt);
  initial([...coverage,line(),line(movedDefect)]);
  expect(await test.capture(1)).toMatchObject({recorded:true});
  final([line(),line({checkId:'required'}),line(movedDefect)]);
  expect(await test.confirm(1,'COMPLETE')).toBeNull();
  const judged = {snapshot,events,candidateDigest:manifest.manifestDigest,testIndex:0,reviewIndex:null,tasksComplete:true,
    baseCommits:manifest.repositories.map(repo=>repo.baseCommit)};
  expect(decideClosure(judged)).toEqual({status:'deferred',route:null,reasons:[],deferrals:[],
    unverified:[{id:'badge.order',outcome:'baseline',reason:'Moved from Main: two badges can print out of order'}]});
});

it('lets a check without a result get one later, and keeps every result of the first judgement',async()=>{
  const {test,initial,final,events} = await fixture();
  const skip={checkId:'device',risk:'boundary',outcome:'skip',observed:'Not run',disposition:'No device here'};
  const flaky={checkId:'timing',risk:'recovery',outcome:'flaky',observed:'Failed once',disposition:'Not compared yet'};
  initial([...coverage,line(),line(skip),line(flaky)]);
  expect(await test.capture(1)).toMatchObject({recorded:true});
  const required=line({checkId:'required'});
  const refused=async(...lines)=>{ final([line(),required,...lines]); return (await test.confirm(1,'COMPLETE',dry))?.reason; };
  expect(await refused(line(skip),line(flaky))).toBeUndefined();
  expect(await refused(line({...skip,outcome:'pass',observed:'Ran on the simulator',disposition:null}),line(flaky))).toBeUndefined();
  expect(await refused(line({...skip,disposition:'Tried the simulator, it has no camera'}),line({...flaky,disposition:'No base build possible'}))).toBeUndefined();
  // A seen failure is never turned into a pass, a claim keeps its risk, and none may disappear.
  expect(await refused(line(skip),line({...flaky,outcome:'pass',disposition:null}))).toMatch(/Preserve independent PROOF timing/);
  expect(await refused(line({...skip,risk:'recovery',outcome:'pass',disposition:null}),line(flaky))).toMatch(/Preserve independent PROOF device/);
  expect(await refused(line(flaky))).toMatch(/Preserve independent PROOF device/);
  // The closing decision does not track an excluded check, so relabelling one would hide it from the owner.
  expect(await refused(line({...skip,outcome:'excluded'}),line(flaky))).toMatch(/Preserve independent PROOF device/);
  expect(await refused(line(skip),line({...flaky,outcome:'excluded'}))).toMatch(/Preserve independent PROOF timing/);
  expect(await refused(line(skip),line({...flaky,outcome:'skip'}))).toMatch(/Preserve independent PROOF timing/);
  expect(await refused(line(skip),line(flaky)).then(()=>{ final([line({observed:'Changed'}),required,line(skip),line(flaky)]); return test.confirm(1,'COMPLETE',dry); }))
    .toMatchObject({reason:expect.stringMatching(/Preserve independent PROOF one/)});
  expect(events.filter(event=>event.kind==='check')).toEqual([]);
});

it('refuses a moved-code claim that its receipt does not show on the moved commit',async()=>{
  const {test,initial,events,files} = await fixture({movedCommit});
  files.set(movedDefect.evidence,movedReceipt.replace(movedCommit,'b'.repeat(40)));
  initial([...coverage,line(),line(movedDefect)]);
  expect(await test.capture(1)).toMatchObject({action:'correct',report:expect.stringContaining('receipt.base must match')});
  expect(events).toEqual([]);
});

it('says that a product fix is never made by this step, whatever the step prompt allows',async()=>{
  for (const delivery of [true,false]) {
    const {test} = await fixture({delivery});
    expect(test.brief).toContain('This overrides any instruction to fix a defect yourself');
    expect(test.brief).toContain('exact change in its REPAIR line');
  }
  const {test} = await fixture();
  expect((await test.capture(1)).correction).toContain('This overrides any instruction to fix a defect yourself');
});

it('tells Verify how to report a suite that also fails on the base, only when full suites run',async()=>{
  const {test} = await fixture();
  expect(test.firstBrief).not.toContain('also fails on the recorded base');
  const {correction} = await test.capture(1);
  expect(correction).toContain('also fails on the recorded base');
  // One unlucky run on the base must not excuse a test the change made unreliable.
  expect(correction).toMatch(/fails only sometimes.*at least 5 runs each.*same load.*both counts.*more often with the change.*flaky/);
  expect(correction).toContain('procedure exactly the command of its SUITE line');
  expect(correction).toMatch(/no FINDING, REPAIR or IMPACT line/);
  expect(correction).not.toMatch(/owner then decides|asks the owner/);
  const phases = [{number:1,title:'Store',done:1,total:1},{number:2,title:'Show',done:0,total:2}];
  const partial = await fixture({plan:{status:'phased',required:true,phases}});
  expect((await partial.test.capture(1)).correction).not.toContain('also fails on the recorded base');
});
