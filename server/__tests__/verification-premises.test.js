import { describe, expect, it, vi } from 'vitest';
import { inspectClosure } from '../pipelines/closure-protocol.js';

// Workflow verification spec §5.2, §5.4 and A08. Exercise the decision the
// engine takes from the current journal, candidate and note at each exit.
const candidateDigest = 'a'.repeat(64);
const stale = 'b'.repeat(64);
const snapshot = {id:'scope', digest:'c'.repeat(64), body:{requirements:[{id:'A'}]}};
const event = (kind, body, actor = 'agent:Reviewer') => ({kind, body, actor, snapshotId:snapshot.id});
const review = {stepIndex:1, attempt:1, candidateDigest};
const scope = changes => event('scope', {...review, scope:'whole_change', independent:true,
  completionBlocked:false, context:'fresh', ...changes}, 'server');
const initial = event('initial_review', {...review, findings:[]});
const reconciled = event('reconciliation', {...review, findings:[]});
const independent = [scope(), initial, reconciled];
const proof = {checkId:'A', outcome:'pass', risk:'boundary', scenario:'At the limit', assertion:'Accepted',
  expectedFailure:'Rejected', observed:'Accepted', procedure:'test limit', evidence:'report.json',
  disposition:null, contract:null, baseline:null, repair:null};
const check = (changes = {}, evidence = proof) => event('check', {protocol:'test-v1', stepIndex:2,
  attempt:1, pass:1, checkId:evidence.checkId, outcome:evidence.outcome, proof:evidence,
  snapshotDigest:snapshot.digest, candidateDigest, ...changes}, 'agent:Tester');
const failed = check({}, {...proof, outcome:'fail', observed:'Rejected', disposition:'Repair the upper bound'});
const suite = 'SUITE app | npm test | exit 0';
const note = 'VERDICT 1 PASS\nPROOF ' + JSON.stringify(proof) + '\n' + suite;
const repo = {repository:'app', baseCommit:'1'.repeat(40), headCommit:'2'.repeat(40),
  complete:true, inheritedUncommitted:false, committedFiles:[]};

function inspect(stage, {reviews = independent, checks = [check()], content = note, repositories = [repo],
  plan = {status:'absent'}, complete = true, record = true, appendEvent = vi.fn()} = {}) {
  const steps = [{role:'Developer'}, {role:'Reviewer', reviewCapability:'independent'},
    {role:'Tester', testCapability:'test-v1', suiteCapability:'changed-repositories-v1',
      repeat:{mode:'loop_back', toStepIndex:0}}];
  if (stage === 'test' || stage === 'commit') steps.push({role:'Committer', commitCapability:'commit-v1'});
  const run = {id:'flow', purpose:'work', currentStepIndex:stage === 'commit' ? 3 : 2,
    definition:{closureCapability:'delivery-v1', steps}, steps:steps.map(() => ({attempt:1}))};
  return inspectClosure({run, stage, record, store:{appendEvent, readRunHistory:() =>
    ({snapshots:[snapshot], events:[...reviews, ...checks], corruptRecords:[]})},
    noteStore:{lastContent:() => content}, readPlan:() => plan,
    buildManifest:() => ({complete, manifestDigest:candidateDigest, repositories})});
}

