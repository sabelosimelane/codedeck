import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TerminalArea from '../TerminalArea.jsx';

vi.mock('../Terminal', () => ({
  default: React.forwardRef(({ sessionId, cwd, isVisible, readOnly }, ref) =>
    <output data-testid="terminal-view" data-session={sessionId} data-cwd={cwd} data-visible={isVisible} data-read-only={!!readOnly} ref={ref} />),
}));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));

const project = { name: 'Gamma', path: '/tmp/gamma' };
const layoutKey = 'codedeck-layout-Gamma';
const live = (sessionId, cwd = project.path) => ({ sessionId, cwd, host: 'local', alive: true, executionStatus: 'running', runtimeType: 'tmux' });
const coordinator = live('Gamma-9');
const shell = live('Gamma-10');
const first = live('Gamma-9-worker-m1-1234abcd', '/tmp/m1');
const second = live('Gamma-9-worker-m2-4567dcba', '/tmp/m2');
const tab = (id, ...sessions) => ({
  id, label: sessions[0].sessionId,
  panes: sessions.map(({ sessionId }) => ({ id: 'pane-' + sessionId, sessionId, widthFraction: 1 / sessions.length, isConnected: true })),
});
const split = tab('tab-1', coordinator, shell);
const saved = { tabs: [split], activeTabId: split.id, tabCounter: 1, sessionCounter: 10 };
const area = sessions => <TerminalArea project={project} sessionStatus={sessions} />;
const visible = () => screen.getAllByTestId('terminal-view').filter(view => view.dataset.visible === 'true');
const ids = () => visible().map(view => view.dataset.session);
const opened = [coordinator, shell, second, first];

describe('Worker in the Develop terminal', () => {
  beforeEach(() => {
    localStorage.setItem(layoutKey, JSON.stringify(saved));
    vi.stubGlobal('fetch', vi.fn(async url => {
      if (url === '/api/health') return { ok: true, json: async () => ({ terminalCreationAllowed: true }) };
      if (url === '/api/sessions') return { ok: true, json: async () => opened };
      throw new Error('unexpected request ' + url);
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('opens two separate live developer terminals over an existing split and keeps the original layout', async () => {
    const view = render(area(opened));
    await waitFor(() => expect(ids()).toEqual([first.sessionId, second.sessionId]));
    expect(screen.getAllByTestId('terminal-tab')).toHaveLength(1);
    expect(visible().map(node => node.dataset.cwd)).toEqual(['/tmp/m1', '/tmp/m2']);
    for (const [index, terminal] of visible().entries()) {
      expect(terminal.dataset.readOnly).toBe('true');
      const card = terminal.closest('[data-testid="terminal-pane-card"]');
      expect(card.dataset.sessionId).toBe(terminal.dataset.session);
      expect(card.textContent).toContain('Developer m' + (index + 1));
    }
    expect(document.querySelectorAll('.pane-divider')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Split right' }).disabled).toBe(true);
    fireEvent.keyDown(window, { key: 'x', ctrlKey: true, shiftKey: true });
    expect(fetch.mock.calls.some(([, request]) => request?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Show coordinator' }));
    expect(ids()).toEqual(['Gamma-9', 'Gamma-10']);
    view.rerender(area([...opened]));
    expect(ids()).toEqual(['Gamma-9', 'Gamma-10']);
    fireEvent.click(screen.getByRole('button', { name: 'Show developers' }));
    expect(ids()).toEqual([first.sessionId, second.sessionId]);
    view.rerender(area([coordinator, shell]));
    expect(ids()).toEqual(['Gamma-9', 'Gamma-10']);
    expect(screen.queryByRole('button', { name: 'Show developers' })).toBeNull();
    expect(JSON.parse(localStorage.getItem(layoutKey)).tabs).toEqual([split]);
  });

  it('opens the coordinator tab when workers appear, respecting manual navigation and replacing ended turns', async () => {
    const earlier = live('Gamma-8');
    const start = tab('tab-2', earlier);
    localStorage.setItem(layoutKey, JSON.stringify({ ...saved, tabs: [start, split], tabCounter: 2, activeTabId: start.id }));
    const other = live('Gamma-90-worker-m1-00000000', '/tmp/other');
    const sessions = [earlier, coordinator, shell, other];
    fetch.mockImplementation(async url => ({ ok: true, json: async () => url === '/api/sessions' ? sessions : {} }));
    const view = render(area(sessions));
    await waitFor(() => expect(ids()).toEqual(['Gamma-8']));
    view.rerender(area([...sessions, first, second]));
    await waitFor(() => expect(ids()).toEqual([first.sessionId, second.sessionId]));
    fireEvent.click(screen.getAllByTestId('terminal-tab')[0]);
    const next = live('Gamma-9-worker-m1-22222222', '/tmp/m1');
    view.rerender(area([...sessions, { ...first, alive: false }, second, next]));
    expect(ids()).toEqual(['Gamma-8']);
    fireEvent.click(screen.getAllByTestId('terminal-tab')[1]);
    expect(ids()).toEqual([next.sessionId, second.sessionId]);
    view.rerender(area([...sessions, next]));
    expect(ids()).toEqual([next.sessionId]);
  });

  it('never restores a worker as an independent shell even if its cwd matches the project', async () => {
    const worker = { ...first, cwd: project.path };
    fetch.mockImplementation(async url => ({ ok: true, json: async () => url === '/api/sessions' ? [coordinator, shell, worker] : {} }));
    render(area([coordinator, shell, worker]));
    await waitFor(() => expect(ids()).toEqual([worker.sessionId]));
    expect(screen.getAllByTestId('terminal-tab')).toHaveLength(1);
    expect(screen.getAllByTestId('terminal-view').filter(view => view.dataset.session === worker.sessionId)).toHaveLength(1);
  });
});
