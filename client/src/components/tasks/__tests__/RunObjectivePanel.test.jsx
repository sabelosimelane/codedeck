import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import RunObjectivePanel from '../RunObjectivePanel.jsx';
import TaskView from '../TaskView.jsx';
import * as api from '../../../utils/objectiveApi';
import { PipelineApiError } from '../../../utils/pipelinesApi';
import { objectiveFixture } from '../../../utils/__tests__/objectiveFixture.js';

const toast = vi.fn();
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: toast }) }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); toast.mockReset(); });

const RUN = 'a1a1a1a1-1111-4111-8111-111111111111';
const load = (...values) => {
  const mock = vi.spyOn(api, 'getRunObjective');
  values.forEach(value => (value instanceof Error ? mock.mockRejectedValueOnce(value) : mock.mockResolvedValueOnce(value)));
  const last = values.at(-1);
  if (last instanceof Error) mock.mockRejectedValue(last); else mock.mockResolvedValue(last);
  return mock;
};
const owner = (decision, reason = null) => objectiveFixture({ outcome: { ...objectiveFixture().outcome, owner: { decision, at: decision === 'unknown' ? null : '2030-01-01T11:00:00.000Z', reason } } });
const show = async (updatedAt = 't1') => {
  const view = render(<RunObjectivePanel runId={RUN} updatedAt={updatedAt} />);
  await screen.findByTestId('objective-verified');
  return view;
};
const row = id => screen.getByTestId(id).textContent;
const button = name => screen.queryByRole('button', { name });

