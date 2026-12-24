/** Which questions are the crew's own, and which answers grant what they ask (Spec §10.5, §11.4). */
import { describe, expect, it } from 'vitest';
import { ALL_FAILED, asksFor, FINAL_CHECK, grants, LIMIT_REACHED } from '../src/service-questions.js';

describe('a question of the crew itself', () => {
  it.each([LIMIT_REACHED, FINAL_CHECK, ALL_FAILED])('is told by who asked it, not only by "%s"', opening => {
    const question = `${opening} 60 minutes of work has been reached.`;
    expect(asksFor({ asked_by: 'service', question }, opening)).toBe(true);
    expect(asksFor({ asked_by: 'm1', question }, opening)).toBe(false);
    expect(asksFor({ asked_by: 'reporter', question }, opening)).toBe(false);
    expect(asksFor({ asked_by: 'service', question: `P1 says: ${question}` }, opening)).toBe(false);
  });

  it('is refused without who asked it or its text', () => {
    expect(() => asksFor({ question: 'The limit of' }, LIMIT_REACHED)).toThrow(/asked_by/);
    expect(() => asksFor({ asked_by: 'service' }, LIMIT_REACHED)).toThrow(/question/);
    expect(() => asksFor({ asked_by: 'service', question: 'x' }, '')).toThrow(/opening/);
  });
});

describe('an answer that grants', () => {
  it.each([
    'yes', 'Yes, go on.', '  YES', '1. yes', '1. Yes, once more',
    // What CodeDeck sends for an accepted recommendation, with and without a remark.
    'Proceed with your recommendations.', '1. As you recommend: yes\n\nAlso: keep it short',
    'yes\n\nCodeDeck: from here on in this pass, use the iteration identifier 1a2b3c4d-2 in your signal.',
  ])('is %j', answer => expect(grants(answer)).toBe(true));

  it.each([
    'no', 'Not now.', 'No, not yes', '1. no, yes was a mistake', 'Do not say yes', 'yesterday was enough', 'Stop.\nyes',
    'Do not proceed with your recommendations.',
  ])('is not %j', answer => expect(grants(answer)).toBe(false));

  it('is refused when there is none', () => expect(() => grants(null)).toThrow(/answer/));
});
