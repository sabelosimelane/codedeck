import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listEvalQualifications: vi.fn(),
  listEvalBatches: vi.fn(),
  listEvalRuns: vi.fn(),
  startEvalBatches: vi.fn(),
  cancelEvalBatch: vi.fn(),
}));
const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../../../utils/evalsApi', () => api);
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));

import EvalBatches from '../EvalBatches';

const row = (agentName, overrides = {}) => ({
  role: 'Reviewer', agentId: agentName, agentName, effort: null, qualification: 'qualified',
  casesPassed: 3, casesTotal: 3, totalMedianActiveMs: 19200, at: '2026-11-28T08:00:00Z',
  estimatedSec: 540, readyCases: 3, canEvaluate: true, cannotEvaluateReason: null,
  ...overrides,
});
const agents = ['Alpha', 'Zeta', 'Custom', 'Beta'].map((id) => ({
  id, launchCommand: id === 'Custom' ? 'my-agent' : 'command claude',
}));
const batch = {
  id: 'batch-1', role: 'Reviewer', agentName: 'Zeta', profile: { effort: 'high' },
  state: 'queued', cases: [{ caseId: 'case-1', name: 'Verify tax amount', result: 'pending' }],
};
const present = (extra = {}) => render(<EvalBatches agents={agents} role="Reviewer" active
  renderRun={(run) => <span>Run {run.ordinal} {run.state}</span>} {...extra} />);

