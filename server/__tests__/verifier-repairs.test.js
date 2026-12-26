import { afterEach, beforeEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { VERIFICATION_NOTE_PROMPTS } from '../../shared/workflow-templates.mjs';
import { createNoteStore } from '../pipelines/note-store.js';
import { verifierRepairs } from '../pipelines/verifier-repairs.js';

const id = 'a2d0b1c2-3456-4789-8abc-def012345678';
const step = { kind: 'node', name: 'Build', role: 'Developer', prompt: 'Build the thing.' };
const steps = [step, { ...step, name: 'Verify', role: 'Tester', testCapability: 'test-v1' }];
const run = { id, definition: { closureCapability: 'delivery-v1', steps } };
let db, store;
beforeEach(() => {
  db = new Database(':memory:');
  store = createNoteStore(db, { now: () => '2026-12-26T13:00:00.000Z' });
});
afterEach(() => db.close());
function write(content, fields = {}) {
  return store.add({
    runId: id, stepIndex: 1, stepName: 'Verify', attempt: 1, pass: 1,
    status: 'written', summary: 'Private summary', content, ...fields,
  });
}

it('counts requests once per check, step and attempt across repeated, unchanged and overwritten snapshots', () => {
  const finding = 'REPAIR 1 AC.1#2 | ./src/index.ts:12:4 | private text | more';
  const {createdAt} = write('  ' + finding + '\r\n' + finding);
  write(null, { pass: 2, status: 'unchanged', summary: null });
  write(finding + '\nREPAIR 1 AC.2 | test.js#L18-L25 | bad', {pass: 3});
  write(finding + '\nREPAIR 2 AC.1#2 | lib/main.ts:8-10 | bad', {attempt: 2});
  write('Final success', {attempt: 3});
  expect(verifierRepairs(run, store)).toEqual([
    { stepIndex: 1, attempt: 1, pass: 1, findingId: 'AC.1#2', path: 'src/index.ts', createdAt },
    { stepIndex: 1, attempt: 1, pass: 3, findingId: 'AC.2', path: 'test.js', createdAt },
    { stepIndex: 1, attempt: 2, pass: 1, findingId: 'AC.1#2', path: 'lib/main.ts', createdAt },
  ]);
});

it('ignores build notes, mentions, quoted records, fenced examples, observations and stale findings', () => {
  const finding = 'REPAIR 1 A | app.js | failed';
  write(finding, { stepIndex: 0, stepName: 'Build' });
  write(['Example ' + finding, '> ' + finding, '```txt', finding, '```', '~~~', finding, '~~~',
    'RECONCILED 1', 'FINDING high | app.js | consequence | A', 'IMPACT 1 A product', 'REPAIR 2 A | app.js | stale'].join('\n'));
  expect(verifierRepairs(run, store)).toEqual([]);
});

it('uses pinned checking capabilities, legacy test names and roles, not a current assignment or note label', () => {
  const gates = [{ reviewCapability: 'independent' }, { testCapability: 'test-v1' },
    { role: 'Tester' }, { role: 'Reviewer' }, { name: 'Review & Test' }, { prompt: VERIFICATION_NOTE_PROMPTS[0] },
    { kind: 'setup' }, { name: 'Verify' }].map(overrides => ({...step, ...overrides}));
  gates.forEach((gate, stepIndex) => write('REPAIR 1 A | src/file | failure', {stepIndex, stepName: gate.name}));
  expect(verifierRepairs({ id, definition: {steps: gates} }, store).map(row => row.stepIndex)).toEqual([0, 1, 2, 3, 4, 5]);
});

it('reads beyond the first page of note history and keeps ambiguous requests unassigned', () => {
  for (let i = 0; i < 100; i++) write('REPAIR 1 A | file.js | failed');
  write('REPAIR 1 A | other.js | bad\nREPAIR 1 B | src/widget.ts | missing');
  expect(verifierRepairs(run, store).map(r => [r.findingId, r.path])).toEqual([['A', null], ['B', 'src/widget.ts']]);
});

it.each(['../app.js', '/tmp/a', 'a/../b', 'C:\\app.js', 'https://x/y', 'a.ts, b.ts', 'missing evidence', './', 'dir/', 'a//b', 'a.ts:0'])(
  'preserves a request without attributing an unsafe or ambiguous location %s', path => {
    write('REPAIR 1 A | ' + path + ' | failed');
    expect(verifierRepairs(run, store)).toMatchObject([{ findingId: 'A', path: null }]);
  });

it.each([
  ['REPAIR 1 | file | bad', /check id/], ['REPAIR 1 A | | bad', /path/], ['REPAIR 1 A | file | ', /failure/],
])('rejects invalid structured evidence %s', (content, error) => {
  write(content);
  expect(() => verifierRepairs(run, store)).toThrow(error);
});

it('requires a run ID, pinned steps, note store and matching note index', () => {
  expect(() => verifierRepairs({...run, id: 'invalid'}, store)).toThrow(/runId/);
  expect(() => verifierRepairs({id}, store)).toThrow(/steps/);
  expect(() => verifierRepairs(run, null)).toThrow(/noteStore/);
  write('REPAIR 1 A | file | bad', { stepIndex: 2 });
  expect(() => verifierRepairs(run, store)).toThrow(/stepIndex/);
});

const board = 'ec03ee4d-47c2-4990-8f20-6188c2853fe7';
it('retains each original once for its verifier request even across snapshots and ignores older and fenced origins', () => {
  const repair = 'REPAIR 2 AC.2#3 | app.js | failure';
  const origin = 'REPAIR_ORIGIN 2 AC.2#3 ' + board;
  write(['  ' + origin + '/P1', repair, origin + '/P1', '```', origin + '/P3', '```',
    'REPAIR_ORIGIN 1 AC.2#3 ' + board + '/P4'].join('\n'), { attempt: 2 });
  write([repair, origin + '/P1', origin + '/P12', 'REPAIR 2 B | file.js | bad'].join('\n'), { attempt: 2, pass: 2 });
  const rows = verifierRepairs(run, store);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ findingId: 'AC.2#3', originals: [board + '/P1', board + '/P12'] });
  expect(rows[1]).not.toHaveProperty('originals');
});

it.each([
  '1 other ' + board + '/P1', '1 A bad/P2', '1 A ' + board + '/P0', '1 A ' + board + '/P01', '1 A ' + board + '/P2 extra',
  '1 A ' + board, '1 A', '1', '2 A ' + board + '/P2', '0 A ' + board + '/P2', '1 A ' + board + '/P2/other',
])('refuses a malformed or unmatched origin %s without echoing the contents', value => {
  write('REPAIR 1 A | app.js | broken\nREPAIR_ORIGIN ' + value);
  expect(() => verifierRepairs(run, store)).toThrow(/REPAIR_ORIGIN/);
});
