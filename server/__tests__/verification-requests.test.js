import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createNoteStore } from '../pipelines/note-store.js';
import { verificationRequests } from '../pipelines/verification-requests.js';
import { PREVIOUS_BUG_FIX_PROMPTS } from '../../shared/workflow-templates.mjs';

const runId = 'bca68ea1-b24d-4bf9-8427-adef02810ac3';
const started = '2026-12-26T09:01:02.000Z';
const developer = { kind: 'node', name: 'Develop', role: 'Developer', prompt: 'Build' };
const verify = { kind: 'node', name: 'Verify', role: 'Tester', prompt: 'Probe' };
const run = { id: runId, definition: { steps: [developer, verify] } };
const note = {
  runId, stepIndex: 1, stepName: 'Verify', attempt: 1, pass: 1,
  status: 'written', summary: 'Check failed', content: 'REPAIR 1 C-1 | src/one.js | wrong value',
};
const expected = {
  stepIndex: 1, attempt: 1, checkId: 'C-1', location: 'src/one.js', createdAt: started, impact: null, originals: [], line: null, attribution: null,
};
let db;
afterEach(() => { db?.close(); db = undefined; });
function setup() {
  db = new Database(':memory:');
  let stamp = Date.parse(started);
  return createNoteStore(db, { now: () => new Date(stamp++).toISOString() });
}

it('keeps one request per attempt, with its first time, impact and all origins when locations disagree', () => {
  const notes = setup();
  notes.add({ ...note, content: note.content + '\nREPAIR_ORIGIN 1 C-1 ' + board + '/P1' });
  notes.add({ ...note, pass: 2, content: [
    '  REPAIR 1 C-1 | src/one.js | updated reason | details',
    'REPAIR 1 C-1 | src/two.js:17 | separate file',
    'IMPACT 1 C-1 product',
    'REPAIR_ORIGIN 1 C-1 ' + board + '/P2',
    'REPAIR 1 C-2#1 | docs/guide.md | record the result',
    'IMPACT 1 C-2#1 evidence',
  ].join('\n') });
  notes.add({ ...note, attempt: 2, content: note.content + '\nREPAIR 2 C-1 | src/one.js | failed again\nIMPACT 2 C-1 test' });
  const second = '2026-12-26T09:01:02.001Z';
  expect(verificationRequests(run, notes)).toEqual([
    { ...expected, location: null, impact: 'product', originals: [board + '/P1', board + '/P2'] },
    { ...expected, checkId: 'C-2#1', location: 'docs/guide.md', impact: 'evidence', createdAt: second },
    { ...expected, attempt: 2, impact: 'test', createdAt: '2026-12-26T09:01:02.002Z' },
  ]);
});

it('does not count copied, unsaved or narrative requests and reads beyond one page', () => {
  const notes = setup();
  notes.add({ ...note, stepIndex: 0, stepName: 'Develop' });
  notes.add({ ...note, runId: 'bca68ea1-b24d-4bf9-8427-adef02810ac4' });
  notes.add({ ...note, content: 'Repair 3 issues.\nROUND-BUILD phase=1 repairs=3' });
  for (let pass = 1; pass <= 100; pass++) {
    notes.add({ ...note, status: 'unchanged', pass, summary: null, content: null });
  }
  expect(verificationRequests(run, notes)).toEqual([]);
  notes.add(note);
  expect(verificationRequests(run, notes)).toEqual([{ ...expected, createdAt: '2026-12-26T09:01:02.103Z' }]);
});

it.each([
  { name: 'Test', role: '' },
  { name: 'Verify', role: '' },
  { name: 'Review & Test', role: '' },
  { name: 'Custom', role: 'Tester' },
  { name: 'Reviewer A', role: 'Reviewer' },
  { name: 'Verifier A', role: 'Verifier' },
  { name: 'Custom review', role: '', reviewCapability: 'independent' },
  { name: 'Pinned', role: '', testCapability: 'test-v1' },
  { name: 'Legacy', role: '', prompt: PREVIOUS_BUG_FIX_PROMPTS.Test },
])('recognizes $name verification evidence', step => {
  const notes = setup();
  notes.add({ ...note, stepName: step.name });
  const definition = { steps: [developer, { ...verify, ...step }] };
  if (step.testCapability) definition.closureCapability = 'delivery-v1';
  expect(verificationRequests({ ...run, definition }, notes)).toEqual([expected]);
});

it('keeps distinct requesting steps, even when check ID and attempt coincide', () => {
  const notes = setup();
  notes.add(note);
  notes.add({ ...note, stepIndex: 2, stepName: 'Test' });
  const definition = { steps: [developer, verify, { ...verify, name: 'Test' }] };
  expect(verificationRequests({ ...run, definition }, notes)).toEqual([
    expected, { ...expected, stepIndex: 2, createdAt: '2026-12-26T09:01:02.001Z' },
  ]);
});