beforeEach(() => {
  api.listEvalQualifications.mockResolvedValue([]);
  api.listEvalBatches.mockResolvedValue([]);
  api.listEvalRuns.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

describe('Evals agent qualifications and batches', () => {
  it('shows a role’s saved agents, ordering qualified rows by total time with counts, date and custom refusal', async () => {
    api.listEvalQualifications.mockResolvedValue([
      row('Alpha'), row('Zeta', { totalMedianActiveMs: 4200, effort: 'low' }),
      row('Custom', { qualification: 'not_evaluated', casesPassed: 0, at: null, canEvaluate: false, cannotEvaluateReason: 'This agent uses a custom launch command.' }),
      row('Beta', { qualification: 'failed', casesPassed: 1, totalMedianActiveMs: 2000 }),
    ]);
    present();
    const table = await screen.findByRole('table', { name: 'Reviewer agents' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((entry) => within(entry).getByRole('rowheader').textContent)).toEqual(['Zeta', 'Alpha', 'Beta', 'Custom']);
    for (const value of ['Qualified', '3 of 3', '4.2 s', '2026-11-28', 'low']) {
      expect(within(rows[0]).getByText(value)).toBeTruthy();
    }
    expect(within(rows[2]).getByText('Failed')).toBeTruthy();
    expect(within(rows[2]).getByText('1 of 3')).toBeTruthy();
    expect(within(rows[3]).getByText('Not evaluated')).toBeTruthy();
    expect(within(rows[3]).getByText('This agent uses a custom launch command.')).toBeTruthy();
    expect(within(rows[3]).getByRole('button', { name: 'Evaluate Custom for Reviewer' }).disabled).toBe(true);
    expect(api.listEvalQualifications).toHaveBeenCalledWith(expect.objectContaining({ role: 'Reviewer' }));
  });

  it('chooses an effort, shows the estimated agent time, reports refusal, and shows the queued batch after a successful start', async () => {
    api.listEvalQualifications.mockResolvedValue([row('Zeta', {
      qualification: 'evaluating', effort: 'low', canEvaluate: false, cannotEvaluateReason: 'An evaluation is already working for this role, agent and effort.',
    })]);
    api.startEvalBatches.mockRejectedValueOnce(new Error('A case is no longer ready')).mockImplementationOnce(async () => {
      api.listEvalBatches.mockImplementation(async ({ state }) => state === 'queued' ? [batch] : []);
      api.listEvalRuns.mockResolvedValue([{ id: 'run-1', caseId: 'case-1', ordinal: 1, state: 'queued' }]);
      return [batch];
    });
    present();
    fireEvent.click(await screen.findByRole('button', { name: 'Evaluate Zeta for Reviewer' }));
    const dialog = screen.getByRole('dialog', { name: 'Evaluate Zeta for Reviewer' });
    expect(within(dialog).getByText('Estimated agent time: 9 min')).toBeTruthy();
    const effort = within(dialog).getByRole('combobox', { name: 'Effort' });
    expect(within(effort).getAllByRole('option').map((option) => option.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(within(dialog).getByRole('button', { name: 'Start evaluation' }).disabled).toBe(true);
    fireEvent.change(effort, { target: { value: 'high' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start evaluation' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('A case is no longer ready');
    expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'A case is no longer ready' });
    expect(api.startEvalBatches).toHaveBeenCalledWith({ agentId: 'Zeta', effort: 'high', roles: ['Reviewer'] });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start evaluation' }));
    expect(await screen.findByText('Run 1 queued')).toBeTruthy();
    expect(screen.queryByRole('dialog')).not.toBeTruthy();
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Evaluation queued for Zeta' });
  });

  it('reads qualifications, batches and runs every two seconds while queued and running, then stops', async () => {
    vi.useFakeTimers();
    let state = 'queued';
    api.listEvalQualifications.mockImplementation(async () => [row('Zeta', {
      at: null, qualification: 'evaluating', casesPassed: state === 'running' ? 1 : 0,
      totalMedianActiveMs: state === 'running' ? 4200 : 0,
    })]);
    api.listEvalBatches.mockImplementation(async (query) => query.state === state ? [{ ...batch, state }] : []);
    api.listEvalRuns.mockImplementation(async () => [{ id: 'run-1', caseId: 'case-1', ordinal: 1, state }]);
    present();
    await act(async () => {});
    expect(screen.getByText('Run 1 queued')).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(1999));
    expect(api.listEvalQualifications).toHaveBeenCalledTimes(1);
    state = 'running';
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(api.listEvalQualifications).toHaveBeenCalledTimes(2);
    expect(api.listEvalBatches).toHaveBeenCalledTimes(4);
    expect(api.listEvalRuns).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Run 1 running')).toBeTruthy();
    const table = screen.getByRole('table', { name: 'Reviewer agents' });
    expect(within(table).getByText('1 of 3')).toBeTruthy();
    expect(within(table).getByText('4.2 s')).toBeTruthy();
    state = 'done';
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(api.listEvalQualifications).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('Run 1 running')).not.toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(api.listEvalQualifications).toHaveBeenCalledTimes(3);
  });

  it('shows case names and every run in a working batch, and toasts for cancel success and failure', async () => {
    api.listEvalBatches.mockImplementation(async ({ state }) => state === 'running' ? [{ ...batch, state }] : []);
    api.listEvalRuns.mockResolvedValue([
      { id: 'run-1', caseId: 'case-1', ordinal: 1, state: 'passed' },
      { id: 'run-2', caseId: 'case-1', ordinal: 2, state: 'running' },
      { id: 'run-3', caseId: 'case-1', ordinal: 3, state: 'queued' },
    ]);
    api.cancelEvalBatch.mockRejectedValueOnce(new Error('Cannot cancel now')).mockImplementationOnce(async () => {
      api.listEvalBatches.mockResolvedValue([]);
      return { ...batch, state: 'cancelled' };
    });
    present();
    expect(await screen.findByText('Verify tax amount')).toBeTruthy();
    for (const result of ['Run 1 passed', 'Run 2 running', 'Run 3 queued']) expect(screen.getByText(result)).toBeTruthy();
    const cancel = screen.getByRole('button', { name: 'Cancel Zeta evaluation for Reviewer' });
    fireEvent.click(cancel);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Cannot cancel now' }));
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Evaluation cancelled for Zeta' }));
    expect(api.cancelEvalBatch).toHaveBeenCalledWith('batch-1');
    await waitFor(() => expect(screen.queryByText('Run 2 running')).not.toBeTruthy());
  });
});
