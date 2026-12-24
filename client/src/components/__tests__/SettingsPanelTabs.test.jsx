import React, { forwardRef, useEffect, useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { showToast, namingSave, namingRevert } = vi.hoisted(() => ({
  showToast: vi.fn(),
  namingSave: vi.fn(async () => true),
  namingRevert: vi.fn(),
}));

vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast }) }));
vi.mock('../DirectoryBrowser', () => ({ default: ({ host }) => <div data-testid="picker" data-host={host} /> }));
vi.mock('../HostsSection', () => ({
  default: ({ onDirtyChange }) => (
    <div data-testid="hosts-panel">
      <button type="button" onClick={() => onDirtyChange(true)}>dirty hosts</button>
    </div>
  ),
}));
vi.mock('../pipelines/PipelineSettings', () => ({
  default: ({ onDirtyChange }) => (
    <div data-testid="workflows-panel">
      <button type="button" onClick={() => onDirtyChange(true)}>dirty workflows</button>
    </div>
  ),
}));
vi.mock('../pipelines/AgentSettings', () => ({
  default: ({ onDirtyChange }) => <div data-testid="agents-panel"><button type="button" onClick={() => onDirtyChange(true)}>dirty agents</button></div>,
}));
vi.mock('../SessionNamingSettings', () => ({
  default: forwardRef(function NamingStub({ onStateChange }, ref) {
    useImperativeHandle(ref, () => ({ save: namingSave, revert: namingRevert }));
    useEffect(() => { onStateChange({ dirty: false, busy: false, valid: true }); }, [onStateChange]);
    return (
      <div data-testid="naming-panel">
        <button type="button" onClick={() => onStateChange({ dirty: true, busy: false, valid: true })}>dirty naming</button>
        <button type="button" onClick={() => onStateChange({ dirty: true, busy: false, valid: false })}>invalid naming</button>
      </div>
    );
  }),
}));

import SettingsPanel from '../SettingsPanel';
import { driverBackend, problem } from '../../utils/__tests__/driverFixture.js';

const TAB_NAMES = ['General', 'Session naming', 'Agents', 'Hosts', 'Workflows'];
const PANEL_TEST_IDS = { 'Session naming': 'naming-panel', Agents: 'agents-panel', Hosts: 'hosts-panel', Workflows: 'workflows-panel' };

function panelOf(testId) {
  return screen.getByTestId(testId).closest('[role="tabpanel"]');
}

function selectTab(name) {
  fireEvent.click(screen.getByRole('tab', { name }));
}

async function renderPanel(props = {}) {
  const onClose = vi.fn();
  render(<SettingsPanel onClose={onClose} {...props} />);
  await waitFor(() => expect(screen.getByPlaceholderText('code -r').value).toBe('cursor -r'));
  return { onClose };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url, options) => ({
    ok: true,
    json: async () => (url === '/api/config' && !options ? { defaultPath: '/home/me', editorCommand: 'cursor -r' } : {}),
  })));
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  showToast.mockClear();
  namingSave.mockClear();
  namingRevert.mockClear();
});

