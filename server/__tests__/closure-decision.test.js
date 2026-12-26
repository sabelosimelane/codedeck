import { describe, it, expect } from 'vitest';
import { assessClosure, decideClosure, requiredCheckIds, requiredCheckRisks, assessChecks, deferralCandidates } from '../pipelines/closure-decision.js';

const digest = 'a'.repeat(64);
const stale = 'b'.repeat(64);
const baseCommits = ['d'.repeat(40)];
const snapshot = {id:'scope',digest:'c'.repeat(64),body:{
  requirements:[{id:'A',applicability:'required'},{id:'B',applicability:'optional'}],
  dependencies:[], decisions:[],
}};
const event = (kind, body, actor='agent:Tester') => ({kind,body,actor,snapshotId:snapshot.id});
const stage = {stepIndex:1,attempt:1,candidateDigest:digest};
const review = [
  event('scope',{...stage,scope:'whole_change',independent:true,completionBlocked:false,context:'fresh'},'server'),
  event('initial_review',{...stage,findings:[]}),
  event('reconciliation',stage),
];
const check = (checkId='A',outcome='pass',overrides={}) => event('check',{
  protocol:'test-v1',snapshotDigest:snapshot.digest,stepIndex:2,attempt:1,pass:1,candidateDigest:digest,
  checkId,outcome,...overrides,proof:{checkId,outcome,risk:'recovery',procedure:'simulate error',
    disposition:outcome === 'pass' ? null : 'Await investigation', ...overrides.proof},
});
const decide = (events,overrides={}) => decideClosure({
  snapshot,events,candidateDigest:digest,reviewIndex:1,testIndex:2,tasksComplete:true,baseCommits,...overrides,
});
const amended = body => ({snapshot:{...snapshot,body:{...snapshot.body,...body}}});
const disposition = (id,actor='owner') => event('disposition',{action:'defer',requirementId:id,reason:'pending field trial'},actor);
const verified = {status:'verified',route:null,reasons:[],deferrals:[]};
// A run never waits for its owner: what no agent could settle is listed for after the run.
const left = (...unverified) => ({status:'deferred',route:null,reasons:[],deferrals:[],unverified});
const open = (id,outcome,reason='Await investigation') => ({id,outcome,reason});

