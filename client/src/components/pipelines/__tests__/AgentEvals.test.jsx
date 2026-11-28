import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AgentList from '../AgentList';
import { EvalBatchesContext } from '../../../hooks/useEvalBatches';

const { showToast, listEvalQualifications, startEvalBatches, listEvalRuns, createAgent, updateAgent } = vi.hoisted(() => ({
  showToast: vi.fn(), listEvalQualifications: vi.fn(), startEvalBatches: vi.fn(), listEvalRuns: vi.fn(),
  createAgent: vi.fn(), updateAgent: vi.fn(),
}));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));
vi.mock('../../../utils/evalsApi', () => ({ listEvalQualifications, startEvalBatches, listEvalRuns }));
vi.mock('../../../utils/pipelinesApi', async original => ({ ...await original(), createAgent, updateAgent }));

const id = '11111111-1111-4111-8111-111111111111';
const customId = '22222222-2222-4222-8222-222222222222';
const stamp = '2026-11-28T00:00:00Z';
const agent = { id, name: 'Fast', launchCommand: 'command codex --model fixture', resetCommand: '/new',
  revision: 1, createdAt: stamp, updatedAt: stamp };
const custom = { ...agent, name: 'Custom', id: customId, launchCommand: 'manual-agent' };
const status = { qualification: 'not_evaluated', effort: null, casesPassed: 0, casesTotal: 3,
  totalMedianActiveMs: 0, readyCases: 3, estimatedSec: 180, canEvaluate: true, cannotEvaluateReason: null };
const rows = [
  { ...status, agentId: id, role: 'Developer' },
  { ...status, agentId: id, role: 'Reviewer', estimatedSec: 300 },
  { ...status, agentId: id, role: 'Tester', qualification: 'too_few_cases', readyCases: 2, canEvaluate: false,
    cannotEvaluateReason: 'Too few cases' },
  { ...status, agentId: id, role: 'Reviewer', effort: 'high', qualification: 'evaluating', canEvaluate: false,
    cannotEvaluateReason: 'Already evaluating' },
  { ...status, agentId: customId, role: 'Developer', canEvaluate: false },
];
const batch = { id: 'batch-id', agentId: id, agentName: 'Fast', role: 'Reviewer', state: 'running',
  profile: { effort: 'high' }, runsPerCase: 3, cases: [{}, {}, {}] };
const callbacks = { onChanged: vi.fn(async () => {}), onDirtyChange: vi.fn() };
const list = (agents = [agent, custom], working = []) => (
  <EvalBatchesContext.Provider value={{ working }}><AgentList agents={agents} {...callbacks} /></EvalBatchesContext.Provider>
);

beforeEach(() => {
  listEvalQualifications.mockResolvedValue(rows);
  listEvalRuns.mockResolvedValue(Array.from({ length: 9 }, (_, index) => ({
    state: index < 2 ? 'passed' : index === 2 ? 'running' : 'queued',
  })));
  startEvalBatches.mockResolvedValue([batch]);
  createAgent.mockResolvedValue(agent);
  updateAgent.mockResolvedValue({ ...agent, revision: 2 });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });

it('shows each role, the custom sentence and exact working progress linked to the batch', async () => {
  render(list(undefined, [batch]));
  await screen.findByText('Developer · Not evaluated');
  expect(screen.getByText('Tester · Too few cases')).toBeTruthy();
  expect(screen.getAllByText('Cannot be evaluated: custom command')).toHaveLength(1);
  const link = await screen.findByRole('link', { name: 'Reviewer · Evaluating · 2 of 9 runs' });
  expect(link.getAttribute('href')).toBe('#settings/workflows/evals/batch-id');
  const navigate = vi.fn();
  window.addEventListener('codedeck-open-eval-settings', navigate, { once: true });
  fireEvent.click(link);
  expect(navigate.mock.calls[0][0].detail).toEqual({ batchId: 'batch-id' });
});

