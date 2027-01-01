import { describe, expect, it } from 'vitest';
import { readCommand } from '../src/service/protocol.js';
import { ProblemsError } from '../src/errors.js';

const piece = { title: 'First', goal: 'Build', covers: ['T1'], paths: ['src/'] };
const plan = { scope: 'phase', reason: 'split', pieces: [{ key: 'a', ...piece }] };
const note = { kind: 'fact', body: 'Ready' };
const page = { page: 2, size: 5 };
const premise = {key:'session.fresh',rule:'Keep the session current',cases:[
  {name:'deleted',outcome:'fail'}, {name:'renamed',outcome:'pass'}, {name:'unchanged',outcome:'pass'},
]};
// Every optional or nullable field is given, so that a null in its place is refused.
const hypothesis = {
  cause: { key: 'cache-stale', claim: 'The cache is stale' }, symptoms: ['T1'], prediction: 'The total doubles',
  probe: { file: 'test/total.test.js', name: 'fails' }, control: { file: 'test/total.test.js', name: 'control' },
  falsifier: 'The total stays right', stop: 'One contrast', purpose: 'cause', paths: ['src/total.js'],
  separate: { from: 'H1', prerequisite: 'a second request' },
};
const evidence = {
  hypothesis: 'H1', relation: 'inconclusive', explains: [], basis: { kind: 'assertion' }, observation: 'Could not tell', paths: [],
};
const focused = {
  runner: 'node', cwd: './', file: 'test/total.test.js', name: 'adds', risk: 'totals', purpose: 'repeat', reason: 'after a rebase', reads: [],
};
const diagnosis = {
  rule: 'R1', missed: 'The late write', approach: 'Check before each write', why: 'The first check ran too early',
  callers: 'save and publish', regressions: [{ case: 'changed during the last wait', test: 'refuses a stale session' }],
};
const unable = { reason: 'No safe test target', evidence: 'the suite needs a live server' };
const reconcile = { rule: 'R2', sameAs: 'R1', reason: 'The same rule under another name' };
const recoveryAnswer = {
  workflowRunId: '00000000-0000-4000-8000-000000000072',
  crewRunId: '00000000-0000-4000-8000-000000000070',
  questionId: 'Q1', generation: 2,
  operationId: '00000000-0000-4000-8000-000000000073',
  answer: 'Use the other store',
};
const commands = [
  ['investigate', 'investigate', hypothesis, false, ['separate']], ['evidence', 'evidence', evidence],
  ['conclude', 'conclude', { result: 'refuted', reason: 'the contrast passed' }], ['test', 'test', focused, true],
  ['diagnose', 'diagnose', diagnosis], ['unable', 'unable', unable],
  ['reconcile', 'reconcile', reconcile, false, ['sameAs']],
  ['recovery.answer', 'recoveryAnswer', recoveryAnswer],
  ['premise', 'premise', {premise}],
  ['board', 'board', {}], ['status', 'status', {}], ['brief', 'brief', {}],
  ['plan.add', 'planAdd', plan], ['piece.add', 'pieceAdd', piece],
  ['estimate', 'submitEstimate', { piece: 'P2', config: 'builder', reason: 'No evidence', handoff: 'Build part two', abstain: true }],
  ['piece.amend', 'pieceAmend', { id: 'P1', title: 'Second' }],
  ['piece.drop', 'pieceDrop', { id: 'P1' }], ['piece.list', 'pieceList', page],
  ['piece.show', 'pieceShow', { id: 'P1' }], ['claim', 'claim', { id: 'P1' }],
  ['release', 'release', { reason: 'blocked' }],
  ['note.add', 'noteAdd', note], ['note.edit', 'noteEdit', { id: 'N1', ...note }],
  ['note.delete', 'noteDelete', { id: 'N1' }], ['note.confirm', 'noteConfirm', { id: 'N1' }],
  ['note.search', 'noteSearch', { text: 'Ready', ...page }],
  ['say', 'say', { to: 'all', text: 'Ready' }], ['inbox', 'inbox', page], ['wait', 'wait', {}],
  ['recruit', 'recruit', { config: 'builder', reason: 'help', handoff: 'build', piece: 'P1' }],
  ['wake', 'wake', { id: 'm1', text: 'Ready' }], ['retire', 'retire', { id: 'm1', reason: 'done' }],
  ['finish', 'finish', { summary: 'done', tested: 'unit' }, true],
  ['update', 'update', {}, true], ['check', 'check', {}, true],
  ['ask-owner', 'askOwner', { question: 'which?', recommended: 'A', options: ['A', 'B'] }],
  ['report', 'report', { status: 'complete', summary: 'done' }],
];

describe('Crew request boundary', () => {
  it.each(commands)('dispatches the documented operation for %s', (command, run, args, long = false) => {
    const request = structuredClone(args);
    const result = readCommand(command, request);
    expect(result).toMatchObject({ run, args, long });
    expect(request).toEqual(args);
  });
  it.each(commands)('refuses extraneous and null fields for %s', (command, _, args, _long, nullable = []) => {
    for (const field of ['unexpected', ...Object.keys(args).filter(name => !nullable.includes(name))]) {
      expect(() => readCommand(command, { ...structuredClone(args), [field]: null })).toThrow(ProblemsError);
    }
  });
  it('takes null for a hypothesis that is separate from none', () => {
    expect(readCommand('investigate', { ...hypothesis, separate: null }).args.separate).toBeNull();
  });
  it('accepts an explicit distinct rule in reconciliation', () => {
    const args = { ...reconcile, sameAs: null };
    expect(readCommand('reconcile', args)).toMatchObject({ run: 'reconcile', args });
  });
  it('keeps a rejected plan invalid on every replay', () => {
    const request = structuredClone(plan);
    request.pieces[0].unexpected = 'bad';
    for (let n = 0; n < 2; n++) expect(() => readCommand('plan.add', request)).toThrow(ProblemsError);
  });
  it('refuses coerced and inherited names and invalid argument containers', () => {
    for (const command of [['finish'], 'constructor', null, 'missing']) {
      expect(() => readCommand(command, { summary: 'done' })).toThrow(ProblemsError);
    }
    for (const args of [null, [], 1, '']) expect(() => readCommand('board', args)).toThrow(ProblemsError);
  });
});
