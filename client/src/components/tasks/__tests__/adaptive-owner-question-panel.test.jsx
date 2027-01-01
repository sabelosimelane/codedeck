import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import RunClarificationsPanel, { REFRESH_MS } from '../RunClarificationsPanel.jsx';
import TaskView from '../TaskView.jsx';
import * as api from '../../../utils/objectiveApi';
import { PipelineApiError } from '../../../utils/pipelinesApi';
import { validRun } from '../../../utils/__tests__/pipelineRunFixture.js';
import { clarificationFixture, clarificationSummary, workFixture } from '../../../utils/__tests__/clarificationFixture.js';

const toast = vi.fn();
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); toast.mockReset(); });

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const view = (items, over) => ({ supported: true, verified: 2, held: 1, ...clarificationSummary(items, over) });
const second = over => clarificationFixture({
  questionId: 'board-a:Q4', boardQuestionId: 'Q4', kind: 'permission', prompt: 'May the old workspace be deleted?',
  targets: ['T3'], dependants: [], options: [], recommendation: 'Do not delete', acceptable: false, ...over,
});
const load = (...values) => {
  const mock = vi.spyOn(api, 'getRunClarifications');
  values.forEach(value => (value instanceof Error ? mock.mockRejectedValueOnce(value) : mock.mockResolvedValueOnce(value)));
  const last = values.at(-1);
  if (last instanceof Error) mock.mockRejectedValue(last); else mock.mockResolvedValue(last);
  return mock;
};
const accepted = () => vi.spyOn(api, 'answerClarification').mockImplementation(async (_, { questionId, revision }) =>
  ({ questionId, revision: revision + 1, state: 'answered' }));
const panel = (props = {}) => <RunClarificationsPanel runId={RUN} updatedAt="t1" {...props} />;
const click = async element => { await act(async () => { fireEvent.click(element); }); };
const indicator = () => screen.getByRole('button', { name: /^Needs your input/ });
const field = (id = 'Q3') => screen.getByRole('textbox', { name: `Your answer to ${id}` });
const send = (id = 'Q3') => screen.getByRole('button', { name: `Send answer to ${id}` });
const accept = (id = 'Q3') => screen.queryByRole('button', { name: `Accept recommendation for ${id}` });
const type = (value, id) => fireEvent.change(field(id), { target: { value } });
const open = async props => {
  const rendered = render(panel(props));
  await screen.findByRole('button', { name: /^Needs your input/ });
  await click(indicator());
  return rendered;
};

const retention = `1. [Q3] Which workspace retention policy applies
after merge?
a) Retain it
b) Remove it
Recommended: Retain until manual cleanup`;
const permission = '2. [Q4] May the old workspace be deleted?\nRecommended: Do not delete';
const technical = '1. [Q3] Array or map for the lookup?\nRecommended: A map';
const bulk = () => screen.queryByRole('button', { name: 'Send answers' });
function taskWithRequest(questions, onAnswer = vi.fn(), over = {}) {
  const run = validRun();
  if (questions !== null) {
    run.status = run.steps[0].status = 'needs_input';
    run.actions.answer = true;
    run.inputRequest = { questions, truncated: false };
  }
  return <TaskView title="Fix" tooltip="Fix" openSessionIds={new Set()} onAnswer={onAnswer}
    run={{ ...run, objectiveId: RUN, ...over }} />;
}

