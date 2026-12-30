import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerClarification, getRunClarifications, getRunObjective } from '../objectiveApi';
import { objectiveFixture } from './objectiveFixture.js';
import { clarificationFixture, clarificationSummary } from './clarificationFixture.js';

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const OP = 'b2b2b2b2-2222-4222-8222-222222222222';
const reply = (body, status = 200) => vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: status < 400, status, json: async () => body });
const withQuestions = (over = {}) => objectiveFixture(clarificationSummary([clarificationFixture()], over));
const command = over => ({ operationId: OP, questionId: 'board-a:Q3', generation: 1, revision: 3, ...over });
const response = { questionId: 'board-a:Q3', revision: 4, state: 'answered' };

afterEach(() => vi.restoreAllMocks());

describe('adaptive-owner-question API', () => {
  it('reads the questions with the run counts', async () => {
    const fetch = reply(withQuestions());
    await expect(getRunClarifications(RUN)).resolves.toEqual({
      supported: true, clarifications: [clarificationFixture()], openQuestions: 1, nextQuestionId: 'board-a:Q3', delivery: 'waiting',
      requested: 3, verified: expect.any(Number), held: null, deferred: 0, extraVerified: 0, work: null,
    });
    expect(fetch.mock.calls[0][0]).toBe(`/api/pipelines/runs/${RUN}/adaptive`);
  });

  it('reads an older server as having no questions', async () => {
    reply(objectiveFixture());
    await expect(getRunClarifications(RUN)).resolves.toMatchObject({ supported: false, clarifications: [], openQuestions: 0 });
  });

  it('accepts no recommendation, answer, action or dependants', async () => {
    const item = clarificationFixture({ recommendation: null, acceptable: false, dependants: [], evidence: [], options: [] });
    reply(withQuestions({ clarifications: [item], nextQuestionId: null }));
    await expect(getRunObjective(RUN)).resolves.toMatchObject({ clarifications: [item] });
  });

  const broken = [
    ['clarifications', b => { b.clarifications = {}; }],
    ['openQuestions', b => { b.openQuestions = -1; }],
    ['nextQuestionId', b => { delete b.nextQuestionId; }],
    ['delivery', b => { b.delivery = 'running'; }],
    ['requested', b => { delete b.requested; }],
    ['deferred', b => { b.deferred = '0'; }],
    ['extraVerified', b => { b.extraVerified = null; }],
    ...['questionId', 'boardId', 'boardQuestionId', 'prompt'].map(name => [`clarifications[0].${name}`, b => { b.clarifications[0][name] = ' '; }]),
    ['clarifications[0].generation', b => { b.clarifications[0].generation = 0; }],
    ['clarifications[0].revision', b => { b.clarifications[0].revision = '3'; }],
    ['clarifications[0].kind', b => { b.clarifications[0].kind = 'technical'; }],
    ['clarifications[0].state', b => { b.clarifications[0].state = 'closed'; }],
    ['clarifications[0].options[0]', b => { b.clarifications[0].options = ['']; }],
    ['clarifications[0].recommendation', b => { delete b.clarifications[0].recommendation; }],
    ['clarifications[0].acceptable', b => { b.clarifications[0].acceptable = 'yes'; }],
    ['clarifications[0].acceptable', b => { b.clarifications[0].recommendation = null; }],
    ['clarifications[0].targets', b => { b.clarifications[0].targets = []; }],
    ['clarifications[0].dependants', b => { delete b.clarifications[0].dependants; }],
    ['clarifications[0].evidence[0]', b => { b.clarifications[0].evidence = [1]; }],
    ['clarifications[0].action', b => { b.clarifications[0].action = 'defer'; }],
    ['clarifications[0].answer', b => { delete b.clarifications[0].answer; }],
    ['clarifications[0].seq', b => { b.clarifications[0].seq = 0; }],
    ['clarifications[0].createdAt', b => { b.clarifications[0].createdAt = 'soon'; }],
  ];
  it.each(broken)('refuses a response with a broken %s', async (field, damage) => {
    const body = withQuestions();
    damage(body);
    reply(body);
    await expect(getRunObjective(RUN)).rejects.toThrow(`Invalid objective response: ${field}`);
  });

  it.each([
    ['a typed answer', { answer: 'Retain until manual cleanup.' }],
    ['the recommendation', { action: 'accept_recommendation' }],
  ])('posts %s for one version of one question', async (_, over) => {
    const fetch = reply(response, 201);
    await expect(answerClarification(RUN, command(over))).resolves.toEqual(response);
    expect(fetch.mock.calls[0][0]).toBe(`/api/pipelines/runs/${RUN}/adaptive/answers`);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(command(over));
  });

  it.each([
    ['operationId', { operationId: 'x', answer: 'a' }],
    ['questionId', { questionId: ' ', answer: 'a' }],
    ['generation', { generation: 0, answer: 'a' }],
    ['revision', { revision: 0, answer: 'a' }],
    ['answer', { answer: '  ' }],
    ['answer', { answer: 'x'.repeat(1001) }],
    ['answer', {}],
    ['answer', { answer: 'a', action: 'accept_recommendation' }],
    ['action', { action: 'approve' }],
  ])('refuses to send a bad %s', async (field, over) => {
    const fetch = reply(response);
    await expect(answerClarification(RUN, command(over))).rejects.toThrow(`Objective answer: ${field} is invalid`);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['questionId', { ...response, questionId: 'board-a:Q4' }],
    ['revision', { ...response, revision: 0 }],
    ['state', { ...response, state: 'applied' }],
  ])('refuses a reply with a wrong %s', async (field, body) => {
    reply(body);
    await expect(answerClarification(RUN, command({ answer: 'a' }))).rejects.toThrow(`Invalid objective response: ${field}`);
  });
});
