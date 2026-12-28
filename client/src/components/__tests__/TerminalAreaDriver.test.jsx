import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRIVER_ID, TARGET, blockedRow, driverBackend, driverRow, problem, stoppedRow, uuid } from '../../utils/__tests__/driverFixture.js';

const mocks = vi.hoisted(() => ({ showToast: vi.fn(), focused: [] }));
vi.mock('../Terminal', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return { default: forwardRef(function TerminalStub({ sessionId }, ref) { useImperativeHandle(ref, () => ({ focus: () => mocks.focused.push(sessionId) })); return null; }) };
});
vi.mock('../PaneDivider', () => ({ default: () => null }));
vi.mock('../TerminalInspector', () => ({ default: () => null }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast: mocks.showToast }) }));
import TerminalArea from '../TerminalArea.jsx';
import { useTerminalDrivers } from '../../hooks/useTerminalDrivers.js';

const SECOND = 'cd'.repeat(32);
const session = (sessionId, over = {}) => ({ sessionId, cwd: '/srv/demo', alive: true, executionStatus: 'running', lastOutputAt: new Date().toISOString(), ...over });
const projects = { demo: { name: 'demo', path: '/srv/demo' }, other: { name: 'other', path: '/srv/other' } };
let backend;
let live;

/** App's part: the hook lives above the project, so switching projects does not end it. */
function Page({ project = 'demo' }) {
  const titles = { 'demo-1': { title: 'Parser fix' } };
  const drivers = useTerminalDrivers(mocks.showToast, titles);
  return <TerminalArea project={projects[project]} sessionStatus={live} sessionTitles={titles} waitingSessionIds={new Set()} drivers={drivers} />;
}
async function show(tabs = 2) {
  const view = render(<Page />);
  await waitFor(() => expect(screen.getAllByTestId('terminal-tab').length).toBe(tabs));
  // The tabs can be seen before the effects that choose the active one have run.
  await act(async () => {});
  fireEvent.click(tab('demo-1'));
  return view;
}
const driverButton = id => card(id).querySelector('[aria-label^="Driver for "]');
const card = id => document.querySelector(`[data-testid="terminal-pane-card"][data-session-id="${id}"]`);
const tab = id => document.querySelector(`[data-testid="terminal-tab"][data-session-id="${id}"]`);
const click = async element => { await act(async () => { fireEvent.click(element); }); };
const dialog = name => screen.findByRole('dialog', { name });
const toasts = () => mocks.showToast.mock.calls.map(([toast]) => toast.message);
const split = () => localStorage.setItem('codedeck-layout-demo', JSON.stringify({
  tabs: [{ id: 't1', label: 'demo-1', panes: [{ id: 'p1', sessionId: 'demo-1', widthFraction: 0.5 }, { id: 'p2', sessionId: 'demo-2', widthFraction: 0.5 }] }], activeTabId: 't1',
}));