describe.each(['test', 'commit', 'completion'])('verification at %s', stage => {
  it.each([
    ['current independent review and passing proof', {}, null],
    ['phase review', {reviews:[scope({scope:'phase', independent:false}), initial, reconciled]}, 'review'],
    ['reused reviewer context', {reviews:[scope({context:'reused', independent:false}), initial, reconciled]}, 'review'],
    ['unreconciled initial judgement', {reviews:[scope(), initial]}, 'review'],
    ['reconciliation for a different candidate', {reviews:[scope(), initial,
      event('reconciliation', {...review, candidateDigest:stale, findings:[]})]}, 'review'],
    ['missing verification note', {content:null}, 'test'],
    ['missing recorded proof', {checks:[]}, 'test'],
    ['developer proof alone', {checks:[check({stepIndex:0})]}, 'test'],
    ['newer stale proof', {checks:[check(), check({candidateDigest:stale})]}, 'test'],
    ['different requirements', {checks:[check({snapshotDigest:stale})]}, 'test'],
    ['changed assertion in the note', {content:note.replace('Accepted','Ignored')}, 'test'],
    ['negative verdict', {content:note.replace('PASS','FAIL')}, 'test'],
    ['outstanding repair', {content:note+'\nREPAIR 1 A | app.js | Rejected'}, 'test'],
    ['indented outstanding repair', {content:note+'\n  REPAIR 1 A | app.js | Rejected'}, 'test'],
    ['quoted repair in a sentence', {content:note+'\nFixed REPAIR 1 A | app.js | Rejected'}, null],
    ['repair from a different attempt', {content:note+'\n  REPAIR 2 A | app.js | Rejected'}, null],
    ['failing suite', {content:note+'\nSUITE app | npm run integration | exit 1'}, 'test'],
    ['indented failing suite', {content:note+'\n  SUITE app | npm run integration | exit 1'}, 'test'],
    ['a second changed repository without a suite', {repositories:[repo, {...repo,repository:'api'}]}, 'test'],
    ['an unchanged repository without a suite', {repositories:[repo, {...repo,repository:'api',headCommit:repo.baseCommit}]}, null],
    ['open implementation tasks', {plan:{status:'phased', phases:[{done:1,total:2}]}}, 'repair'],
    ['unknown candidate', {complete:false}, 'owner'],
    ['later failure despite green suite', {checks:[check(), failed]}, 'repair'],
    ['unresolved high finding', {checks:[check(), event('finding',{findingKey:'B',severity:'high'})]}, 'repair'],
    ['reviewer reports a defect after the test', {checks:[check(), event('finding',{findingKey:'A',severity:'high'})]}, 'repair'],
    ['test addresses the named finding', {checks:[event('finding',{findingKey:'A',severity:'high'}), check()]}, null],
    ['specific passing repair', {checks:[failed, check()]}, null],
    ['another failure remains after repair', {checks:[failed, check({}, {...failed.body.proof, checkId:'B'}), check()]}, 'repair'],
  ])('%s', async (_label, inputs, route) => {
    const appendEvent = vi.fn();
    const expected = {status:route ? 'blocked' : 'verified', route};
    expect(await inspect(stage, {...inputs, appendEvent})).toMatchObject(expected);
    expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind:'closure', body:expect.objectContaining({stage, ...expected}),
    }));
  });
});

it('a successful preview records nothing and cannot override a later failure', async () => {
  const appendEvent = vi.fn();
  expect(await inspect('test', {record:false, appendEvent})).toMatchObject({status:'verified'});
  expect(appendEvent).not.toHaveBeenCalled();
  expect(await inspect('completion', {checks:[check(), failed]})).toMatchObject({status:'blocked',route:'repair'});
});

it('rechecks the journal after a successful Test, a failed Commit gate and a repair', async () => {
  const checks = [check()];
  const appendEvent = entry => checks.push(entry);
  const input = {checks, appendEvent};
  expect(await inspect('test', input)).toMatchObject({status:'verified'});
  checks.push(failed);
  expect(await inspect('commit', input)).toMatchObject({status:'blocked', route:'repair', repeated:false});
  expect(await inspect('limit', input)).toMatchObject({status:'blocked', repeated:false});
  expect(await inspect('completion', input)).toMatchObject({status:'blocked', route:'repair', repeated:true});
  checks.push(check({pass:2}));
  expect(await inspect('completion', input)).toMatchObject({status:'verified', repeated:false});
});

it('accepting a limit cannot certify a delivery', async () => {
  expect(await inspect('limit')).toMatchObject({status:'blocked', repeated:false});
});
