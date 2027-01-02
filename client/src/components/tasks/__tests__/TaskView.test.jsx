import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';

vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
import TaskView from '../TaskView.jsx';

const step = (index, name, overrides = {}) => ({
  index, kind: 'node', name, readOnly: false, approval: false, agentName: 'codex', notePath: null, note: null,
  repeat: { mode: 'once' }, status: 'pending', sessionId: null, priorSessionIds: [], attempt: 0, iteration: 0, roundsCompleted: 0, startedAt: null, finishedAt: null, elapsedMs: 0, ...overrides,
});
const run = (overrides = {}) => ({
  id: 'run-1', workflowName: 'Feature build', status: 'running', stopReason: null, error: null, agentsDecide: false, decisionCount: 0,
  notesDir: '.codedeck/runs/abcd1234', progress: null, createdAt: '2026-11-19T10:00:00.000Z', updatedAt: '2026-11-19T10:00:30.000Z', finishedAt: null, currentStepIndex: 1, inputRequest: null, approvalRequest: null,
  worktree: { path: '/tmp/wt', branch: 'task/x', state: 'external', detail: null },
  actions: { stop: true, resume: false, continue: false, cleanup: false, answer: false, approve: false, sendBack: false },
  steps: [
    step(0, 'Plan', { status: 'complete', sessionId: 'Demo-1', attempt: 1, iteration: 1, approval: true, readOnly: true }),
    step(1, 'Develop', { status: 'running', sessionId: 'Demo-2', attempt: 1, iteration: 1 }),
    step(2, 'Test', { repeat: { mode: 'loop_back', toStepIndex: 1, max: 12 } }),
  ],
  ...overrides,
});
const handlers = () => ({
  onActivateStep: vi.fn(), onOpenTerminal: vi.fn(), onStop: vi.fn(), onResume: vi.fn(), onContinue: vi.fn(), onCleanup: vi.fn(),
  onAnswer: vi.fn(async () => ({})), onApprove: vi.fn(async () => ({})), onSendBack: vi.fn(async () => ({})),
  onLoadNotes: vi.fn(async () => ({ notes: [{ id: 1, pass: 1, attempt: 1, summary: 'Planned three phases', content: 'Full plan text' }] })),
  onLoadDecisions: vi.fn(async () => ({ decisions: [{ id: 4, pass: 1, questions: '1. Use Redis?', answer: 'Proceed with your recommendations.' }] })),
  onLoadAnswers: vi.fn(async () => ({ answers: [{ id: 3, pass: 1, questions: '1. Which page?', answer: 'The login page' }, { id: 5, pass: 2, questions: null, answer: 'Yes' }] })),
  onLoadReviews: vi.fn(async () => ({ reviews: [{ id: 7, verdict: 'sent_back', comment: 'Cover the empty case' }, { id: 8, verdict: 'approved', comment: null }] })),
});
const view = (props = {}) => {
  const h = handlers();
  const result = render(<TaskView title="WhatsApp replies" tooltip="demo-wt\ntask/x\n/tmp/wt" run={run()} openSessionIds={new Set(['Demo-1', 'Demo-2'])} {...h} {...props}><div data-testid="terminals" /></TaskView>);
  return { ...result, h };
};
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('TaskView', () => {
  it('leaves the terminal and blocked work in view while Adaptive run details are closed', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const active = run({ objectiveId: 'obj-1', workflowName: 'Adaptive Workflow', testWarning: 'Check the fixture' });
    const { h } = view({ run: active, inTask: true });
    const terminal = screen.getByTestId('terminals');
    const holds = await screen.findByRole('region', { name: 'Blocked work' });
    expect(screen.queryByRole('region', { name: 'Objective result' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Adaptive activity' })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2); // blocked work and the questions for the owner; the closed details read nothing
    const toggle = screen.getByRole('button', { name: 'Run details', expanded: false });
    expect(screen.getByText('Check the fixture')).toBeTruthy();
    fireEvent.click(toggle);
    const pane = screen.getByRole('complementary', { name: 'Run details' });
    expect(toggle.getAttribute('aria-controls')).toBe(pane.id);
    expect(document.activeElement).toBe(within(pane).getByRole('button', { name: 'Close run details' }));
    expect(pane.parentElement).toBe(terminal.parentElement.parentElement);
    expect(pane.contains(holds)).toBe(false);
    expect(within(pane).getByRole('region', { name: 'Adaptive activity' })).toBeTruthy();
    expect(within(pane).getByRole('region', { name: 'Objective result' })).toBeTruthy();
    const evidence = within(pane).getByRole('button', { name: 'Requirements & evidence' });
    fireEvent.click(evidence);
    fireEvent.keyDown(evidence, { key: 'Escape' });
    expect(document.activeElement).toBe(toggle);
    expect(screen.queryByRole('complementary')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Requirements & evidence', expanded: true })).toBe(evidence);
    fireEvent.click(screen.getByRole('button', { name: 'Close run details' }));
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('terminals')).toBe(terminal);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(h.onStop).toHaveBeenCalledWith(active.id);
  });

  it('says at the Develop step when the next check comes, and nowhere else', () => {
    const steps = [step(0, 'Plan', { role: 'Planner', status: 'complete' }), step(1, 'Develop', { role: 'Developer', status: 'running', repeat: { mode: 'until_complete', max: 8 } }), step(2, 'Test', { role: 'Tester', repeat: { mode: 'loop_back', toStepIndex: 1, max: 12 } })];
    const checks = { everyPhases: 3, verifyRepairs: true, builtSinceCheck: 1, nextKind: 'planned' };
    view({ run: run({ steps, checks }) });
    expect(within(screen.getByRole('region', { name: 'Step Develop' })).getByText('Next check after 2 more phases')).toBeTruthy();
    cleanup();
    view({ run: run({ steps, checks, currentStepIndex: 2 }) });
    expect(screen.getByRole('region', { name: 'Step Test' })).toBeTruthy();
    expect(screen.queryByText(/Next check/)).toBeNull();
    cleanup();
    view({ run: run({ steps }) });
    expect(screen.queryByText(/Next check/)).toBeNull();
  });

  it('keeps details open for live updates but starts a different Adaptive run compact', () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
    const renderRun = (id, updatedAt) => <TaskView run={run({ id, updatedAt, objectiveId: 'obj-' + id })}
      title="Export" openSessionIds={new Set()} {...handlers()} />;
    const { rerender } = render(renderRun('a', '2026-12-28T10:01:00Z'));
    fireEvent.click(screen.getByRole('button', { name: 'Run details' }));
    rerender(renderRun('a', '2026-12-28T10:02:00Z'));
    expect(screen.getByRole('button', { name: 'Run details', expanded: true })).toBeTruthy();
    rerender(renderRun('b', '2026-12-28T10:03:00Z'));
    expect(screen.getByRole('button', { name: 'Run details', expanded: false })).toBeTruthy();
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('lets the owner cancel a draft, then save one queued agent with the displayed revision', async () => {
    const active = run();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, json: async () => ({ data: [{ id: 'c410a1b2-3456-4789-8abc-def012345678',
        name: 'Replacement', launchCommand: 'codex', resetCommand: '/clear', revision: 1,
        createdAt: active.updatedAt, updatedAt: active.updatedAt }], page: { hasNextPage: false } }),
    });
    const onChangeAgent = vi.fn().mockResolvedValue({});
    view({ run: active, onChangeAgent });
    fireEvent.click(screen.getByRole('button', { name: 'Change agent' }));
    await screen.findByRole('option', { name: 'Replacement' });
    const picker = screen.getByRole('combobox', { name: 'Saved agent' });
    fireEvent.change(picker, { target: { value: picker.options[1].value } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onChangeAgent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Change agent' }));
    await screen.findByRole('option', { name: 'Replacement' });
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Saved agent' }), { target: { value: 'c410a1b2-3456-4789-8abc-def012345678' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onChangeAgent).toHaveBeenCalledWith(active.id, {
      expectedUpdatedAt: active.updatedAt, stepOverrides: { Develop: 'c410a1b2-3456-4789-8abc-def012345678' },
    }));
    expect(fetch).toHaveBeenCalled();
  });

  it.each(['pending', 'running', 'needs_input', 'awaiting_approval', 'limit_paused'])('offers one step edit while %s', async status => {
    const active = run({ status });
    if (status === 'awaiting_approval') {
      active.approvalRequest = { stepIndex: 1, stepName: 'Develop', note: null };
    }
    await act(async () => { view({ run: active, onChangeAgent: vi.fn() }); });
    expect(screen.getByRole('button', { name: 'Change agent' })).toBeTruthy();
    const rail = screen.getByRole('navigation', { name: 'Steps' });
    fireEvent.click(within(rail).getByRole('button', { name: /^Plan:/ }));
    expect(screen.queryByRole('button', { name: 'Change agent' })).toBeNull();
    fireEvent.click(within(rail).getByRole('button', { name: /^Test:/ }));
    expect(screen.getByRole('button', { name: 'Change agent' })).toBeTruthy();
  });

  it('offers a new agent for the looped step while its loop is paused at the round limit', () => {
    const paused = run({ status: 'limit_paused', currentStepIndex: 2 });
    paused.steps[1] = { ...paused.steps[1], status: 'complete' };
    paused.steps[2] = { ...paused.steps[2], status: 'limit_reached', roundsCompleted: 11, extraRounds: 0 };
    view({ run: paused, onChangeAgent: vi.fn() });
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Steps' })).getByRole('button', { name: /^Develop:/ }));
    const detail = screen.getByRole('region', { name: 'Step Develop' });
    expect(within(detail).getByRole('button', { name: 'Change agent' })).toBeTruthy();
  });

  it.each(['stopped', 'interrupted', 'error', 'complete'])('leaves live editing unavailable while %s', status => {
    view({ run: run({ status }), onChangeAgent: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Change agent' })).toBeNull();
  });

  it('labels team changes as next round on the active step and in its individual editor', async () => {
    const active = run();
    active.steps[1] = { ...active.steps[1], nextAgentName: 'Replacement', nextAgentRound: true };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, json: async () => ({ data: [], page: { hasNextPage: false } }),
    });
    view({ run: active, onChangeAgent: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'Change agent' }));
    await screen.findByText(/Add a saved agent/);
    expect(screen.getAllByText('Next round · Replacement')).toHaveLength(2);
  });

  it('shows the effective agent and the next-round choice on a completed node', () => {
    const active = run();
    active.currentStepIndex = 2;
    active.steps[1] = { ...active.steps[1], status: 'complete', nextAgentName: 'Replacement' };
    view({ run: active, onChangeAgent: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: /^Develop:/ }));
    const detail = screen.getByRole('region', { name: 'Step Develop' });
    expect(within(detail).getByText('codex')).toBeTruthy();
    expect(within(detail).getByText('Next round · Replacement')).toBeTruthy();
    expect(within(detail).getByRole('button', { name: 'Change agent' })).toBeTruthy();
  });

  it('names the task and its workflow, shows the status in words and keeps the terminals inside', () => {
    view();
    expect(screen.getByText('WhatsApp replies · Feature build').getAttribute('title')).toContain('task/x');
    expect(screen.getByLabelText('Run status: Running')).toBeTruthy();
    expect(within(screen.getByTestId('task-view')).getByTestId('terminals')).toBeTruthy();
  });

  it('says which repository the run works in when its task has several, and nothing otherwise', () => {
    view({ repository: 'mobile-app' });
    expect(screen.getByText('works in mobile-app')).toBeTruthy();
    cleanup();
    view();
    expect(screen.queryByText(/^works in /)).toBeNull();
    expect(() => view({ repository: '' })).toThrow('task view: repository must be a name or null');
  });

  it('lists every step in plain words and never a raw state name', () => {
    view({ run: run({ status: 'complete', currentStepIndex: 2, steps: [
      step(0, 'Plan', { status: 'complete', sessionId: 'Demo-1', attempt: 1, iteration: 1 }),
      step(1, 'Develop', { status: 'complete', sessionId: 'Demo-2', attempt: 1, iteration: 1 }),
      step(2, 'Test', { status: 'limit_accepted', sessionId: 'Demo-2', attempt: 1, iteration: 1, roundsCompleted: 11, repeat: { mode: 'loop_back', toStepIndex: 1, max: 12 } }),
    ] }) });
    const rail = screen.getByRole('navigation', { name: 'Steps' });
    expect(within(rail).getByRole('button', { name: 'Test: Stopped at its limit; you continued, 12 rounds' })).toBeTruthy();
    expect(within(rail).getByRole('button', { name: 'Plan: Done' })).toBeTruthy();
    expect(screen.getByTestId('task-view').textContent).not.toMatch(/limit_|needs_input|awaiting_/);
  });

  it('counts working steps live and keeps showing accumulated time for finished, stopped and looped steps', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-19T10:12:05.000Z'));
      const steps = [
        step(0, 'Plan', { status: 'complete', sessionId: 'Demo-1', attempt: 1, iteration: 1, elapsedMs: 252000 }),
        step(1, 'Develop', { status: 'stopped', sessionId: 'Demo-2', attempt: 3, iteration: 1, elapsedMs: 3900000 }),
        step(2, 'Test', { status: 'pending', sessionId: 'Demo-2', attempt: 3, iteration: 0, roundsCompleted: 2, repeat: { mode: 'loop_back', toStepIndex: 1, max: 12 }, elapsedMs: 45000 }),
        step(3, 'Commit', { status: 'running', sessionId: 'Demo-3', attempt: 1, iteration: 1, startedAt: '2026-11-19T10:12:00.000Z', elapsedMs: 9000 }),
        step(4, 'Report'),
      ];
      view({ run: run({ currentStepIndex: 3, steps }) });
      const rail = within(screen.getByRole('navigation', { name: 'Steps' }));
      expect(rail.getByRole('button', { name: 'Plan: Done, took 4m 12s' }).textContent).toContain('Done · 4m 12s');
      expect(rail.getByRole('button', { name: 'Develop: Stopped, took 1h 5m' }).textContent).toContain('Stopped · 1h 5m');
      expect(rail.getByRole('button', { name: 'Test: Awaiting next round, round 3 of 12, took 45s' }).textContent).toContain('Awaiting next round · round 3 of 12 · 45s');
      expect(rail.getByRole('button', { name: 'Commit: Running, 14s so far' }).textContent).toContain('Running · 14s');
      act(() => { vi.advanceTimersByTime(3000); });
      expect(rail.getByRole('button', { name: 'Commit: Running, 17s so far' }).textContent).toContain('Running · 17s');
      expect(rail.getByRole('button', { name: 'Report: Not started' })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the whole run in the header while it is going, and says what it took once it is over', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-19T10:12:05.000Z'));
      const first = view();
      expect(screen.getByLabelText('Run time so far: 12m 5s').textContent).toBe('12m 5s');
      act(() => { vi.advanceTimersByTime(3000); });
      expect(screen.getByLabelText('Run time so far: 12m 8s')).toBeTruthy();
      first.unmount();
      view({ run: run({ status: 'complete', finishedAt: '2026-11-19T11:05:00.000Z', actions: { cleanup: true } }) });
      expect(screen.getByLabelText('Run time: 1h 5m').textContent).toBe('took 1h 5m');
      act(() => { vi.advanceTimersByTime(5000); });
      expect(screen.getByLabelText('Run time: 1h 5m')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the current step first, and a picked step until the run moves on', () => {
    const { rerender, h } = view();
    expect(screen.getByRole('region', { name: 'Step Develop' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Plan: Done' }));
    expect(screen.getByRole('region', { name: 'Step Plan' })).toBeTruthy();
    expect(h.onActivateStep).toHaveBeenCalledWith('Demo-1');
    expect(screen.getByRole('button', { name: 'Plan: Done' }).getAttribute('aria-current')).toBe('step');
    rerender(<TaskView title="WhatsApp replies" run={run({ currentStepIndex: 2, steps: run().steps.map(item => (item.index === 2 ? { ...item, status: 'running', sessionId: 'Demo-2', attempt: 1, iteration: 1 } : item.index === 1 ? { ...item, status: 'complete' } : item)) })} openSessionIds={new Set(['Demo-1', 'Demo-2'])} {...h} />);
    expect(screen.getByRole('region', { name: 'Step Test' })).toBeTruthy();
    expect(screen.getByText('loops back to Develop')).toBeTruthy();
  });

  it('shows the terminal of the step the run is working on, and follows the run to the next one', () => {
    const moved = (overrides = {}) => run({ currentStepIndex: 2, steps: run().steps.map(item => (item.index === 2 ? { ...item, status: 'running', sessionId: 'Demo-3', attempt: 1, iteration: 1 } : item.index === 1 ? { ...item, status: 'complete' } : item)), ...overrides });
    const props = { title: 'WhatsApp replies' };
    const { rerender, h } = view();
    expect(h.onActivateStep.mock.calls).toEqual([['Demo-2']]);

    // The same step again (a poll) does not pull the owner back from a tab they chose.
    rerender(<TaskView {...props} run={run()} openSessionIds={new Set(['Demo-1', 'Demo-2'])} {...h} />);
    expect(h.onActivateStep).toHaveBeenCalledTimes(1);

    // A new callback on every render (the terminal area makes one whenever sessions are polled) is
    // not a move: otherwise the owner is pulled back to the run every two seconds and cannot leave.
    const again = vi.fn();
    rerender(<TaskView {...props} run={run()} openSessionIds={new Set(['Demo-1', 'Demo-2'])} {...h} onActivateStep={again} />);
    expect(again).not.toHaveBeenCalled();

    // The run moved on, but the next step's terminal is not open in this browser yet.
    rerender(<TaskView {...props} run={moved()} openSessionIds={new Set(['Demo-1', 'Demo-2'])} {...h} />);
    expect(h.onActivateStep).toHaveBeenCalledTimes(1);
    rerender(<TaskView {...props} run={moved()} openSessionIds={new Set(['Demo-1', 'Demo-2', 'Demo-3'])} {...h} />);
    expect(h.onActivateStep.mock.calls).toEqual([['Demo-2'], ['Demo-3']]);
  });

  it.each(['complete', 'stopped', 'error', 'interrupted'])('leaves the owner where they are when the run is %s', status => {
    const { h } = view({ run: run({ status }) });
    expect(h.onActivateStep).not.toHaveBeenCalled();
  });

  it('says when a step has no terminal yet or its terminal was closed, and offers one', () => {
    const { h } = view({ openSessionIds: new Set(['Demo-2']) });
    h.onActivateStep.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Test: Not started, round 1 of 12' }));
    expect(screen.getByText('This step has not started, so it has no terminal yet.')).toBeTruthy();
    expect(h.onActivateStep).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Plan: Done' }));
    expect(screen.getByText(/This step's terminal is closed/)).toBeTruthy();
    expect(h.onActivateStep).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open a terminal here' }));
    expect(h.onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('loads a step’s notes and reviews only for that step, when opened', async () => {
    const { h } = view();
    fireEvent.click(screen.getByRole('button', { name: 'Plan: Done' }));
    expect(h.onLoadNotes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    await waitFor(() => expect(screen.getByText('Full plan text')).toBeTruthy());
    expect(h.onLoadNotes).toHaveBeenCalledWith('run-1', 0, 0);
    fireEvent.click(screen.getByRole('button', { name: 'Your reviews' }));
    await waitFor(() => expect(screen.getByText('Cover the empty case')).toBeTruthy());
    expect(h.onLoadReviews).toHaveBeenCalledWith('run-1', 0);
    expect(screen.getByText('Approved')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Decisions' })).toBeNull();
  });

  it('shows what the step asked the owner and what was answered, and marks a step that always asks', async () => {
    const { h } = view({ run: run({ steps: run().steps.map(item => (item.index === 1 ? { ...item, askOwner: true } : item)) }) });
    expect(screen.getByText('always asks you')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Your answers' }));
    await waitFor(() => expect(screen.getByText('You answered: The login page')).toBeTruthy());
    expect(h.onLoadAnswers).toHaveBeenCalledWith('run-1', 1);
    expect(screen.getByText('1. Which page?')).toBeTruthy();
    expect(screen.getByText('The agent asked without listing its questions.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Plan: Done' }));
    expect(screen.queryByText('always asks you')).toBeNull();
  });

  it('does not claim that a step that reviews or tests asks the owner: it never waits for them', () => {
    const marked = { steps: run().steps.map(item => (item.index === 1 ? { ...item, askOwner: true } : item)) };
    const looping = run(marked);
    looping.steps[1] = { ...looping.steps[1], repeat: { mode: 'loop_back', toStepIndex: 0, max: 3 } };
    view({ run: looping });
    expect(screen.queryByText('always asks you')).toBeNull();
    cleanup();
    const reviewing = run(marked);
    reviewing.steps[1] = { ...reviewing.steps[1], role: 'Reviewer' };
    view({ run: reviewing });
    expect(screen.queryByText('always asks you')).toBeNull();
  });

  it('names the team the run is using in its header', () => {
    view({ run: run({ team: { name: 'Gemini team', changed: false } }) });
    expect(screen.getByLabelText('Team: Gemini team').textContent).toBe('Team: Gemini team');
  });

  it('says when the lineup was changed after the run started, and when the run has no team', () => {
    const first = view({ run: run({ team: { name: 'Gemini team', changed: true } }) });
    expect(screen.getByLabelText('Team: Gemini team, changed during the run').textContent).toBe('Team: Gemini team · changed');
    first.unmount();
    view({ run: run({ team: null }) });
    expect(screen.getByLabelText('Team: none').textContent).toBe('No team');
  });

  it('offers decisions only when agents decide, and reviews only on a step that waits for approval', async () => {
    const { h } = view({ run: run({ agentsDecide: true, decisionCount: 2 }) });
    expect(screen.getByText('agents decide · 2 so far')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Your reviews' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Decisions' }));
    await waitFor(() => expect(screen.getByText('1. Use Redis?')).toBeTruthy());
    expect(h.onLoadDecisions).toHaveBeenCalledWith('run-1', 0, 1);
  });

  it('reports records that could not be loaded and an empty list', async () => {
    view({ onLoadNotes: vi.fn(async () => null) });
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    await waitFor(() => expect(screen.getByText('Notes could not be loaded.')).toBeTruthy());
    cleanup();
    view({ onLoadNotes: vi.fn(async () => ({ notes: [] })) });
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    await waitFor(() => expect(screen.getByText('This step has left no note yet.')).toBeTruthy());
  });

  it('puts the question panel on the step that needs input, and nowhere else', () => {
    const waiting = run({ status: 'needs_input', inputRequest: { questions: '1. Which port?', truncated: false },
      actions: { ...run().actions, answer: true },
      steps: run().steps.map(item => (item.index === 1 ? { ...item, status: 'needs_input' } : item)) });
    view({ run: waiting });
    expect(screen.getByRole('group', { name: 'Feature build needs your input' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Plan: Done' }));
    expect(screen.queryByRole('group', { name: 'Feature build needs your input' })).toBeNull();
  });

  it('offers the run actions the backend allows, with the next one highlighted', () => {
    const { h } = view({ run: run({ status: 'limit_paused', actions: { ...run().actions, continue: true },
      steps: run().steps.map(item => (item.index === 1 ? { ...item, status: 'limit_reached' } : item)) }) });
    expect(screen.getByRole('button', { name: 'Continue' }).className).toContain('pipeline-run-primary');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(h.onContinue).toHaveBeenCalledWith('run-1');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(h.onStop).toHaveBeenCalledWith('run-1');
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('shows maintenance and timing alerts', () => {
    const alerts = {status:'stopped',stopReason:'no_progress',repairEscalated:true,testWarning:'Investigate unit'};
    view({run:run(alerts)});
    expect(screen.getByText(/Two repair rounds/)).toBeTruthy();
    expect(screen.getByText('Investigate unit')).toBeTruthy();
  });
  it('asks before Resume and closes a finished run without removing the task', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    const { h } = view({ run: run({ status: 'stopped', stopReason: 'no_progress',
      progress: { file: 'plan.md', status: 'in_progress', phaseCount: 2, phase: { number: 1, position: 1, title: 'One', tasksDone: 0, tasksTotal: 2 } },
      actions: { ...run().actions, stop: false, resume: true, cleanup: true },
      steps: run().steps.map(item => (item.index === 1 ? { ...item, status: 'stopped' } : item)) }) });
    expect(screen.getByText(/No task was ticked in the last/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    const resumeDialog = screen.getByRole('dialog', { name: 'Resume run' });
    expect(within(resumeDialog).getByText(/Develop starts again there/)).toBeTruthy();
    fireEvent.click(within(resumeDialog).getByRole('button', { name: 'Cancel' }));
    expect(h.onResume).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Resume run' })).getByRole('button', { name: 'Resume' }));
    });
    expect(h.onResume).toHaveBeenCalledWith('run-1');
    // Closing a run that did not finish can stop an agent that is still working in its terminal.
    expect(screen.getByRole('button', { name: 'Close run' }).getAttribute('title')).toBe('Takes the run off the screen and closes the terminals it used. An agent still working in one of them is stopped.');
    fireEvent.click(screen.getByRole('button', { name: 'Close run' }));
    const closeDialog = screen.getByRole('dialog', { name: 'Close run' });
    expect(within(closeDialog).getByText(/The task and its files remain available/)).toBeTruthy();
    fireEvent.click(within(closeDialog).getByRole('button', { name: 'Cancel' }));
    expect(h.onCleanup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close run' }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Close run' })).getByRole('button', { name: 'Close run' }));
    });
    expect(h.onCleanup).toHaveBeenCalledWith('run-1');
    expect(nativeConfirm).not.toHaveBeenCalled();
    nativeConfirm.mockRestore();
    cleanup();
    view({ run: run({ status: 'stopped', stopReason: 'no_progress', progress: null,
      actions: { ...run().actions, stop: false, resume: true, cleanup: true },
      steps: run().steps.map(item => (item.index === 1 ? { ...item, status: 'stopped' } : item)) }) });
    expect(screen.getByText(/This loop ran 2 rounds without finishing/)).toBeTruthy();
  });
  it('explains a verification stall even when all tasks were ticked', () => {
    const detail = 'No verification progress in 4 rounds. The same check still fails.';
    view({run: run({status:'stopped', stopReason:'no_progress', steps: run().steps.map(item =>
      item.index === 1 ? {...item, status:'stopped', detail} : item)})});
    expect(screen.getByText(detail)).toBeTruthy();
    expect(screen.queryByText(/No task was ticked|This loop ran/)).toBeNull();
  });
  it('shows the budget pause with the grant details', () => {
    const detail = 'Verification and rework budget reached. Resume grants another 90 active minutes.';
    view({run: run({status:'stopped', stopReason:'active_time_budget', steps: run().steps.map(item =>
      item.index === 1 ? {...item, status:'stopped', detail} : item)})});
    expect(screen.getByText(detail)).toBeTruthy();
    expect(screen.queryByText(/No task was ticked|This loop ran/)).toBeNull();
  });

  it('offers Finish with open items only when the run allows it, and asks before finishing', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    const stopped = extra => run({ status: 'stopped', stopReason: 'no_progress', progress: null,
      actions: { ...run().actions, stop: false, resume: true, cleanup: true, ...extra },
      steps: run().steps.map(item => (item.index === 1 ? { ...item, status: 'stopped' } : item)) });
    const onFinish = vi.fn();
    view({ run: stopped({ finish: true }), onFinish });
    const button = screen.getByRole('button', { name: 'Finish with open items' });
    fireEvent.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Finish with open items' });
    expect(within(dialog).getByText(/not verified/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onFinish).not.toHaveBeenCalled();
    fireEvent.click(button);
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Finish with open items' })).getByRole('button', { name: 'Finish with open items' }));
    });
    expect(onFinish).toHaveBeenCalledWith('run-1');
    expect(nativeConfirm).not.toHaveBeenCalled();
    nativeConfirm.mockRestore();
    cleanup();
    view({ run: stopped({ finish: false }), onFinish });
    expect(screen.queryByRole('button', { name: 'Finish with open items' })).toBeNull();
    cleanup();
    view({ run: stopped({}), onFinish });
    expect(screen.queryByRole('button', { name: 'Finish with open items' })).toBeNull();
  });

  it('warns in the header when a step is paused on a terminal dialog rather than a workflow question', () => {
    view({ run: run({ status: 'needs_input', inputRequest: null,
      steps: run().steps.map(item => (item.index === 1 ? { ...item, status: 'needs_input' } : item)) }) });
    expect(screen.getByText(/Develop is paused on a terminal dialog/)).toBeTruthy();
  });

  it('keeps a finished run in view, points at landing the task, and highlights no run action', () => {
    view({ inTask: true, run: run({ status: 'complete', finishedAt: '2026-11-19T10:05:00.000Z', currentStepIndex: 2, actions: { ...run().actions, stop: false, cleanup: true },
      steps: run().steps.map(item => ({ ...item, status: 'complete', sessionId: item.sessionId ?? 'Demo-2', attempt: 1, iteration: 1 })) }) });
    expect(screen.getByLabelText('Run status: Complete')).toBeTruthy();
    expect(screen.getByRole('status', { name: 'Workflow complete' })).toBeTruthy();
    expect(screen.getByText('3/3 steps done · 5m 0s')).toBeTruthy();
    expect(screen.getByText('This run has finished. Its work is in the task: commit, merge or open a pull request from the bar above. Close run takes the run off the screen and closes the terminals it used.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close run' }).className).not.toContain('pipeline-run-primary');
    cleanup();
    // In Main there is no task to land.
    view({ inTask: false, run: run({ status: 'complete', currentStepIndex: 2, actions: { ...run().actions, stop: false, cleanup: true },
      steps: run().steps.map(item => ({ ...item, status: 'complete', sessionId: item.sessionId ?? 'Demo-2', attempt: 1, iteration: 1 })) }) });
    expect(screen.getByText('This run has finished. Close run takes it off the screen and closes the terminals it used.')).toBeTruthy();
  });

  it('lists on a finished run the checks left for the owner, and that none of them was counted as passed', () => {
    const finished = { status: 'complete', finishedAt: '2026-11-19T10:05:00.000Z', currentStepIndex: 2, actions: { ...run().actions, stop: false, cleanup: true },
      steps: run().steps.map(item => ({ ...item, status: 'complete', sessionId: item.sessionId ?? 'Demo-2', attempt: 1, iteration: 1 })) };
    view({ inTask: true, run: run({ ...finished, afterRunChecks: [
      { id: 'export.printer', label: 'Print the label', reason: 'No printer on this machine' },
      { id: 'd1', label: 'd1', reason: 'Left to a person in docs/todos/export.md:12.' },
    ] }) });
    const list = screen.getByRole('list', { name: 'Checks left for you' });
    expect([...list.children].map(item => item.textContent)).toEqual([
      'Print the labelNo printer on this machine', 'd1Left to a person in docs/todos/export.md:12.']);
    expect(screen.getByText('2 checks left for you. None was counted as passed.')).toBeTruthy();
    cleanup();
    view({ inTask: true, run: run(finished) });
    expect(screen.queryByRole('list', { name: 'Checks left for you' })).toBeNull();
  });

  it('shows Ended at limit with the verified count when a step was accepted at its limit', () => {
    view({ run: run({ status: 'complete', finishedAt: '2026-11-19T10:05:00.000Z', currentStepIndex: 2,
      actions: { ...run().actions, stop: false, cleanup: true },
      steps: [
        step(0, 'Plan', { status: 'complete', sessionId: 'Demo-1', attempt: 1, iteration: 1 }),
        step(1, 'Develop', { status: 'complete', sessionId: 'Demo-2', attempt: 1, iteration: 1 }),
        step(2, 'Test', { status: 'limit_accepted', sessionId: 'Demo-2', attempt: 1, iteration: 1, roundsCompleted: 11, repeat: { mode: 'loop_back', toStepIndex: 1, max: 12 } }),
      ] }) });
    expect(screen.getByLabelText('Run status: Ended at limit')).toBeTruthy();
    expect(screen.getByRole('status', { name: 'Ended at limit' })).toBeTruthy();
    expect(screen.getByText(/2\/3 steps done/)).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'Workflow complete' })).toBeNull();
    // The header's green completion tint is for verified runs only.
    expect(document.querySelector('.task-view-header').getAttribute('data-run-status')).toBe('ended_at_limit');
  });

  it('shows progress, a failure message, and opens a terminal from the rail', () => {
    const { h } = view({ run: run({ status: 'error', error: 'Setup left uncommitted files', actions: { ...run().actions, stop: false, resume: true },
      progress: { file: 'plan.md', status: 'in_progress', phaseCount: 6, phase: { number: 4, position: 4, title: 'Answers', tasksDone: 3, tasksTotal: 7 } },
      steps: run().steps.map(item => (item.index === 1 ? { ...item, status: 'failed' } : item)) }) });
    expect(screen.getByText('Phase 4 of 6: Answers')).toBeTruthy();
    expect(screen.getByText(/3\/7 tasks in this phase/)).toBeTruthy();
    expect(screen.getByText('Setup left uncommitted files')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(h.onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('replaces the run rows when switching back and forth between two runs', () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const runNamed = (id, title) => {
      const phase = { number: 1, position: 1, title, tasksDone: 0, tasksTotal: 3, rounds: null };
      return run({ id, progress: { file: 'plan.md', status: 'in_progress', phaseCount: 1, phase, phases: [phase] } });
    };
    const h = handlers();
    const element = shown => <TaskView title="Task" tooltip="demo" run={shown} openSessionIds={new Set()} {...h}><div /></TaskView>;
    const first = runNamed('run-1', 'Alpha');
    const second = runNamed('run-2', 'Beta');
    const { rerender } = render(element(first));
    for (const shown of [second, first, second, first]) rerender(element(shown));
    expect(screen.getAllByRole('button', { name: /tasks in this phase/ }).map(row => row.textContent)).toEqual(['Phase 1 of 1: Alpha · 0/3 tasks in this phase']);
    expect(screen.getAllByRole('button', { name: /Requirements & evidence/ })).toHaveLength(1);
    expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([]);
  });

  it('draws the phase track in the header, toned by how the run stands', () => {
    const phases = [{ number: 1, position: 1, title: 'Plan', tasksDone: 2, tasksTotal: 2, rounds: null }, { number: 2, position: 2, title: 'Build', tasksDone: 0, tasksTotal: 3, rounds: null }];
    view({ run: run({ status: 'stopped', stopReason: 'user', progress: { file: 'plan.md', status: 'in_progress', phaseCount: 2, phase: phases[1], phases } }) });
    const bar = screen.getByRole('img', { name: '2 of 5 tasks done, phase 2 of 2' });
    expect(bar.getAttribute('data-tone')).toBe('neutral');
  });

  it('shows a closed phase list and expands statuses, tasks and rounds', () => {
    const phases = [
      { number: 1, position: 1, title: 'Start', tasksDone: 2, tasksTotal: 2, rounds: 2 },
      { number: 2, position: 2, title: 'Build', tasksDone: 1, tasksTotal: 3, rounds: 1 },
      { number: 3, position: 3, title: 'Finish', tasksDone: 0, tasksTotal: 2, rounds: null },
    ];
    view({ run: run({ progress: { file: 'plan.md', status: 'in_progress', phaseCount: 3, phase: phases[1], phases } }) });
    const toggle = screen.getByRole('button', { name: /Phase 2 of 3: Build.*1\/3 tasks in this phase/i });
    expect(screen.queryByRole('button', { name: /all phases/i })).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list', { name: 'Phases' })).toBeNull();
    fireEvent.click(toggle);
    const list = screen.getByRole('list', { name: 'Phases' });
    expect(within(list).getByText(/Phase 1.*Start/)).toBeTruthy();
    expect(within(list).getByText(/2\/2 tasks.*2 rounds/)).toBeTruthy();
    expect(within(list).getByText(/1\/3 tasks.*1 round/)).toBeTruthy();
    expect(list.textContent).toContain('Not started');
  });

  it('says how each phase stands, counts a later phase with ticked tasks as in progress, and closes again', () => {
    const phases = [
      { number: 1, position: 1, title: 'Start', tasksDone: 2, tasksTotal: 2, rounds: 2 },
      { number: 2, position: 2, title: 'Build', tasksDone: 1, tasksTotal: 3, rounds: null },
      { number: 3, position: 3, title: 'Check', tasksDone: 1, tasksTotal: 2, rounds: null },
      { number: 4, position: 4, title: '', tasksDone: 0, tasksTotal: 2, rounds: null },
    ];
    view({ run: run({ progress: { file: 'plan.md', status: 'in_progress', phaseCount: 4, phase: phases[1], phases } }) });
    const toggle = screen.getByRole('button', { name: /Phase 2 of 4: Build/i });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const rows = within(screen.getByRole('list', { name: 'Phases' })).getAllByRole('listitem').map(row => row.textContent);
    expect(rows).toEqual([
      'Phase 1: StartDone2/2 tasks · 2 rounds',
      'Phase 2: BuildIn progress1/3 tasks',
      'Phase 3: CheckIn progress1/2 tasks',
      'Phase 4Not started0/2 tasks',
    ]);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list', { name: 'Phases' })).toBeNull();
  });

  it('keeps the original progress line when the phase list is empty', () => {
    view({ run: run({ progress: { file: 'plan.md', status: 'all_done', phaseCount: 1, phase: null, phases: [] } }) });
    expect(screen.getByText('All 1 phase ticked').tagName).toBe('SPAN');
    expect(screen.queryByRole('button', { name: /All 1 phase ticked/ })).toBeNull();
  });

  it('refuses malformed input', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<TaskView title="x" run={null} openSessionIds={new Set()} />)).toThrow(/run is required/);
    expect(() => render(<TaskView title="x" run={run({ steps: [] })} openSessionIds={new Set()} />)).toThrow(/steps/);
    expect(() => render(<TaskView title="x" run={run()} openSessionIds={[]} />)).toThrow(/openSessionIds/);
    quiet.mockRestore();
  });
});