beforeEach(() => {
  localStorage.clear();
  mocks.showToast.mockReset();
  mocks.focused.length = 0;
  live = [session('demo-1'), session('demo-2'), session('other-1', { cwd: '/srv/other' })];
  backend = driverBackend();
  backend.targets.set('demo-2', SECOND);
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (url === '/api/health') return { ok: true, json: async () => ({ terminalCreationAllowed: true }) };
    if (url === '/api/sessions') return { ok: true, json: async () => live };
    if (url.startsWith('/api/terminal/')) return { ok: true, json: async () => ({}) };
    return backend.fetch(url, options);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('5.6 the button and the tab', () => {
  it('does not take over a shortcut while typing a driver reply', async () => {
    await show();
    render(<div data-driver-reply=""><textarea aria-label="Your reply" /></div>);
    const input = screen.getByRole('textbox', { name: 'Your reply' });
    expect(fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, shiftKey: true })).toBe(true);
    expect(card('demo-1').dataset.maximized).not.toBe('true');
  });

  it('stands beside Maximize in every pane and names its terminal', async () => {
    split();
    await show(1);
    for (const id of ['demo-1', 'demo-2']) {
      const names = within(card(id)).getAllByRole('button').map(button => button.getAttribute('aria-label'));
      expect(names[names.indexOf(`Maximize terminal ${id}`) - 1]).toBe(`Driver for ${id}`);
    }
    expect(screen.queryByTestId('terminal-tab-driver')).toBeNull();
  });
  it('stays in a maximized pane, where the dialog lies above it', async () => {
    split();
    await show(1);
    await click(screen.getByRole('button', { name: 'Maximize terminal demo-1' }));
    expect(card('demo-1').dataset.maximized).toBe('true');
    await click(driverButton('demo-1'));
    await dialog('Drive this terminal');
    expect(card('demo-1').contains(screen.getByRole('dialog'))).toBe(false);
  });
  it('shows the count and an icon on the tab of a driven pane only', async () => {
    backend.drivers = [driverRow({ sessionId: 'demo-2', promptsSent: 3 })];
    await show();
    await waitFor(() => expect(driverButton('demo-2').textContent).toBe('3/15'));
    expect(driverButton('demo-2').getAttribute('aria-label')).toBe('Driver for demo-2: on, 3 of 15 prompts');
    expect([driverButton('demo-1').textContent, driverButton('demo-1').dataset.driving, driverButton('demo-2').dataset.driving]).toEqual(['', 'false', 'true']);
    expect([within(tab('demo-1')).queryByTestId('terminal-tab-driver'), within(tab('demo-2')).queryByTestId('terminal-tab-driver') !== null]).toEqual([null, true]);
  });
  it.each([
    ['delivery', 'Input could not be confirmed. Inspect the terminal before continuing.', 'Delivery issue'],
    ['paused', 'The terminal changed during three consecutive decisions.', 'Paused'],
  ])('distinguishes a %s interruption from an owner decision on the pane and tab', async (attention, message, label) => {
    backend.drivers = [blockedRow({ message })];
    await show();
    const icon = await within(tab('demo-1')).findByTestId('terminal-tab-driver');
    const button = driverButton('demo-1');
    expect(button.textContent).toBe(label);
    expect(button.dataset.attention).toBe(attention);
    expect(button.title).toBe(`Driver for demo-1: ${label.toLowerCase()}, 2 of 15 prompts`);
    expect(button.getAttribute('aria-label')).toBe(button.title);
    expect(icon.dataset.attention).toBe(attention);
    expect(icon.getAttribute('aria-label')).toBe(`Driver ${label.toLowerCase()}:`);
    expect(icon.title).toBe(`Driver ${label.toLowerCase()}`);
  });
  it('keeps the decision visible alongside a delivery issue in a split tab', async () => {
    split();
    backend.drivers = [
      blockedRow({ message: 'Input could not be confirmed. Inspect the terminal before continuing.' }),
      blockedRow({ id: uuid(3), sessionId: 'demo-2' }),
    ];
    await show(1);
    const icon = await screen.findByTestId('terminal-tab-driver');
    expect(icon.dataset.attention).toBe('decision');
    expect(icon.title).toBe('Driver needs you in 1 of 2 terminals · Delivery issue in 1 of 2 terminals');
    expect(icon.getAttribute('aria-label')).toBe(icon.title);
    expect(driverButton('demo-1').textContent).toBe('Delivery issue');
    expect(driverButton('demo-2').textContent).toBe('Needs you');
  });
  it('turns amber and says that it needs the owner while the driver asks a question, on the pane and its tab only', async () => {
    backend.drivers = [driverRow({ sessionId: 'demo-2', promptsSent: 3 }), driverRow({ id: uuid(3), sessionId: 'demo-1' })];
    await show();
    await waitFor(() => expect(driverButton('demo-2').textContent).toBe('3/15'));
    backend.block(DRIVER_ID);
    await waitFor(() => expect(driverButton('demo-2').textContent).toBe('Needs you'), { timeout: 5_000 });
    expect([driverButton('demo-2').getAttribute('aria-label'), driverButton('demo-2').dataset.driving, driverButton('demo-2').dataset.blocked]).toEqual(['Driver for demo-2: needs you, 3 of 15 prompts', 'true', 'true']);
    const icon = id => within(tab(id)).getByTestId('terminal-tab-driver');
    expect([icon('demo-2').getAttribute('aria-label'), icon('demo-2').dataset.blocked]).toEqual(['Driver needs you:', 'true']);
    expect([icon('demo-1').getAttribute('aria-label'), icon('demo-1').dataset.blocked, driverButton('demo-1').dataset.blocked]).toEqual(['Driver on:', 'false', 'false']);
    expect(toasts()).toEqual(['Driver needs you: demo-2']);
    backend.goOn(DRIVER_ID);
    await waitFor(() => expect(driverButton('demo-2').textContent).toBe('3/15'), { timeout: 5_000 });
    expect(icon('demo-2').dataset.blocked).toBe('false');
  }, 15_000);
  it('opens the question of a blocked driver from its button', async () => {
    backend.drivers = [blockedRow()];
    await show();
    await click(driverButton('demo-1'));
    await dialog('Driver — Parser fix');
    expect([screen.getByTestId('driver-state').textContent, screen.getByTestId('driver-message').textContent]).toEqual(['Blocked: needs you', 'Approve the deploy?']);
  });
  it('marks a tab when only its second pane is driven', async () => {
    split();
    backend.drivers = [driverRow({ sessionId: 'demo-2' })];
    await show(1);
    await waitFor(() => expect(within(tab('demo-1')).getByTestId('terminal-tab-driver')).toBeTruthy());
  });
  it('shows nothing for a terminal that took over the name of a driven one', async () => {
    backend.drivers = [driverRow({ currentTerminal: false })];
    await show();
    await waitFor(() => expect(backend.calls.length).toBeGreaterThan(0));
    expect([driverButton('demo-1').dataset.driving, screen.queryByTestId('terminal-tab-driver')]).toEqual(['false', null]);
  });
  it('says when the last read of the drivers failed', async () => {
    backend.before = () => problem(503, 'Driver records are busy. Try again');
    await show();
    expect((await screen.findByText('Driver status may be out of date: Driver records are busy. Try again')).getAttribute('role')).toBe('status');
  });
});