describe('closing evidence',()=>{
  it('reuses matching evidence and allows Verify without a reviewer',()=>{
    expect(decide([...review,check()])).toEqual(verified);
    expect(decide([check()],{reviewIndex:null})).toEqual(verified);
    expect(decide([...review,check('A','pass',{stepIndex:1})],{testIndex:1})).toEqual(verified);
  });
  it.each([
    ['partial',review.slice(0,2)],['unordered',[review[1],review[0],review[2]]],
    ['reopened',[...review,review[0]]],
    ['phase scope only',[event('scope',{...stage,scope:'phase',independent:false,completionBlocked:false,context:'fresh'},'server'),...review.slice(1)]],['reused',[event('scope',{...review[0].body,independent:false},'server'),...review.slice(1)]],
    ['mismatched attempt',[...review.slice(0,2),event('reconciliation',{...stage,attempt:2})]],
    ['stale review',[review[0],event('initial_review',{...stage,candidateDigest:stale,findings:[]}),review[2]]],
  ])('requires a fresh whole-change review (%s)',(_,events)=>{
    expect(decide([...events,check()]).route).toBe('review');
  });
  it('refuses unknown candidates and incomplete tasks',()=>{
    expect(decide([...review,check()],{candidateDigest:null}).route).toBe('owner');
    expect(decide([...review,check()],{tasksComplete:false}).route).toBe('repair');
  });
  it.each([{candidateDigest:stale},{snapshotDigest:stale},{stepIndex:9},{protocol:null}] )('cannot reuse mismatched %j',override=>{
    expect(decide([...review,check('A','pass',override)]).route).toBe('test');
  });
  it.each(['skip','excluded','baseline','flaky'])('never counts %s as verified',outcome=>{
    expect(decide([...review,check(),check('A',outcome),check('other')])).toEqual(left(open('A',outcome)));
  });
  it('keeps a failure across changes until specifically repaired',()=>{
    const events=[...review,check('X','fail',{candidateDigest:stale}),check(),check('X','skip'),disposition('X')];
    expect(decide(events).route).toBe('repair');
    // Proof under another risk keeps the failure open. Only Test can supply the
    // missing evidence, so it is asked for it by check, field and value.
    expect(decide([...events,check('X','pass',{proof:{risk:'suite'}})])).toEqual({status:'blocked',route:'test',deferrals:[],
      reasons:[expect.stringMatching(/^Check X: field risk expected "recovery" \(the check failed under that risk in Test attempt 1\), received "suite"\./)]});
    expect(decide([...events,check('X')])).toEqual(verified);
  });
  it('keeps stale repair evidence with Develop even when the risk also differs',()=>{
    const history=[...review,check(),check('X','fail'),check('X','pass',{candidateDigest:stale})];
    expect(decide(history)).toMatchObject({status:'blocked',route:'repair'});
    for(const staleInput of [{candidateDigest:stale},{snapshotDigest:stale},{stepIndex:9}]){
      const wrong=check('X','pass',{...staleInput,proof:{risk:'combination'}});
      expect(decide([...history,wrong])).toMatchObject({status:'blocked',route:'repair'});
    }
    expect(decide([...history,check('X','fail')]).route).toBe('repair');
    expect(decide([...history,check('X')])).toEqual(verified);
  });
  it('keeps prior suite and case obligations when a candidate changes',()=>{
    const events=[...review,check('tests','pass',{candidateDigest:stale,proof:{risk:'suite'}}),check()];
    expect(decide(events).route).toBe('test');
    expect(decide([...events,check('tests','pass',{proof:{risk:'suite'}})])).toEqual(verified);
  });
  it('requires later matching proof for each distinct blocking finding',()=>{
    const findings=[{severity:'critical',check:'F1'},{severity:'high',check:'missing field'},{severity:'low',check:'F3'}];
    const events=[review[0],check('F1'),event('initial_review',{...stage,findings}),review[2],check(),
      event('finding',{findingKey:'lost',severity:'high',status:'open'})];
    expect(requiredCheckIds(snapshot,events)).toEqual(['A','F1','review-1-1-2','lost']);
    expect(decide(events).route).toBe('repair');
    expect(decide([...events,check('F1'),check('lost')]).reasons.join()).toContain('review-1-1-2');
    expect(decide([...events,check('F1'),check('lost'),check('review-1-1-2')])).toEqual(verified);
  });
  it('accepts only named current owner deferrals, never over a failed check',()=>{
    const events=[...review,check('other')];
    for (const e of [disposition('B'),disposition('A','agent:Tester'),{...disposition('A'),snapshotId:'old'}])
      expect(decide([...events,e]).route).toBe('test');
    expect(decide([...events,disposition('A')])).toEqual({status:'deferred',deferrals:['A'],route:null,reasons:[]});
    expect(decide([...events,check('A','fail'),disposition('A')]).route).toBe('repair');
  });
  it('requires owner input for missing external proof and unresolved original coverage',()=>{
    // A dependency nobody decided on is a check like any other: Test proves it or it is listed for the owner.
    const dependent=amended({dependencies:[{id:'dep',critical:true,available:false}]});
    expect(decide([...review,check()],dependent)).toMatchObject({status:'blocked',route:'test',reasons:['Provide current passing proof for dep']});
    expect(decide([...review,check(),check('dep','skip')],dependent)).toEqual(left(open('dep','skip')));
    expect(decide([...review,check(),check('dep')],dependent)).toEqual(verified);
    for(const body of [{coverage:{status:'partial'}},{diff:{omissions:[{id:'lost'}]}},{diff:{weakened:[{id:'weak'}]}}])
      expect(decide([...review,check()],amended(body)).route).toBe('owner');
  });
  it('binds a local replacement to the exact owner procedure',()=>{
    const options=amended({dependencies:[{id:'dep',critical:true,available:false}],
      decisions:[{id:'dep',action:'replace',value:'validate locally',reason:'offline'}]});
    expect(requiredCheckIds(options.snapshot,[])).toEqual(['A','dep']);
    expect(decide([...review,check(),check('dep')],options).route).toBe('test');
    expect(decide([...review,check(),check('dep','pass',{proof:{procedure:'validate locally',risk:'contract'}})],options)).toEqual(verified);
  });
  it('requires contract evidence and preserves dependency deferrals',()=>{
    const dependencies=[{id:'dep',critical:true,available:true,label:'consumer.json',check:'Compare the consumer contract with the actual payload'}];
    expect(decide([...review,check(),check('dep')],amended({dependencies})).route).toBe('test');
    expect(decide([...review,check(),check('dep','pass',{proof:{risk:'contract',contract:{source:'consumer.json'}}})],amended({dependencies}))).toEqual(verified);
    const options=amended({dependencies,decisions:[{id:'dep',action:'defer',reason:'owner check',value:'manual'}]});
    expect(decide([...review,check()],options)).toMatchObject({status:'deferred',deferrals:['dep']});
  });
  it('never certifies empty proof or a legacy generic pass',()=>{
    const options=amended({requirements:[]});
    expect(decide([...review,event('check',{checkId:'x',outcome:'pass'})],options).route).toBe('test');
    expect(decide([...review,check()],options)).toEqual(verified);
  });
  it.each([{reviewIndex:-1},{testIndex:null},{events:null},{tasksComplete:1},{candidateDigest:'bad'},{snapshot:null}])('rejects invalid decision inputs %j',args=>{
    expect(()=>decide([],args)).toThrow(/closure/i);
  });
});

