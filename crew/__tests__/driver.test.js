/** What stands between the terminal program and the crew (Spec §10): one piece of work at a time. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCrewDriver } from '../src/driver.js';

/** A crew whose `advance` is settled by the test. */
function setup({ pending = true, parkedQuotaDelay } = {}) {
  const posted = [];
  const calls = [];
  const said = [];
  const errors = [];
  const crew = {
    parkedQuotaDelay,
    hasPendingInput: () => pending,
    post: input => posted.push(input),
    advance: signal => new Promise((resolve, reject) => calls.push({ signal, resolve, reject })),
  };
  const session = {
    resumeQuota: id => { said.push(['resume', id]); return true; },
    report: status => said.push(['report', status]),
    ask: questions => said.push(['ask', questions]),
  };
  const driver = createCrewDriver(crew, session, { onError: error => errors.push(error) });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { driver, posted, calls, said, errors, tick };
}
const brief = { brief: 'Build it. Iteration identifier: 1a2b3c4d-1', identifier: '1a2b3c4d-1', round: 'new' };

describe('an unattended quota handoff', () => {
  afterEach(() => vi.useRealTimers());
  const questions = [{ question: 'All members have failed.', recommended: 'retry' }];
  const parked = { status: 'needs_input', questions };

  it('refuses a malformed wake delay before scheduling', async () => {
    const at = setup({ parkedQuotaDelay: () => NaN });
    at.driver.brief(brief);
    at.calls[0].resolve(parked);
    await at.driver.settled();
    expect(at.errors[0]?.message).toMatch(/quota delay/);
  });

  it('takes an immediately available alternate once without prompting or looping on a failed handoff', async () => {
    const at = setup({ parkedQuotaDelay: () => 0 });
    at.driver.brief(brief);
    at.calls[0].resolve(parked);
    await at.tick();
    expect(at.calls).toHaveLength(2);
    expect(at.said).toEqual([]);
    at.calls[1].resolve(parked);
    await at.tick();
    expect(at.calls).toHaveLength(2);
    expect(at.said).toEqual([['ask', questions]]);
  });

  it('waits for the next reset when a resumed member hits another limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const at = setup({ parkedQuotaDelay: vi.fn().mockReturnValueOnce(10).mockReturnValueOnce(0).mockReturnValueOnce(30).mockReturnValue(0) });
    at.driver.brief(brief);
    at.calls[0].resolve(parked);
    await at.driver.settled();
    await vi.advanceTimersByTimeAsync(10);
    at.calls[1].resolve(parked);
    await at.driver.settled();
    await vi.advanceTimersByTimeAsync(29);
    expect(at.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(at.calls).toHaveLength(3);
    at.calls[2].resolve({ status: 'complete' });
    await at.driver.settled();
    expect(at.said.at(-1)).toEqual(['report', 'complete']);
  });

  it.each(['pause', 'stop', 'answer', 'owner question'])('cancels an idle wake on %s', async change => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const delay = vi.fn().mockReturnValueOnce(20).mockReturnValue(change === 'owner question' ? null : 0);
    const at = setup({ parkedQuotaDelay: delay });
    at.driver.brief(brief);
    at.calls[0].resolve(parked);
    await at.driver.settled();
    expect(vi.getTimerCount()).toBe(1);
    if (change === 'answer') at.driver.answer({ text: 'Go.', identifier: '1a2b3c4d-2' });
    else if (change !== 'owner question') at.driver[change]();
    await vi.advanceTimersByTimeAsync(30);
    expect(at.said).toEqual([['ask', questions]]);
    expect(at.calls).toHaveLength(change === 'answer' ? 2 : 1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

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

  it('declares a fatal error on the board via askFatal when supported, and falls back if the board cannot write', async () => {
    const declared = [{ question: '[Q1] The crew stopped: boom', recommended: 'Fix and retry.' }];
    const said = [];
    const errors = [];
    let failAsk = false;
    let rejectNext;
    const crew = {
      hasPendingInput: () => false,
      post: () => {},
      advance: () => new Promise((_, reject) => { rejectNext = reject; }),
      askFatal: () => {
        if (failAsk) throw new Error('database or disk is full');
        return { status: 'needs_input', questions: declared };
      },
    };
    const driver = createCrewDriver(crew, {
      report: status => said.push(['report', status]),
      ask: questions => said.push(['ask', questions]),
    }, { onError: error => errors.push(error) });

    driver.brief(brief);
    rejectNext(new Error('boom'));
    await driver.settled();
    expect(said).toEqual([['ask', declared]]);

    failAsk = true;
    driver.answer({ text: 'Retry.', identifier: '1a2b3c4d-2' });
    rejectNext(new Error('database or disk is full'));
    await driver.settled();
    expect(said[1][0]).toBe('ask');
    expect(said[1][1][0].question).toBe('The crew stopped: database or disk is full');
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
