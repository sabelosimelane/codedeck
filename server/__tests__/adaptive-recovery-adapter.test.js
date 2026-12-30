/** The repair records as CodeDeck reads them from the crew program, and the owner's answer handed to it. */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { validateCrewRecoveryPage } from '../../shared/crew-performance.mjs';
import { HOLD_ADVICE } from '../../shared/owner-questions.mjs';
import { createCrewSettings } from '../crew-settings.js';

const workflowRunId = '00000000-0000-4000-8000-000000000051';
const boardId = '00000000-0000-4000-8000-000000000061';
const operationId = '00000000-0000-4000-8000-000000000071';
const asOf = '2026-01-05T09:00:00.000Z';
const query = { workflowRunId, afterSeq: 4, size: 2 };
const row = {
  seq: 7, at: asOf, kind: 'repair_hold', subject: 'R1', actor: 'service', crewRunId: boardId, workflowRunId, stepIndex: 1, attempt: 2, round: 1,
  body: { generation: 1, reason: 'specialist_failed', questionId: 'Q3', question: 'Repair blocked: which way?', options: ['Go on'], remaining: ['late write'], attempts: 3 },
};
const page = (data = [row], changes = {}) => ({ asOf, afterSeq: 4, throughSeq: 7, hasMore: false, data, ...changes });
const answering = reply => vi.fn((_file, _args, _options, callback) => {
  callback(null, JSON.stringify(reply), '');
  return { stdin: { on() {}, end() {} } };
});
const named = ({ crewRunId, ...fields }) => ({ ...fields, boardId: crewRunId });
const read = (rows, extra) => validateCrewRecoveryPage(page(rows, extra), query);

it('adaptive-owner-question: knows the advice for a blocked repair as the crew program gives it', () => {
  expect(readFileSync(new URL('../../crew/src/board/recovery.js', import.meta.url), 'utf8')).toContain(`recommended: '${HOLD_ADVICE}'`);
});

it('adaptive-owner-question: finds a request for authority by the same words as the crew program', () => {
  const words = file => /\/\/ <authority words>\n([^]*)\/\/ <\/authority words>/.exec(readFileSync(new URL(file, import.meta.url), 'utf8'))?.[1];
  expect(words('../../shared/owner-questions.mjs')).toContain('mixesAuthority');
  expect(words('../../crew/src/board/owner-questions.js')).toBe(words('../../shared/owner-questions.mjs'));
});

const bodies = [
  ['repair_chain', 'R2', 'm1', { key: 'session.fresh', risk: null, episode: 2, reopens: 'R1', source: 'verify', originalOwner: 'm1', used: 0, priorFailed: [{ stage: 'repair', approach: 'Retry' }] }],
  ['repair_link', 'R1', 'service', { type: 'alias', value: 'session.current' }],
  ['repair_example', 'R1', 'service', { name: 'late write', outcome: 'fail', evidence: 'verify:1' }],
  ['repair_attempt', 'R1', 'service', { n: 2, stage: 'redesign', assignee: 'm2', replaces: 'm1', pieces: ['P4'] }],
  ['repair_diagnosis', 'R1', 'm1', { digest: 'a'.repeat(64), missed: 'The last wait', approach: 'Read once', why: 'No second read', callers: 'The form', regressions: [{ case: 'late write', test: 'refuses a late write' }] }],
  ['repair_outcome', 'R1', 'service', { n: 2, result: 'failed', evidence: 'verify:2', reason: null }],
  ['repair_uncertain', 'R3', 'service', { candidates: ['R1', 'R2'] }],
  ['repair_reconciled', 'R3', 'm1', { sameAs: 'R1', reason: 'The same rule' }],
  ['repair_pending', 'R1', 'service', { stage: 'specialist', shortfall: 'total', questionId: null }],
  ['repair_hold', 'R1', 'service', row.body],
  ['repair_answer', 'R1', 'owner', { questionId: 'Q3', generation: 1, operationId, answer: 'Go on', via: 'host' }],
  ['recovery_scope', 'board', 'service', { ready: 1, held: 2, holds: [{ ruleId: 'R1', pieces: ['P1'], dependants: ['P2'], free: ['P3'] }] }],
  ['ready_scope', 'board', 'service', {
    waiting: 'answers', asked: ['Q1'], total: 1, items: [{ id: 'T1', text: 'Carton', state: 'held', questionIds: ['Q1'], ruleIds: [], after: [] }],
    budget: { minutesUsed: 3, minutesLimit: 60, tokensUsed: 10, tokensLimit: null, unknownTurns: 0 },
  }],
];