describe('closing identities',()=>{
  it('compares supplied and discovered contract paths, not just risk categories',()=>{
    const dep={id:'dep',critical:true,available:true,label:'original.json',check:'Compare the consumer contract with the actual payload'};
    const run=(decisions,source)=>decide([...review,check(),check('dep','pass',{proof:{risk:'contract',contract:{source}}})],
      amended({dependencies:[dep],decisions}));
    const provide=[{id:'dep',action:'provide',value:'pinned.json',reason:'local'}];
    expect(run([],'other.json').route).toBe('test');
    expect(run(provide,'original.json').route).toBe('test');
    expect(run(provide,'pinned.json')).toEqual(verified);
  });
  it('requires suite evidence for explicit named suites',()=>{
    const options=amended({requiredSuites:['server']});
    expect(requiredCheckIds(options.snapshot,[])).toContain('server');
    expect(decide([...review,check(),check('server')],options).route).toBe('test');
    expect(decide([...review,check(),check('server','pass',{proof:{risk:'suite'}})],options)).toEqual(verified);
  });
  it('never clears a switched risk failure with an earlier category',()=>{
    const events=[...review,check(),check('A','fail',{proof:{risk:'boundary'}})];
    const relabelled = decide([...events,check()]);
    expect(relabelled).toMatchObject({status:'blocked',route:'test'});
    expect(relabelled.reasons).toEqual([expect.stringContaining('Check A: field risk expected "boundary"')]);
    expect(relabelled.reasons[0]).toContain('received "recovery"');
    expect(decide([...events,check('A','pass',{proof:{risk:'boundary'}})])).toEqual(verified);
  });
  it('does not treat an agent as owner or accept a fabricated pass',()=>{
    const options=amended({dependencies:[{id:'dep',critical:true,available:false}],
      decisions:[{id:'dep',action:'defer',actor:'agent:Tester',reason:'convenient'}]});
    expect(decide([...review,check()],options)).toMatchObject({status:'blocked',route:'test',deferrals:[]});
    expect(decide([...review,check('A','pass',{proof:{outcome:'fail'}})]).route).toBe('test');
  });
  it.each([{dependencies:[{id:'x'}]}, {requiredSuites:'abc'}, {requirements:[{id:''}]},
    {coverage:{status:'bogus'}},{decisions:null}])('refuses malformed scope %j',body=>{
      expect(()=>decide([...review,check()],amended(body))).toThrow(/closure/);
    });
  it.each(['skip','flaky','baseline'])('requires a named disposition for %s',outcome=>{
    expect(()=>decide([...review,check('A',outcome,{proof:{disposition:null}})])).toThrow(/closure/);
  });
});

it('allows a corrected contract claim after an unrelated positive claim under its ID',()=>{
  const dependencies=[{id:'d',label:'spec.json',check:'Compare the consumer contract with the actual payload',critical:true,available:true}];
  const events=[...review,check(),check('d'),check('d','pass',{proof:{risk:'contract',contract:{source:'spec.json'}}})];
  expect(decide(events,amended({dependencies}))).toEqual(verified);
});

it('does not silently discard a malformed finding or waive a failure using an invalid decision',()=>{
  expect(()=>decide([...review,check(), event('finding',{severity:'fatal',findingKey:'bug'})])).toThrow(/closure/);
  expect(()=>decide([...review,check()],amended({dependencies:[{id:'dep',critical:true,available:false}],
    decisions:[{id:'dep',action:'defer',reason:'unavailable'}]}))).toThrow(/closure/);
});

it('uses the final review findings for closure, keeping legacy markers and other attempts independent', () => {
  const first = event('initial_review',{...stage,findings:[{severity:'high',check:'old'}]});
  const update = event('reconciliation',{...stage,findings:[{severity:'critical',check:'current'}]});
  const clear = event('reconciliation',{...stage,findings:[]});
  const ids = (...events) => requiredCheckIds(snapshot,[review[0],first,...events]);
  expect(ids(review[2])).toEqual(['A','old']);
  expect(ids(update)).toEqual(['A','current']);
  expect(ids(update,clear)).toEqual(['A']);
  expect(ids(update,event('reconciliation',{...clear.body,attempt:2}))).toEqual(['A','current']);
});

