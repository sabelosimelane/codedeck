/** An invented protected question, as CLIENT INTERFACE describes it. */
export function clarificationFixture(over = {}) {
  return {
    questionId: 'board-a:Q3', boardId: 'board-a', boardQuestionId: 'Q3', generation: 1, revision: 3, kind: 'behaviour',
    state: 'open', prompt: 'Which workspace retention policy applies after merge?',
    options: ['Retain it', 'Remove it'], recommendation: 'Retain until manual cleanup', acceptable: true,
    targets: ['T2'], dependants: ['T4'], evidence: ['docs/retention.md:4 names no period'], action: null, answer: null,
    seq: 21, createdAt: '2030-01-01T11:00:00.000Z',
    ...over,
  };
}

export function clarificationSummary(clarifications, over = {}) {
  const open = clarifications.filter(item => item.state === 'open');
  return {
    clarifications, openQuestions: open.length, nextQuestionId: open[0]?.questionId ?? null, delivery: 'waiting',
    requested: 3, deferred: 0, extraVerified: 0, ...over,
  };
}
