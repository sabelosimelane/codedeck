import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import RunHoldsPanel, { REFRESH_MS } from '../RunHoldsPanel.jsx';
import TaskView from '../TaskView.jsx';
import * as api from '../../../utils/objectiveApi';
import { PipelineApiError } from '../../../utils/pipelinesApi';
import { validRun } from '../../../utils/__tests__/pipelineRunFixture.js';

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

const toast = vi.fn();
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); toast.mockReset(); });

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const view = (...holds) => ({ ready: 1, held: 2, holds });
const load = (...values) => {
  const mock = vi.spyOn(api, 'getRunHolds');
  values.forEach(value => (value instanceof Error ? mock.mockRejectedValueOnce(value) : mock.mockResolvedValueOnce(value)));
  const last = values.at(-1);
  if (last instanceof Error) mock.mockRejectedValue(last); else mock.mockResolvedValue(last);
  return mock;
};
const answered = () => vi.spyOn(api, 'answerHold').mockResolvedValue({ questionId: 'board-a:Q3', revision: 15, state: 'answered' });
const panel = (props = {}) => <RunHoldsPanel runId={RUN} updatedAt="t1" status="working" {...props} />;
const show = async props => {
  const rendered = render(panel(props));
  await screen.findByRole('region', { name: 'Blocked work' });
  return rendered;
};
const region = () => screen.getByRole('region', { name: 'Blocked work' });
const field = () => screen.getByRole('textbox', { name: 'Your answer for R1' });
const send = () => screen.getByRole('button', { name: 'Send answer for R1' });
const type = value => fireEvent.change(field(), { target: { value } });
const click = async element => { await act(async () => { fireEvent.click(element); }); };

