import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { changeRunTeam, listAgents, listTeams, listAgentReliability } = vi.hoisted(() => ({
  listAgentReliability: vi.fn(async () => [{
    agentId: '11111111-1111-4111-8111-111111111111', agentName: 'Codex', agentRevision: 1, windowDays: 14,
    passes: 40, lostPrompts: 8, lostPromptRate: 0.2, unsentDrafts: 0, restarts: 0, runs: 3,
    lastActiveAt: '2026-11-24T00:00:00.000Z', verdict: 'unreliable',
  }]),
  changeRunTeam: vi.fn(async () => ({})),
  listAgents: vi.fn(async () => [{
    id: '11111111-1111-4111-8111-111111111111', name: 'Codex', launchCommand: 'command codex --model gpt-6-sol',
    resetCommand: '/clear', revision: 1, createdAt: '2026-11-25T00:00:00.000Z', updatedAt: '2026-11-25T00:00:00.000Z',
  }]),
  listTeams: vi.fn(async () => []),
}));
vi.mock('../../../utils/pipelinesApi', async importOriginal => ({ ...await importOriginal(), changeRunTeam, listAgents, listTeams, listAgentReliability }));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
import ChangeRunTeam from '../ChangeRunTeam';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('sends a step override with its selected effort', async () => {
  const run = { id: '22222222-2222-4222-8222-222222222222', updatedAt: '2026-11-25T09:00:00.000Z', currentStepIndex: 0,
    steps: [{ index: 0, kind: 'node', name: 'Develop', role: 'Developer', repeat: { mode: 'once' }, nextAgentName: 'Old' }] };
  render(<ChangeRunTeam run={run} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change team' }));
  await screen.findByLabelText('Develop agent');
  expect(screen.queryByLabelText('Develop effort')).toBeNull();
  fireEvent.change(screen.getByLabelText('Develop agent'), { target: { value: '11111111-1111-4111-8111-111111111111' } });
  fireEvent.change(screen.getByLabelText('Develop effort'), { target: { value: 'high' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply to run' }));
  await waitFor(() => expect(changeRunTeam).toHaveBeenCalledWith(run.id, {
    expectedUpdatedAt: run.updatedAt,
    stepOverrides: { Develop: { agentId: '11111111-1111-4111-8111-111111111111', effort: 'high' } },
  }));
});

it('shows the lost-prompt phrase of the agent chosen for a step', async () => {
  const run = { id: '22222222-2222-4222-8222-222222222222', updatedAt: '2026-11-25T09:00:00.000Z', currentStepIndex: 0,
    steps: [{ index: 0, kind: 'node', name: 'Develop', role: '', repeat: { mode: 'once' }, nextAgentName: 'Old' }] };
  render(<ChangeRunTeam run={run} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change team' }));
  await screen.findByLabelText('Develop agent');
  expect(screen.queryByText(/Lost 20% of prompts/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Develop agent'), { target: { value: '11111111-1111-4111-8111-111111111111' } });
  expect(await screen.findByText('Lost 20% of prompts (8 of 40) · 14d')).toBeTruthy();
});
