import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerHold, getRunHolds, getRunObjective } from '../objectiveApi';
import { objectiveFixture } from './objectiveFixture.js';

/** An invented blocked item, as INTERFACE D answers it: two repair attempts and one specialist attempt failed. */
function holdFixture(over = {}) {
  return {
    questionId: 'board-a:Q3', boardId: 'board-a', boardQuestionId: 'Q3', ruleId: 'R1', key: 'session.fresh',
    risk: 'A stale session may publish', generation: 2, revision: 14, reason: 'specialist_failed',
    question: 'How should publishing treat an expired session?', options: ['Refuse it', 'Renew it first'],
    remaining: ['expired during last write wait'],
    attempts: [
      { n: 1, stage: 'repair', assignee: 'm2', approach: 'Check before the read', result: 'failed', evidence: 'verify:run-1:2:1' },
      { n: 2, stage: 'specialist', assignee: 'm4', approach: 'Check inside the write lock', result: 'unable', evidence: 'unable:P4:1' },
    ],
    scope: { pieces: ['P4'], dependants: ['P6'], free: ['P7', 'P8'] },
    state: 'open', answer: null, seq: 14, createdAt: '2030-01-01T11:00:00.000Z',
    ...over,
  };
}

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const OP = 'b2b2b2b2-2222-4222-8222-222222222222';
const reply = (body, status = 200) => vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: status < 400, status, json: async () => body });
const withHolds = holds => objectiveFixture({ ready: 1, held: 2, holds });
const request = (over = {}) => ({ operationId: OP, questionId: 'board-a:Q3', generation: 2, revision: 14, answer: 'Use the offline fixture.', ...over });

afterEach(() => vi.restoreAllMocks());

describe('adaptive-recovery holds API', () => {
  it('reads the holds with the ready and held counts', async () => {
    const fetch = reply(withHolds([holdFixture()]));
    await expect(getRunHolds(RUN)).resolves.toEqual({ ready: 1, held: 2, holds: [holdFixture()] });
    expect(fetch.mock.calls[0][0]).toBe(`/api/pipelines/runs/${RUN}/adaptive`);
  });

  it('accepts unknown risk, scope, answer and attempt details as null', async () => {
    const hold = holdFixture({ risk: null, scope: null, options: [], remaining: [],
      attempts: [{ n: 1, stage: 'repair', assignee: null, approach: null, result: null, evidence: null }] });
    reply(withHolds([hold]));
    await expect(getRunHolds(RUN)).resolves.toMatchObject({ holds: [hold] });
  });

  it('reads an older server without holds as an empty list', async () => {
    reply(objectiveFixture());
    await expect(getRunHolds(RUN)).resolves.toEqual({ ready: null, held: null, holds: [] });
  });

  const broken = [
    ['holds', b => { b.holds = {}; }],
    ['ready', b => { b.ready = -1; }],
    ['held', b => { delete b.held; }],
    ...['questionId', 'boardId', 'boardQuestionId', 'ruleId', 'key', 'question'].map(name => [`holds[0].${name}`, b => { b.holds[0][name] = ' '; }]),
    ['holds[0].risk', b => { delete b.holds[0].risk; }],
    ['holds[0].generation', b => { b.holds[0].generation = 0; }],
    ['holds[0].revision', b => { b.holds[0].revision = '14'; }],
    ['holds[0].reason', b => { b.holds[0].reason = 'tired'; }],
    ['holds[0].options[0]', b => { b.holds[0].options = ['']; }],
    ['holds[0].remaining', b => { delete b.holds[0].remaining; }],
    ['holds[0].attempts', b => { b.holds[0].attempts = null; }],
    ['holds[0].attempts[0].n', b => { b.holds[0].attempts[0].n = 0; }],
    ['holds[0].attempts[0].stage', b => { b.holds[0].attempts[0].stage = 'later'; }],
    ['holds[0].attempts[0].assignee', b => { delete b.holds[0].attempts[0].assignee; }],
    ['holds[0].attempts[0].approach', b => { b.holds[0].attempts[0].approach = 1; }],
    ['holds[0].attempts[0].result', b => { b.holds[0].attempts[0].result = 'ok'; }],
    ['holds[0].attempts[0].evidence', b => { b.holds[0].attempts[0].evidence = ''; }],
    ['holds[0].scope', b => { delete b.holds[0].scope; }],
    ['holds[0].scope.pieces', b => { b.holds[0].scope.pieces = 'P1'; }],
    ['holds[0].scope.dependants[0]', b => { b.holds[0].scope.dependants = ['']; }],
    ['holds[0].scope.free', b => { delete b.holds[0].scope.free; }],
    ['holds[0].state', b => { b.holds[0].state = 'closed'; }],
    ['holds[0].answer', b => { delete b.holds[0].answer; }],
    ['holds[0].seq', b => { b.holds[0].seq = 0; }],
    ['holds[0].createdAt', b => { b.holds[0].createdAt = 'soon'; }],
  ];
  it.each(broken)('refuses a response with a broken %s', async (field, damage) => {
    const body = withHolds([holdFixture()]);
    damage(body);
    reply(body);
    await expect(getRunHolds(RUN)).rejects.toThrow(`Invalid objective response: ${field}`);
  });

  it('the objective read refuses broken holds too', async () => {
    reply(withHolds([holdFixture({ state: 'closed' })]));
    await expect(getRunObjective(RUN)).rejects.toThrow('holds[0].state');
  });

  it('answers one question with its generation, revision and operation id', async () => {
    const fetch = reply({ questionId: 'board-a:Q3', revision: 15, state: 'answered' }, 201);
    await expect(answerHold(RUN, request())).resolves.toEqual({ questionId: 'board-a:Q3', revision: 15, state: 'answered' });
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe(`/api/pipelines/runs/${RUN}/adaptive/answers`);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual(request());
  });

  it.each([
    ['operationId', { operationId: 'x' }],
    ['questionId', { questionId: '' }],
    ['generation', { generation: 0 }],
    ['revision', { revision: 1.5 }],
    ['answer', { answer: '  ' }],
    ['answer', { answer: 'a'.repeat(1001) }],
  ])('sends nothing when %s is invalid', async (field, over) => {
    const fetch = reply({});
    await expect(answerHold(RUN, request(over))).rejects.toThrow(`${field} is invalid`);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['questionId', { questionId: 'other' }],
    ['revision', { revision: 0 }],
    ['state', { state: 'applied' }],
  ])('refuses an answer reply with a broken %s', async (field, over) => {
    reply({ questionId: 'board-a:Q3', revision: 15, state: 'answered', ...over });
    await expect(answerHold(RUN, request())).rejects.toThrow(`Invalid objective response: ${field}`);
  });
});
