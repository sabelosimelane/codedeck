import {describe, expect, it} from 'vitest';
import {premiseReview} from '../pipelines/repair-premises.js';
import {crossTaskRounds} from './fixtures/repair-premise-rounds.js';

const source = {
  task:'2.7', file:'billing/quote.js', id:'quote.currency',
  rule:'Every invoice must preserve the selected currency',
  probes:'converted subtotal=fail; original subtotal=pass',
};
const target = {
  task:'3.2', file:'billing/refund.js', id:'refund.currency',
  rule:'Refunds must use the invoice currency',
  probes:'converted refund=fail; original refund=pass',
};

function note(attempt, ...checks) {
  return {attempt, content:checks.flatMap(({task, file, id, rule, probes, name, impact}) => [
    `REPAIR ${attempt} ${id} | ${file} | Task ${task}, probe failed`,
    `IMPACT ${attempt} ${id} ${impact ?? 'product'}`,
    ...(rule ? [`CASES ${attempt} ${id} | ${rule} | ${probes}`] : []),
    ...(name ? [`PREMISE ${attempt} ${id} ${name}`] : []),
  ]).join('\n')};
}

describe('cross-task repair history', () => {
  it('carries the six-round history into the claim when capture moved from task 4.4 to 4.5', () => {
    const {families,history} = premiseReview(crossTaskRounds);
    expect(families).toEqual([{
      key:'4.5@src/scheduler.js', task:'4.5', location:'src/scheduler.js',
      attempts:[1,2,3,4,5,6], checkIds:['claim.instructions','review-1-6-1'],
      variants:[[],[],[],[],['revised delivery','revised insert','unchanged delivery'],
        ['automatic revised','explicit revised','automatic unchanged','explicit unchanged']],
    }]);
    expect(history).toContain('Verify 1 failed 4.4@src/scheduler.js on advice.current');
    expect(history).toContain('Verify 5 failed 4.4@src/context.js on capture.instructions, review-1-5-1');
    expect(history).not.toContain('1.5@');
  });

  it('recognizes the same evidence pattern in a different domain', () => {
    const {families} = premiseReview([note(1,source),note(2,source),note(3,target)]);
    expect(families).toMatchObject([{key:'3.2@billing/refund.js',attempts:[1,2,3],checkIds:['refund.currency']}]);
  });

  it('links a stable explicit premise without shared probe IDs or CASES', () => {
    const name = 'invoice-currency';
    const {families} = premiseReview([
      note(1,{...source, id:'subtotal', name, rule:null}),
      note(2,{...target, id:'reimburse', name, rule:null}),
    ]);
    expect(families).toMatchObject([{key:'invoice-currency@billing/refund.js',attempts:[1,2],checkIds:['reimburse']}]);
  });

  it.each([
    ['same file alone', {file:source.file, id:'refund.discount', rule:null}],
    ['same dotted suffix alone', {rule:null}],
    ['no common rule', {rule:'Refunds include sales tax'}],
    ['only the suffix in common', {rule:'Display currency beside amounts'}],
    ['shared passing control but no common failure', {probes:'partial refund=fail; original refund=pass'}],
    ['no dotted suffix in common', {id:'refund.amount'}],
    ['unrelated module', {file:'analytics/refund.js'}],
    ['test maintenance', {impact:'test'}],
    ['evidence maintenance', {impact:'evidence'}],
  ])('does not merge on %s', (_, changes) => {
    expect(premiseReview([note(1,source),note(2,source),note(3,{...target,...changes})]).families).toEqual([]);
  });

  it('does not override conflicting explicit premise names with inferred matches', () => {
    const prior = {...source, name:'invoice-currency'};
    expect(premiseReview([note(1,prior),note(2,prior),note(3,{...target,name:'refund-currency'})]).families).toEqual([]);
  });

  it('declines ambiguous predecessors or successors', () => {
    const extra = {...source, task:'2.8', file:'billing/other.js', id:'other.currency'};
    expect(premiseReview([note(1,source,extra),note(2,source,extra),note(3,target)]).families).toEqual([]);
    expect(premiseReview([note(1,source),note(2,source),note(3,target,extra)]).families).toEqual([]);
  });
});

it('retains named history across a gap and a return to the original file', () => {
  const name = 'invoice-currency';
  const {families} = premiseReview([note(1,{...source,name}), note(2,{...target,impact:'test'}),
    note(3,{...target,name}), note(4,{...source,name})]);
  expect(families).toMatchObject([{key:name+'@'+source.file,attempts:[1,3,4]}]);
});

it('keeps history when the verifier starts naming a previously unnamed rule', () => {
  const {families} = premiseReview([note(1,source),note(2,{...source,name:'invoice-currency'})]);
  expect(families).toMatchObject([{key:'invoice-currency@'+source.file,attempts:[1,2]}]);
});

it('shows the task references even when the stable name stays the same', () => {
  const name = 'invoice-currency';
  const review = premiseReview([note(1,{...source,name}),note(2,{...target,name})]);
  expect(review.summary).toContain('2.7');
  expect(review.summary).toContain('3.2');
  expect(review.history).toContain('2.7');
});

it('remembers a return to a known task after a gap without requiring another inference', () => {
  const {families} = premiseReview([note(1,source),note(2,target),note(3,{...target,impact:'test'}),
    note(4,{...source,rule:null})]);
  expect(families).toMatchObject([{key:'2.7@billing/quote.js',attempts:[1,2,4]}]);
});

it('does not bridge conflicting names through an unnamed round', () => {
  const {families} = premiseReview([note(1,{...source,name:'quote-only'}),note(2,source),
    note(3,{...target,name:'refund-only'})]);
  expect(families).toEqual([]);
});
