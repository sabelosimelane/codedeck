import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTerminalDrivers } from '../../hooks/useTerminalDrivers.js';
import { AGENT_ID, DRIVER_ID, TARGET, agentRow, driverBackend, driverRow, problem, stoppedRow, uuid } from '../../utils/__tests__/driverFixture.js';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast }) }));
import StartDriverDialog from './StartDriverDialog.jsx';

const CLAUDE = uuid(20);
const DISCLOSURE = 'The selected provider receives your objective, earlier prompts and reasons, and redacted terminal text. Prompts go directly to this agent. Switch off before taking over. Records stay on this instance after the tab closes.';
let backend;
const objective = () => screen.getByRole('textbox', { name: 'Objective' });
const agent = () => screen.getByRole('combobox', { name: 'Driver agent' });
const effort = () => screen.getByRole('combobox', { name: 'Driver effort' });
const startButton = () => screen.getByRole('button', { name: /^Start/ });
const change = (control, value) => fireEvent.change(control, { target: { value } });
const alerts = () => screen.queryAllByRole('alert').map(alert => alert.textContent);
const starts = () => backend.sent('POST');

async function open(props = {}) {
  const on = { onStarted: vi.fn(), onFound: vi.fn(), onClose: vi.fn() };
  const { result } = renderHook(() => useTerminalDrivers(showToast));
  const view = render(<StartDriverDialog sessionId="demo-1" title="Parser fix" target={TARGET} latestId={null} lookup={result.current.lookup} {...on} {...props} />);
  await waitFor(() => expect(screen.queryByText('Reading the saved agents…')).toBeNull());
  return { ...on, ...view, result };
}
async function submit() { await act(async () => { fireEvent.click(startButton()); }); }