describe('5.6 opening', () => {
  it('starts a driver and shows it at once', async () => {
    backend.settings = { agentId: backend.agents[0].id, effort: null, promptCap: 15 };
    await show();
    await click(driverButton('demo-1'));
    const start = await dialog('Drive this terminal');
    expect(within(start).getByText('Parser fix')).toBeTruthy();
    await screen.findByText('Stops after 15 prompts.');
    fireEvent.change(screen.getByRole('textbox', { name: 'Objective' }), { target: { value: 'Find the cause' } });
    await click(screen.getByRole('button', { name: 'Start driver' }));
    expect(backend.sent('POST')[0][2]).toMatchObject({ sessionId: 'demo-1', target: TARGET });
    expect([screen.queryByRole('dialog'), toasts(), driverButton('demo-1').textContent]).toEqual([null, ['Driver on'], '0/15']);
  });
  it('uses the target of the pane it was clicked in', async () => {
    split();
    backend.settings = { agentId: backend.agents[0].id, effort: null, promptCap: 15 };
    await show(1);
    await click(driverButton('demo-2'));
    await screen.findByText('Stops after 15 prompts.');
    fireEvent.change(screen.getByRole('textbox', { name: 'Objective' }), { target: { value: 'Find the cause' } });
    await click(screen.getByRole('button', { name: 'Start driver' }));
    expect(backend.sent('POST')[0][2]).toMatchObject({ sessionId: 'demo-2', target: SECOND });
  });
  it('opens the panel of an active driver and switches it off', async () => {
    backend.drivers = [driverRow()];
    await show();
    await click(driverButton('demo-1'));
    await dialog('Driver — Parser fix');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    await click(screen.getByRole('button', { name: 'Switch off' }));
    await waitFor(() => expect(screen.getByTestId('driver-state').textContent).toBe('Stopped: Switched off'));
    expect([toasts(), driverButton('demo-1').dataset.driving]).toEqual([['Driver off'], 'false']);
  });
  it('opens the stopped record of a terminal this page never saw driven', async () => {
    backend.drivers = [stoppedRow({ stopReason: 'needs_owner', message: 'Approve the deploy?' })];
    backend.turns.set(DRIVER_ID, [1, 2].map(seq => ({ seq, action: 'prompt', prompt: `Question ${seq}`, message: null, reason: 'Why', status: 'sent', createdAt: `2026-12-24T10:00:0${seq}.000Z` }))
      .concat({ seq: 3, action: 'ask_owner', prompt: null, message: null, reason: 'It needs you', status: 'applied', createdAt: '2026-12-24T10:00:03.000Z' }));
    await show();
    await click(driverButton('demo-1'));
    await dialog('Driver — Parser fix');
    expect(screen.getByTestId('driver-message').textContent).toBe('Approve the deploy?');
    expect(toasts()).toEqual([]);
  });
  it('never offers the objective or turns of an earlier terminal with the same name', async () => {
    backend.drivers = [stoppedRow({ objective: 'Old goal', currentTerminal: false })];
    await show();
    await click(driverButton('demo-1'));
    await dialog('Drive this terminal');
    expect(screen.getByRole('textbox', { name: 'Objective' }).value).toBe('');
  });
  it.each([
    ['a failed lookup', () => { backend.before = call => (call.url.includes('size=1&') || call.url.endsWith('size=1') ? problem(503, 'The terminals could not be read') : undefined); }, 'The terminals could not be read'],
    ['a terminal that is not running', () => { backend.targets.clear(); }, 'This terminal is not running. Open it again before you drive it.'],
    ['a remote terminal', () => { backend.targets.clear(); live[0] = session('demo-1', { host: 'ops' }); }, 'Remote terminals cannot be driven'],
  ])('shows why there is no Start after %s', async (_name, arrange, message) => {
    arrange();
    backend.settings = { agentId: backend.agents[0].id, effort: null, promptCap: 15 };
    await show();
    await click(driverButton('demo-1'));
    await dialog('Drive this terminal');
    await screen.findByText('Stops after 15 prompts.');
    fireEvent.change(screen.getByRole('textbox', { name: 'Objective' }), { target: { value: 'Find the cause' } });
    expect([screen.getByRole('alert').textContent, screen.getByRole('button', { name: 'Start driver' }).disabled]).toEqual([message, true]);
  });
  it('does one lookup for two clicks and opens nothing after a project switch', async () => {
    const view = await show();
    let answer;
    backend.before = call => (call.url.includes('sessionId=demo-1') ? new Promise(resolve => { answer = resolve; }) : undefined);
    await click(driverButton('demo-1'));
    expect(driverButton('demo-1').disabled).toBe(true);
    await click(driverButton('demo-1'));
    expect(backend.calls.filter(call => call.url.includes('sessionId=demo-1'))).toHaveLength(1);
    view.rerender(<Page project="other" />);
    await act(async () => { answer(undefined); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('closes an open panel on a project switch and keeps the driver known', async () => {
    backend.drivers = [driverRow()];
    const view = await show();
    await click(driverButton('demo-1'));
    await dialog('Driver — Parser fix');
    view.rerender(<Page project="other" />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    view.rerender(<Page />);
    await waitFor(() => expect(driverButton('demo-1').textContent).toBe('2/15'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('5.6 Drive again', () => {
  const openStopped = async () => {
    backend.drivers = [stoppedRow({ objective: 'Old goal', promptsSent: 0 })];
    await show();
    await click(driverButton('demo-1'));
    await dialog('Driver — Parser fix');
  };
  const again = () => click(screen.getByRole('button', { name: 'Drive again' }));

  it('shows the record failure without offering Start for a running driver', async () => {
    backend.drivers = [driverRow()];
    await show();
    backend.before = call => call.url.endsWith(DRIVER_ID)
      ? problem(503, 'Record unavailable', { path: call.url }) : undefined;
    await click(driverButton('demo-1'));
    expect(toasts()).toEqual(['Record unavailable']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('discards a pending Drive again lookup when the record disappears', async () => {
    await openStopped();
    let release;
    backend.before = call => call.url.includes('size=1&') || call.url.endsWith('size=1')
      ? new Promise(resolve => { release = resolve; }) : undefined;
    await again();
    backend.change(DRIVER_ID, { currentTerminal: false });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 3500 });
    backend.drivers = [];
    await act(async () => release());
    expect(toasts()).toEqual(['The terminal changed. Open Driver again']);
  });

  it('opens a Start with what the record had', async () => {
    await openStopped();
    await again();
    await dialog('Drive this terminal');
    expect([screen.getByRole('textbox', { name: 'Objective' }).value, screen.queryByRole('dialog', { name: /^Driver —/ })]).toEqual(['Old goal', null]);
    await screen.findByText('Stops after 15 prompts.');
    await click(screen.getByRole('button', { name: 'Start driver' }));
    expect(backend.sent('POST')[0][2]).toMatchObject({ objective: 'Old goal', effort: 'high', target: TARGET });
  });
  it('refuses when the record on screen is no longer the latest', async () => {
    await openStopped();
    backend.drivers = [stoppedRow({ id: uuid(9), promptsSent: 0 }), ...backend.drivers];
    await again();
    expect([toasts(), screen.queryByRole('dialog')]).toEqual([['This record is no longer the latest. Open Driver again'], null]);
  });
  it('keeps the panel when the lookup fails', async () => {
    await openStopped();
    backend.before = () => problem(503, 'The terminals could not be read');
    await again();
    expect([toasts(), screen.getByRole('dialog').getAttribute('aria-label')]).toEqual([['The terminals could not be read'], 'Driver — Parser fix']);
  });
});

describe('5.6 focus', () => {
  it('gives the keyboard back to the terminal of the pane on close', async () => {
    split();
    backend.drivers = [driverRow({ sessionId: 'demo-2' })];
    await show(1);
    await waitFor(() => expect(driverButton('demo-2').dataset.driving).toBe('true'));
    mocks.focused.length = 0;
    await click(driverButton('demo-2'));
    const panel = await dialog('Driver — demo-2');
    expect([panel.contains(document.activeElement), mocks.focused]).toEqual([true, []]);
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.focused).toEqual(['demo-2']);
  });
  it('does the same after Cancel in the Start dialog', async () => {
    await show();
    await click(driverButton('demo-1'));
    await dialog('Drive this terminal');
    mocks.focused.length = 0;
    await click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.focused).toEqual(['demo-1']);
  });
  it('keeps the shortcuts of the terminals away while a dialog is open', async () => {
    await show();
    await click(driverButton('demo-1'));
    await dialog('Drive this terminal');
    fireEvent.keyDown(document.activeElement, { key: 'x', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(document.activeElement, { key: 'Enter', ctrlKey: true, shiftKey: true });
    expect([screen.getAllByTestId('terminal-tab').length, document.querySelector('[data-maximized="true"]')]).toEqual([2, null]);
  });
});
