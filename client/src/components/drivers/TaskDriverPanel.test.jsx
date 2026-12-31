import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DriverPanel from './DriverPanel.jsx';

const driver = {
  id: '00000001-0000-4000-8000-000000000000',
  objective: 'The save button stays disabled',
  agentName: 'Driver',
  effort: 'high',
  promptCap: 15,
  promptsSent: 1,
  state: 'driving',
  activity: 'blocked',
  stopReason: null,
  message: 'Which save button?\n\nWhy it matters\nThe bug names none.\n\nRecommendation\nName the screen.',
  questionSeq: 2,
  currentTerminal: true,
};
const workers = [
  { role: 'investigator', agentName: 'Worker', effort: 'max', status: 'settled' },
  { role: 'fixer', agentName: 'Worker', effort: 'medium', status: 'idle' },
  { role: 'reviewer', agentName: 'Worker', effort: 'high', status: 'idle' },
];
const turns = [
  { seq: 1, action: 'open_worker', role: 'investigator', prompt: null, message: null, reason: 'Start looking', status: 'applied' },
  { seq: 2, action: 'ask_owner', role: null, prompt: null, message: driver.message, reason: 'The bug names none.', status: 'applied' },
];
const chat = {
  get: vi.fn(async () => []),
  ask: vi.fn(),
  canAsk: () => true,
  looking: name => `${name} is looking at the run…`,
  empty: 'Ask what the driver makes of this run, including the workers it opened.',
  gone: 'Nothing was asked about this run.',
  disclosure: 'The driver’s AI provider gets your question with the bug, the turns and the worker terminals.',
  unavailable: 'This run can no longer be asked about.',
};

afterEach(() => { cleanup(); });

describe('Defect fix driver dialog', () => {
  it('uses the driver dialog for the whole run, with the question and a reply', async () => {
    const onReply = vi.fn(async () => {});
    render(<DriverPanel title="Save button" record={{ driver, turns, turnsError: null }} stale={null} stopping={false} busy={false}
      run={{ workers, reviewAccepted: false }} chat={chat} onReply={onReply} onStop={vi.fn()} onDriveAgain={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Driver — Save button' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Record' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Chat' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch off' })).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Workers' }).textContent).toContain('investigator');
    expect(screen.getByTestId('driver-message').textContent).toBe('Which save button?');
    expect(screen.getByRole('heading', { name: 'Why it matters' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Answer in terminal' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: 'The settings form.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(onReply).toHaveBeenCalledWith(driver, 2, 'The settings form.'));
    fireEvent.click(screen.getByRole('radio', { name: 'Chat' }));
    await waitFor(() => expect(screen.getByText(/including the workers it opened/)).toBeTruthy());
  });

  it('shows a reply box when the block is a gate message', async () => {
    const onReply = vi.fn(async () => {});
    const message = 'Ship waits for the reviewer to accept the fix';
    const reason = 'The investigator is open and ready. Establish the actual symptom and verify its cause before opening the fixer.';
    const blocked = { ...driver, message, promptsSent: 0, questionSeq: 2 };
    render(<DriverPanel title="Save button" record={{ driver: blocked, turns: [
      turns[0],
      { seq: 2, action: 'ask_owner', role: null, prompt: null, message, reason, status: 'applied' },
    ], turnsError: null }} stale={null} stopping={false} busy={false}
      run={{ workers, reviewAccepted: false }} chat={chat} onReply={onReply} onStop={vi.fn()} onDriveAgain={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('driver-state').textContent).toBe('Needs you');
    expect(screen.getByTestId('driver-message').textContent).toBe(message);
    expect(screen.getByText(reason)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: 'Keep investigating. Do not ship.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(onReply).toHaveBeenCalledWith(blocked, 2, 'Keep investigating. Do not ship.'));
  });
});