it('enables Change team during a run and hides it after completion', () => {
  view({ run: run({ actions: { ...run().actions, resume: false } }) });
  const change = screen.getByRole('button', { name: 'Change team' });
  expect(change.disabled).toBe(false);
  expect(change.title).toMatch(/next iteration/i);
  cleanup();
  view({ run: run({ status: 'complete', finishedAt: '2026-11-19T10:05:00.000Z', actions: { ...run().actions, stop: false, resume: false } }) });
  expect(screen.queryByRole('button', { name: 'Change team' })).toBeNull();
});

it('lets the owner change teams on a failed run without resuming it', async () => {
  const id = '44444444-4444-4444-8444-444444444444';
  const agent = { id, name: 'Other agent', launchCommand: 'agent', resetCommand: '/new', revision: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  const team = { ...agent, name: 'Trial team', members: [{ role: 'Dev', agentId: id, effort: 'high' }] };
  const stopped = run({ status: 'error', actions: { resume: true }, steps: run().steps.map(step => ({ ...step, role: 'Dev' })) });
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => ({
    ok: true, json: async () => options?.method === 'PUT' ? stopped : { data: [String(url).includes('/teams') ? team : agent], page: { hasNextPage: false } },
  }));
  const { h } = view({ run: stopped });
  fireEvent.click(screen.getByRole('button', { name: 'Change team' }));
  await screen.findByRole('option', { name: 'Trial team' });
  fireEvent.change(screen.getByLabelText('Team'), { target: { value: id } });
  expect(screen.queryByLabelText('Plan agent')).toBeNull();
  expect(screen.getByLabelText('Develop agent').selectedOptions[0].textContent).toBe('Other agent · high');
  fireEvent.click(screen.getByRole('button', { name: 'Apply to run' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Change team' })).toBeNull());
  expect(fetch).toHaveBeenCalledWith('/api/pipelines/runs/run-1/team', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ expectedUpdatedAt: stopped.updatedAt, teamId: id }) }));
  expect(h.onResume).not.toHaveBeenCalled();
});

