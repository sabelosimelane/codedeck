import { describe, expect, it, vi } from 'vitest';
import { createCrewSettings } from '../crew-settings.js';
import * as performance from '../../shared/crew-performance.mjs';

const workflowRunId = '00000000-0000-4000-8000-000000000051';
const boardId = '00000000-0000-4000-8000-000000000061';
const asOf = '2026-01-05T09:00:00.000Z';
const query = { workflowRunId, afterSeq: 4, size: 2 };
const row = {
  seq: 7, at: asOf, kind: 'stop_confirmed', subject: 'S1', actor: 'service', crewRunId: boardId, workflowRunId,
  stepIndex: 1, attempt: 2, round: 1, body: { via: 'restart', elapsedMs: 50, tailTokens: null },
};
const page = (data = [row], changes = {}) => ({ asOf, afterSeq: 4, throughSeq: 7, hasMore: false, data, ...changes });
const answering = reply => vi.fn((_file, _args, _options, callback) => {
  callback(null, JSON.stringify(reply), '');
  return { stdin: { on() {}, end() {} } };
});

const hash = 'a'.repeat(64);
const file = 'probe.js';
const probe = { file, name: 'shows the symptom' };
const hypothesis = {
  cause: { key: 'incorrect-input', claim: 'The symptom follows invalid input' }, symptoms: ['T1.input'],
  prediction: 'The case receives invalid input', probe, control: { file, name: 'healthy input' },
  falsifier: 'The case receives healthy input', stop: 'The contrast is known', purpose: 'cause', paths: [file], separate: null,
};
const request = { runner: 'node', cwd: './', ...probe, risk: 'invalid', purpose: 'focused', reason: null, reads: [] };
const identity = {
  tree: hash, material: hash, base: hash, test: hash, fixtures: hash, configuration: hash, toolchain: hash,
  environment: hash, dependencies: hash, map: [file], risk: request.risk, coverage: hash,
};
const affected = { hypothesisId: 'H1', by: 'H2' };
const cases = [
  ['hypothesis', 'H1', 'm1', { pieceId: 'P1', hypothesis }],
  ['hypothesis_state', 'H1', 'service', { state: 'redundant', generation: 1, evidenceId: 'E1', by: 'H2', explains: [] }],
  ['evidence', 'E1', 'm1', { evidence: {
    hypothesis: 'H1', relation: 'supports', explains: ['T1.input'], basis: { kind: 'contrast', failing: 'C1', control: 'C2' },
    observation: 'The healthy input passes', paths: [file],
  }, digest: hash, ok: true, reason: 'contrast' }],
  ['stop_requested', 'S1', 'm1', { memberId: 'm2', turn: 1, pieceId: 'P1', generation: 1, ...affected }],
  ['stop_unconfirmed', 'S1', 'service', { reason: 'Process group is still live', elapsedMs: 15_000 }],
  ['stop_confirmed', 'S1', 'service', row.body],
  ['piece_cancelled', 'P1', 'm1', { memberId: null, generation: 0, ...affected }],
  ['assumption', 'P2', 'm1', { hypothesisId: 'H1' }],
  ['check_run', 'C1', 'm1', { request, identity, key: hash, why: 'first', previous: null, changed: [] }],
  ['check_result', 'C1', 'service', { result: 'interrupted', exitCode: null, durationMs: null, stable: false }],
  ['check_use', 'C1', 'm1', { how: 'reused', changed: [], comparison: { from: hash, to: hash, files: [file], digest: hash } }],
];

describe('adaptive-reuse server reader', () => {
  it('asks the program for an ordered page and names its board', async () => {
    const execFile = answering(page());
    const { crewRunId, ...fields } = row;
    expect(await createCrewSettings({ execFile }).reuse(query)).toEqual(page([{ ...fields, boardId: crewRunId }]));
    expect(execFile.mock.calls[0][1].slice(1)).toEqual(['reuse', JSON.stringify(query)]);
  });

  it.each(Object.keys(row))('refuses a response whose row is missing %s', field => {
    const { [field]: _removed, ...bad } = row;
    expect(() => performance.validateCrewReusePage(page([bad]), query)).toThrow(new RegExp(`Invalid crew performance reuse .*\\.${field}$`));
  });

  it.each(cases)('accepts %s and refuses any missing or malformed body field', (kind, subject, actor, body) => {
    const { crewRunId, ...fields } = { ...row, kind, subject, actor };
    const check = value => performance.validateCrewReusePage(page([{ ...fields, crewRunId, body: value }]), query);
    expect(check(body).data).toEqual([{ ...fields, boardId: crewRunId, body }]);
    for (const field of Object.keys(body)) {
      const { [field]: _removed, ...missing } = body;
      const invalid = typeof body[field] === 'boolean' ? null : false;
      const error = new RegExp(`Invalid crew performance reuse .*\\.body\\.${field}$`);
      expect(() => check(missing)).toThrow(error);
      expect(() => check({ ...body, [field]: invalid })).toThrow(error);
    }
  });

  it('refuses an impossible cursor, serial order, actor, and subject', () => {
    const check = (rows, extra) => performance.validateCrewReusePage(page(rows, extra), query);
    expect(() => check([row], { throughSeq: 8 })).toThrow(/throughSeq/);
    expect(() => check([row, row])).toThrow(/seq/);
    expect(() => check([{ ...row, actor: 'm1' }])).toThrow(/actor/);
    expect(() => check([{ ...row, subject: 'C1' }])).toThrow(/subject/);
  });
});
