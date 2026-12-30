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

/** An invented record of what goes on and what waits, as the server sends it in `work`. */
export function workFixture(over = {}) {
  const item = (id, text, state, given = {}) => ({ id, text, state, questionIds: [], ruleIds: [], after: [], ...given });
  return {
    boardId: 'board-a', recordedAt: '2030-01-01T11:05:00.000Z', waiting: 'answers', asked: ['Q3'], total: 6,
    items: [
      item('T1', 'Print the label', 'built'), item('T2', 'Clean up workspaces', 'held', { questionIds: ['Q3'] }), item('T3', 'Weigh the parcel', 'ready'),
      item('T4', 'List old workspaces', 'later', { after: ['T2'] }), item('T5', 'Sum the volume', 'building'), item('T6', 'Save once', 'held', { ruleIds: ['R2'] }),
    ],
    budget: { minutesUsed: 12, minutesLimit: 60, tokensUsed: 900, tokensLimit: null, unknownTurns: 0 }, ...over,
  };
}

export function clarificationSummary(clarifications, over = {}) {
  const open = clarifications.filter(item => item.state === 'open');
  return {
    clarifications, openQuestions: open.length, nextQuestionId: open[0]?.questionId ?? null, delivery: 'waiting',
    requested: 3, deferred: 0, extraVerified: 0, ...over,
  };
}