it('shows durable handoff evidence when the operator opens the audit timeline', async () => {
  const fetch = vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({
    data:[{id:1,runId:'run-1',stepIndex:1,attempt:2,pass:1,host:'worker',worktreePath:'/tmp/wt',sessionId:'Demo-2',agentName:'Muse',model:null,effort:null,kind:'disposition_requested',detail:'Malformed signal',createdAt:'2026-11-23T00:00:00Z'}],
    page:{hasNextPage:false},
  })));
  view();
  fireEvent.click(screen.getByRole('button',{name:'Audit timeline'}));
  expect(await screen.findByText(/Malformed signal/)).toBeTruthy();
  expect(fetch.mock.calls[0][0]).toContain('stepIndex=1');
});

it('shows the quota takeover reason with the exhausted terminal and the effective successor', async () => {
  const current = run();
  current.steps[1] = { ...current.steps[1], sessionId: 'Demo-3', priorSessionIds: ['Demo-2'], attempt: 2, agentName: 'Fallback' };
  const detail = 'Develop: Antigravity reached its usage limit. Individual quota reached. Resets in 2h. Restarting on Fallback.';
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    data: [{ id: 1, runId: current.id, stepIndex: 1, attempt: 1, pass: 1, host: 'worker', worktreePath: '/tmp/wt', sessionId: 'Demo-2', agentName: 'Antigravity', model: null, effort: null, kind: 'quota_takeover', detail, createdAt: '2026-11-23T00:00:00Z' }],
    page: { hasNextPage: false },
  })));
  view({ run: current, openSessionIds: new Set(['Demo-1', 'Demo-2', 'Demo-3']) });
  const stepDetail = within(screen.getByRole('region', { name: 'Step Develop' }));
  expect(stepDetail.getByText('Fallback')).toBeTruthy();
  fireEvent.click(stepDetail.getByRole('button', { name: 'Audit timeline' }));
  const audit = within(await stepDetail.findByRole('list', { name: 'Audit timeline' }));
  expect(audit.getByText('Attempt 1 · Usage limit takeover')).toBeTruthy();
  expect(audit.getByText(detail)).toBeTruthy();
  expect(audit.getByText(/Demo-2 · Antigravity/)).toBeTruthy();
});

