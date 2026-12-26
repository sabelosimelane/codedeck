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
const commands = [
  ['premise', 'premise', {premise}],
  ['board', 'board', {}], ['status', 'status', {}], ['brief', 'brief', {}],
  ['plan.add', 'planAdd', plan], ['piece.add', 'pieceAdd', piece],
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
  it.each(commands)('refuses extraneous and null fields for %s', (command, _, args) => {
    for (const field of ['unexpected', ...Object.keys(args)]) {
      expect(() => readCommand(command, { ...structuredClone(args), [field]: null })).toThrow(ProblemsError);
    }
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
