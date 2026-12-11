import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ChangeRunTeam from '../ChangeRunTeam';
import TeamList from '../TeamList';
import Trial from '../builder/TeamTrial';

const { agents, qualifications, teams } = vi.hoisted(() => {
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const agents = ids.map((id, index) => ({
    id, name: index ? 'Reserve' : 'Primary', launchCommand: 'command codex --model fixture',
    resetCommand: '/clear', revision: 1, createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z',
  }));
  const row = { role: 'Developer', casesPassed: 2, casesTotal: 3, totalMedianActiveMs: 2_880_000 };
  return { agents, teams: [], qualifications: [
    { ...row, agentId: ids[0], effort: 'high', qualification: 'qualified' },
    { ...row, agentId: ids[1], effort: 'low', qualification: 'failed' },
    { ...row, agentId: ids[1], effort: null, qualification: 'stale' },
  ] };
});
vi.mock('../../../utils/evalsApi', () => ({ listEvalQualifications: vi.fn(async () => qualifications) }));
vi.mock('../../../utils/pipelinesApi', async importOriginal => ({
  ...await importOriginal(), listAgents: vi.fn(async () => agents), listTeams: vi.fn(async () => teams),
  listAgentReliability: vi.fn(async () => []),
}));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));

afterEach(cleanup);

it('shows each agent and fallback at its selected effort and preserves assignment controls', async () => {
  const team = { id: 'team', name: 'Fixture team', members: [{
    role: 'Developer', agentId: agents[0].id, effort: 'high', fallbackAgentId: agents[1].id, fallbackEffort: 'low',
  }] };
  render(<TeamList definitions={{ teams: [team], agents, workflows: [], roles: [{ name: 'Developer' }] }}
    onChanged={() => {}} onDirtyChange={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit Fixture team' }));
  await screen.findByText('Qualified · 48m');
  expect(screen.getByText('Failed 1 of 3')).toBeTruthy();
  expect(screen.getByLabelText('Member 1 agent').disabled).toBe(false);
  expect(screen.getByLabelText('Member 1 fallback agent').disabled).toBe(false);
  expect(screen.getByRole('button', { name: 'Save team' }).disabled).toBe(false);
  fireEvent.change(screen.getByLabelText('Member 1 fallback effort'), { target: { value: '' } });
  expect(screen.getByText('Out of date')).toBeTruthy();
});

it('shows the current and overridden step assignment at the selected effort without blocking Apply', async () => {
  const run = { id: 'run', updatedAt: '2026-11-28T00:00:00Z', currentStepIndex: 0,
    steps: [{ index: 0, kind: 'node', name: 'Develop', role: 'Developer', repeat: { mode: 'once' },
      agentId: agents[0].id, agentName: agents[0].name, agentEffort: 'high' }] };
  render(<ChangeRunTeam run={run} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change team' }));
  await screen.findByText('Qualified · 48m');
  fireEvent.change(screen.getByLabelText('Develop agent'), { target: { value: agents[1].id } });
  expect(screen.getByText('Out of date')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Develop effort'), { target: { value: 'low' } });
  expect(screen.getByText('Failed 1 of 3')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Apply to run' }).disabled).toBe(false);
});

it('links the trial candidate’s own role and effort qualification to Evals', async () => {
  const trial = { id: 'trial', teamName: 'Fixture', teamRevision: 1, role: 'Developer', status: 'pending',
    from: { provider: 'codex', model: 'fixture', effort: 'high' }, to: { provider: 'codex', model: 'fixture', effort: 'low' },
    candidateAgentId: agents[1].id, baselineIds: [], assignmentIds: [], workflowId: 'workflow', workflowRevision: 1 };
  render(<Trial trial={trial} open={() => {}} refresh={() => {}} />);
  const link = await screen.findByRole('link', { name: /Failed 1 of 3/ });
  expect(link.getAttribute('href')).toBe('#settings/workflows/evals');
});