it.each([
  ['error', 'error', null, 'Handoff rejected', 'Resumed after an error in Develop'],
  ['limit_reached', 'stopped', 'user', 'Round limit reached', 'Resumed after reaching a limit in Develop (stopped by you)'],
  ['needs_input', 'stopped', 'user', 'Which account?', 'Resumed after waiting for input in Develop (stopped by you)'],
  ['interrupted', 'interrupted', null, 'Backend restarted', 'Resumed after an interruption in Develop'],
  ['stop', 'stopped', 'user', 'Stopped by the owner', 'Resumed after a stop in Develop (stopped by you)'],
  ['stop', 'stopped', 'terminal', null, 'Resumed after a stop in Develop (terminal closed)'],
  ['stop', 'stopped', 'no_progress', null, 'Resumed after a stop in Develop (no progress)'],
  ['stop', 'stopped', 'active_time_budget', null, 'Resumed after a stop in Develop (active time budget reached)'],
  ['legacy resume', null, null, null, null],
  ['legacy reviewer remap', null, null, 'Restored independent verification to the dedicated reviewer', null],
])('shows the audit timeline detail for %s (%s, %s)', async (kind, status, stopReason, detail, label) => {
  const recordedDetail = label === null ? detail : JSON.stringify({ kind, status, stopReason, step: 'Develop', detail });
  const data = [{
    id: 1, runId: 'run-1', stepIndex: 1, attempt: 1, pass: 1,
    host: 'worker', worktreePath: '/tmp/wt', sessionId: 'Demo-2', agentName: 'Muse', model: null,
    effort: null, kind: 'resume', detail: recordedDetail, createdAt: '2026-11-23T00:00:00Z',
  }];
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data, page: { hasNextPage: false } })));
  view();
  const stepDetail = within(screen.getByRole('region', { name: 'Step Develop' }));
  fireEvent.click(stepDetail.getByRole('button', { name: 'Audit timeline' }));
  const audit = within(await stepDetail.findByRole('list', { name: 'Audit timeline' }));
  const item = audit.getByRole('listitem');
  const row = within(item);
  expect(row.getByText('Attempt 1 · resume')).toBeTruthy();
  if (label === null) {
    expect(item.textContent).not.toContain('Resumed after');
    if (detail !== null) expect(row.getByText(detail)).toBeTruthy();
  } else {
    expect(row.getByText(detail === null ? label : `${label} · ${detail}`)).toBeTruthy();
    expect(row.queryByText(recordedDetail)).toBeNull();
  }
});