it.each([
  ['runId', { ...run, id: 'invalid' }], ['steps', { ...run, definition: { steps: [] } }],
  ['kind', { ...run, definition: { steps: [{ ...verify, kind: 'wrong' }] } }],
  ['role', { ...run, definition: { steps: [{ ...verify, role: null }] } }],
  ['name', { ...run, definition: { steps: [{ ...verify, name: '' }] } }],
  ['prompt', { ...run, definition: { steps: [{ ...verify, prompt: null }] } }],
  ['reviewCapability', { ...run, definition: { steps: [{ ...verify, reviewCapability: 'wrong' }] } }],
  ['testCapability', { ...run, definition: { steps: [{ ...verify, testCapability: null }] } }],
  ['closureCapability', { ...run, definition: { ...run.definition, closureCapability: 'invalid' } }],
])('refuses invalid %s', (field, invalid) => {
  expect(() => verificationRequests(invalid, setup())).toThrow(field);
});
it('requires a note store', () => {
  expect(() => verificationRequests(run, null)).toThrow('noteStore');
});
it('requires each note to match the requested run and a real pinned step', () => {
  const other = 'bca68ea1-b24d-4bf9-8427-adef02810ac4';
  expect(() => verificationRequests(run, { list: () => [{ ...note, id: 1, runId: other }] })).toThrow('runId');
  const notes = setup();
  notes.add({ ...note, stepIndex: 2 });
  expect(() => verificationRequests(run, notes)).toThrow('stepIndex');
});
it('recognizes aliases of a single safe relative file while ignoring a developer named Verify', () => {
  const notes = setup();
  notes.add({ ...note, stepIndex: 0 });
  const { createdAt } = notes.add(note);
  notes.add({ ...note, pass: 2, content: 'REPAIR 1 C-1 | ./src/one.js#L19 | same file' });
  const definition = { steps: [{ ...developer, name: 'Verify' }, verify] };
  expect(verificationRequests({ ...run, definition }, notes)).toEqual([{ ...expected, createdAt }]);
});
it('rejects a note that does not belong to the pinned step', () => {
  const notes = setup();
  notes.add({ ...note, stepName: 'Develop' });
  expect(() => verificationRequests(run, notes)).toThrow('stepName');
});
it.each([
  ['path', 'REPAIR 1 AC | | missing required data'],
  ['IMPACT', note.content + '\nIMPACT 1 C-1 invalid'],
])('rejects invalid %s evidence', (field, content) => {
  const notes = setup();
  notes.add({ ...note, content });
  expect(() => verificationRequests(run, notes)).toThrow(field);
});

const board = 'ec03ee4d-47c2-4990-8f20-6188c2853fe7';
it('retains each original once per check across snapshots, ignoring older and fenced origins', () => {
  const notes = setup();
  const repair = 'REPAIR 2 AC.2#3 | app.js | failure';
  const origin = 'REPAIR_ORIGIN 2 AC.2#3 ' + board;
  notes.add({ ...note, attempt: 2, content: [
    '  ' + origin + '/P1', repair, origin + '/P1', '```', origin + '/P3', '```',
    'REPAIR_ORIGIN 1 AC.2#3 ' + board + '/P4', 'IMPACT 2 AC.2#3 product',
  ].join('\n') });
  notes.add({ ...note, attempt: 2, pass: 2, content: [
    repair, origin.toUpperCase() + '/P1', origin + '/P12', 'REPAIR 2 B | file.js | bad',
  ].join('\n') });
  const rows = verificationRequests(run, notes);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ checkId: 'AC.2#3', originals: [board + '/P1', board + '/P12'], impact: 'product' });
  expect(rows[1]).toMatchObject({ checkId: 'B', originals: [], impact: null });
});

it('excludes quoted or fenced examples of all three records, even with a shorter fence inside', () => {
  const notes = setup();
  const sample = ['REPAIR 1 A | example.js | failure', 'IMPACT 1 A test', 'REPAIR_ORIGIN 1 A bad/P1'];
  notes.add({ ...note, content: [
    ...sample.map(line => '> ' + line), '````txt', ...sample, '```', ...sample, '````',
    '~~~', ...sample, '~~~', note.content, '  IMPACT 1 C-1 product',
    '  REPAIR_ORIGIN 1 C-1 ' + board + '/P11',
  ].join('\r\n') });
  expect(verificationRequests(run, notes)).toEqual([{ ...expected, impact: 'product', originals: [board + '/P11'] }]);
});

it.each([
  '1 other ' + board + '/P1', '1 C-1 bad/P2', '1 C-1 ' + board + '/P0',
  '1 C-1 ' + board + '/P01', '1 C-1 ' + board + '/P2 extra', '1 C-1 ' + board, '1 C-1', '1',
  '2 C-1 ' + board + '/P2', '0 C-1 ' + board + '/P2', '1 C-1 ' + board + '/P2/other',
])('rejects malformed or unmatched original reference %s', value => {
  const notes = setup();
  notes.add({ ...note, content: note.content + '\nREPAIR_ORIGIN ' + value });
  expect(() => verificationRequests(run, notes)).toThrow(/Invalid verifier evidence.*REPAIR_ORIGIN/);
});

it('rejects an origin with no corresponding request even in a note without repairs', () => {
  const notes = setup();
  notes.add({ ...note, content: 'REPAIR_ORIGIN 1 stale ' + board + '/P1' });
  expect(() => verificationRequests(run, notes)).toThrow(/Invalid verifier evidence.*REPAIR_ORIGIN/);
});