describe('Test evidence shared with closure',()=>{
  const reusable=(events,overrides={})=>assessChecks({
    snapshot,events,candidateDigest:digest,testIndex:2,...overrides,
  }).reusable;

  it('trade-relay 87ab8616 routes the repeated wrong-risk pass to Test, then verifies a fresh matching check',()=>{
    const id='r14.settle.dst-republish';
    const events=[...review,check(),check(id,'fail',{attempt:14,candidateDigest:stale,proof:{risk:'combination'}})];
    expect(decide(events).route).toBe('repair');
    for(let attempt=22;attempt<=31;attempt++) events.push(check(id,'pass',{attempt}));
    expect(decide(events)).toMatchObject({status:'blocked',route:'test',
      reasons:[expect.stringMatching(/r14\.settle\.dst-republish.*combination.*recovery/)]});
    expect(requiredCheckRisks(snapshot,events)).toEqual(new Map([[id,'combination']]));
    expect(reusable(events)).toEqual(new Set(['A']));
    events.push(check(id,'pass',{attempt:32,proof:{risk:'combination'}}));
    expect(reusable(events)).toEqual(new Set(['A',id]));
    expect(decide(events)).toEqual(verified);
  });

  it.each(['combination','recovery'])('never erases a historical failure with a second failed risk followed by %s',risk=>{
    const events=[...review,check('A','fail',{proof:{risk:'combination'}}),check('A','fail'),check('A','pass',{proof:{risk}})];
    expect(decide(events)).toMatchObject({status:'blocked',route:'owner',
      reasons:[expect.stringMatching(/A.*combination.*recovery.*distinct/i)]});
    expect(requiredCheckRisks(snapshot,events).get('A')).toBe('combination');
    expect(reusable(events).size).toBe(0);
  });

  it('retains required suite and contract identities, checks sources, and honours owner procedures',()=>{
    const options=amended({requiredSuites:['ci'],dependencies:[
      {id:'api',critical:true,available:true,check:'Compare the consumer contract with the actual payload',label:'schema'},
      {id:'remote',critical:true,available:false}],
      decisions:[{id:'remote',action:'replace',value:'verify offline',reason:'offline'}]});
    const events=[...review,check(),check('ci'),check('api','pass',{proof:{risk:'contract',contract:{source:'old'}}}),check('remote')];
    expect(requiredCheckRisks(options.snapshot,events)).toEqual(new Map([['ci','suite'],['api','contract']]));
    expect(reusable(events,options)).toEqual(new Set(['A']));
    events.push(check('ci','pass',{proof:{risk:'suite'}}),
      check('api','pass',{proof:{risk:'contract',contract:{source:'schema'}}}),
      check('remote','pass',{proof:{procedure:'verify offline'}}));
    expect(reusable(events,options)).toEqual(new Set(['A','ci','api','remote']));
    expect(decide(events,options)).toEqual(verified);
  });

  it('does not downgrade an earlier passing suite to an ordinary check',()=>{
    const events=[...review,check('A','pass',{proof:{risk:'suite'}}),check()];
    expect(requiredCheckRisks(snapshot,events).get('A')).toBe('suite');
    expect(reusable(events).size).toBe(0);
    expect(decide(events)).toMatchObject({status:'blocked',route:'test'});
  });

  it('requires evidence after blocking findings',()=>{
    const events=[...review,check(),event('finding',{severity:'high',findingKey:'A'})];
    expect(reusable(events).size).toBe(0);
    expect(reusable([...events,check()])).toEqual(new Set(['A']));
  });

  it.each([{candidateDigest:stale},{snapshotDigest:stale},{stepIndex:5},{protocol:null},{proof:{outcome:'fail'}}])(
    'does not reuse an earlier pass after a later mismatched claim %j',override=>{
      expect(reusable([check(),check('A','pass',override)]).size).toBe(0);
    });
  it.each([{candidateDigest:'invalid'}, {testIndex:-1}, {snapshot:null}, {events:null}])(
    'rejects an invalid evidence request %j',override=>{
      expect(()=>reusable([check()],override)).toThrow(/Invalid closure/);
    });
});

