import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const { showToast, listAgentReliability } = vi.hoisted(() => ({
  showToast: vi.fn(),
  listAgentReliability: vi.fn(),
}));
vi.mock('../../ToastContext', () => ({ useToast: () => ({ showToast }) }));
vi.mock('../../../utils/pipelinesApi', async importOriginal => ({ ...await importOriginal(), listAgentReliability }));
import AgentReliability from '../AgentReliability';
import { useAgentReliability } from '../../../hooks/useAgentReliability';

const SHAKY = '11111111-1111-4111-8111-111111111111';
const STEADY = '22222222-2222-4222-8222-222222222222';
const rows = [
  { agentId: SHAKY, agentName: 'Shaky', agentRevision: 1, windowDays: 14, passes: 20, lostPrompts: 4, lostPromptRate: 0.2,
    unsentDrafts: 0, restarts: 2, runs: 3, lastActiveAt: '2026-06-14T10:00:00.000Z', verdict: 'unreliable' },
  { agentId: STEADY, agentName: 'Steady', agentRevision: 1, windowDays: 14, passes: 30, lostPrompts: 0, lostPromptRate: 0,
    unsentDrafts: 0, restarts: 0, runs: 4, lastActiveAt: '2026-06-14T10:00:00.000Z', verdict: 'reliable' },
];

function Probe({ ids }) {
  const reliability = useAgentReliability(true);
  return <>{ids.map(id => <AgentReliability key={id} reliability={reliability} agentId={id} />)}</>;
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('shows each agent its phrase, the warning style only for an unreliable one', async () => {
  listAgentReliability.mockResolvedValue(rows);
  render(<Probe ids={[SHAKY, STEADY]} />);
  const shaky = await screen.findByText('Lost 20% of prompts (4 of 20) · 14d · 2 restarts');
  const steady = screen.getByText('Took all 30 prompts · 14d');
  expect(shaky.className).toContain('pipeline-reliability-warning');
  expect(steady.className).not.toContain('pipeline-reliability-warning');
  expect(shaky.getAttribute('title')).toMatch(/last 14 days/);
});

it('shows nothing for an agent that is not listed, such as one not chosen yet', async () => {
  listAgentReliability.mockResolvedValue(rows);
  const { container } = render(<Probe ids={['33333333-3333-4333-8333-333333333333', '']} />);
  await vi.waitFor(() => expect(listAgentReliability).toHaveBeenCalled());
  expect(container.textContent).toBe('');
});

it('says reliability is unavailable and toasts once when it cannot be read', async () => {
  listAgentReliability.mockRejectedValue(new Error('Agent reliability could not be read'));
  render(<Probe ids={[SHAKY, STEADY]} />);
  expect(await screen.findAllByText('Reliability unavailable')).toHaveLength(2);
  expect(showToast).toHaveBeenCalledTimes(1);
  expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Agent reliability could not be read' });
});
