import { unfencedLines } from '../pipelines/verifier-repairs.js';
import { describe, expect, it } from 'vitest';
import { recurringPremises, premiseInstructions } from '../pipelines/repair-premises.js';
import { repairPremiseRounds } from './fixtures/repair-premise-rounds.js';

const round = (attempt, reason, id = 'check', file = 'src/work.js', extra = '') => ({
  attempt, content: 'REPAIR ' + attempt + ' ' + id + ' | ' + file + ' | ' + reason + '\n' + extra,
});

describe('recurring product premises', () => {
  it('requires note text for the shared fenced-line reader', () => {
    expect(() => unfencedLines(null)).toThrow(/content/);
  });

  it('identifies both recurring families by the second accepted verification despite changing IDs', () => {
    expect(recurringPremises(repairPremiseRounds.slice(0, 1))).toEqual([]);
    for (let count = 2; count <= 4; count++) {
      const families = recurringPremises(repairPremiseRounds.slice(0, count));
      expect(families.map(f => f.key).sort()).toEqual(['1.5@src/packet.js', '4.4@src/scheduler.js']);
      for (const family of families) expect(family.attempts).toEqual([1,2,3,4].slice(0,count));
    }
    expect(recurringPremises(repairPremiseRounds.slice(0,2))).toContainEqual({
      key:'4.4@src/scheduler.js', task:'4.4', location:'src/scheduler.js',
      attempts:[1,2], checkIds:['advice.capture', 'review-1-2-1'],
    });
  });

  it('requires a current failure but counts distinct nonconsecutive accepted attempts and normalizes line references', () => {
    const history = [round(2, 'Tasks 5.1, 5.2 and 6.4, probe failed', 'old', './src/work.js#L9'),
      {attempt:3, content:'VERDICT 3 PASS'}];
    expect(recurringPremises(history)).toEqual([]);
    expect(recurringPremises([...history, round(5, 'Task 5.2: failed', 'new', 'src/work.js:80:9')]))
      .toEqual([{key:'5.2@src/work.js', task:'5.2', location:'src/work.js', attempts:[2,5],checkIds:['new']}]);
  });

  it('recognizes a stable requirement reference without matching an unrelated number', () => {
    expect(recurringPremises([round(1,'Requirement REQ-7: mismatch'),round(2,'Requirement REQ-7, missing')]))
      .toMatchObject([{task:'REQ-7'}]);
  });

  it.each(['Script failed task 1.5', '1.5 seconds elapsed', 'node 1.5, fail', '1.5.0 failed', 'Task 1.50: fail'])(
    'ignores prose or unrelated references (%s)', reason => {
      expect(recurringPremises([round(1,'Task 1.5, probe'),round(2, reason)])).toEqual([]);
    });

  it.each(['other/work.js','src/../src/work.js','/src/work.js'])('requires the exact safe file (%s)', file => {
    expect(recurringPremises([round(1,'Task 1.5, probe'),round(2, 'Task 1.5, probe', 'check', file)])).toEqual([]);
  });

  it.each(['IMPACT 2 check test','IMPACT 2 check evidence','REPAIR_CAUSE 2 check verification | test defect',
    'REPAIR_CAUSE 2 check infrastructure | runner offline'])('excludes maintenance (%s)', extra => {
    expect(recurringPremises([round(1,'Task 1.5, probe'),round(2, 'Task 1.5, probe', 'check','src/work.js', extra)])).toEqual([]);
  });

  it('links a named premise across changed checks and aliases and ignores quoted examples and prior attempts', () => {
    expect(premiseInstructions).toContain('PREMISE <attempt> <check-id> <stable-id>');
    const first = round(1, 'no number', 'a','src/service.js','PREMISE 1 a stale-record');
    const second = round(2, 'different symptom','b','src/service.js',[
      '  PREMISE 2 b stale-record','REPAIR 2 c | src/service.js | additional probe','REPAIR_ALIAS 2 c b',
      'PREMISE 1 a older-note','~~~','PREMISE 2 b malformed example','~~~','> PREMISE 2 c ignore',
    ].join('\n'));
    expect(recurringPremises([first,second])).toEqual([{key:'stale-record@src/service.js', task:'stale-record',
      attempts:[1,2],location:'src/service.js',checkIds:['b','c']}]);
  });

  it.each(['PREMISE', 'PREMISE 02 check x', 'PREMISE 3 check x', 'PREMISE 2 unknown stable',
    'PREMISE 2 check bad/name','PREMISE 2 check 1','PREMISE 2 check ' + 'x'.repeat(65),
    'PREMISE 2 check x\nPREMISE 2 check x', 'PREMISE 2 check x\nREPAIR 2 alias | src/work.js | more\nREPAIR_ALIAS 2 alias check\nPREMISE 2 alias y'])(
    'rejects malformed or conflicting metadata (%s)', extra => {
      expect(() => recurringPremises([round(2,'failure','check','src/work.js',extra)])).toThrow(/PREMISE/);
    });

  it.each([
    [null,/rounds/], [[null],/round/], [[{attempt:1,content:null}],/content/], [[{attempt:1,content:' '}],/content/],
    [[round(0,'fail')],/attempt/], [[round(1.5,'fail')],/attempt/], [[round(2,'fail'),round(1,'fail')],/attempt/],
    [[round(1,'fail'),round(1,'fail')],/attempt/],
  ])('validates every input round (%j)', (rounds, pattern) => {
    expect(() => recurringPremises(rounds)).toThrow(pattern);
  });
});

it('catches the fifth round when a period ends the task and a recurring probe moves within a module', () => {
  const families = recurringPremises(repairPremiseRounds);
  expect(families.map(f=>f.key).sort()).toEqual(['1.5@src/packet.js', '4.4@src/context.js']);
  for (const family of families) expect(family.attempts).toEqual([1,2,3,4,5]);
  expect(families.find(f=>f.task==='4.4').checkIds).toEqual(['capture.instructions','review-1-5-1']);
});

it('requires an established unambiguous rule and a shared check namespace for a file change', () => {
  const prior = [round(1,'Task 4.4. fail','publish.first'), round(2,'Task 4.4. fail','publish.second')];
  const current = round(3,'Task 4.4. fail','publish.third','src/other.js');
  expect(recurringPremises([prior[0],current])).toEqual([]);
  expect(recurringPremises([...prior,current])[0]?.attempts).toEqual([1,2,3]);
  for (const failed of [
    round(3,'Task 4.4. fail','different.third','src/other.js'),
    round(3,'Task 4.4. fail','publish.third','other/work.js'),
    round(3,'Task 4.5. fail','publish.third','src/other.js'),
    round(3,'Task 4.4. fail','publish.third','src/other.kt'),
  ]) expect(recurringPremises([...prior,failed])).toEqual([]);
  const ambiguous = prior.map(r=>({...r,content:r.content+'\n'+r.content.replace('work.js','second.js').replace('publish.','publish.extra.')}));
  expect(recurringPremises([...ambiguous,current])).toEqual([]);
});