it('retains the suite risk when a blocking finding reinstates a deferred suite ID',()=>{
  const options=amended({requiredSuites:['backend']});
  const events=[...review,check(),disposition('backend'),event('finding',{severity:'high',findingKey:'backend'}),check('backend')];
  expect(decide(events,options)).toMatchObject({status:'blocked',route:'test'});
  expect(requiredCheckRisks(options.snapshot,events).get('backend')).toBe('suite');
  events.push(check('backend','pass',{proof:{risk:'suite'}}));
  expect(decide(events,options).status).toBe('deferred');
});

// Anonymised projections of the journals at the indicated sequence numbers.
// Keep the obligation counts, adverse outcomes, reviewer and critical risk
// mismatch. The run-engine tests cover real Git, note validation and routing.
describe('historical closure checkpoints',()=>{
  const checkpoints = [
    {run:'trade-relay 87ab8616 #5219',total:372,valid:371,suites:28,reviewer:2,test:4,missing:['wrong-risk']},
    {run:'Conduit d443648c #270',total:90,valid:82,suites:12,reviewer:3,test:4,
      missing:['excluded','skip','skip','skip','baseline','baseline','baseline','skip']},
    {run:'Sentinel 9addeba3 #215',total:38,valid:29,suites:0,reviewer:1,test:3,missing:Array(9).fill('excluded')},
  ];
  it.each(checkpoints)('$run needs fresh review and every outstanding proof',({total,valid,suites,reviewer,test,missing})=>{
    const ids=Array.from({length:total},(_,i)=>'case-'+i);
    const required=ids.slice(valid);
    const scope={...snapshot,body:{requirements:required.map(id=>({id}))}};
    const record=(id,risk,outcome='pass',candidateDigest=digest)=>check(id,outcome,{stepIndex:test,candidateDigest,proof:{risk}});
    const events=ids.slice(0,valid).map((id,i)=>record(id,i<suites?'suite':'recovery'));
    const repairs=missing.map((outcome,i)=>{
      const id=required[i];
      if(outcome==='wrong-risk'){
        events.push(record(id,'combination','fail',stale),record(id,'recovery'));
        return record(id,'combination');
      }
      const risk=outcome==='baseline'?'suite':'current-support';
      events.push(record(id,risk,outcome));
      return record(id,risk);
    });
    const currentReview=review.map(e=>({...e,body:{...e.body,stepIndex:reviewer}}));
    const inputs={snapshot:scope,reviewIndex:reviewer,testIndex:test,candidateDigest:digest};
    expect(assessChecks({...inputs,events}).reusable.size).toBe(valid);
    expect(requiredCheckIds(scope,events)).toHaveLength(total);
    expect(decide([...events,...repairs],inputs).route).toBe('review');
    const before=decide([...events,...currentReview],inputs);
    // A wrong risk is the tester's to put right; what it could not settle closes with the run, never as verified.
    if(missing.includes('wrong-risk')) expect(before).toMatchObject({status:'blocked',route:'test'});
    else {
      expect(before).toMatchObject({status:'deferred',reasons:[]});
      expect([...before.unverified,...(before.knownFailures??[])].map(item=>item.id).sort()).toEqual([...required].sort());
    }
    const complete=[...events,...currentReview,...repairs];
    expect(decide(complete,inputs)).toEqual(verified);
    expect(decide(complete,{...inputs,tasksComplete:false}).status).toBe('blocked');
    const {latest}=assessChecks({...inputs,events:complete});
    for(const id of ids){
      const changed=record(id,latest.get(id).body.proof.risk,'pass',stale);
      expect(decide([...complete,changed],inputs).status,id).toBe('blocked');
    }
  });
});

