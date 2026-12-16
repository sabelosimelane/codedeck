import { redactReviewText } from '../cli-naming-client.js';

export function sourcesFor(run, notes, answers, reviews, decisions) {
  const entries = [];
  const add = (record, id, value) =>
    entries.push({ createdAt: record.createdAt, id, text: redactReviewText(value) });
  for (const answer of answers.list(run.id)) {
    add(
      answer,
      'question:' + answer.id,
      answer.stepName + ' · pass ' + answer.pass + (answer.questions ? '\n' + answer.questions : ''),
    );
    add(answer, 'answer:' + answer.id, answer.answer);
  }
  for (const review of reviews.list(run.id))
    if (review.comment !== null) add(review, 'review:' + review.id, review.comment);

  function visit(store, accept) {
    for (let offset = 0; ; offset += 100) {
      const page = store.list(run.id, { offset, limit: 100, direction: 'asc' });
      for (const row of page) accept(row);
      if (page.length < 100) break;
    }
  }
  visit(decisions, (d) =>
    add(
      d,
      'decision:' + d.id,
      'Agent decision · ' + d.stepName + ' · pass ' + d.pass + '\n' + d.questions + '\n' + d.answer,
    ),
  );
  visit(notes, (n) => {
    if (n.status === 'written')
      add(
        n,
        'note:' + n.id,
        (n.attempt === undefined
          ? ''
          : n.stepName + ' · attempt ' + n.attempt + ' · pass ' + n.pass + ' · ') +
          n.summary +
          '\n' +
          n.content,
      );
  });
  if (entries.every((entry) => entry.createdAt !== undefined))
    entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return [
    { id: 'request', text: redactReviewText(run.input) },
    ...entries.map(({ id, text }) => ({ id, text })),
  ];
}
