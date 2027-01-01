/** What stands between the terminal program and the crew (Spec §10): one piece of work at a time. */
import { describe, expect, it } from 'vitest';
import { createCrewDriver } from '../src/driver.js';

/** A crew whose `advance` is settled by the test. */
function setup({ pending = true } = {}) {
  const posted = [];
  const calls = [];
  const said = [];
  const errors = [];
  const crew = {
    hasPendingInput: () => pending,
    post: input => posted.push(input),
    advance: signal => new Promise((resolve, reject) => calls.push({ signal, resolve, reject })),
  };
  const session = {
    report: status => said.push(['report', status]),
    ask: questions => said.push(['ask', questions]),
  };
  const driver = createCrewDriver(crew, session, { onError: error => errors.push(error) });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { driver, posted, calls, said, errors, tick };
}
const brief = { brief: 'Build it. Iteration identifier: 1a2b3c4d-1', identifier: '1a2b3c4d-1', round: 'new' };

describe('the crew driver', () => {
  it('gives the crew the brief, the correction and the answer, and tells the host what it reported', async () => {
    const at = setup();
    at.driver.brief(brief);
    at.calls[0].resolve({ status: 'continue' });
    await at.tick();
    at.driver.correction({ text: 'Again.', identifier: '1a2b3c4d-2' });
    at.calls[1].resolve({ status: 'needs_input', questions: [{ question: 'Which?', recommended: 'the first' }] });
    await at.tick();
    at.driver.answer({ text: 'The first.', identifier: '1a2b3c4d-3' });
    at.calls[2].resolve({ status: 'complete' });
    await at.tick();
    expect(at.posted).toEqual([{ type: 'brief', brief: brief.brief }, { type: 'correction', text: 'Again.' }, { type: 'answer', text: 'The first.' }]);
    expect(at.said).toEqual([['report', 'continue'], ['ask', [{ question: 'Which?', recommended: 'the first' }]], ['report', 'complete']]);
  });

  it('runs one piece of work at a time, and does not report while something new is waiting', async () => {
    const at = setup();
    at.driver.brief(brief);
    at.driver.brief({ ...brief, brief: 'Changed.' });
    expect(at.calls).toHaveLength(1);
    at.calls[0].resolve({ status: 'complete' });
    await at.tick();
    expect(at.said).toEqual([]);
    expect(at.calls).toHaveLength(2);
    at.calls[1].resolve({ status: 'continue' });
    await at.tick();
    expect(at.said).toEqual([['report', 'continue']]);
  });

  it('reports once when the advancing crew already took the resumed brief during a quota wait', async () => {
    const at = setup({ pending: false });
    at.driver.brief(brief);
    at.driver.brief({ ...brief, brief: 'Resume with new agents.' });
    at.calls[0].resolve({ status: 'complete' });
    await at.tick();
    expect(at.calls).toHaveLength(1);
    expect(at.said).toEqual([['report', 'complete']]);
  });

  it('says nothing after a pause, and goes on with the next brief once the paused work has ended', async () => {
    const at = setup();
    at.driver.brief(brief);
    at.driver.pause();
    expect(at.calls[0].signal.aborted).toBe(true);
    at.driver.brief({ ...brief, brief: 'On we go.' });
    expect(at.calls).toHaveLength(1);
    at.calls[0].reject(new Error('interrupted'));
    await at.tick();
    expect(at.said).toEqual([]);
    expect(at.calls).toHaveLength(2);
    expect(at.calls[1].signal.aborted).toBe(false);
  });

  it('puts a failure to the owner as a question, so the host is not left waiting', async () => {
    const at = setup();
    at.driver.brief(brief);
    at.calls[0].reject(new Error(`the usage limit was reached ${'x'.repeat(2000)}`));
    await at.tick();
    const [[kind, [question]]] = at.said;
    expect(kind).toBe('ask');
    expect(question.question).toMatch(/usage limit/);
    expect(question.question.length).toBeLessThanOrEqual(1000);
    expect(question.recommended).toBeTruthy();
    expect(at.errors).toHaveLength(1);
  });

  it('starts nothing after stop, and says when the work has ended', async () => {
    const at = setup();
    at.driver.brief(brief);
    at.driver.stop();
    let ended = false;
    const settled = at.driver.settled().then(() => { ended = true; });
    await at.tick();
    expect(ended).toBe(false);
    at.calls[0].resolve({ status: 'complete' });
    await settled;
    at.driver.brief(brief);
    expect(at.calls).toHaveLength(1);
    expect(at.said).toEqual([]);
  });

  it('refuses a crew or a session that lacks what it needs', () => {
    expect(() => createCrewDriver({}, {})).toThrow(/post/);
    expect(() => createCrewDriver({ post() {}, advance() {} }, {})).toThrow(/hasPendingInput/);
    expect(() => createCrewDriver({ post() {}, advance() {}, hasPendingInput() {} }, {})).toThrow(/report/);
  });
});

it('separates host metadata from the text delivered to the crew', () => {
  const at = setup();
  const workflowRunId = '0c9e4b1a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  at.driver.brief({ ...brief, brief: 'CodeDeck workflow attempt: run-' + workflowRunId + '-1-4\n' + brief.brief });
  expect(at.posted).toEqual([{ type: 'brief', brief: brief.brief, link: { workflowRunId, stepIndex: 1, attempt: 4 } }]);
  at.calls[0].resolve({ status: 'complete' });
});