describe('owner deferral of a check the agent named itself',()=>{
  // An owner check, an accepted flaky suite or a baseline failure is reported under an ID the
  // Test agent chose. Only requirement, dependency and suite IDs could be deferred, so such a
  // check blocked closure for good once it was reported.
  const defer = (id,actor='owner') => event('disposition',{action:'defer',id,checkId:id,reason:'owner keeps this check after the commit'},actor);
  it.each(['skip','flaky','baseline'])('closes as deferred once the owner defers a %s check that never failed',outcome=>{
    const events=[...review,check(),check('extra.owner-check',outcome)];
    expect(decide(events)).toEqual(left(open('extra.owner-check',outcome)));
    expect(decide([...events,defer('extra.owner-check')])).toEqual({status:'deferred',route:null,reasons:[],deferrals:['extra.owner-check']});
  });
  it('ignores a deferral that does not come from the owner',()=>{
    expect(decide([...review,check(),check('extra','skip'),defer('extra','agent:Tester')])).toEqual(left(open('extra','skip')));
  });
  it('never lets a deferral discharge a check that failed, before or after it',()=>{
    expect(decide([...review,check(),check('extra','fail'),check('extra','skip'),defer('extra')]).route).toBe('repair');
    expect(decide([...review,check(),check('extra','skip'),defer('extra'),check('extra','fail')]).route).toBe('repair');
  });
  it('lists every open or deferred ID with how its check last stood, and no blocking finding',()=>{
    const finding = event('finding',{findingKey:'F-1',severity:'high',status:'open'});
    const events=[...review,check('A','skip'),check('extra','flaky'),check('broken','fail'),finding,defer('extra')];
    expect(deferralCandidates(snapshot,events)).toEqual([
      {id:'A',kind:'requirement',failed:false,deferred:false,outcome:'skip',note:'Await investigation'},
      {id:'broken',kind:'check',failed:true,deferred:false,outcome:'fail',note:'Await investigation'},
      {id:'extra',kind:'check',failed:false,deferred:true,outcome:'flaky',note:'Await investigation'},
    ]);
  });
  describe('for a failure shown on the base',()=>{
    const base='d'.repeat(40);
    const known=(observed,commit=base,procedure='npm test')=>check('suite.app','baseline',{proof:{risk:'suite',observed,procedure,
      baseline:{base:commit,checkId:'suite.app',environment:'local',failure:observed}}});
    const first=known('2 tests fail: export.retry, export.timeout');
    // The owner asked for this suite by name, so its failure is listed for them, never excused.
    const asked=amended({requirements:[{id:'A'},{id:'suite.app'}]});
    const decideAsked=events=>decide(events,asked);
    it('holds while later passes show the same failure',()=>{
      expect(decideAsked([...review,check(),first,defer('suite.app'),first])).toMatchObject({status:'deferred',deferrals:['suite.app']});
    });
    it.each([
      ['more tests fail',known('3 tests fail: export.retry, export.timeout, list.order')],
      ['it is shown on another base',known('2 tests fail: export.retry, export.timeout','e'.repeat(40))],
      ['another command was run',known('2 tests fail: export.retry, export.timeout',base,'npm run all')],
    ])('drops the deferral when %s, lists the check again, and takes a new decision',(_,later)=>{
      const events=[...review,check(),first,defer('suite.app'),later];
      expect(decideAsked(events)).toEqual(left(open('suite.app','baseline')));
      expect(deferralCandidates(asked.snapshot,events).find(item=>item.id==='suite.app')).toMatchObject({deferred:false,failed:false});
      expect(decideAsked([...events,defer('suite.app')])).toMatchObject({status:'deferred',deferrals:['suite.app']});
    });
    it('does not let a deferral given for a skipped suite cover a failure reported afterwards',()=>{
      expect(decideAsked([...review,check(),check('suite.app','skip',{proof:{risk:'suite'}}),defer('suite.app'),first])).toEqual(left(open('suite.app','baseline')));
    });
    it('does so for a requirement too',()=>{
      const claim=observed=>check('A','baseline',{proof:{risk:'suite',observed}});
      expect(decide([...review,check('B'),claim('one fails'),defer('A')])).toMatchObject({status:'deferred',deferrals:['A']});
      expect(decide([...review,check('B'),claim('one fails'),defer('A'),claim('two fail')])).toEqual(left(open('A','baseline')));
    });
  });
  it('keeps a deferred check out of what Test is asked to prove again',()=>{
    const events=[...review,check(),check('extra','skip'),defer('extra')];
    expect(requiredCheckIds(snapshot,events)).toEqual(['A']);
  });
});