beforeEach(() => {
  backend = driverBackend();
  backend.agents = [agentRow(), agentRow({ id: CLAUDE, name: 'Builder', launchCommand: 'command claude' }), agentRow({ id: uuid(21), name: 'Custom', launchCommand: './my-agent' })];
  backend.settings = { agentId: AGENT_ID, effort: 'high', promptCap: 12 };
  vi.stubGlobal('fetch', backend.fetch);
  showToast.mockReset();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('5.4 a first Start', () => {
  it('shows the defaults, the limit, the disclosure and an empty objective', async () => {
    await open();
    expect([objective().value, agent().value, effort().value]).toEqual(['', AGENT_ID, 'high']);
    expect(objective().placeholder).toBe('What are we after, and where does it end? For example, find the cause, fix it, verify the fix, then deploy.');
    expect([...agent().options].map(option => option.textContent)).toEqual(['Choose an agent', 'Builder — Claude Code · CLI default', 'Reviewer — Codex · gpt-6-sol']);
    expect(effort().options[0].textContent).toBe('CLI default');
    expect(screen.getByText('Stops after 12 prompts.')).toBeTruthy();
    expect(screen.getByText(DISCLOSURE)).toBeTruthy();
    expect(screen.getByText(/ask before high-stakes actions.*deployments.*payments.*model can miss a risk/i)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
  });

  it('counts the objective as the server does and refuses what the server would', async () => {
    await open();
    const cases = [
      ['', '0 / 2,000', true, []], ['   ', '0 / 2,000', true, []], [' ab ', '2 / 2,000', false, []], ['x'.repeat(2000), '2,000 / 2,000', false, []],
      ['x'.repeat(2001), '2,001 / 2,000', true, ['Use 1–2000 characters']], ['😀', '2 / 2,000', false, []], ['a\tb\nc', '5 / 2,000', false, []],
      ['a\u0007', '2 / 2,000', true, ['Remove control characters']],
    ];
    for (const [text, counter, disabled, shown] of cases) {
      change(objective(), text);
      expect([screen.getByText(/ \/ 2,000$/).textContent, startButton().disabled, alerts()]).toEqual([counter, disabled, shown]);
    }
  });

  it('sends exactly what is shown, once, and hands over the new driver', async () => {
    const { onStarted } = await open();
    change(objective(), 'Find the cause');
    let answer;
    backend.before = call => (call.method === 'POST' ? new Promise(resolve => { answer = resolve; }) : undefined);
    fireEvent.click(startButton());
    expect(startButton().disabled).toBe(true);
    fireEvent.click(startButton());
    fireEvent.submit(objective().closest('form'));
    await act(async () => { answer(undefined); });
    expect(starts()).toEqual([['POST', '/api/terminal-drivers', { sessionId: 'demo-1', objective: 'Find the cause', agentId: AGENT_ID, effort: 'high', agentRevision: 3, promptCap: 12, target: TARGET }]]);
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onStarted.mock.calls[0][0]).toMatchObject({ sessionId: 'demo-1', state: 'driving', promptsSent: 0 });
  });

  it('sends once when both presses come before the button is drawn as disabled', async () => {
    await open();
    change(objective(), 'Find the cause');
    const form = objective().closest('form');
    await act(async () => { for (let press = 0; press < 2; press += 1) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(starts()).toHaveLength(1);
  });

  it('clears the effort when another agent is chosen', async () => {
    await open();
    change(agent(), CLAUDE);
    expect(effort().value).toBe('');
    change(objective(), 'Find the cause');
    await submit();
    expect(starts()[0][2]).toMatchObject({ agentId: CLAUDE, effort: null });
  });

  it('chooses nobody when there is no default agent', async () => {
    backend.settings = { agentId: '', effort: null, promptCap: 12 };
    await open();
    change(objective(), 'Find the cause');
    expect([agent().value, effort().disabled, startButton().disabled]).toEqual(['', true, true]);
  });

  it.each([
    ['was deleted', () => { backend.agents = backend.agents.slice(1); }, 'The saved agent no longer exists. Choose an agent.'],
    ['cannot drive', () => { backend.agents[0].launchCommand = 'command agent'; }, 'Reviewer can no longer drive a terminal. Choose an agent.'],
    ['does not take the effort', () => { backend.settings.effort = 'max'; }, 'Reviewer does not take the effort max. Choose an agent.'],
  ])('chooses nobody and says why when the default agent %s', async (_name, change_, reason) => {
    change_();
    await open();
    expect([agent().value, alerts()]).toEqual(['', [reason]]);
    change(agent(), CLAUDE);
    expect(alerts()).toEqual([]);
  });

  it('sends the owner to Settings when no saved agent can drive', async () => {
    backend.agents = [backend.agents[2]];
    backend.settings = { agentId: '', effort: null, promptCap: 12 };
    await open();
    expect(screen.getByText(/Add a Claude Code or Codex preset in Settings → Agents/)).toBeTruthy();
    change(objective(), 'Find the cause');
    expect(startButton().disabled).toBe(true);
  });

  it('stays closed to a Start while it loads and when loading fails', async () => {
    let answer;
    backend.before = () => new Promise(resolve => { answer = () => resolve(problem(503, 'Driver records are busy. Try again', { path: '/api/terminal-driver-settings' })); });
    const on = { onStarted: vi.fn(), onFound: vi.fn(), onClose: vi.fn() };
    const { result } = renderHook(() => useTerminalDrivers(showToast));
    render(<StartDriverDialog sessionId="demo-1" title="Parser fix" target={TARGET} latestId={null} lookup={result.current.lookup} {...on} />);
    expect(screen.getByText('Reading the saved agents…')).toBeTruthy();
    change(objective(), 'Find the cause');
    expect(startButton().disabled).toBe(true);
    await waitFor(() => expect(answer).toBeTruthy());
    cleanup();
    backend.before = call => (call.url.includes('settings') ? problem(503, 'Driver records are busy. Try again', { path: call.url }) : undefined);
    await open();
    change(objective(), 'Find the cause');
    expect([startButton().disabled, alerts()]).toEqual([true, ['Driver records are busy. Try again']]);
    backend.before = () => undefined;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect([startButton().disabled, objective().value]).toEqual([false, 'Find the cause']);
  });

  it('shows why a terminal has no target and offers no Start', async () => {
    await open({ target: null, refusal: 'This terminal is not running' });
    change(objective(), 'Find the cause');
    expect([startButton().disabled, alerts()]).toEqual([true, ['This terminal is not running']]);
  });
});

describe('5.4 Drive again', () => {
  const previous = stoppedRow({ objective: 'Old goal', effort: 'low' });
  it('takes the objective, agent and effort of the record', async () => {
    await open({ previous, latestId: DRIVER_ID });
    expect([objective().value, agent().value, effort().value]).toEqual(['Old goal', AGENT_ID, 'low']);
  });
  it.each([
    ['was deleted', () => { backend.agents = backend.agents.slice(1); }, 'The saved agent no longer exists. Choose an agent.'],
    ['was changed', () => { backend.agents[0].revision = 4; }, 'Reviewer was changed since that driver. Choose an agent.'],
    ['cannot drive now', () => { backend.agents[0].launchCommand = './mine'; }, 'Reviewer can no longer drive a terminal. Choose an agent.'],
  ])('keeps the objective and asks for an agent when it %s', async (_name, change_, reason) => {
    change_();
    await open({ previous, latestId: DRIVER_ID });
    expect([objective().value, agent().value, startButton().disabled, alerts()]).toEqual(['Old goal', '', true, [reason]]);
  });
  it('asks again when the agent does not take the effort now', async () => {
    await open({ previous: stoppedRow({ effort: 'max' }), latestId: DRIVER_ID });
    expect([agent().value, alerts()]).toEqual(['', ['Reviewer does not take the effort max. Choose an agent.']]);
  });
});

describe('5.4 refusals', () => {
  const refuse = answer => { backend.before = call => (call.method === 'POST' ? answer() : undefined); };

  it.each(['deleted', 'ineligible', 'changed provider'])('refreshes saved agents after Start refusal (%s) without resending', async reason => {
    if (reason === 'changed provider') backend.settings = { ...backend.settings, agentId: CLAUDE, effort: 'max' };
    const { onStarted } = await open();
    change(objective(), 'Find the cause');
    if (reason === 'deleted') backend.agents.shift();
    else if (reason === 'ineligible') backend.agents[0].launchCommand = './my-agent';
    else backend.agents[1].launchCommand = 'command codex';
    await submit();
    expect(onStarted).not.toHaveBeenCalled();
    expect(starts()).toHaveLength(1);
    expect(agent().value).toBe('');
    expect(startButton().disabled).toBe(true);
    expect(objective().value).toBe('Find the cause');
    expect(backend.calls.filter(call => call.url.startsWith('/api/pipelines/agents'))).toHaveLength(2);
  });

  it('shows a 400 by its fields and keeps everything', async () => {
    await open();
    change(objective(), 'password=hunter2');
    refuse(() => problem(400, 'One or more fields failed validation.', { errors: [{ field: 'objective', message: 'Remove the secret' }, { field: 'effort', message: 'Not this one' }, { field: 'sessionId', message: 'Unknown terminal' }] }));
    await submit();
    expect(alerts()).toEqual(['Remove the secret', 'Not this one', 'sessionId: Unknown terminal']);
    expect(objective().value).toBe('password=hunter2');
    change(objective(), 'Find the cause');
    expect(alerts()).not.toContain('Remove the secret');
  });

  it.each([[404, 'Terminal not found'], [409, 'A workflow owns this terminal'], [409, 'No verified agent prompt is available']])('toasts a %i, reads the facts again and does not send again', async (status, message) => {
    const { onStarted } = await open();
    change(objective(), 'Find the cause');
    refuse(() => problem(status, message));
    const before = backend.calls.length;
    await submit();
    expect(showToast.mock.calls).toEqual([[{ type: 'error', message }]]);
    expect(backend.calls.slice(before).map(call => [call.method, call.url.split('?')[0]])).toEqual([
      ['POST', '/api/terminal-drivers'], ['GET', '/api/terminal-driver-settings'], ['GET', '/api/pipelines/agents'], ['GET', '/api/terminal-drivers'],
    ]);
    expect([objective().value, alerts(), onStarted.mock.calls.length]).toEqual(['Find the cause', [message], 0]);
  });

  it('does not take over a terminal that replaced the one it was opened for', async () => {
    await open();
    change(objective(), 'Find the cause');
    backend.targets.set('demo-1', 'cd'.repeat(32));
    await submit();
    expect([startButton().disabled, alerts()]).toEqual([true, ['The terminal changed. Reopen Driver']]);
    expect(starts()).toHaveLength(1);
  });

  it('shows a changed limit and asks again for a changed agent', async () => {
    await open();
    change(objective(), 'Find the cause');
    backend.settings = { ...backend.settings, promptCap: 5 };
    backend.agents[0].revision = 4;
    refuse(() => problem(409, 'The saved agent changed. Choose it again'));
    await submit();
    expect(screen.getByText('Stops after 5 prompts.')).toBeTruthy();
    expect([agent().value, startButton().disabled]).toEqual(['', true]);
    expect(alerts()).toContain('Reviewer was changed. Choose an agent.');
    backend.before = () => undefined;
    change(agent(), AGENT_ID);
    await submit();
    expect(starts()[1][2]).toMatchObject({ agentRevision: 4, promptCap: 5 });
  });

  it('opens the driver that somebody else started', async () => {
    const { onFound } = await open();
    change(objective(), 'Find the cause');
    backend.drivers = [driverRow({ objective: 'Something else' })];
    await submit();
    expect(onFound.mock.calls.map(([driver]) => driver.id)).toEqual([DRIVER_ID]);
    expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'This terminal is already driven' });
  });
});

describe('5.4 a lost answer', () => {
  const lose = () => { backend.before = call => (call.method === 'POST' ? Promise.reject(new TypeError('Failed to fetch')) : undefined); };

  it('finds the driver that did start', async () => {
    const { onStarted } = await open({ latestId: uuid(9) });
    change(objective(), 'Find the cause');
    lose();
    backend.drivers = [driverRow({ objective: 'Find the cause', promptCap: 12 }), stoppedRow({ id: uuid(9) })];
    await submit();
    expect(onStarted.mock.calls.map(([driver]) => driver.id)).toEqual([DRIVER_ID]);
    expect(starts()).toHaveLength(1);
  });
  it('allows another Start once it is known that none exists', async () => {
    const { onStarted } = await open({ latestId: uuid(9) });
    change(objective(), 'Find the cause');
    lose();
    backend.drivers = [stoppedRow({ id: uuid(9) })];
    await submit();
    expect([startButton().disabled, alerts(), onStarted.mock.calls.length]).toEqual([false, ['Server unreachable'], 0]);
    expect(starts()).toHaveLength(1);
  });
  it('allows none while nobody knows, until it was checked again', async () => {
    const { onStarted } = await open();
    change(objective(), 'Find the cause');
    backend.before = () => Promise.reject(new TypeError('Failed to fetch'));
    await submit();
    expect([startButton().disabled, alerts()]).toEqual([true, ['Server unreachable']]);
    backend.before = () => undefined;
    backend.drivers = [driverRow({ objective: 'Find the cause', promptCap: 12 })];
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(starts()).toHaveLength(1);
  });
});

describe('5.4 the dialog', () => {
  it('starts in the objective, keeps Tab inside, and closes with Escape and Cancel', async () => {
    const { onClose } = await open();
    expect(document.activeElement).toBe(objective());
    change(objective(), 'Find the cause');
    const first = screen.getByRole('button', { name: 'Close' });
    first.focus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(startButton());
    fireEvent.keyDown(startButton(), { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(objective(), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
  it('aborts the real observer lookup on dialog close while the page remains mounted', async () => {
    const { unmount, result } = await open();
    change(objective(), 'Find the cause');
    const fetch = vi.fn(backend.fetch);
    vi.stubGlobal('fetch', fetch);
    let finish;
    backend.before = call => {
      if (call.method === 'POST') return problem(409, 'Already driven');
      if (call.url.startsWith('/api/terminal-drivers?')) return new Promise(resolve => { finish = resolve; });
    };
    await submit();
    const [, { signal }] = fetch.mock.calls.find(([url]) => url.startsWith('/api/terminal-drivers?'));
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    backend.drivers = [driverRow()];
    await act(async () => finish());
    expect(result.current.activeBySession.size).toBe(0);
  });

  it('reads nothing more after it was closed', async () => {
    const { unmount, onStarted } = await open();
    change(objective(), 'Find the cause');
    let answer;
    backend.before = call => (call.method === 'POST' ? new Promise(resolve => { answer = resolve; }) : undefined);
    fireEvent.click(startButton());
    unmount();
    await act(async () => { answer(problem(409, 'This terminal is closing')); });
    expect([showToast.mock.calls.length, onStarted.mock.calls.length, backend.calls.at(-1).method]).toEqual([0, 0, 'POST']);
  });
});
