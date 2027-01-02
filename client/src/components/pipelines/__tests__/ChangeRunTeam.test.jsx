import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const readDevelopmentAssignment = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../AgentSettings', () => ({ readDevelopmentAssignment }));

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

const auto = { label: 'Parallel team', toggleLabel: 'Automatic development', launcherIds: ['parallel'] };
const stopped = { id: '22222222-2222-4222-8222-222222222222', host: 'local', status: 'stopped', updatedAt: '2026-11-25T09:00:00.000Z', currentStepIndex: 0,
  steps: [{ index: 0, kind: 'node', name: 'Develop', role: 'Developer', repeat: { mode: 'once' }, agentName: 'Sonnet', agentId: 'old' }] };
const open = run => {
  render(<ChangeRunTeam run={run} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change team' }));
};
const apply = () => screen.getByRole('button', { name: 'Apply to run' });

it('previews automatic development on resume without a team or applying changes', async () => {
  readDevelopmentAssignment.mockResolvedValueOnce(auto);
  open(stopped);
  expect((await screen.findByLabelText(auto.toggleLabel)).checked).toBe(true);
  expect(screen.getByText('Parallel team')).toBeTruthy();
  expect(screen.getByText(/Resume.*without.*Apply/i)).toBeTruthy();
  expect(screen.queryByLabelText('Develop agent')).toBeNull();
  expect(screen.queryByText(/Create a team/)).toBeNull();
  expect(apply().disabled).toBe(true);
  expect(changeRunTeam).not.toHaveBeenCalled();
});

it.each(['local', 'devbox'])('previews the development profile the run was started with on %s', async host => {
  readDevelopmentAssignment.mockResolvedValueOnce(auto);
  open({ ...stopped, host, developmentProfile: 'fast' });
  await screen.findByLabelText(auto.toggleLabel);
  expect(readDevelopmentAssignment).toHaveBeenCalledWith(expect.anything(), 'fast');
});

it('keeps loop developers automatic and lets a team with only the other role apply its overrides', async () => {
  readDevelopmentAssignment.mockResolvedValueOnce(auto);
  const member = '11111111-1111-4111-8111-111111111111';
  const team = { id: '22222222-2222-4222-8222-222222222223', name: 'Testers', members: [{ role: 'Tester', agentId: member }],
    revision: 1, createdAt: stopped.updatedAt, updatedAt: stopped.updatedAt };
  listTeams.mockResolvedValueOnce([team]);
  open({ ...stopped, currentStepIndex: 1, steps: [{ ...stopped.steps[0], name: 'Fix' },
    { index: 1, kind: 'node', name: 'Verify', role: 'Tester', repeat: { mode: 'loop_back', toStepIndex: 0 }, agentName: 'Old' }] });
  const selector = await screen.findByLabelText('Team');
  expect(selector.options[1].disabled).toBe(false);
  fireEvent.change(selector, { target: { value: team.id } });
  expect(screen.queryByLabelText('Fix agent')).toBeNull();
  fireEvent.change(screen.getByLabelText('Verify agent'), { target: { value: member } });
  fireEvent.click(apply());
  expect(changeRunTeam).toHaveBeenCalledWith(stopped.id, { expectedUpdatedAt: stopped.updatedAt, teamId: team.id,
    stepOverrides: { Verify: { agentId: member, effort: null } } });
});

it.each([true, false])('can change only the automatic development preference from opted out = %s', async previous => {
  readDevelopmentAssignment.mockResolvedValueOnce(auto);
  open({ ...stopped, developmentOptOut: previous });
  const toggle = await screen.findByLabelText(auto.toggleLabel);
  expect(toggle.checked).toBe(!previous);
  fireEvent.click(toggle);
  expect(Boolean(screen.queryByLabelText('Develop agent'))).toBe(!previous);
  fireEvent.click(apply());
  expect(changeRunTeam).toHaveBeenCalledWith(stopped.id, { expectedUpdatedAt: stopped.updatedAt, developmentOptOut: !previous });
});

it('requires a replacement when opting out of an already assigned automatic developer', async () => {
  readDevelopmentAssignment.mockResolvedValueOnce(auto);
  open({ ...stopped, steps: [{ ...stopped.steps[0], agentName: auto.label, agentId: 'parallel' }] });
  fireEvent.click(await screen.findByLabelText(auto.toggleLabel));
  expect(screen.getByText(/choose another agent.*Develop/i)).toBeTruthy();
  expect(apply().disabled).toBe(true);
  const agentId = '11111111-1111-4111-8111-111111111111';
  fireEvent.change(screen.getByLabelText('Develop agent'), { target: { value: agentId } });
  fireEvent.click(apply());
  expect(changeRunTeam).toHaveBeenCalledWith(stopped.id, { expectedUpdatedAt: stopped.updatedAt, developmentOptOut: true,
    stepOverrides: { Develop: { agentId, effort: null } } });
});

it('shows a settings failure without allowing an accidental reassignment', async () => {
  readDevelopmentAssignment.mockRejectedValueOnce(new Error('Settings unavailable'));
  open(stopped);
  expect(await screen.findByText('Settings unavailable')).toBeTruthy();
  expect(apply().disabled).toBe(true);
});

it.each(['local', 'remote'])('keeps individual choices available for %s when no automatic assignment applies', async host => {
  open({ ...stopped, host });
  await screen.findByLabelText('Develop agent');
  expect(readDevelopmentAssignment).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText(auto.toggleLabel)).toBeNull();
});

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

it('queues the selected team with multiple overrides for the next iteration and preserves automatic development', async () => {
  readDevelopmentAssignment.mockResolvedValueOnce(auto);
  const agentId = '11111111-1111-4111-8111-111111111111';
  const team = { id: '22222222-2222-4222-8222-222222222223', name: 'Testers', members: [{ role: 'Tester', agentId }],
    revision: 1, createdAt: stopped.updatedAt, updatedAt: stopped.updatedAt };
  listTeams.mockResolvedValueOnce([team]);
  const check = { kind: 'node', role: 'Tester', agentName: 'Old' };
  open({ ...stopped, status: 'running', currentStepIndex: 1, steps: [
    { ...stopped.steps[0], agentId: 'parallel' },
    { ...check, index: 1, name: 'Verify', repeat: { mode: 'once' }, nextAgentName: 'Queued' },
    { ...check, index: 2, name: 'Test', repeat: { mode: 'loop_back', toStepIndex: 0 } },
  ] });
  const selector = await screen.findByLabelText('Team');
  expect(screen.getByText(/current iteration.*unchanged/i)).toBeTruthy();
  expect(screen.queryByLabelText(auto.toggleLabel)).toBeNull();
  expect(screen.queryByLabelText('Develop agent')).toBeNull();
  expect(screen.getByLabelText('Verify agent').selectedOptions[0].textContent).toBe('Queued');
  fireEvent.change(selector, { target: { value: team.id } });
  for (const name of ['Verify', 'Test']) fireEvent.change(screen.getByLabelText(name + ' agent'), { target: { value: agentId } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply next iteration' }));
  expect(changeRunTeam).toHaveBeenCalledWith(stopped.id, { expectedUpdatedAt: stopped.updatedAt, nextIteration: true, teamId: team.id,
    stepOverrides: { Verify: { agentId, effort: null }, Test: { agentId, effort: null } } });
});