describe('checks no agent could settle',()=>{
  const passed = check('list.order');
  it('closes and lists them for the owner to check after the run, never as passed',()=>{
    const events=[...review,passed,check('A','skip'),check('suite.slow','flaky')];
    expect(decide(events)).toEqual(left(open('A','skip'),open('suite.slow','flaky')));
  });
  it('lists only checks the quality panel also shows, with the same reason',()=>{
    const events=[...review,passed,check('A','baseline'),check('suite.slow','flaky')];
    const shown=new Map(deferralCandidates(snapshot,events).map(item=>[item.id,item]));
    for(const {id,outcome,reason} of decide(events).unverified) expect(shown.get(id)).toMatchObject({failed:false,outcome,note:reason});
  });
  it.each([
    ['a requirement has no proof at all',[check('suite.slow','flaky')],{},'test'],
    ['a claim is for another candidate',[check('A','skip',{candidateDigest:stale})],{},'test'],
    ['a claim comes from another step',[check('A','skip',{stepIndex:9})],{},'test'],
    ['a check failed',[check('A','skip'),check('X','fail')],{},'repair'],
    ['a passing proof has the wrong risk',[check('A','skip'),check('tests','pass',{candidateDigest:stale,proof:{risk:'suite'}}),check('tests','pass')],{},'test'],
    ['tasks are incomplete',[check('A','skip')],{tasksComplete:false},'repair'],
    ['the candidate is unknown',[check('A','skip')],{candidateDigest:null},'owner'],
  ])('still blocks and lists nothing when %s',(_,events,overrides,route)=>{
    const decision=decide([...review,passed,...events],overrides);
    expect(decision).toMatchObject({status:'blocked',route});
    expect(decision).not.toHaveProperty('unverified');
  });
  it('keeps the open claim among the reasons while something else blocks, so the next round tries it again',()=>{
    expect(decide([...review,passed,check('A','skip'),check('X','fail')]).reasons)
      .toEqual(['Resolve and prove repair of X','Provide current passing proof for A (latest claim: skip)']);
  });
  it('still needs the whole-change review',()=>{
    expect(decide([passed,check('A','skip')])).toMatchObject({status:'blocked',route:'review'});
  });
  it('is no verification by itself: something has to pass',()=>{
    expect(decide([...review,check('A','skip')])).toEqual({status:'blocked',route:'test',deferrals:[],
      reasons:['Provide current passing test evidence.','Provide current passing proof for A (latest claim: skip)']});
  });
  it('lists nothing once the owner deferred every claim',()=>{
    const decision=decide([...review,passed,check('A','skip'),disposition('A')]);
    expect(decision).toEqual({...verified,status:'deferred',deferrals:['A']});
  });
});
// The shape of a run that never converged: a check failed under one risk, every later
// pass claimed another, and Review had judged a candidate that changed afterwards.
describe('a failure proved again under another risk, with a review of an earlier candidate',()=>{
  const id = 'r3.sync.replay';
  const failed = check(id,'fail',{attempt:3,candidateDigest:stale,proof:{risk:'combination'}});
  const relabelled = check(id,'pass',{attempt:9,proof:{risk:'recovery'}});
  const proved = check(id,'pass',{attempt:9,proof:{risk:'combination'}});
  const earlierReview = review.map(e => event(e.kind,{...e.body,candidateDigest:stale},e.actor));
  const field = expect.stringMatching(/^Check r3\.sync\.replay: field risk expected "combination" \(the check failed under that risk in Test attempt 3\), received "recovery"\. .*Changing the label alone does not resolve it\.$/);
  const reviewNeeded = 'Independent whole-change review and reconciliation required on this candidate.';

  it('names both open items, each with its owner, instead of asking Develop to repair',()=>{
    expect(decide([...earlierReview,check(),failed,relabelled])).toEqual({status:'blocked',route:'review',deferrals:[],reasons:[reviewNeeded,field]});
  });
  it('asks Test for the one field when only that is open',()=>{
    expect(decide([...review,check(),failed,relabelled])).toEqual({status:'blocked',route:'test',deferrals:[],reasons:[field]});
  });
  it('asks Review alone when only the review is of an earlier candidate',()=>{
    expect(decide([...earlierReview,check(),failed,proved])).toEqual({status:'blocked',route:'review',deferrals:[],reasons:[reviewNeeded]});
  });
  it('verifies once the check passes under the original risk on the reviewed candidate',()=>{
    expect(decide([...review,check(),failed,proved])).toEqual(verified);
  });
  it.each([
    ['open tasks',[...review,check(),failed,proved],{tasksComplete:false},'repair'],
    ['a later failure',[...review,check(),failed,proved,check(id,'fail',{attempt:10,proof:{risk:'combination'}})],{},'repair'],
    ['a pass on another candidate',[...review,check(),failed,check(id,'pass',{candidateDigest:stale,proof:{risk:'combination'}})],{},'repair'],
    ['a pass recorded before the failure',[...review,check(),proved,failed],{},'repair'],
    ['a skipped rerun',[...review,check(),failed,proved,check(id,'skip')],{},'repair'],
    ['a changed candidate',[...review,check(),failed,proved],{candidateDigest:'d'.repeat(64)},'repair'],
  ])('still blocks on %s',(_,events,overrides,route)=>{
    expect(decide(events,overrides)).toMatchObject({status:'blocked',route});
  });
  it('says how many tasks are open, so that progress on them is visible',()=>{
    expect(decide([...review,check()],{tasksComplete:false}).reasons).toEqual(['Complete the remaining implementation tasks.']);
    expect(decide([...review,check()],{tasksComplete:false,tasksOpen:3}).reasons).toEqual(['Complete the remaining implementation tasks (3 open).']);
  });
});

