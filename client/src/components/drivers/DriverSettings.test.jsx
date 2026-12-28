import React, { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_ID, agentRow, driverBackend, problem, uuid } from '../../utils/__tests__/driverFixture.js';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast }) }));
import DriverSettings from './DriverSettings.jsx';

const CLAUDE = uuid(20);
const SETTINGS = '/api/terminal-driver-settings';
let backend;
const agent = () => screen.getByRole('combobox', { name: 'Default driver agent' });
const effort = () => screen.getByRole('combobox', { name: 'Default driver effort' });
const cap = () => screen.getByRole('spinbutton', { name: 'Prompt limit' });
const options = select => [...select.options].map(option => option.textContent);

async function show({ active = true } = {}) {
  const ref = createRef();
  const onStateChange = vi.fn();
  const view = render(<DriverSettings ref={ref} onStateChange={onStateChange} active={active} />);
  if (active) await waitFor(() => expect(onStateChange.mock.lastCall[0].busy).toBe(false));
  return { ref, state: () => onStateChange.mock.lastCall[0], again: next => view.rerender(<DriverSettings ref={ref} onStateChange={onStateChange} active={next} />) };
}
const change = (control, value) => fireEvent.change(control, { target: { value } });

beforeEach(() => {
  backend = driverBackend();
  backend.agents = [agentRow(), agentRow({ id: CLAUDE, name: 'Builder', launchCommand: 'command claude' })];
  backend.settings = { agentId: AGENT_ID, effort: 'high', promptCap: 15 };
  vi.stubGlobal('fetch', backend.fetch);
  showToast.mockReset();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('5.3 driver settings', () => {
  it('shows what is saved, with only the agents that can drive', async () => {
    backend.agents.push(
      agentRow({ id: uuid(21), name: 'Cursor', launchCommand: 'command agent --model gpt-5.6-sol-high' }),
      agentRow({ id: uuid(22), name: 'Custom', launchCommand: './my-agent' }),
      agentRow({ id: uuid(23), name: 'Fixed effort', launchCommand: 'command claude --effort high' }),
    );
    const { state } = await show();
    expect([agent().value, effort().value, cap().value]).toEqual([AGENT_ID, 'high', '15']);
    expect(options(agent())).toEqual(['No default agent', 'Builder — Claude Code · CLI default', 'Reviewer — Codex · gpt-6-sol']);
    expect(options(effort())).toEqual(['CLI default', 'low', 'medium', 'high', 'xhigh']);
    expect(state()).toEqual({ dirty: false, busy: false, valid: true });
  });

  it('allows no default agent and then no effort', async () => {
    const { state, ref } = await show();
    change(agent(), '');
    expect([effort().value, effort().disabled, state()]).toEqual(['', true, { dirty: true, busy: false, valid: true }]);
    await act(async () => { expect(await ref.current.save()).toBe(true); });
    expect(backend.sent('PUT')).toEqual([['PUT', SETTINGS, { agentId: '', effort: null, promptCap: 15 }]]);
  });

  it('clears the effort when the agent changes and offers what the new one takes', async () => {
    await show();
    change(agent(), CLAUDE);
    expect(effort().value).toBe('');
    expect(options(effort())).toEqual(['CLI default', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it.each(['0', '51', '1.5', '', '-3', '1e1'])('refuses the limit %j without sending it', async value => {
    const { state, ref } = await show();
    change(cap(), value);
    expect(state()).toMatchObject({ dirty: true, valid: false });
    expect(screen.getByRole('alert').textContent).toBe('Use a whole number 1–50');
    await act(async () => { expect(await ref.current.save()).toBe(false); });
    expect(backend.sent('PUT')).toEqual([]);
  });
  it.each(['1', '50'])('accepts the limit %s', async value => {
    const { state } = await show();
    change(cap(), value);
    expect(state()).toMatchObject({ dirty: true, valid: true });
  });

  it('saves, shows what the server confirmed and is clean again', async () => {
    const { state, ref } = await show();
    change(cap(), '20');
    await act(async () => { expect(await ref.current.save()).toBe(true); });
    expect([backend.settings.promptCap, state().dirty]).toEqual([20, false]);
    expect(showToast.mock.calls).toEqual([[{ type: 'success', message: 'Driver settings saved' }]]);
  });
  it('sends nothing when nothing changed', async () => {
    const { ref } = await show();
    await act(async () => { expect(await ref.current.save()).toBe(true); });
    expect(backend.sent('PUT')).toEqual([]);
  });
  it('puts everything back on revert', async () => {
    const { state, ref } = await show();
    change(agent(), CLAUDE);
    change(cap(), '99');
    act(() => { ref.current.revert(); });
    expect([agent().value, effort().value, cap().value, state()]).toEqual([AGENT_ID, 'high', '15', { dirty: false, busy: false, valid: true }]);
  });

  it('keeps the edits when a save fails and shows each error by its field', async () => {
    const { state, ref } = await show();
    change(agent(), CLAUDE);
    change(cap(), '20');
    backend.before = call => (call.method === 'PUT' ? problem(400, 'One or more fields failed validation.', {
      path: SETTINGS, errors: [{ field: 'agentId', message: 'Choose a saved agent' }, { field: 'promptCap', message: 'Too many' }],
    }) : undefined);
    await act(async () => { expect(await ref.current.save()).toBe(false); });
    expect([agent().value, cap().value, state().dirty]).toEqual([CLAUDE, '20', true]);
    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual(['Choose a saved agent', 'Too many']);
    expect(showToast.mock.calls).toEqual([[{ type: 'error', message: 'One or more fields failed validation.' }]]);
  });

  it.each([
    ['was deleted', () => { backend.agents = backend.agents.slice(1); }, 'The saved default agent no longer exists. Choose another one or none.'],
    ['can no longer drive', () => { backend.agents[0].launchCommand = './my-agent'; }, 'Reviewer can no longer drive a terminal. Choose another one or none.'],
    ['no longer takes the effort', () => { backend.agents[0].launchCommand = 'command codex'; backend.settings.effort = 'max'; }, 'Reviewer does not take the effort max. Choose the agent again.'],
  ])('shows a default agent that %s as unavailable until it is replaced', async (_name, change_, reason) => {
    change_();
    const { state, ref } = await show();
    expect([state(), agent().value]).toEqual([{ dirty: false, busy: false, valid: false }, 'unavailable']);
    expect(screen.getByRole('alert').textContent).toBe(reason);
    expect(options(agent())).toContain('Unavailable agent');
    // Another edit does not repair it.
    change(cap(), '20');
    await act(async () => { expect(await ref.current.save()).toBe(false); });
    expect(backend.sent('PUT')).toEqual([]);
    change(agent(), '');
    expect([state().valid, screen.queryByRole('alert')]).toEqual([true, null]);
    act(() => { ref.current.revert(); });
    expect(agent().value).toBe('unavailable');
  });

  it('substitutes no defaults when loading fails, and loads again when asked', async () => {
    backend.before = () => problem(500, 'The request could not be completed', { path: SETTINGS });
    const { state, ref } = await show();
    expect([state(), agent().disabled, cap().disabled, cap().value]).toEqual([{ dirty: false, busy: false, valid: false }, true, true, '']);
    expect(screen.getByRole('alert').textContent).toContain('The request could not be completed');
    expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The request could not be completed' });
    await act(async () => { expect(await ref.current.save()).toBe(true); });
    expect(backend.sent('PUT')).toEqual([]);
    backend.before = () => undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(cap().value).toBe('15'));
  });

  it('reads the agents again when it is shown again, and keeps the edits', async () => {
    const { again, state } = await show();
    change(agent(), CLAUDE);
    change(cap(), '20');
    again(false);
    backend.agents = [backend.agents[0]];
    again(true);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The saved default agent no longer exists. Choose another one or none.'));
    expect([cap().value, state()]).toEqual(['20', { dirty: true, busy: false, valid: false }]);
  });
  it('reads nothing while it is hidden', async () => {
    await show({ active: false });
    expect(backend.calls).toEqual([]);
  });
});

it('permits only one save in the same render', async () => {
  const { ref } = await show();
  change(cap(), '20');
  await act(async () => {
    const results = await Promise.all([ref.current.save(), ref.current.save()]);
    expect(backend.sent('PUT')).toHaveLength(1);
    expect(results).toEqual([true, false]);
  });
});

it('refreshes clean settings on reopening and preserves unsaved edits', async () => {
  const { again, state } = await show();
  again(false);
  backend.settings = { ...backend.settings, promptCap: 21 };
  again(true);
  await waitFor(() => expect(state().busy).toBe(false));
  expect(cap().value).toBe('21');
  change(cap(), '22');
  again(false);
  backend.settings = { ...backend.settings, promptCap: 23 };
  again(true);
  await waitFor(() => expect(state().busy).toBe(false));
  expect(cap().value).toBe('22');
  expect(state().dirty).toBe(true);
});

it.each(['GET', 'PUT'])('locks edits during a pending settings %s', async method => {
  const { ref, again, state } = await show();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  backend.before = call => call.method === method && call.url === SETTINGS ? pending : undefined;
  let saving;
  if (method === 'GET') {
    again(false);
    backend.settings = { ...backend.settings, promptCap: 23 };
    again(true);
  } else {
    change(cap(), '23');
    act(() => { saving = ref.current.save(); });
  }
  expect(state().busy).toBe(true);
  const disabled = [agent(), effort(), cap()].map(field => field.disabled);
  await act(async () => { release(); await saving; });
  await waitFor(() => expect(state().busy).toBe(false));
  expect(disabled).toEqual([true, true, true]);
  expect(cap().value).toBe('23');
  expect(cap().disabled).toBe(false);
});

it('keeps the form locked when reopening finishes before a pending save', async () => {
  const { ref, again, state } = await show();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  backend.before = call => call.method === 'PUT' ? pending : undefined;
  change(cap(), '23');
  let saving;
  act(() => { saving = ref.current.save(); });
  again(false);
  await act(async () => { again(true); });
  const locked = [state().busy, cap().disabled];
  await act(async () => { release(); await saving; });
  expect(locked).toEqual([true, true]);
  expect(state().busy).toBe(false);
  expect(cap().value).toBe('23');
});