const cause = {stepIndex:1, stepName:'Verify', attempt:1, checkId:'C-1', classification:'unresolved', reason:'No evidence for an owner'};
const assignment = {stepIndex:0,attempt:1,pass:1,agentId:board,agentRevision:1,teamId:runId,teamRevision:2,checkIds:['C-1']};
it('keeps explicit attribution private inside the request and merges a duplicate closure decision', () => {
  const notes = setup();
  notes.add({...note, content:[note.content, 'REPAIR_CAUSE 1 C-1 implementation | bounds check missing',
    'REPAIR_CAUSE 1 C-1 implementation | bounds check missing'.replace(/^/, '> '),
    '~~~', 'REPAIR_CAUSE 1 C-1 evidence | example','~~~'].join('\n')});
  notes.pinVerification(runId,cause);
  notes.pinVerification(runId,{...cause,checkId:'X'});
  notes.pinVerification(runId,{...cause,checkId:'X'});
  const reopened = createNoteStore(db);
  expect(verificationRequests(run,reopened)).toEqual([
    {...expected,attribution:{checkId:'C-1',classification:'implementation',reason:'bounds check missing'}},
    {...expected,location:null,checkId:'X',createdAt:'2026-12-26T09:01:02.002Z',
      attribution:{checkId:'X',classification:'unresolved',reason:'No evidence for an owner'}},
  ]);
});
it('records a targeted location only when all references agree on the same positive line',()=>{
  const notes = setup();
  notes.add({...note,content:'REPAIR 1 C-1 | src/one.js:16 | failure\nREPAIR 1 C-1 | ./src/one.js:17:3 | failure'});
  expect(verificationRequests(run,notes)).toEqual([expected]);
});
it.each(['implementation','missing','integration','specification','verification','infrastructure','baseline','unresolved'])(
  'binds %s to the current check with a reason', classification=>{
    const notes=setup();
    notes.add({...note,content:note.content+'\nREPAIR_CAUSE 1 C-1 '+classification+' | evidence'});
    expect(verificationRequests(run,notes)[0].attribution).toEqual({classification,checkId:'C-1',reason:'evidence'});
  });
it.each(['0 C-1 missing | reason','2 C-1 missing | reason','1 other missing | reason',
  '1 C-1 guess | private','1 C-1 baseline | ','1 C-1 missing | a\tprivate','1 C-1 baseline | '+'a'.repeat(1001),
  '1 C-1 missing | reason\nREPAIR_CAUSE 1 C-1 unresolved | reason'])('rejects invalid cause %# without disclosing the evidence',detail=>{
  const notes=setup();
  notes.add({...note,content:note.content+'\nREPAIR_CAUSE '+detail});
  expect(()=>verificationRequests(run,notes)).toThrow(/REPAIR_CAUSE/);
  expect(()=>verificationRequests(run,notes)).not.toThrow(/private/);
});
it('pins the assignment and exact checks across duplicate handoffs and restarts',()=>{
  const notes=setup();
  notes.pinDeveloperHandoff(runId,assignment);
  notes.pinDeveloperHandoff(runId,assignment);
  expect(createNoteStore(db).developerHandoffs(runId)).toEqual([{...assignment,createdAt:started}]);
  expect(()=>notes.pinDeveloperHandoff(runId,{...assignment,agentId:runId})).toThrow(/handoff/);
});
it.each([['stepIndex',-1],['attempt',0],['pass',0],['agentId','wrong'],['agentRevision',0],['teamId','broken'],
  ['teamRevision',null],['checkIds',null],['checkIds',['file name']],['checkIds',['A','A']]])(
  'rejects invalid handoff %s', (field,value)=>{
    const notes=setup();
    expect(()=>notes.pinDeveloperHandoff(runId,{...assignment,[field]:value})).toThrow(field);
  });
it.each([['stepIndex',33],['stepName',''],['attempt',0],['checkId','private/task'],['classification','other'],['reason',' ']])(
  'rejects invalid journal %s', (field,value)=>{
    const notes=setup();
    expect(()=>notes.pinVerification(runId,{...cause,[field]:value})).toThrow(field);
  });
it('rejects invalid run and creation time, corrupted stored fields and changed step identity on read',()=>{
  const notes=setup();
  expect(()=>notes.pinVerification('bad',cause)).toThrow('runId');
  expect(()=>createNoteStore(db,{now:()=>''}).pinDeveloperHandoff(runId,assignment)).toThrow('createdAt');
  notes.pinVerification(runId,{...cause,stepName:'Wrong'});
  expect(()=>verificationRequests(run,notes)).toThrow('stepName');
  db.exec("UPDATE pipeline_verification_causes SET classification='bad'");
  expect(()=>notes.verificationCauses(runId)).toThrow('classification');
  notes.pinDeveloperHandoff(runId,assignment);
  db.exec("UPDATE pipeline_developer_handoffs SET agent_revision=0");
  expect(()=>notes.developerHandoffs(runId)).toThrow('agentRevision');
});