it('labels the active attempt and its cumulative elapsed time on the rail', () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-11-23T00:05:00Z'));
    view({run:run({currentStepIndex:0, steps:[step(0,'Develop',{status:'running',sessionId:'Demo-2',attempt:2,iteration:1,elapsedMs:2400000,startedAt:'2026-11-23T00:04:00Z'})]})});
    expect(screen.getByRole('navigation',{name:'Steps'}).textContent).toContain('Attempt 2 · 1m 0s since last start · 41m 0s total');
  } finally { vi.useRealTimers(); }
});

describe('TaskView limit recovery', () => {
  const paused = (overrides = {}) => run({
    status: 'limit_paused',
    currentStepIndex: 2,
    progress: { file: 'plan.md', status: 'in_progress', phaseCount: 2, phase: { number: 2, position: 2, title: 'Recovery', tasksDone: 2, tasksTotal: 4 } },
    actions: { ...run().actions, continue: true },
    steps: [
      step(0, 'Develop', { status: 'pending', sessionId: 'Demo-2', attempt: 1 }),
      step(1, 'Review', { status: 'pending', sessionId: 'Demo-3', attempt: 1 }),
      step(2, 'Test', { status: 'limit_reached', sessionId: 'Demo-4', attempt: 2, iteration: 1, roundsCompleted: 7,
        repeat: { mode: 'loop_back', toStepIndex: 0, max: 8 }, extraRounds: 0,
        note: { status: 'written', summary: 'Batch-size-one probe fails', attempt: 2, pass: 1, createdAt: '2026-11-27T12:35:25.000Z' } }),
    ],
    ...overrides,
  });
  it('offers one more round and stopping with the findings visible', () => {
    view({ run: paused() });
    expect(screen.getByRole('button', { name: 'Run one more round' }).className).toContain('pipeline-run-primary');
    expect(screen.getByRole('button', { name: 'Stop with work remaining' })).toBeTruthy();
    expect(screen.getByText(/8 rounds/)).toBeTruthy();
    expect(screen.getByText(/Phase 2 of 2/)).toBeTruthy();
    expect(screen.getByText(/Batch-size-one probe fails/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
  });
  it('names the pass for an until_complete pause', () => {
    const again = paused({ currentStepIndex: 0,
      steps: [step(0, 'Setup', { status: 'limit_reached', sessionId: 'Demo-1', attempt: 3, iteration: 3, roundsCompleted: 0,
        repeat: { mode: 'until_complete', max: 3 }, extraRounds: 0 }), step(1, 'Review'), step(2, 'Test')] });
    view({ run: again });
    expect(screen.getByRole('button', { name: 'Run one more pass' })).toBeTruthy();
  });
  it('sends the pause the owner saw and stops without a banner on failure', async () => {
    const { h } = view({ run: paused() });
    fireEvent.click(screen.getByRole('button', { name: 'Run one more round' }));
    expect(h.onContinue).toHaveBeenCalledWith('run-1', { stepIndex: 2, roundsCompleted: 7, extraRounds: 0 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop with work remaining' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Stop with work remaining' }));
    expect(h.onStop).toHaveBeenCalledWith('run-1');
  });
  it('counts a granted round in the used rounds on the second pause', () => {
    view({ run: paused({
      steps: [
        step(0, 'Develop', { status: 'pending', sessionId: 'Demo-2', attempt: 1 }),
        step(1, 'Review', { status: 'pending', sessionId: 'Demo-3', attempt: 1 }),
        step(2, 'Test', { status: 'limit_reached', sessionId: 'Demo-4', attempt: 3, iteration: 1, roundsCompleted: 8,
          repeat: { mode: 'loop_back', toStepIndex: 0, max: 8 }, extraRounds: 1,
          note: { status: 'written', summary: 'Batch-size-one probe still fails', attempt: 3, pass: 1, createdAt: '2026-11-27T12:40:25.000Z' } }),
      ],
    }) });
    expect(screen.getByText('Test paused at its limit: 9 rounds used of 8 allowed + 1 granted.')).toBeTruthy();
  });
  it('names the phase that used its rounds and grants that many more, bound to the phase grants', () => {
    const phaseBudget = { position: 2, number: 2, title: 'Recovery', startRound: 5, granted: 0, allowance: 3, used: 3 };
    const { h } = view({ run: paused({
      steps: [
        step(0, 'Develop', { status: 'pending', sessionId: 'Demo-2', attempt: 1 }),
        step(1, 'Review', { status: 'pending', sessionId: 'Demo-3', attempt: 1 }),
        step(2, 'Test', { status: 'limit_reached', sessionId: 'Demo-4', attempt: 2, iteration: 1, roundsCompleted: 7,
          repeat: { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3 }, extraRounds: 0,
          phaseBudgetState: 'applied', phaseBudget, limit: 'phase' }),
      ],
    }) });
    expect(screen.getByText('Test paused: Recovery used its 3 rounds.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Run 3 more rounds' }));
    expect(h.onContinue).toHaveBeenCalledWith('run-1', { stepIndex: 2, roundsCompleted: 7, extraRounds: 0, phaseGranted: 0 });
  });
  it('names the overall limit of a loop with rounds per phase', () => {
    view({ run: paused({
      steps: [
        step(0, 'Develop', { status: 'pending', sessionId: 'Demo-2', attempt: 1 }),
        step(1, 'Review', { status: 'pending', sessionId: 'Demo-3', attempt: 1 }),
        step(2, 'Test', { status: 'limit_reached', sessionId: 'Demo-4', attempt: 2, iteration: 1, roundsCompleted: 39,
          repeat: { mode: 'loop_back', toStepIndex: 0, max: 40, roundsPerPhase: 3 }, extraRounds: 0,
          phaseBudgetState: 'applied', phaseBudget: null, limit: 'overall' }),
      ],
    }) });
    expect(screen.getByText('Test paused at the overall limit of 40 rounds.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run one more round' })).toBeTruthy();
  });
  it('disables the limit actions while one is in flight so a double click posts once', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const h = handlers();
    h.onContinue.mockReturnValue(gate);
    h.onStop.mockReturnValue(gate);
    render(<TaskView title="WhatsApp replies" tooltip="demo" run={paused()} openSessionIds={new Set(['Demo-4'])} {...h}><div /></TaskView>);
    const runButton = screen.getByRole('button', { name: 'Run one more round' });
    const stopButton = screen.getByRole('button', { name: 'Stop with work remaining' });
    fireEvent.click(runButton);
    expect(runButton.disabled).toBe(true);
    expect(stopButton.disabled).toBe(true);
    fireEvent.click(runButton);
    expect(h.onContinue).toHaveBeenCalledTimes(1);
    release(null);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run one more round' }).disabled).toBe(false));
  });
  it('says passes for an until_complete pause with multiple passes', () => {
    view({ run: paused({ currentStepIndex: 0,
      steps: [step(0, 'Setup', { status: 'limit_reached', sessionId: 'Demo-1', attempt: 4, iteration: 4, roundsCompleted: 0,
        repeat: { mode: 'until_complete', max: 3 }, extraRounds: 1 }), step(1, 'Review'), step(2, 'Test')] }) });
    expect(screen.getByText('Setup paused at its limit: 4 passes used of 3 allowed + 1 granted.')).toBeTruthy();
  });
});