describe('a test failure the run did not cause',()=>{
  const [base]=baseCommits;
  const observed='2 tests fail: export.retry, export.timeout';
  const failing=(id='suite.app',overrides={},commit=base)=>check(id,'baseline',{...overrides,proof:{risk:'suite',observed,procedure:'npm test',
    baseline:{base:commit,checkId:id,environment:'local',failure:observed},...overrides.proof}});
  const known={...verified,knownFailures:[{id:'suite.app',observed}]};
  it('is listed and does not keep the run open, nor ask the owner',()=>{
    expect(decide([...review,check(),failing()])).toEqual(known);
  });
  // A real run stopped for the owner because the agent had filed two proven tests under "concurrency".
  it.each(['concurrency','permissions','recovery'])('is known by its proof on the base, not by the label %s',risk=>{
    expect(decide([...review,check(),failing('suite.app',{proof:{risk}})])).toEqual(known);
  });
  it.each([
    ['a requirement',{requirements:[{id:'A'},{id:'suite.app'}]}],
    ['an optional requirement',{requirements:[{id:'A'},{id:'suite.app',applicability:'optional'}]}],
    ['a dependency',{dependencies:[{id:'suite.app',critical:true,available:true}]}],
    ['a required suite',{requiredSuites:['suite.app']}],
  ])('is left for the owner to look at after the run when it is %s',(_,body)=>{
    const events=[...review,check(),failing()];
    expect(decide(events,amended(body))).toEqual(left(open('suite.app','baseline')));
  });
  it.each([
    ['shown on work moved from Main, not on the base',failing('suite.app',{},'e'.repeat(40))],
    ['claimed without its proof',failing('suite.app',{proof:{baseline:null}})],
  ])('is left for the owner, not excused, when it is %s',(_,claim)=>{
    expect(decide([...review,check(),claim])).toEqual(left(open('suite.app','baseline')));
  });
  it.each([{candidateDigest:stale},{snapshotDigest:stale},{stepIndex:9}])('needs the claim on the current candidate, not %j',override=>{
    expect(decide([...review,check(),failing('suite.app',override)])).toMatchObject({status:'blocked',route:'test'});
  });
  it('never excuses a check that failed, or that a blocking finding names',()=>{
    expect(decide([...review,check(),check('suite.app','fail',{proof:{risk:'suite'}}),failing()]).route).toBe('repair');
    expect(decide([...review,check(),event('finding',{findingKey:'suite.app',severity:'high',status:'open'}),failing()]).route).toBe('repair');
  });
  it('is no proof by itself: something has to pass',()=>{
    const none=amended({requirements:[]});
    expect(decide([...review,failing()],none)).toMatchObject({status:'blocked',route:'test',reasons:['Provide current passing test evidence.']});
  });
  it('leaves the owner only what is theirs, and says so beside a deferral',()=>{
    const events=[...review,check(),failing(),check('owner.device','skip')];
    expect(decide(events)).toEqual({...left(open('owner.device','skip')),knownFailures:known.knownFailures});
    expect(decide([...events,event('disposition',{action:'defer',id:'owner.device',reason:'after release'},'owner')]))
      .toEqual({...known,status:'deferred',deferrals:['owner.device']});
  });
  it.each([undefined,'d'.repeat(40),['main']])('refuses base commits %j',value=>{
    expect(()=>decide([...review,check()],{baseCommits:value})).toThrow(/baseCommits/);
  });
});

it('returns structured repair IDs for failed cases and blocking findings only when routing to Develop', () => {
  const input = {snapshot,events:[...review,check('A','fail'),event('finding',{severity:'high',key:'X'}),
    event('finding',{severity:'low',key:'observation'})],candidateDigest:digest,reviewIndex:1,testIndex:2,tasksComplete:true,baseCommits};
  expect(assessClosure(input).repairs).toEqual([
    {checkId:'A', classification:'unresolved', reason:expect.any(String)},
    {checkId:'X', classification:'unresolved', reason:expect.any(String)},
  ]);
  expect(assessClosure({...input,candidateDigest:null}).repairs).toEqual([]);
  const unsafe = event('finding',{severity:'high',key:'private/path.txt'});
  const {repairs} = assessClosure({...input,events:[...review,check(),unsafe]});
  expect(repairs).toMatchObject([{checkId:expect.stringMatching(/^opaque:[a-f0-9]{64}$/)}]);
  expect(JSON.stringify(repairs)).not.toContain('private');
});