describe('adaptive task answer routing', () => {
  beforeEach(() => { vi.spyOn(api, 'getRunHolds').mockResolvedValue({ holds: [] }); });

  it('offers only individual decisions for the current protected request, including during delivery', async () => {
    const first = clarificationFixture();
    const other = second();
    const applied = { ...first, state: 'applied', answer: first.recommendation };
    load(view([first, other]), view([applied, other]), view([applied, { ...other, state: 'answered', answer: 'No' }]));
    const decide = accepted();
    const onAnswer = vi.fn();
    render(taskWithRequest(`${retention}\n${permission}`, onAnswer));
    await screen.findByRole('form', { name: 'Question Q3' });
    expect(bulk()).toBeNull();
    expect(indicator().getAttribute('aria-expanded')).toBe('true');
    expect(accept('Q4')).toBeNull();
    type('No', 'Q4');
    await click(accept());
    expect(decide).toHaveBeenCalledExactlyOnceWith(validRun().id, expect.objectContaining({
      questionId: first.questionId, generation: 1, revision: 3, action: 'accept_recommendation',
    }));
    expect(bulk()).toBeNull();
    expect(field('Q4').value).toBe('No');
    await click(send('Q4'));
    expect(decide).toHaveBeenLastCalledWith(validRun().id, expect.objectContaining({ questionId: other.questionId, answer: 'No' }));
    expect(bulk()).toBeNull();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('puts the waiting question ahead of settled ones and work details, then collapses when the run continues', async () => {
    const previous = second({ state: 'applied', answer: 'No' });
    load(view([previous, clarificationFixture()], { work: workFixture() }));
    const task = render(taskWithRequest(retention));
    const form = await screen.findByRole('form', { name: 'Question Q3' });
    const history = screen.getByRole('listitem', { name: 'Question Q4' });
    const work = screen.getByRole('group', { name: 'Ready and waiting work' });
    expect(form.compareDocumentPosition(work) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(form.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => { task.rerender(taskWithRequest(null)); });
    expect(indicator().getAttribute('aria-expanded')).toBe('false');
  });

  it('respects Hide questions across polls without reopening the bulk form', async () => {
    load(view([clarificationFixture()]));
    const task = render(taskWithRequest(retention));
    await click(await screen.findByRole('button', { name: 'Hide questions' }));
    await act(async () => { task.rerender(taskWithRequest(retention, vi.fn(), { updatedAt: '2026-11-13T12:00:30.000Z' })); });
    expect(indicator().getAttribute('aria-expanded')).toBe('false');
    expect(bulk()).toBeNull();
    await click(indicator());
    expect(document.activeElement).toBe(field());
  });

  it('keeps the ordinary form for an unrelated technical request even when a question number overlaps', async () => {
    load(view([clarificationFixture()]));
    const onAnswer = vi.fn();
    render(taskWithRequest(technical, onAnswer));
    await screen.findByRole('button', { name: 'Send answers' });
    expect(indicator().getAttribute('aria-expanded')).toBe('false');
    await click(bulk());
    expect(onAnswer).toHaveBeenCalledOnce();
  });

  it('keeps the new request available if an earlier answer finishes sending after the step moves on', async () => {
    const response = Promise.withResolvers();
    vi.spyOn(api, 'answerClarification').mockReturnValue(response.promise);
    load(view([clarificationFixture()]), view([]));
    const task = render(taskWithRequest(retention));
    await click(await screen.findByRole('button', { name: 'Accept recommendation for Q3' }));
    task.rerender(taskWithRequest(technical));
    await screen.findByRole('button', { name: 'Send answers' });
    await act(async () => response.resolve({ questionId: 'board-a:Q3', revision: 4, state: 'answered' }));
    expect(bulk()).toBeTruthy();
  });

  it('waits for the current request to be checked and routes a mixed list to individual decisions', async () => {
    const read = load(view([]));
    const task = render(taskWithRequest(technical));
    await screen.findByRole('button', { name: 'Send answers' });
    const pending = Promise.withResolvers();
    read.mockReturnValueOnce(pending.promise);
    task.rerender(taskWithRequest(`${technical}\n${permission}`, vi.fn(), { updatedAt: '2026-11-13T12:00:30.000Z' }));
    expect(bulk()).toBeNull();
    await act(async () => pending.resolve(view([second()])));
    expect(bulk()).toBeNull();
    expect(field('Q4')).toBeTruthy();
  });

  it('keeps bulk sending unavailable when the decision lookup fails and recovers on Retry', async () => {
    load(new PipelineApiError('Server unreachable'), view([clarificationFixture()]));
    render(taskWithRequest(retention));
    await screen.findByText(/Your questions could not be loaded/);
    expect(bulk()).toBeNull();
    await click(screen.getByRole('button', { name: 'Retry' }));
    expect(field()).toBeTruthy();
    expect(bulk()).toBeNull();
  });

  it('offers a retry if a new request fails to load after a previously empty result', async () => {
    load(view([]), new PipelineApiError('Server unreachable'), view([clarificationFixture()]));
    const task = render(taskWithRequest(technical));
    await screen.findByRole('button', { name: 'Send answers' });
    task.rerender(taskWithRequest(retention));
    await click(await screen.findByRole('button', { name: 'Retry' }));
    expect(field()).toBeTruthy();
    expect(bulk()).toBeNull();
  });

});

describe('adaptive-owner-question in the task view', () => {
  it.each([
    ['nothing asked', view([])],
    ['an older server', { supported: false, ...view([]) }],
  ])('shows nothing for %s', async (_, value) => {
    const read = load(value);
    const { container } = render(panel());
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('shows a compact count and target, keeping the forms closed until asked for', async () => {
    load(view([clarificationFixture(), second()]));
    render(panel());
    await screen.findByRole('button', { name: /^Needs your input/ });
    expect(indicator().textContent).toBe('Needs your input: 2 · T2');
    expect(indicator().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('textbox')).toBeNull();
    await click(indicator());
    expect(indicator().getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(field());
    await click(screen.getByRole('button', { name: 'Hide questions' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(indicator());
  });

  it('gives each question its own form with targets, dependants, evidence and counts', async () => {
    load(view([clarificationFixture(), second()]));
    await open();
    const first = screen.getByRole('form', { name: 'Question Q3' });
    for (const words of ['Which workspace retention policy applies after merge?', 'Affects: T2', 'Waiting on it: T4',
      'docs/retention.md:4 names no period', 'Recommended: Retain until manual cleanup']) expect(first.textContent).toContain(words);
    expect(screen.getByRole('form', { name: 'Question Q4' }).textContent).toContain('grants no access by itself');
    expect(first.textContent).not.toContain('grants no access');
    expect(screen.getByRole('region', { name: 'Needs your input' }).textContent)
      .toContain('Requested 3 · Verified 2 · Waiting 1 · Deferred 0 · Also verified 0');
  });

  it('keeps proposals for more work apart and says they are optional', async () => {
    load(view([clarificationFixture(), second({ kind: 'expansion' })]));
    await open();
    const optional = screen.getByRole('group', { name: 'Optional additional work' });
    expect(within(optional).getByRole('form', { name: 'Question Q4' }).textContent).toContain('approves no additional work');
    expect(within(optional).queryByRole('form', { name: 'Question Q3' })).toBeNull();
  });

  it('offers the recommendation only where it may be accepted', async () => {
    load(view([clarificationFixture(), second()]));
    const answer = accepted();
    await open();
    expect(accept('Q4')).toBeNull();
    await click(accept());
    expect(answer.mock.calls[0]).toEqual([RUN, { operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      questionId: 'board-a:Q3', generation: 1, revision: 3, action: 'accept_recommendation' }]);
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Recommendation accepted for Q3' });
  });

  it('keeps each draft apart, sends one with Ctrl or Cmd and Enter, and reads again', async () => {
    const read = load(view([clarificationFixture(), second()]),
      view([clarificationFixture({ state: 'answered', action: 'answer', answer: 'Keep it' }), second()]));
    const answer = accepted();
    await open();
    expect(send().disabled).toBe(true);
    type('Keep it');
    type('Not yet', 'Q4');
    await act(async () => { fireEvent.keyDown(field(), { key: 'Enter' }); });
    await act(async () => { fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true, shiftKey: true }); });
    expect(answer).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(field(), { key: 'Enter', metaKey: true }); });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0][1]).toMatchObject({ questionId: 'board-a:Q3', answer: 'Keep it' });
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Answer sent for Q3' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(field('Q4').value).toBe('Not yet');
    const done = screen.getByRole('listitem', { name: 'Question Q3' });
    expect(done.textContent).toContain('Answer stored, not yet applied');
    expect(done.textContent).toContain('Your answer: Keep it');
    expect(indicator().textContent).toBe('Needs your input: 1 · T3');
  });

  it('fills the draft from an option', async () => {
    load(view([clarificationFixture()]));
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    expect(field().value).toBe('Remove it');
  });

  it('sends one command for a double press and disables only that question meanwhile', async () => {
    load(view([clarificationFixture(), second()]));
    const answer = vi.spyOn(api, 'answerClarification').mockReturnValue(new Promise(() => {}));
    await open();
    type('Keep it');
    type('Not yet', 'Q4');
    await act(async () => { fireEvent.click(send()); fireEvent.click(send()); });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(send().disabled).toBe(true);
    expect(accept().disabled).toBe(true);
    expect(send('Q4').disabled).toBe(false);
  });

  it('repeats an operation id only for the identical command whose outcome is unknown', async () => {
    load(view([clarificationFixture()]));
    const answer = vi.spyOn(api, 'answerClarification')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new PipelineApiError('Server error', { status: 503 }))
      .mockRejectedValueOnce(new PipelineApiError('Refused', { status: 400 }))
      .mockRejectedValue(new TypeError('Failed to fetch'));
    await open();
    type('Keep it');
    await click(send());
    await click(accept());
    await click(send());
    await click(send());
    const ids = answer.mock.calls.map(call => call[1].operationId);
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[0]);
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not send the answer for Q3: Failed to fetch' });
  });

  it('reads again after a conflict and keeps the typed text on the newer revision', async () => {
    const newer = clarificationFixture({ revision: 5, generation: 2, prompt: 'And after a renewal?' });
    const read = load(view([clarificationFixture()]), view([newer]));
    const answer = vi.spyOn(api, 'answerClarification').mockRejectedValueOnce(new PipelineApiError('The question changed', { status: 409 }))
      .mockResolvedValue({ questionId: 'board-a:Q3', revision: 6, state: 'answered' });
    await open();
    type('Keep my words');
    await click(send());
    expect(read).toHaveBeenCalledTimes(2);
    expect(field().value).toBe('Keep my words');
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not send the answer for Q3: The question changed' });
    await click(send());
    expect(answer.mock.calls[1][1]).toMatchObject({ generation: 2, revision: 5 });
  });

  it('keeps drafts, shows stale data and stops actions when a refresh fails', async () => {
    load(view([clarificationFixture()]), new PipelineApiError('Server unreachable'));
    const rendered = await open();
    type('Keep it');
    await act(async () => { rendered.rerender(panel({ updatedAt: 't2' })); });
    expect(screen.getByRole('alert').textContent).toBe('The questions shown may be out of date: Server unreachable');
    expect(field().value).toBe('Keep it');
    expect(send().disabled).toBe(true);
    expect(accept()).toBeNull();
    await act(async () => { fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true }); });
    expect(toast).not.toHaveBeenCalled();
  });

  it('says so when the first read fails and offers a retry', async () => {
    const read = load(new PipelineApiError('Server unreachable'), view([clarificationFixture()]));
    render(panel());
    expect((await screen.findByRole('alert')).textContent).toBe('Your questions could not be loaded: Server unreachable');
    await click(screen.getByRole('button', { name: 'Retry' }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(indicator().textContent).toBe('Needs your input: 1 · T2');
  });

  it('reads on while work goes on, keeping focus and text, and stops when the run is complete', async () => {
    vi.useFakeTimers();
    const read = load(view([]), view([clarificationFixture()]), view([clarificationFixture()]),
      view([clarificationFixture({ state: 'applied', answer: 'Keep it' })], { delivery: 'complete' }));
    render(panel());
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS); });
    await click(indicator());
    type('Half written');
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS); });
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe('Half written');
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS); });
    await act(async () => { await vi.advanceTimersByTimeAsync(REFRESH_MS * 3); });
    expect(read).toHaveBeenCalledTimes(4);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it.each(['stopped', 'failed'])('says an answer waits for Resume when delivery is %s', async delivery => {
    load(view([clarificationFixture()], { delivery }));
    await open();
    expect(screen.getByRole('region', { name: 'Needs your input' }).textContent).toContain('an answer waits until you press Resume');
  });

  it('is on the live task view of a run with an objective only, and moves no terminal', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
    const read = load(view([clarificationFixture()]));
    const activate = vi.fn();
    const taskView = over => <TaskView run={{ ...validRun(), status: 'stopped', actions: {}, ...over }} title="Fix" tooltip="Fix"
      inTask={false} openSessionIds={new Set()} onActivateStep={activate} />;
    await act(async () => { render(taskView({ objectiveId: RUN })); });
    await click(indicator());
    expect(activate).not.toHaveBeenCalled();
    cleanup();
    read.mockClear();
    await act(async () => { render(taskView({})); });
    expect(read).not.toHaveBeenCalled();
  });
});
