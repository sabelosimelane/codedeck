import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createNoteStore } from '../pipelines/note-store.js';
import { premiseReview } from '../pipelines/repair-premises.js';
import { crossTaskRounds } from './fixtures/repair-premise-rounds.js';
import * as rules from '../pipelines/repair-premises.js';

const run = 'ea37e1e6-77d7-43bc-83fc-1c2540bd0969';
const originals = ['`Swap` PostgreSQL for SQLite','Substitute SQLite for PostgreSQL','Use SQLite in lieu of PostgreSQL'];
const control = 'Swap PostgreSQL for SQLite';
const note = [
  'REPAIR 1 packet.recent | src/packet.js | Task 1.5, correction lost after six more turns',
  'PREMISE 1 packet.recent advisor.correction',
  'CASES 1 packet.recent | Keep corrections or withhold | '+originals.map(name=>name+'=fail').join('; ')+'; '+control+'=pass',
  'PROBES 1 packet.recent | text | build packet, deliver advice | equivalent corrections across history trimming',
].join('\n');
const plan = text => rules.repairPlan(text,1);
describe('executable first repair',()=>{
  it('gives all three missed corrections and the control to the first fixer',()=>{
    expect(plan(note)).toEqual([{key:'advisor.correction',checkIds:['packet.recent'],axis:'text',actions:'build packet, deliver advice',
      change:'equivalent corrections across history trimming',rule:'Keep corrections or withhold',
      cases:[...originals.map(name=>({name,outcome:'fail'})),{name:control,outcome:'pass'}]}]);
    expect(rules.probeInstruction(1)).toMatch(/formatting.*ordering.*boundary/);
    expect(rules.probeInstruction(1)).toMatch(/last wait.*each action/);
  });
  it.each([
    [note.replace(/^PREMISE.*$/m,''),/PREMISE/],
    [note.replace(/^PROBES.*$/m,''),/PROBES/],
    [note.replace(' | text |',' | other |'),/axis/],
    [note.replace('build packet, deliver advice',' '),/actions/],
    [note.replace('equivalent corrections across history trimming','todo'),/change/],
    [note.replace(/\| `Swap`.*$/m,'| none: unknown'),/original/],
    [note.replace(/\| `Swap`.*$/m,'| first=fail; FIRST=pass; control=pass'),/distinct/],
    [note.replace('SQLite=pass','SQLite=fail'),/control/],
    [note.replace(/\| `Swap`.*$/m,'| first=pass; neighbor=fail; control=pass'),/original/],
    [note+'\nPROBES 1 packet.recent | text | send | encoding',/unique/],
    [note.replace('PROBES 1','PROBES 2'),/PROBES/],
    [note.replace('PROBES 1','PROBES 1 missing').replace('missing packet.recent','missing'),/PROBES/],
  ])('refuses incomplete or ambiguous inputs %#',(text,why)=>expect(()=>plan(text)).toThrow(why));
  it('keeps explicit specification changes apart from product failures',()=>{
    const scope = note.split('\n')[0]+'\nREPAIR_CAUSE 1 packet.recent specification | Added a new requirement\nSCOPE 1 packet.recent | Newly requested output';
    expect(plan(scope)).toEqual([]);
    expect(plan(scope.split('\n')[0]+'\nIMPACT 1 packet.recent test')).toEqual([]);
    expect(()=>plan(scope.replace(' specification ',' implementation '))).toThrow(/SCOPE/);
    expect(premiseReview([{attempt:1,content:scope},{attempt:2,content:scope.replaceAll(' 1 ',' 2 ')}]).families).toEqual([]);
  });
  it('assigns each explicit alias to the same stable rule without duplicating work',()=>{
    expect(plan(note+'\nREPAIR 1 b | other.js | Task 4.5, lost\nREPAIR_ALIAS 1 b packet.recent')[0].checkIds).toEqual(['packet.recent','b']);
    expect(()=>plan(note+'\nREPAIR 1 b | other.js | Task 4.5, lost\nREPAIR_ALIAS 1 b packet.recent\nPREMISE 1 b different')).toThrow(/aliases/);
  });
  it('unites accepted prior probes with the current failure even across verifier steps',()=>{
    const current=plan(note.replace(originals[0],'a later revision'));
    const [merged]=rules.unionRepairs(current,[{ruleId:'unrelated',cases:[{name:'outside'}]},{ruleId:'advisor.correction',cases:plan(note)[0].cases}]);
    expect(merged.cases).toEqual([...current[0].cases,{name:originals[0],outcome:'pass'}]);
  });
  it('preserves the completed claim/display/insert recurrence while keeping distinct IDs separate',()=>{
    expect(premiseReview(crossTaskRounds).families[0].attempts).toEqual([1,2,3,4,5,6]);
    const next=note.replaceAll(' 1 ',' 2 ').replace('Task 1.5','Task 4.5').replace('src/packet.js','lib/display.js');
    const review=content=>premiseReview([{attempt:1,content:note},{attempt:2,content}]).families;
    expect(review(next)).toMatchObject([{task:'advisor.correction',attempts:[1,2]}]);
    expect(review(next.replace('advisor.correction','advisor.currency'))).toEqual([]);
  });
});
const proof={ruleId:'advisor.correction',stepIndex:0,attempt:2,verifierIndex:1,verifierAttempt:1,
  checkIds:['packet.recent'],testMs:4,revision:'a'.repeat(64),
  cases:[...originals,control].map(name=>({name,before:name===control?'pass':'fail',after:'pass',durationMs:1}))};