describe('adaptive-recovery: the page the adapter accepts', () => {
  it('asks the program for one page and names its board', async () => {
    const execFile = answering(page());
    expect(await createCrewSettings({ execFile }).recovery({ ...query, secret: 'x' })).toEqual(page([named(row)]));
    expect(execFile.mock.calls[0][1].slice(1)).toEqual(['recovery', JSON.stringify(query)]);
  });

  it.each([{ ...query, workflowRunId: 'x' }, { ...query, afterSeq: -1 }, { ...query, size: 0 }, null])('refuses the query %j before starting a program', async bad => {
    const execFile = vi.fn();
    await expect(createCrewSettings({ execFile }).recovery(bad)).rejects.toThrow(/crew recovery/);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(bodies)('accepts %s and refuses any missing, malformed or unknown body field', (kind, subject, actor, body) => {
    const one = { ...row, kind, subject, actor, body };
    expect(read([one]).data).toEqual([named(one)]);
    for (const field of Object.keys(body)) {
      const { [field]: _gone, ...missing } = body;
      expect(() => read([{ ...one, body: missing }])).toThrow(`data[0].body.${field}`);
      expect(() => read([{ ...one, body: { ...body, [field]: false } }])).toThrow(`data[0].body.${field}`);
    }
    expect(() => read([{ ...one, body: { ...body, extra: 1 } }])).toThrow('data[0].body.extra');
    expect(() => read([{ ...one, body: null }])).toThrow('data[0].body');
  });

  it.each([
    ['seq', 4], ['seq', 8], ['at', 'now'], ['kind', 'repair'], ['kind', 'toString'], ['subject', 'P1'], ['subject', 'board'], ['actor', 'x'], ['crewRunId', 'x'],
    ['workflowRunId', boardId], ['stepIndex', 33], ['stepIndex', null], ['attempt', 0], ['round', 0],
  ])('refuses a row with %s %j', (field, value) => {
    expect(() => read([{ ...row, [field]: value }])).toThrow(`data[0].${field}`);
    const { [field]: _gone, ...rest } = row;
    expect(() => read([rest])).toThrow(`data[0].${field}`);
  });

  it.each([
    ['body.used', 'repair_chain', { used: 4 }], ['body.reopens', 'repair_chain', { reopens: 'R2' }], ['body.priorFailed[0].stage', 'repair_chain', { priorFailed: [{ stage: 'x', approach: 'y' }] }],
    ['body.pieces', 'repair_attempt', { pieces: ['P1', 'P1'] }], ['body.regressions[0].test', 'repair_diagnosis', { regressions: [{ case: 'a', test: ' ' }] }],
    ['body.sameAs', 'repair_reconciled', { sameAs: 'R3' }], ['body.generation', 'repair_hold', { generation: 0 }], ['body.attempts', 'repair_hold', { attempts: [] }],
    ['body.operationId', 'repair_answer', { operationId: null }], ['body.holds[0].free', 'recovery_scope', { holds: [{ ruleId: 'R1', pieces: [], dependants: [], free: ['x'] }] }],
  ])('refuses %s of %s when it is %j', (field, kind, change) => {
    const [, subject, actor, body] = bodies.find(one => one[0] === kind);
    expect(() => read([{ ...row, kind, subject, actor, body: { ...body, ...change } }])).toThrow(`data[0].${field}`);
  });

  it('calls the members a board, also where a rule came from', () => {
    const [kind, subject, actor, body] = bodies[0];
    const from = source => read([{ ...row, kind, subject, actor, body: { ...body, source } }]).data[0].body.source;
    expect(from('crew')).toBe('board');
    expect(() => from('board')).toThrow('data[0].body.source');
  });

  it('takes only the owner for an answer, and nobody else', () => {
    const [kind, subject, , body] = bodies.find(one => one[0] === 'repair_answer');
    expect(() => read([{ ...row, kind, subject, actor: 'm1', body }])).toThrow('data[0].actor');
    expect(() => read([{ ...row, actor: 'owner' }])).toThrow('data[0].actor');
    expect(read([{ ...row, kind, subject, actor: 'owner', body: { ...body, via: 'terminal', operationId: null } }]).data).toHaveLength(1);
  });

  it('refuses rows out of order, twice, or beyond the end of the page', () => {
    const later = { ...row, seq: 6 };
    expect(() => read([row, later])).toThrow('data[1].seq');
    expect(() => read([row, row])).toThrow('data[1].seq');
    expect(() => read([row], { throughSeq: 8 })).toThrow('throughSeq');
    expect(() => read([], { throughSeq: 4, hasMore: true })).toThrow('data');
  });
});

describe('adaptive-recovery: handing over an answer', () => {
  const input = { workflowRunId, crewRunId: boardId, questionId: 'Q3', generation: 1, operationId, answer: 'Go on\nwith the fixture' };
  const { crewRunId, ...rest } = input;
  const given = { ...rest, boardId: crewRunId };

  it.each([['applied', null], ['replayed', null], ['offline', null], ['conflict', 'The question was answered']])('returns %s', async (state, reason) => {
    const execFile = answering({ state, reason });
    expect(await createCrewSettings({ execFile }).recoveryAnswer(given)).toEqual({ state, reason });
    const [command, body] = execFile.mock.calls[0][1].slice(1);
    expect(command).toBe('recovery-answer');
    expect(JSON.parse(body)).toEqual(input);
  });

  it('passes the version of a typed question on, and refuses one that is no sequence', async () => {
    const execFile = answering({ state: 'applied', reason: null });
    const settings = createCrewSettings({ execFile });
    await settings.recoveryAnswer({ ...given, action: 'accept_recommendation', questionSeq: 7 });
    expect(JSON.parse(execFile.mock.calls[0][1][2])).toEqual({ ...input, action: 'accept_recommendation', questionSeq: 7 });
    for (const questionSeq of [0, 1.5, '7', null]) await expect(settings.recoveryAnswer({ ...given, questionSeq })).rejects.toThrow(/questionSeq/);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}, { state: 'done', reason: null }, { state: 'conflict', reason: 3 }, { state: 'applied' }])('refuses the reply %j', async reply => {
    await expect(createCrewSettings({ execFile: answering(reply) }).recoveryAnswer(given)).rejects.toThrow(/crew recovery-answer/);
  });

  it.each([
    ['workflowRunId', 'x'], ['boardId', 'x'], ['questionId', 'q3'], ['generation', 0], ['operationId', 'x'], ['answer', ' '], ['answer', 'a'.repeat(1001)], ['answer', 'a\x1b[201~'],
  ])('refuses %s %j before starting a program', async (field, value) => {
    const execFile = vi.fn();
    await expect(createCrewSettings({ execFile }).recoveryAnswer({ ...given, [field]: value })).rejects.toThrow(new RegExp(`crew recovery-answer.*${field}`));
    expect(execFile).not.toHaveBeenCalled();
  });
});
