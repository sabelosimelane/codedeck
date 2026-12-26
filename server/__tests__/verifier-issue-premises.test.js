import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createNoteStore } from '../pipelines/note-store.js';
import { verificationRequests, repairRecords } from '../pipelines/verification-requests.js';

const id = 'bca68ea1-b24d-4bf9-8427-adef02810ac3';
const board = 'abcd1234-7123-4567-8412-efabcdabcdab';
const run = {id, definition:{steps:[{kind:'node',name:'Test',role:'Tester',prompt:'Probe'}]}};
const step = {stepIndex:0,stepName:'Test',attempt:1,candidateDigest:null};
const note = {stepIndex:0,stepName:'Test',attempt:1,runId:id,status:'written',summary:'Failed check',pass:1};
const checks = ['REPAIR 1 A | one.js:12 | bad result','REPAIR 1 B | one.js:12 | bad result','REPAIR 1 C | one.js:12 | bad result'].join('\n');
const rule = 'CASES 1 A | Keep order | none: deterministic';
const link = 'CASES 1 B | Keep order | none: same rule as A';
const row = {...step,checkId:'A',canonicalCheckId:'A',location:'one.js',line:12,impact:'product',originals:[board+'/P1'],
  classification:'implementation',reason:'order',evidence:['A | one.js:12 | bad result']};
const alias = {...row,checkId:'B',evidence:['B | one.js:12 | bad result']};
const dbs = [];
function setup() {
  const db = new Database(':memory:');
  dbs.push(db);
  return {db,store:createNoteStore(db)};
}
afterEach(()=>dbs.splice(0).forEach(db=>db.close()));

it('keeps identical findings separate except corroborated aliases, including saved CASES references',()=>{
  const {store} = setup();
  store.add({...note,content:[checks,rule,link,'REPAIR_ORIGIN 1 A '+board+'/P1','REPAIR_ORIGIN 1 B '+board+'/P2',
    'IMPACT 1 B product','> REPAIR_ALIAS 1 C A','~~~','REPAIR_ALIAS 1 C B','~~~'].join('\n')});
  store.add({...note,attempt:2,content:checks.replaceAll('REPAIR 1','REPAIR 2')});
  expect(verificationRequests(run,store)).toMatchObject([
    {attempt:1,checkId:'A',checkIds:['A','B'],impact:'product',originals:[board+'/P1',board+'/P2']},
    {attempt:1,checkId:'C'}, {attempt:2,checkId:'A'},{attempt:2,checkId:'B'},{attempt:2,checkId:'C'},
  ]);
});

it('resolves explicit chains without inventing a shared file, keeps the root first and honors distinct proof IDs',()=>{
  const {store} = setup();
  store.add({...note,content:[checks.replace('B | one.js','B | two.js'),'REPAIR_ALIAS 1 A B','REPAIR_ALIAS 1 B C'].join('\n')});
  expect(verificationRequests(run,store)).toMatchObject([{checkId:'C',checkIds:['C','A','B'],location:null,line:null}]);
});

it.each([
  'REPAIR_ALIAS 1 A A','REPAIR_ALIAS 1 A X','REPAIR_ALIAS 1 X A','REPAIR_ALIAS 2 B A','REPAIR_ALIAS 1 A',
  'REPAIR_ALIAS 1 A B\nREPAIR_ALIAS 1 B A','REPAIR_ALIAS 1 A B\nREPAIR_ALIAS 1 A C',link,
  rule+'\n'+link.replace('Keep order','Another rule'), rule+'\n'+link+'\nREPAIR_ALIAS 1 B C',
  rule+'\nCASES 1 B | Another rule | none: reason\nREPAIR_ALIAS 1 B A',
])('rejects foreign, ambiguous or unsafe links %s',suffix=>{
  expect(()=>repairRecords(checks+'\n'+suffix,1)).toThrow(/alias|same rule/i);
});