it('shows no eval controls when there are no cases', async () => {
  listEvalQualifications.mockResolvedValue([]);
  render(list());
  await waitFor(() => expect(listEvalQualifications).toHaveBeenCalled());
  expect(screen.queryByText('Cannot be evaluated: custom command')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Evaluate…' })).toBeNull();
});

it('selects eligible roles, recalculates effort and time, and sends a single request for the selected roles', async () => {
  render(list());
  fireEvent.click(await screen.findByRole('button', { name: 'Evaluate Fast' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Evaluate Fast' }));
  const checkbox = name => dialog.getByRole('checkbox', { name });
  expect(checkbox('Developer').checked).toBe(true);
  expect(checkbox('Reviewer').checked).toBe(true);
  expect(checkbox('Tester').checked).toBe(false);
  expect(checkbox('Tester').disabled).toBe(true);
  expect(dialog.getByText('Too few cases')).toBeTruthy();
  expect(dialog.getByText('Estimated agent time: 8m')).toBeTruthy();
  fireEvent.click(checkbox('Reviewer'));
  expect(dialog.getByText('Estimated agent time: 3m')).toBeTruthy();
  fireEvent.change(dialog.getByLabelText('Effort'), { target: { value: 'high' } });
  expect(checkbox('Reviewer').checked).toBe(false);
  expect(checkbox('Reviewer').disabled).toBe(true);
  expect(dialog.getByText('Already evaluating')).toBeTruthy();
  expect(checkbox('Developer').checked).toBe(true);
  fireEvent.change(dialog.getByLabelText('Effort'), { target: { value: '' } });
  expect(checkbox('Reviewer').disabled).toBe(false);
  if (!checkbox('Reviewer').checked) fireEvent.click(checkbox('Reviewer'));
  expect(dialog.getByText('Estimated agent time: 8m')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(startEvalBatches).toHaveBeenCalledExactlyOnceWith({
    agentId: id, effort: null, roles: ['Developer', 'Reviewer'],
  }));
  expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Evaluation queued for Fast' });
  startEvalBatches.mockRejectedValueOnce(new Error('Already evaluating this role'));
  fireEvent.click(await screen.findByRole('button', { name: 'Evaluate Fast' }));
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByRole('alert');
  expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Already evaluating this role' });
});

it('offers evaluation after creation and a revision rise, remembers Not now per revision and never starts on save', async () => {
  const mounted = render(list([agent]));
  fireEvent.click(screen.getByRole('button', { name: 'Add agent' }));
  fireEvent.change(screen.getByLabelText('Agent name'), { target: { value: 'Fast' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
  await screen.findByText('Evaluate this agent for its roles?');
  expect(startEvalBatches).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
  expect(localStorage.getItem(`codedeck-eval-not-now:${id}:1`)).toBe('1');
  expect(localStorage.getItem(`codedeck-eval-not-now:${id}:2`)).toBeNull();
  expect(screen.queryByText('Evaluate this agent for its roles?')).toBeNull();
  expect(screen.getByText('Developer · Not evaluated')).toBeTruthy();

  updateAgent.mockResolvedValueOnce(agent);
  fireEvent.click(screen.getByRole('button', { name: 'Edit agent Fast' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save agent' })).toBeNull());
  expect(screen.queryByText('Evaluate this agent for its roles?')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Edit agent Fast' }));
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'new-model' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
  await waitFor(() => expect(updateAgent).toHaveBeenCalledTimes(2));
  mounted.rerender(list([{ ...agent, revision: 2 }]));
  await screen.findByText('Evaluate this agent for its roles?');
  expect(startEvalBatches).not.toHaveBeenCalled();
});

it('never offers a post-save notice when no role is eligible', async () => {
  listEvalQualifications.mockResolvedValue([{ ...rows[2], canEvaluate: false }]);
  render(list([agent]));
  fireEvent.click(screen.getByRole('button', { name: 'Add agent' }));
  fireEvent.change(screen.getByLabelText('Agent name'), { target: { value: 'Fast' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save agent' })).toBeNull());
  expect(screen.queryByText('Evaluate this agent for its roles?')).toBeNull();
  expect(startEvalBatches).not.toHaveBeenCalled();
});