describe('SettingsPanel tabs', () => {
  it('shows the five tabs in order with General selected', async () => {
    await renderPanel();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(tab => tab.textContent)).toEqual(TAB_NAMES);
    expect(tabs.map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false', 'false']);
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(tabs[0].id);
  });

  it('is 880 px wide within 90vw and 80vh tall', async () => {
    await renderPanel();
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog.style.width).toBe('880px');
    expect(dialog.style.maxWidth).toBe('90vw');
    expect(dialog.style.height).toBe('80vh');
  });

  it('keeps every panel mounted and shows only the selected one', async () => {
    await renderPanel();
    for (const testId of Object.values(PANEL_TEST_IDS)) expect(panelOf(testId).hidden).toBe(true);
    expect(screen.getByPlaceholderText('code -r').closest('[role="tabpanel"]').hidden).toBe(false);

    for (const [name, testId] of Object.entries(PANEL_TEST_IDS)) {
      selectTab(name);
      expect(screen.getByRole('tab', { name }).getAttribute('aria-selected')).toBe('true');
      expect(panelOf(testId).hidden).toBe(false);
      expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
      // General stays mounted with its loaded values while another tab is shown.
      expect(screen.getByPlaceholderText('code -r').value).toBe('cursor -r');
      expect(screen.getByPlaceholderText('code -r').closest('[role="tabpanel"]').hidden).toBe(true);
    }
  });

  it('shows the Save and Revert footer on General and Session naming only', async () => {
    await renderPanel();
    const footerShown = () => screen.queryByRole('button', { name: 'Save' }) !== null
      && screen.queryByRole('button', { name: 'Revert' }) !== null;
    const footerAbsent = () => screen.queryByRole('button', { name: 'Save' }) === null
      && screen.queryByRole('button', { name: 'Revert' }) === null;

    expect(footerShown()).toBe(true);
    selectTab('Session naming');
    expect(footerShown()).toBe(true);
    selectTab('Agents');
    expect(footerAbsent()).toBe(true);
    selectTab('Hosts');
    expect(footerAbsent()).toBe(true);
    selectTab('Workflows');
    expect(footerAbsent()).toBe(true);
  });

  it('saves naming and config together from the footer on either footer tab', async () => {
    await renderPanel();
    fireEvent.change(screen.getByPlaceholderText('code -r'), { target: { value: 'code -r' } });
    selectTab('Session naming');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Settings saved' }));
    expect(namingSave).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/config/editorCommand', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ value: 'code -r' }),
    }));
  });

  it('says why Save is unavailable when the problem is on the Session naming tab', async () => {
    await renderPanel();
    expect(screen.queryByText('Session naming has incomplete settings')).toBeNull();
    selectTab('Session naming');
    fireEvent.click(screen.getByRole('button', { name: 'invalid naming' }));
    selectTab('General');

    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    expect(screen.getByText('Session naming has incomplete settings')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Session naming' }).getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('tab', { name: 'General' }).getAttribute('aria-invalid')).toBe('false');
  });

  it('closes without asking when nothing is unsaved', async () => {
    const { onClose } = await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(window.confirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['General', () => fireEvent.change(screen.getByPlaceholderText('code -r'), { target: { value: 'vim' } })],
    ['Session naming', () => fireEvent.click(screen.getByRole('button', { name: 'dirty naming' }))],
    ['Hosts', () => fireEvent.click(screen.getByRole('button', { name: 'dirty hosts' }))],
    ['Agents', () => fireEvent.click(screen.getByRole('button', { name: 'dirty agents' }))],
    ['Workflows', () => fireEvent.click(screen.getByRole('button', { name: 'dirty workflows' }))],
  ])('asks before closing with unsaved changes on %s', async (tab, makeDirty) => {
    const { onClose } = await renderPanel();
    selectTab(tab);
    makeDirty();
    selectTab('General');

    window.confirm.mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(window.confirm).toHaveBeenCalledWith('Close settings and discard unsaved changes?');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when a text selection drag ends on the backdrop', async () => {
    const { onClose } = await renderPanel();
    fireEvent.mouseDown(screen.getByPlaceholderText('code -r'));
    fireEvent.click(screen.getByTestId('settings-overlay'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks before closing from the backdrop too', async () => {
    const { onClose } = await renderPanel();
    fireEvent.change(screen.getByPlaceholderText('code -r'), { target: { value: 'vim' } });
    window.confirm.mockReturnValueOnce(false);
    fireEvent.click(screen.getByTestId('settings-overlay'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('settings-overlay'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('locks the path-only default folder preference to the local machine', async () => {
  await renderPanel();
  fireEvent.click(screen.getByTitle('Browse'));
  expect(screen.getByTestId('picker').dataset.host).toBe('local');
});

describe('driver defaults in General', () => {
  let backend;
  const cap = () => screen.getByRole('spinbutton', { name: 'Prompt limit' });
  const button = name => screen.getByRole('button', { name });
  async function renderDriver() {
    backend = driverBackend();
    const others = fetch;
    vi.stubGlobal('fetch', vi.fn((url, options) => (/terminal-driver|pipelines\/agents/.test(url) ? backend.fetch(url, options) : others(url, options))));
    const view = await renderPanel();
    await waitFor(() => expect(cap().value).toBe('15'));
    return view;
  }

  it('sits beside the Project Assistant and not in Session naming', async () => {
    await renderDriver();
    expect(cap().closest('[role="tabpanel"]').getAttribute('aria-labelledby')).toBe('settings-tab-general');
    const labels = [...document.querySelectorAll('#settings-tabpanel-general *')].filter(node => ['Project Assistant', 'Terminal driver'].includes(node.textContent));
    expect(labels.map(node => node.textContent)).toEqual(['Project Assistant', 'Terminal driver']);
  });

  it('shares Save, Revert and the question before closing', async () => {
    const { onClose } = await renderDriver();
    expect([button('Save').disabled, button('Revert').disabled]).toEqual([true, true]);
    fireEvent.change(cap(), { target: { value: '20' } });
    expect([button('Save').disabled, button('Revert').disabled]).toEqual([false, false]);
    window.confirm.mockReturnValueOnce(false);
    fireEvent.click(button('Close settings'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(button('Revert'));
    expect([cap().value, button('Save').disabled]).toEqual(['15', true]);
    fireEvent.change(cap(), { target: { value: '21' } });
    fireEvent.click(button('Save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Settings saved' }));
    expect([backend.settings.promptCap, button('Save').disabled]).toEqual([21, true]);
  });

  it('says why Save is unavailable, also from the other footer tab', async () => {
    await renderDriver();
    fireEvent.change(cap(), { target: { value: '51' } });
    selectTab('Session naming');
    expect(button('Save').disabled).toBe(true);
    expect(screen.getByText('Terminal driver has incomplete settings')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'General' }).getAttribute('aria-invalid')).toBe('true');
  });

  it('keeps the edits and saves nothing else when its own save is refused', async () => {
    await renderDriver();
    fireEvent.change(cap(), { target: { value: '20' } });
    backend.before = call => (call.method === 'PUT' ? problem(503, 'Driver records are busy. Try again', { path: call.url }) : undefined);
    fireEvent.click(button('Save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Driver records are busy. Try again' }));
    await waitFor(() => expect(button('Save').disabled).toBe(false));
    expect(cap().value).toBe('20');
    expect(showToast).not.toHaveBeenCalledWith({ type: 'success', message: 'Settings saved' });
  });

  it('does not stand in the way of other settings when it could not be loaded', async () => {
    await renderPanel();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText('code -r'), { target: { value: 'code -r' } });
    fireEvent.click(button('Save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Settings saved' }));
    expect(fetch).not.toHaveBeenCalledWith('/api/terminal-driver-settings', expect.objectContaining({ method: 'PUT' }));
  });

  it('reads the agents again after the Agents tab was used', async () => {
    await renderDriver();
    selectTab('Agents');
    backend.agents = [{ ...backend.agents[0], name: 'Renamed' }];
    selectTab('General');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Renamed — Codex · gpt-6-sol' })).toBeTruthy());
  });
});