describe('adaptive-accounting result view', () => {
  it('keeps verified, accepted and reopened apart', async () => {
    load(objectiveFixture({ outcome: { ...objectiveFixture().outcome,
      reopenings: [{ id: 'q1', sourceRun: 'run-77', at: '2030-01-02T00:00:00.000Z', severity: 'high' }] } }));
    await show();
    expect(screen.getByRole('region', { name: 'Objective result' })).toBeTruthy();
    expect(row('objective-verified')).toContain('Verified');
    expect(row('objective-accepted')).toContain('Not recorded');
    expect(row('objective-accepted')).not.toContain('Verified');
    expect(row('objective-reopened')).toContain('1 confirmed reopening');
    expect(row('objective-reopened')).toContain('high');
  });

  it('shows time, roles, tokens and cost coverage', async () => {
    load(objectiveFixture());
    await show();
    const text = screen.getByRole('region', { name: 'Objective result' }).textContent;
    expect(text).toContain('Agent time: 15m 0s');
    expect(text).toContain('Wall time: 20m 0s');
    expect(text).toContain('Implementation 10m 0s');
    expect(text).toContain('Verification 4m 0s');
    expect(text).toContain('Coordination 1m 0s');
    expect(text).toContain('Tokens: 1234 (2 of 2 turns)');
    expect(text).toContain('Cost: Not recorded (0 of 2 turns)');
    expect(text).toContain('2 required · 2 verified · 0 missed · 0 unverified');
    expect(text).not.toContain('Incomplete');
  });

  it('labels partial totals incomplete and lists the gaps in words', async () => {
    load(objectiveFixture({ complete: false, wallMs: null, totalTokens: 500, timingCoverage: { observed: 1, eligible: 2 },
      tokenCoverage: { observed: 1, eligible: 2 }, gaps: [{ sourceId: 'turn-2', field: 'endedAt', reason: 'turn_not_closed' }] }));
    await show();
    const text = screen.getByRole('region', { name: 'Objective result' }).textContent;
    expect(text).toContain('Agent time: 15m 0s, incomplete (1 of 2 turns)');
    expect(text).toContain('Tokens: 500, incomplete (1 of 2 turns)');
    expect(text).toContain('Wall time: Not recorded');
    expect(within(screen.getByRole('list', { name: 'Data gaps' })).getByRole('listitem').textContent).toBe('turn not closed (endedAt of turn-2)');
  });

  it('never shows an unobserved total as zero', async () => {
    load(objectiveFixture({ agentMs: 0, activeMs: 0, totalTokens: null, complete: false,
      roles: { implementation: 0, verification: 0, diagnosis: 0, coordination: 0, setup: 0 },
      timingCoverage: { observed: 0, eligible: 2 }, tokenCoverage: { observed: 0, eligible: 2 } }));
    await show();
    const text = screen.getByRole('region', { name: 'Objective result' }).textContent;
    expect(text).toContain('Agent time: Not recorded (0 of 2 turns)');
    expect(text).toContain('Tokens: Not recorded (0 of 2 turns)');
    expect(text).not.toContain('Implementation');
  });

  it('offers no owner action until the result is verified', async () => {
    load(objectiveFixture({ outcome: { ...objectiveFixture().outcome, verification: { id: 'v4', status: 'blocked', at: null, candidateDigest: null } } }));
    await show();
    expect(row('objective-verified')).toContain('Blocked');
    expect(button('Accept result')).toBeNull();
    expect(button('Withdraw acceptance')).toBeNull();
  });

  it('accepts the verified result once and reads it again', async () => {
    load(objectiveFixture(), owner('accepted'));
    const record = vi.spyOn(api, 'recordAcceptance').mockResolvedValue({ verificationId: 'v4', revision: 4, decision: 'accepted' });
    await show();
    fireEvent.click(button('Accept result'));
    await waitFor(() => expect(row('objective-accepted')).toContain('Accepted'));
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([RUN, { operationId: expect.stringMatching(/^[0-9a-f-]{36}$/), verificationId: 'v4', revision: 3, decision: 'accepted' }]);
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Result accepted' });
    expect(button('Accept result')).toBeNull();
  });

  it('asks for a reason before withdrawing', async () => {
    load(owner('accepted'), owner('withdrawn', 'Export is empty'));
    const record = vi.spyOn(api, 'recordAcceptance').mockResolvedValue({ verificationId: 'v4', revision: 4, decision: 'withdrawn' });
    await show();
    expect(button('Withdraw acceptance').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Reason for withdrawal'), { target: { value: '  Export is empty ' } });
    fireEvent.click(button('Withdraw acceptance'));
    await waitFor(() => expect(row('objective-accepted')).toContain('Withdrawn'));
    expect(row('objective-accepted')).toContain('Export is empty');
    expect(record.mock.calls[0][1]).toMatchObject({ decision: 'withdrawn', reason: 'Export is empty' });
    expect(toast).toHaveBeenCalledWith({ type: 'success', message: 'Acceptance withdrawn' });
  });

  it('reuses the operation id after a lost response and takes a new one after an answer', async () => {
    load(objectiveFixture());
    const record = vi.spyOn(api, 'recordAcceptance')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new PipelineApiError('Unavailable', { status: 503 }))
      .mockRejectedValueOnce(new PipelineApiError('Not the owner', { status: 403 }))
      .mockResolvedValue({ verificationId: 'v4', revision: 4, decision: 'accepted' });
    await show();
    for (let call = 1; call <= 4; call++) {
      await waitFor(() => expect(button('Accept result').disabled).toBe(false));
      fireEvent.click(button('Accept result'));
      await waitFor(() => expect(record).toHaveBeenCalledTimes(call));
    }
    const ids = record.mock.calls.map(args => args[1].operationId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[0]);
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not accept the result: Failed to fetch' });
  });

  it('reloads after a conflict', async () => {
    const get = load(objectiveFixture(), objectiveFixture({ revision: 5 }));
    const record = vi.spyOn(api, 'recordAcceptance').mockRejectedValueOnce(new PipelineApiError('Stale revision', { status: 409 }))
      .mockResolvedValue({ verificationId: 'v4', revision: 6, decision: 'accepted' });
    await show();
    fireEvent.click(button('Accept result'));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'Could not accept the result: Stale revision' });
    await waitFor(() => expect(button('Accept result').disabled).toBe(false));
    fireEvent.click(button('Accept result'));
    await waitFor(() => expect(record).toHaveBeenCalledTimes(2));
    expect(record.mock.calls[1][1].revision).toBe(5);
    expect(record.mock.calls[1][1].operationId).not.toBe(record.mock.calls[0][1].operationId);
  });

  it('keeps shown data, marked stale with its actions disabled, when a refresh fails', async () => {
    load(objectiveFixture(), new PipelineApiError('Server down', { status: 500 }), objectiveFixture({ revision: 4 }));
    const view = await show();
    view.rerender(<RunObjectivePanel runId={RUN} updatedAt="t2" />);
    expect((await screen.findByRole('alert')).textContent).toContain('may be out of date: Server down');
    expect(row('objective-verified')).toContain('Verified');
    expect(button('Accept result').disabled).toBe(true);
    fireEvent.click(button('Refresh'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(button('Accept result').disabled).toBe(false);
  });

  it('says a first load failed and retries', async () => {
    load(new PipelineApiError('Server down', { status: 500 }), objectiveFixture());
    render(<RunObjectivePanel runId={RUN} updatedAt="t1" />);
    expect((await screen.findByRole('alert')).textContent).toContain('Server down');
    fireEvent.click(button('Refresh'));
    expect(await screen.findByTestId('objective-verified')).toBeTruthy();
  });

  const run = over => ({
    id: RUN, workflowName: 'Feature build', status: 'complete', stopReason: null, error: null, agentsDecide: false, decisionCount: 0,
    notesDir: null, progress: null, createdAt: '2030-01-01T10:00:00.000Z', updatedAt: '2030-01-01T10:30:00.000Z', finishedAt: '2030-01-01T10:30:00.000Z',
    currentStepIndex: 0, inputRequest: null, approvalRequest: null, worktree: { path: '/srv/app', branch: 'task/x', state: 'external', detail: null },
    actions: { stop: false, resume: false, continue: false, cleanup: false, answer: false, approve: false, sendBack: false },
    steps: [{ index: 0, kind: 'node', name: 'Develop', readOnly: false, approval: false, agentName: 'ops', notePath: null, note: null,
      repeat: { mode: 'once' }, status: 'complete', sessionId: null, priorSessionIds: [], attempt: 1, iteration: 1, roundsCompleted: 1,
      startedAt: null, finishedAt: null, elapsedMs: 0 }],
    ...over,
  });
  const taskView = value => render(<TaskView title="Demo task" tooltip="/srv/app" run={value} openSessionIds={new Set()}
    onActivateStep={vi.fn()} onOpenTerminal={vi.fn()} />);

  it('appears in the task view only for a run with an objective', async () => {
    const get = load(objectiveFixture());
    taskView(run({}));
    expect(screen.queryByRole('region', { name: 'Objective result' })).toBeNull();
    expect(get).not.toHaveBeenCalled();
    cleanup();
    taskView(run({ objectiveId: RUN }));
    expect(screen.queryByRole('region', { name: 'Objective result' })).toBeNull();
    expect(get).not.toHaveBeenCalled();
    fireEvent.click(button('Run details'));
    expect(await screen.findByTestId('objective-verified')).toBeTruthy();
    expect(get.mock.calls[0][0]).toBe(RUN);
  });
});
