import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createNoteStore } from '../pipelines/note-store.js';
import { repairObligations } from '../pipelines/verification-requests.js';

const runId = 'a2d0b1c2-3456-4789-8abc-def012345678';
const board = 'b2d0b1c2-3456-4789-8abc-def012345678';
const step = { stepIndex: 1, stepName: 'Verify', attempt: 3, candidateDigest: null };
const scheduler = {
  id: board + '/P67',
  workflowRunId: runId,
  paths: ['src/scheduler.js'],
  commit: 'c'.repeat(40),
  changes: [{ path: 'src/scheduler.js', from: 12, to: 18 }],
  mergedAt: '2026-01-01T00:00:00.000Z',
};
const packet = { ...scheduler, id: board + '/P68', paths: ['src/packet.js'], changes: [], commit: null };
const delivered = [scheduler, packet];
const repair = 'REPAIR 3 check | src/scheduler.js:14 | order changed';
const origin = 'REPAIR_ORIGIN 3 check ' + scheduler.id;
let db, notes;
beforeEach(() => {
  db = new Database(':memory:');
  notes = createNoteStore(db);
});
afterEach(() => db.close());

it('pins the same delivery snapshot on restart without widening older attempts', () => {
  expect(notes.verificationDeliveries(runId, 1, 2)).toBeNull();
  notes.pinVerificationDeliveries(runId, 1, 3, delivered);
  notes.pinVerificationDeliveries(runId, 1, 3, delivered);
  expect(() => notes.pinVerificationDeliveries(runId, 1, 3, [scheduler])).toThrow(/identity/);
  expect(createNoteStore(db).verificationDeliveries(runId, 1, 3)).toEqual(delivered);
  notes.pinVerificationDeliveries(runId, 1, 4, []);
  expect(notes.verificationDeliveries(runId, 1, 4)).toEqual([]);
});

it.each([
  ['workflowRunId', board],
  ['id', 'bad/P2'],
  ['id', board + '/P0'],
  ['paths', null],
  ['paths', ['../src']],
  ['paths', ['bad\ncontrol']],
  ['commit', 'bad'],
  ['mergedAt', null],
  ['mergedAt', 'wrong'],
  ['changes', null],
  ['changes', [null]],
  ['changes', [{ path: 'other.js', from: 1, to: 1 }]],
  ['changes', [{ path: 'src/scheduler.js', from: 0, to: 10 }]],
  ['changes', [{ path: 'src/scheduler.js', from: 2, to: 1 }]],
  ['owner', 'private identity'],
])('validates each delivery %s on capture and hydration', (field, value) => {
  const bad = [{ ...scheduler, [field]: value }];
  expect(() => notes.pinVerificationDeliveries(runId, 1, 3, bad)).toThrow(/deliveries/i);
  notes.pinVerificationDeliveries(runId, 1, 3, delivered);
  db.prepare('UPDATE pipeline_verification_deliveries SET deliveries=?').run(JSON.stringify(bad));
  expect(() => notes.verificationDeliveries(runId, 1, 3)).toThrow(/deliveries/i);
});

it('rejects duplicated and invalid snapshot identities', () => {
  expect(() => notes.pinVerificationDeliveries(runId, 1, 3, [scheduler, scheduler])).toThrow(/id/i);
  expect(() => notes.pinVerificationDeliveries(runId, 1, 3, null)).toThrow(/deliveries/i);
  for (const args of [
    ['bad', 1, 3],
    [runId, -1, 3],
    [runId, 1, 0],
  ]) {
    expect(() => notes.pinVerificationDeliveries(...args, [])).toThrow(/deliveries/i);
    expect(() => notes.verificationDeliveries(...args)).toThrow(/deliveries/i);
  }
});

it('requires an explicit decision for each known path without inferring authorship from a match', () => {
  const parse = (text) => repairObligations(text, step, delivered);
  expect(() => parse(repair)).toThrow(/REPAIR_ORIGIN.*unresolved/);
  expect(() => parse(repair + '\nREPAIR_CAUSE 3 check implementation | order')).toThrow(/REPAIR_ORIGIN/);
  expect(() => parse(repair + '\n' + origin.replace('P67', 'P68'))).toThrow(/REPAIR_ORIGIN/);
  expect(() => parse(repair + '\n' + origin.replace('P67', 'P69'))).toThrow(/REPAIR_ORIGIN/);
  expect(() => parse(repair + '\n' + origin.replace(board, runId))).toThrow(/REPAIR_ORIGIN/);
  expect(() => repairObligations(repair + '\n' + origin, step, [])).toThrow(/REPAIR_ORIGIN/);
  expect(parse(repair + '\nREPAIR_CAUSE 3 check unresolved | multiple changes')).toMatchObject([
    { originals: [], reason: 'multiple changes' },
  ]);
  expect(parse(repair.replace('scheduler', 'other'))).toMatchObject([{ originals: [] }]);
  expect(repairObligations(repair, step, null)).toMatchObject([{ originals: [] }]);
});

it('requires decisions across multiple files and permits aliases to reuse validated canonical references', () => {
  const linked = [repair, origin, repair.replace('check', 'alias'), 'REPAIR_ALIAS 3 alias check'].join('\n');
  expect(repairObligations(linked, step, delivered).map((r) => r.originals)).toEqual([
    [scheduler.id],
    [scheduler.id],
  ]);
  const both = linked + '\n' + repair.replace('scheduler', 'packet');
  expect(() => repairObligations(both, step, delivered)).toThrow(/REPAIR_ORIGIN/);
  const extra = both + '\n' + origin.replace('P67', 'P68');
  expect(repairObligations(extra, step, delivered).map((r) => r.originals)).toEqual([
    [scheduler.id],
    [scheduler.id, packet.id],
  ]);
});

it('pins prior internal repair cases while withholding answers from the blind reviewer', async()=>{
  const {deliveryBrief}=await import('../pipelines/verification-deliveries.js');
  const proof={ruleId:'advice.fresh',testMs:3,cases:['private variant','adjacent','control'].map((name,i)=>({name,before:i?'pass':'fail',after:'pass',durationMs:1}))};
  const rows=[{...scheduler,proof}];
  notes.pinVerificationDeliveries(runId,1,3,rows);
  expect(notes.verificationDeliveries(runId,1,3)).toEqual(rows);
  const brief=await deliveryBrief(rows,3);
  expect(brief).toContain('advice.fresh');
  expect(brief).not.toContain('private variant');
  expect(()=>notes.pinVerificationDeliveries(runId,1,4,[{...scheduler,proof:{...proof,testMs:-1}}])).toThrow(/testMs/);
});
