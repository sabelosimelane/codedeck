/** Questions to the owner and the answer's way back (Spec §11.4). */
import { afterEach, describe, expect, it } from 'vitest';
import { BRIEF, project } from '../test-support/project.js';

let at;
afterEach(async () => at?.remove());
const sessionOf = turn => turn.argv[turn.argv.findIndex(arg => arg === '--session-id' || arg === '--resume') + 1];
const brief = async crew => {
  crew.post({ type: 'brief', brief: BRIEF });
  return crew.advance();
};
const ASKED = { question: 'Which ledger should the export read?', options: ['the current one', 'the archive'], recommended: '(a) it is complete' };
const answer = async crew => {
  crew.post({ type: 'answer', text: 'The archive. Iteration identifier for your signal: 1a2b3c4d-2' });
  return crew.advance();
};

describe('questions to the owner', () => {
  it('are put when nothing is claimable, and the answer goes back to the member that asked, kept as an owner note', async () => {
    at = project({ mode: 'ask' });
    const crew = await at.crew();

    expect(await brief(crew)).toEqual({ status: 'needs_input', questions: [ASKED] });
    expect(at.turns()).toHaveLength(1);
    expect(at.rows('crew_runs')[0].status).toBe('asking');
    expect(at.refusals()).toEqual([expect.stringMatching(/reporter/)]);

    expect(await answer(crew)).toEqual({ status: 'complete' });
    const [first, second] = at.turns();
    expect(second.argv.slice(-2)).toEqual(['--resume', sessionOf(first)]);
    expect(second.prompt).toContain('The archive.');
    expect(second.prompt).toContain(ASKED.question);
    expect(at.rows('notes')).toEqual([expect.objectContaining({ kind: 'owner', author: 'owner', body: expect.stringContaining('The archive.') })]);
    expect(at.rows('questions')).toEqual([expect.objectContaining({ asked_by: 'm1', answer: expect.stringContaining('The archive.') })]);
  }, 120_000);

  it('from the reporter go back to the same session', async () => {
    at = project({ reporter: 'ask' });
    const crew = await at.crew();
    expect(await brief(crew)).toEqual({ status: 'needs_input', questions: [ASKED] });
    expect(at.refusals()).toEqual([expect.stringMatching(/ask-owner/)]);
    expect(await answer(crew)).toEqual({ status: 'complete' });
    const [first, second, ...more] = at.turns().filter(turn => turn.member === 'reporter');
    expect(more).toEqual([]);
    expect(second.argv.slice(-2)).toEqual(['--resume', sessionOf(first)]);
    expect(second.prompt).toContain('The archive.');
  }, 120_000);

  it('make a stuck piece open again once answered, with its turns counted afresh', async () => {
    at = project({ mode: 'stuck-once' });
    const crew = await at.crew();
    const outcome = await brief(crew);
    expect(outcome.status).toBe('needs_input');
    expect(outcome.questions[0].question).toMatch(/P1[\s\S]*the schema is not decided/);
    expect(at.rows('pieces').find(piece => piece.id === 'P1')).toMatchObject({ status: 'stuck', releases: 3 });

    expect(await answer(crew)).toEqual({ status: 'complete' });
    expect(at.rows('pieces').find(piece => piece.id === 'P1')).toMatchObject({ status: 'merged', releases: 0 });
  }, 120_000);

  it('are put five at a time', async () => {
    at = project({ mode: 'ask-seven' });
    const crew = await at.crew();
    const outcome = await brief(crew);
    expect(outcome.questions.map(one => one.question)).toEqual([1, 2, 3, 4, 5].map(n => `Question ${n}?`));
    expect((await answer(crew)).questions.map(one => one.question)).toEqual(['Question 6?', 'Question 7?']);
    expect(at.rows('questions').filter(one => one.answer !== null)).toHaveLength(5);
  }, 120_000);

  it('are printed by `run --brief`, which exits 4', () => {
    at = project({ mode: 'ask' });
    const done = at.run();
    expect(done.status).toBe(4);
    expect(done.stdout).toContain(ASKED.question);
    expect(done.stdout).toContain('the archive');
    expect(done.stdout).toContain(ASKED.recommended);
  }, 60_000);
});