it.each([['Develop', 'Developer'], ['Review', 'Reviewer'], ['Test', 'Tester']])('opens a draft from the finished %s attempt', async (name, role) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const draft = { role, kind: role.toLowerCase(), project: 'Demo', repository: 'api', prompt: 'Frozen input',
    readOnly: false, progressFile: null, sourceCommit: 'a'.repeat(40), notes: [], setup: true,
    referenceSec: 65, timeLimitSec: 600 };
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => draft });
  const navigate = vi.fn();
  window.addEventListener('codedeck-open-eval-settings', navigate, { once: true });
  try {
    view({ inTask: true, run: run({ id, host: 'local', status: 'complete', finishedAt: run().updatedAt, currentStepIndex: 0,
      steps: [step(0, name, { role, status: 'complete', attempt: 2, finishedAt: run().updatedAt })] }) });
    fireEvent.click(screen.getByRole('button', { name: 'Make an eval case…' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    expect(navigate.mock.calls[0][0].detail).toEqual({ draft });
    expect(fetch).toHaveBeenCalledWith('/api/evals/case-drafts', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ runId: id, stepIndex: 0, attempt: 2 }),
    }));
  } finally {
    window.removeEventListener('codedeck-open-eval-settings', navigate);
  }
});

it('offers no draft for an unsupported role, a working run, or a remote run', () => {
  const selected = step(0, 'Develop', { role: 'Developer', status: 'complete', attempt: 1, finishedAt: run().updatedAt });
  for (const active of [
    run({ status: 'complete', host: 'local', currentStepIndex: 0, steps: [{ ...selected, role: 'Planner' }] }),
    run({ status: 'running', host: 'local', currentStepIndex: 0, steps: [selected] }),
    run({ status: 'complete', host: 'remote', currentStepIndex: 0, steps: [selected] }),
  ]) {
    view({ inTask: true, run: active });
    expect(screen.queryByRole('button', { name: 'Make an eval case…' })).toBeNull();
    cleanup();
  }
});