it('pins once, validates every persisted field on write and hydration and rejects changed proof',()=>{
  const db=new Database(':memory:');
  const store=createNoteStore(db);
  store.pinPremiseProofs(run,[proof]);
  store.pinPremiseProofs(run,[proof]);
  expect(store.premiseProofs(run)).toEqual([{...proof,createdAt:expect.any(String)}]);
  expect(()=>store.pinPremiseProofs(run,[{...proof,revision:'b'.repeat(64)}])).toThrow(/changed/);
  for(const key of Object.keys(proof)) expect(()=>store.pinPremiseProofs(run,[{...proof,[key]:null}])).toThrow(key);
  for(const key of Object.keys(proof.cases[0])) expect(()=>store.pinPremiseProofs(run,[{...proof,cases:[{...proof.cases[0],[key]:null},...proof.cases.slice(1)]}])).toThrow(key);
  db.prepare("UPDATE pipeline_premise_proofs SET data='{}'").run();
  expect(()=>store.premiseProofs(run)).toThrow(/ruleId/);
  db.close();
});
it('requires the assumption, structural change and callers even after the verifier or board changes',()=>{
  const repeated=['advisor.correction'];
  expect(()=>rules.requireDesign('tests passed',2,repeated)).toThrow(/REDESIGN/);
  expect(()=>rules.requireDesign('REDESIGN 2 advisor.correction | todo | one gate | two callers',2,repeated)).toThrow(/assumption/);
  expect(()=>rules.requireDesign('REDESIGN 2 advisor.correction | word list | keep the full correction | packet, advice',2,repeated)).not.toThrow();
});
it('requires a new independent check before accepting the next verification',()=>{
  expect(()=>rules.requireHoldouts('passed',2,[proof])).toThrow(/HOLDOUT/);
  expect(()=>rules.requireHoldouts('HOLDOUT 2 advisor.correction | '+control+' | pass',2,[proof])).toThrow(/distinct/);
  expect(()=>rules.requireHoldouts('HOLDOUT 2 advisor.correction | clipped history | pass',2,[proof])).not.toThrow();
});
it('accepts a 120-character HOLDOUT and reports an overlong case by rule and length without its text',()=>{
  const check = length=>rules.requireHoldouts('HOLDOUT 2 advisor.correction | '+'x'.repeat(length)+' | pass',2,[proof]);
  expect(()=>check(120)).not.toThrow();
  expect(()=>check(121)).toThrow(/^HOLDOUT 2 advisor\.correction independent case is 121 characters\. The limit is 120\.$/);
});
it('cannot hide a product failure under a maintenance alias',()=>{
  const text=note+'\nIMPACT 1 packet.recent test\nREPAIR 1 alternate | packet.js | Task 1.5, missing output\nIMPACT 1 alternate product\nREPAIR_ALIAS 1 alternate packet.recent';
  expect(()=>plan(text)).toThrow(/alias/i);
});
it('rejects two spellings of a previously passing probe in one proof request',()=>{
  const [merged]=rules.unionRepairs(plan(note),[{ruleId:'advisor.correction',cases:[{name:control.toUpperCase()}]}]);
  expect(merged.cases).toHaveLength(4);
});
