import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRunClarifications } from '../objectiveApi';
import { objectiveFixture } from './objectiveFixture.js';
import { clarificationFixture, clarificationSummary, workFixture } from './clarificationFixture.js';

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const reply = body => vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => body });
const withWork = work => objectiveFixture(clarificationSummary([clarificationFixture()], { work }));
afterEach(() => vi.restoreAllMocks());

describe('adaptive-ready-work API', () => {
  it('reads what goes on and what waits, and a server that does not say it', async () => {
    reply(withWork(workFixture()));
    await expect(getRunClarifications(RUN)).resolves.toMatchObject({ work: workFixture() });
    reply(withWork(null));
    await expect(getRunClarifications(RUN)).resolves.toMatchObject({ work: null });
    reply(withWork(undefined));
    await expect(getRunClarifications(RUN)).resolves.toMatchObject({ work: null });
  });

  it.each([
    ['boardId', w => { w.boardId = ''; }], ['recordedAt', w => { w.recordedAt = 'soon'; }], ['waiting', w => { w.waiting = 'maybe'; }], ['asked[0]', w => { w.asked = [3]; }],
    ['total', w => { w.total = -1; }], ['items', w => { w.items = null; }], ['items[0].id', w => { w.items[0].id = ''; }], ['items[0].text', w => { delete w.items[0].text; }],
    ['items[0].state', w => { w.items[0].state = 'done'; }], ['items[0].questionIds', w => { w.items[0].questionIds = 'Q1'; }], ['items[0].ruleIds[0]', w => { w.items[0].ruleIds = [1]; }],
    ['items[0].after', w => { delete w.items[0].after; }], ['budget', w => { w.budget = null; }], ['budget.minutesUsed', w => { w.budget.minutesUsed = 1.5; }],
    ['budget.minutesLimit', w => { w.budget.minutesLimit = 0; }], ['budget.tokensUsed', w => { delete w.budget.tokensUsed; }], ['budget.tokensLimit', w => { w.budget.tokensLimit = 0; }],
    ['budget.unknownTurns', w => { w.budget.unknownTurns = null; }],
  ])('refuses a response with a wrong work.%s', async (field, breakIt) => {
    const work = workFixture();
    breakIt(work);
    reply(withWork(work));
    await expect(getRunClarifications(RUN)).rejects.toThrow(`Invalid objective response: work.${field}`);
  });

  it.each([
    ['waiting', 'questions put while it works', w => { w.waiting = null; w.asked = ['Q1']; }],
    ['waiting', 'a wait with no question put', w => { w.waiting = 'answers'; w.asked = []; }],
    ['total', 'a total below the items', w => { w.total = w.items.length - 1; }],
    ['asked', 'a question put twice', w => { w.waiting = 'answers'; w.asked = ['Q1', 'Q1']; }],
    ...['questionIds', 'ruleIds', 'after'].map(name => [`items[0].${name}`, 'a repeated ID', w => { w.items[0][name] = ['X1', 'X1']; }]),
  ])('refuses work.%s for %s, as the server does', async (field, _why, breakIt) => {
    const work = workFixture();
    breakIt(work);
    reply(withWork(work));
    await expect(getRunClarifications(RUN)).rejects.toThrow(`Invalid objective response: work.${field}`);
  });
});