describe('adaptive-recovery blocked work in the task view', () => {
  it('shows nothing while there is nothing blocked', async () => {
    const read = load(view());
    render(panel());
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: 'Blocked work' })).toBeNull();
  });

  it('lists the rule, risk, attempts, failing cases, scope and question', async () => {
    load(view(holdFixture()));
    await show();
    const text = region().textContent;
    expect(text).toContain('R1');
    expect(text).toContain('session.fresh');
    expect(text).toContain('Risk: A stale session may publish');
    expect(text).toContain('Three automatic attempts (initial fix, redesign, and a fresh specialist) all failed.');
    expect(text).toContain('Attempt 1, repair by m2: Check before the read (failed)');
    expect(text).toContain('Attempt 2, specialist by m4: Check inside the write lock (could not do it)');
    expect(within(screen.getByRole('list', { name: 'Cases still failing for R1' })).getByRole('listitem').textContent)
      .toBe('expired during last write wait');
    expect(text).toContain('Blocked: P4');
    expect(text).toContain('Waiting on it: P6');
    expect(text).toContain('Goes on: P7, P8');
    expect(text).toContain('How should publishing treat an expired session?');
    expect(screen.getByRole('status').textContent).toBe('R1: Waiting for you');
    expect(field().getAttribute('maxLength')).toBe('1000');
  });

  it('does not repeat the reason sentence when hold.question already includes it', async () => {
    const reason = 'Three automatic attempts (initial fix, redesign, and a fresh specialist) all failed.';
    load(view(holdFixture({ question: `Repair blocked: R1 — session.fresh\n${reason}\nStill failing: expired` })));
    await show();
    expect(region().textContent.split(reason)).toHaveLength(2);
  });

  it('says what is unknown instead of leaving it out', async () => {
    load(view(holdFixture({ risk: null, scope: null, remaining: [], options: [],
      attempts: [{ n: 1, stage: 'repair', assignee: null, approach: null, result: null, evidence: null }] })));
    await show();
    expect(region().textContent).toContain('Risk: not recorded');
    expect(region().textContent).toContain('Attempt 1, repair by an unknown member: approach not recorded (no result yet)');
    expect(region().textContent).toContain('Affected work: not recorded');
  });

  it.each([
    ['answered', 'Answer sent'], ['applied', 'Applied'], ['superseded', 'Replaced by a newer question'],
  ])('says %s as %s and takes no further answer', async (state, words) => {
    load(view(holdFixture({ state, answer: state === 'superseded' ? null : 'Refuse it' })));
    render(panel());
    const line = await screen.findByRole('button', { name: /^Blocked work:/ });
    if (state !== 'answered') await click(line);
    expect(screen.getByRole('status').textContent).toBe(`R1: ${words}`);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('fills the field from an option, sends once and reads again', async () => {
    const read = load(view(holdFixture()), view(holdFixture({ state: 'answered', answer: 'Refuse it' })));
    const answer = answered();
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Refuse it' }));
    expect(field().value).toBe('Refuse it');
    await click(send());
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0]).toEqual([RUN, { operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      questionId: 'board-a:Q3', generation: 2, revision: 14, answer: 'Refuse it' }]);
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Answer sent' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status').textContent).toBe('R1: Answer sent');
  });

  it('sends nothing blank', async () => {
    load(view(holdFixture()));
    await show();
    expect(send().disabled).toBe(true);
    type('   ');
    expect(send().disabled).toBe(true);
  });

  it('keeps one operation id while the outcome is unknown and takes a new one after a refusal', async () => {
    load(view(holdFixture()));
    const answer = vi.spyOn(api, 'answerHold')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new PipelineApiError('Server error', { status: 503 }))
      .mockRejectedValueOnce(new PipelineApiError('Refused', { status: 400 }))
      .mockResolvedValue({ questionId: 'board-a:Q3', revision: 15, state: 'answered' });
    await show();
    type('Refuse it');
    for (let i = 0; i < 4; i++) await click(send());
    const ids = answer.mock.calls.map(call => call[1].operationId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[0]);
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not send the answer for R1: Failed to fetch' });
  });

  it('reads again after a conflict and keeps the typed text on the newer question', async () => {
    const newer = holdFixture({ questionId: 'board-a:Q5', generation: 3, revision: 20, question: 'And after a renewal?' });
    const read = load(view(holdFixture()), view(holdFixture({ state: 'superseded' }), newer));
    vi.spyOn(api, 'answerHold').mockRejectedValue(new PipelineApiError('The question was replaced', { status: 409 }));
    await show();
    type('Keep my words');
    await click(send());
    expect(read).toHaveBeenCalledTimes(2);
    expect(region().textContent).toContain('Replaced by a newer question');
    expect(region().textContent).toContain('And after a renewal?');
    expect(field().value).toBe('Keep my words');
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not send the answer for R1: The question was replaced' });
  });

  it('keeps the data, marks it stale and stops sending when a refresh fails', async () => {
    load(view(holdFixture()), new PipelineApiError('Server unreachable'));
    const rendered = await show();
    type('Refuse it');
    await act(async () => { rendered.rerender(panel({ updatedAt: 't2' })); });
    expect(screen.getByRole('alert').textContent).toBe('The blocked work shown may be out of date: Server unreachable');
    expect(region().dataset.stale).toBe('true');
    expect(field().value).toBe('Refuse it');
    expect(send().disabled).toBe(true);
  });

  it('says so when the first read fails and offers a retry', async () => {
    const read = load(new PipelineApiError('Server unreachable'), view(holdFixture()));
    render(panel());
    expect((await screen.findByRole('alert')).textContent).toBe('Blocked work could not be loaded: Server unreachable');
    await click(screen.getByRole('button', { name: 'Refresh blocked work' }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(region().textContent).toContain('session.fresh');
  });

  it('refreshes while a hold is open without losing focus or typed text, and stops when none is', async () => {
    vi.useFakeTimers();
    const read = load(view(holdFixture()), view(holdFixture()), view(holdFixture({ state: 'applied', answer: 'Refuse it' })));
    render(panel());
    await act(async () => {});
    type('Half written');
    field().focus();
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe('Half written');
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS); });
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS * 3); });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each(['stopped', 'interrupted', 'error'])('says the answer waits for Resume when the run is %s', async status => {
    load(view(holdFixture()));
    await show({ status });
    expect(region().textContent).toContain('This run is not working: an answer waits until you press Resume.');
  });

  it('says nothing about Resume while the run works', async () => {
    load(view(holdFixture()));
    await show();
    expect(region().textContent).not.toContain('Resume');
  });

  const indicator = () => screen.getByRole('button', { name: /^Blocked work:/ });
  const settled = (over = {}) => holdFixture({ questionId: 'board-a:Q1', question: 'The settled question', state: 'applied', answer: 'Refuse it', ...over });

  it('is one line once every question is settled, and opens on request', async () => {
    load(view(settled(), settled({ questionId: 'board-a:Q2', state: 'superseded', answer: null })));
    render(panel());
    await screen.findByRole('button', { name: 'Blocked work: nothing open' });
    expect(indicator().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region', { name: 'Blocked work' })).toBeNull();
    await click(indicator());
    expect(region().textContent).toContain('The settled question');
    await click(indicator());
    expect(screen.queryByRole('region', { name: 'Blocked work' })).toBeNull();
  });

  it('opens by itself for a waiting question, with it first and the history folded', async () => {
    load(view(settled(), holdFixture()));
    await show();
    expect(indicator().textContent).toBe('Blocked work: 1 waiting for you · R1');
    const text = region().textContent;
    expect(text.indexOf('How should publishing')).toBeLessThan(text.indexOf('The settled question'));
    const folded = element => element.closest('details');
    expect(folded(field())).toBeNull();
    expect(folded(screen.getByText('The settled question')).open).toBe(false);
    expect(folded(screen.getAllByText('expired during last write wait')[0]).open).toBe(false);
    expect(folded(screen.getAllByText(/^Attempt 1, repair by m2/)[0]).open).toBe(false);
  });

  it('lists two attempts that share a number', async () => {
    const warned = vi.spyOn(console, 'error').mockImplementation(() => {});
    const [first, last] = holdFixture().attempts;
    load(view(holdFixture({ attempts: [first, { ...last, assignee: 'm3' }, last] })));
    await show();
    expect(within(screen.getByRole('list', { name: 'Attempts for R1' })).getAllByRole('listitem')).toHaveLength(3);
    expect(warned).not.toHaveBeenCalled();
  });

  it('stays hidden across polls with its draft, and opens again for a new question', async () => {
    load(view(holdFixture()), view(holdFixture()), view(holdFixture({ questionId: 'board-a:Q5', generation: 3 })));
    const rendered = await show();
    type('Half written');
    await click(indicator());
    await act(async () => { rendered.rerender(panel({ updatedAt: 't2' })); });
    expect(indicator().getAttribute('aria-expanded')).toBe('false');
    await act(async () => { rendered.rerender(panel({ updatedAt: 't3' })); });
    expect(indicator().getAttribute('aria-expanded')).toBe('true');
    expect(field().value).toBe('Half written');
  });

  it('says a refresh failed while it is closed', async () => {
    load(view(settled()), new PipelineApiError('Server unreachable'));
    const rendered = render(panel());
    await screen.findByRole('button', { name: 'Blocked work: nothing open' });
    await act(async () => { rendered.rerender(panel({ updatedAt: 't2' })); });
    expect(screen.getByRole('alert').textContent).toBe('The blocked work shown may be out of date: Server unreachable');
  });

  const run = over => ({ ...validRun(), status: 'stopped', actions: {}, ...over });
  const taskView = over => <TaskView run={run(over)} title="Fix" tooltip="Fix" inTask={false} openSessionIds={new Set()}
    onActivateStep={() => {}} />;

  it('is in the task view of a run with an objective only', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
    const read = load(view(holdFixture()));
    await act(async () => { render(taskView({ objectiveId: RUN })); });
    expect(region().textContent).toContain('press Resume');
    cleanup();
    read.mockClear();
    await act(async () => { render(taskView({})); });
    expect(read).not.toHaveBeenCalled();
  });
});
