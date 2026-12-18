import { describe, it, expect } from 'vitest';
import { decideClosure, requiredCheckBrief, requiredCheckIds } from '../pipelines/closure-decision.js';

const digest = 'a'.repeat(64);
const stale = 'b'.repeat(64);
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
  snapshot,events,candidateDigest:digest,reviewIndex:1,testIndex:2,tasksComplete:true,...overrides,
});
const amended = body => ({snapshot:{...snapshot,body:{...snapshot.body,...body}}});
const disposition = (id,actor='owner') => event('disposition',{action:'defer',requirementId:id,reason:'pending field trial'},actor);
const verified = {status:'verified',route:null,reasons:[],deferrals:[]};

describe('closing evidence',()=>{
  it('reuses matching evidence and allows Verify without a reviewer',()=>{
    expect(decide([...review,check()])).toEqual(verified);
    expect(decide([check()],{reviewIndex:null})).toEqual(verified);
    expect(decide([...review,check('A','pass',{stepIndex:1})],{testIndex:1})).toEqual(verified);
  });
  it.each([
    ['partial',review.slice(0,2)],['unordered',[review[1],review[0],review[2]]],
    ['reopened',[...review,review[0]]],['reused',[event('scope',{...review[0].body,independent:false},'server'),...review.slice(1)]],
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
  it.each(['skip','excluded','baseline','flaky'])('does not treat %s as proof',outcome=>{
    expect(decide([...review,check(),check('A',outcome),check('other')]).status).toBe('blocked');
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
    for(const body of [{coverage:{status:'partial'}},{diff:{omissions:[{id:'lost'}]}},{diff:{weakened:[{id:'weak'}]}},
      {dependencies:[{id:'dep',critical:true,available:false}]}])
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
    expect(decide([...review,check()],options).route).toBe('owner');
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
  it('gives reconciliation the risk each open check must be proved under',()=>{
    expect(requiredCheckBrief(snapshot,[...review,check()])).toBe('Required check IDs: A');
    expect(requiredCheckBrief(snapshot,[...review,check(),failed,relabelled])).toBe('Required check IDs: A, r3.sync.replay\n'
      + 'Prove each of these under the risk recorded for it, by repeating the check under its original conditions: r3.sync.replay (combination). A pass under another risk leaves the check open.');
  });
  it('says how many tasks are open, so that progress on them is visible',()=>{
    expect(decide([...review,check()],{tasksComplete:false}).reasons).toEqual(['Complete the remaining implementation tasks.']);
    expect(decide([...review,check()],{tasksComplete:false,tasksOpen:3}).reasons).toEqual(['Complete the remaining implementation tasks (3 open).']);
  });
});
