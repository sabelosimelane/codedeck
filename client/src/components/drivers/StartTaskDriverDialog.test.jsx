import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast }) }));

const api = vi.hoisted(() => ({
  listDriverWorkflows: vi.fn(),
  startTaskDriver: vi.fn(),
  outcomeUnknown: vi.fn(() => false),
}));
vi.mock('../../utils/taskDriversApi.js', () => api);
vi.mock('../../utils/terminalDriversApi.js', () => ({
  getDriverSettings: vi.fn(async () => ({ agentId: '00000002-0000-4000-8000-000000000000', effort: 'high', promptCap: 15 })),
}));
vi.mock('../../utils/pipelinesApi.js', async importOriginal => ({
  ...(await importOriginal()),
  listAgents: vi.fn(async () => ([
    { id: '00000002-0000-4000-8000-000000000000', name: 'Driver', launchCommand: 'command claude --model fable', resetCommand: '/clear', revision: 1, createdAt: '2026-12-24T10:00:00.000Z', updatedAt: '2026-12-24T10:00:00.000Z' },
    { id: '00000003-0000-4000-8000-000000000000', name: 'Worker', launchCommand: 'command claude --model fable', resetCommand: '/clear', revision: 1, createdAt: '2026-12-24T10:00:00.000Z', updatedAt: '2026-12-24T10:00:00.000Z' },
  ])),
}));

import StartTaskDriverDialog from './StartTaskDriverDialog.jsx';

const TASK = { id: '00000009-0000-4000-8000-000000000000', title: 'Save button' };

beforeEach(() => {
  showToast.mockReset();
  api.listDriverWorkflows.mockResolvedValue([{ id: 'defect-fix', name: 'Defect fix', roles: [] }]);
  api.startTaskDriver.mockResolvedValue({ id: '00000001-0000-4000-8000-000000000000', taskId: TASK.id, state: 'driving' });
});
afterEach(() => { cleanup(); });

describe('Drive this task', () => {
  it('keeps Start disabled until Defect fix, the bug and four agents are chosen', async () => {
    render(<StartTaskDriverDialog task={TASK} onStarted={vi.fn()} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Driver workflow' })).toBeTruthy());
    expect(screen.getByRole('combobox', { name: 'Driver workflow' }).value).toBe('defect-fix');
    expect(screen.getByRole('group', { name: 'Agents' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Investigator effort' }).selectedOptions[0].textContent).toBe('Choose an agent first');
    expect(screen.getByRole('button', { name: 'Start driver' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Start driver' }).dataset.variant).toBe('secondary');
    fireEvent.change(screen.getByRole('textbox', { name: 'Bug' }), { target: { value: 'The save button stays disabled' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Investigator agent' }), { target: { value: '00000003-0000-4000-8000-000000000000' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Fixer agent' }), { target: { value: '00000003-0000-4000-8000-000000000000' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Reviewer agent' }), { target: { value: '00000003-0000-4000-8000-000000000000' } });
    expect(screen.getByRole('combobox', { name: 'Investigator effort' }).value).toBe('max');
    expect(screen.getByRole('button', { name: 'Start driver' }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Start driver' }).dataset.variant).toBe('primary');
  });

  it('starts with the four pinned agents and toasts success', async () => {
    const onStarted = vi.fn();
    render(<StartTaskDriverDialog task={TASK} onStarted={onStarted} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Investigator agent' })).toBeTruthy());
    fireEvent.change(screen.getByRole('textbox', { name: 'Bug' }), { target: { value: 'The save button stays disabled' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Investigator agent' }), { target: { value: '00000003-0000-4000-8000-000000000000' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Fixer agent' }), { target: { value: '00000003-0000-4000-8000-000000000000' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Reviewer agent' }), { target: { value: '00000003-0000-4000-8000-000000000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start driver' }));
    await waitFor(() => expect(api.startTaskDriver).toHaveBeenCalledTimes(1));
    expect(api.startTaskDriver.mock.calls[0][0]).toMatchObject({
      taskId: TASK.id, workflowId: 'defect-fix', objective: 'The save button stays disabled',
      investigator: { effort: 'max' }, fixer: { effort: 'medium' }, reviewer: { effort: 'high' },
    });
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Driver started' });
    expect(onStarted).toHaveBeenCalled();
  });
});