it('pins all obligations atomically, retains the original evidence across edits, and records dispatch once',()=>{
  const {db,store} = setup();
  store.add({...note,content:checks});
  store.pinVerification(id,[row,alias]);
  store.pinVerification(id,[row,alias]);
  store.add({...note,pass:2,content:'REPAIR 1 C | two.js | revised'});
  const reopened = createNoteStore(db);
  expect(reopened.verificationObligations(id)).toMatchObject([{...row,dispatchedAt:null},{...alias,dispatchedAt:null}]);
  expect(verificationRequests(run,reopened)).toMatchObject([{checkId:'A',checkIds:['A','B'],line:12,location:'one.js',originals:row.originals,attribution:{classification:'implementation'}}]);
  expect(()=>reopened.markVerificationDispatched(id,0,1,['A'])).toThrow(/checks/);
  reopened.markVerificationDispatched(id,0,1,['A','B']);
  const after = reopened.verificationObligations(id);
  expect(after[0].dispatchedAt).toEqual(expect.any(String));
  reopened.markVerificationDispatched(id,0,1,['B','A']);
  expect(reopened.verificationObligations(id)).toEqual(after);
  expect(()=>reopened.pinVerification(id,[{...row,classification:'missing'}])).toThrow(/identity/);
  expect(()=>reopened.pinVerification(id,[{...row,checkId:'D',canonicalCheckId:'D',evidence:['D | one.js:12 | b']}])).toThrow(/identity/);
});

it('adds closure-only failures without overriding prior structured checks',()=>{
  const {store} = setup();
  store.pinVerification(id,[row,alias]);
  store.pinClosureRepairs(id,step,[{checkId:'B',classification:'missing',reason:'not accepted'},
    {checkId:'@remaining-tasks',classification:'missing',reason:'unfinished'}]);
  expect(store.verificationObligations(id)).toMatchObject([row,alias,{checkId:'@remaining-tasks',canonicalCheckId:'@remaining-tasks',
    originals:[],evidence:[],classification:'missing',reason:'unfinished'}]);
});

it.each([['candidateDigest','bogus'],['candidateDigest','a'.repeat(64)],['unknown','private text'],['canonicalCheckId','bad/path'],['canonicalCheckId','unknown'],['line',0],['line',15],['location','../bad'],['location','bad.js'],
  ['evidence',null],['evidence',['A | missing']],['evidence',['C | file | broken']],['impact','bug'],
  ['originals',null],['originals',[board+'/P0']],['originals',[board+'/P1',board+'/P1']]])('validates %s at write and read', (key,value)=>{
  const {db,store} = setup();
  expect(()=>store.pinVerification(id,[row,{...alias,[key]:value}])).toThrow(key);
  expect(store.verificationCauses(id)).toEqual([]);
  store.pinVerification(id,[row,alias]);
  db.prepare('UPDATE pipeline_verification_obligations SET obligations=?').run(JSON.stringify([row,{...alias,[key]:value}]));
  expect(()=>store.verificationObligations(id)).toThrow(key);
});

it('keeps old uncorroborated CASES prose separate in reports without weakening submission or alias checks', () => {
  const { store } = setup();
  const prose = link.replace('Keep order', 'Current input');
  const content = [checks, rule, prose, 'CASES 1 C | Keep order | none: same rule as A'].join('\n');
  store.add({ ...note, content });
  let requests;
  expect(() => { requests = verificationRequests(run, store); }).not.toThrow();
  expect(requests).toMatchObject([
    { checkId: 'A', checkIds: ['A', 'C'] }, { checkId: 'B' },
  ]);
  expect(() => repairRecords(content, 1)).toThrow(/same rule/);
  for (const text of [
    content + '\nREPAIR_ALIAS 1 B A',
    content.replace('same rule as A', 'same rule as X'),
    content.replace(rule, ''),
  ]) {
    const other = setup();
    other.store.add({ ...note, content: text });
    expect(() => verificationRequests(run, other.store)).toThrow(/Invalid verifier evidence/);
  }
});
