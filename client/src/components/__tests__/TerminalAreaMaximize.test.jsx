import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import TerminalArea from '../TerminalArea.jsx';

const mocks = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock('../Terminal', () => ({ default: () => null }));
vi.mock('../PaneDivider', () => ({ default: () => null }));
vi.mock('../TerminalInspector', () => ({ default: () => null }));
vi.mock('../ToastContext', () => ({ useToast: () => ({ showToast: mocks.showToast }) }));

const liveSession = sessionId => ({
  sessionId,
  cwd: '/tmp/gamma',
  alive: true,
  executionStatus: 'running',
  lastOutputAt: new Date().toISOString(),
});

const sessions = ['Gamma-1', 'Gamma-2'].map(liveSession);
const otherSessions = [{ ...liveSession('Delta-1'), cwd: '/tmp/delta' }];

function mockFetch() {
  global.fetch = vi.fn((url, options) => {
    if (url === '/api/health') return Promise.resolve({ ok: true, json: async () => ({ terminalCreationAllowed: true }) });
    if (url === '/api/sessions') return Promise.resolve({ ok: true, json: async () => [...sessions, ...otherSessions] });
    if (url.startsWith('/api/terminal/') && options?.method === 'DELETE') return Promise.resolve({ ok: true, json: async () => ({}) });
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  });
}

async function renderArea() {
  const view = render(
    <TerminalArea
      project={{ name: 'Gamma', path: '/tmp/gamma' }}
      sessionStatus={sessions}
      onSessionStatusRefresh={() => {}}
      waitingSessionIds={new Set()}
    />
  );
  await waitFor(() => expect(screen.getAllByTestId('terminal-tab').length).toBe(2));
  return view;
}

const maximizedCards = () => [...document.querySelectorAll('[data-testid="terminal-pane-card"][data-maximized="true"]')];
const maximizedSession = () => maximizedCards().map(card => card.dataset.sessionId);

describe('TerminalArea maximized pane', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    mocks.showToast.mockReset();
    localStorage.clear();
    mockFetch();
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('starts with no pane maximized', async () => {
    await renderArea();
    expect(maximizedCards()).toEqual([]);
    const button = screen.getByRole('button', { name: 'Maximize terminal Gamma-2' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('maximizes the pane from its button and restores it from the same button', async () => {
    await renderArea();

    fireEvent.click(screen.getByRole('button', { name: 'Maximize terminal Gamma-2' }));
    expect(maximizedSession()).toEqual(['Gamma-2']);
    const restore = screen.getByRole('button', { name: 'Restore terminal Gamma-2' });
    expect(restore.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(restore);
    expect(maximizedCards()).toEqual([]);
  });

  it('offers no close button on a maximized pane, so it cannot be closed by mistake', async () => {
    await renderArea();
    expect(screen.getByRole('button', { name: 'Close pane Gamma-2' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Maximize terminal Gamma-2' }));
    expect(screen.queryByRole('button', { name: 'Close pane Gamma-2' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Restore terminal Gamma-2' }));
    expect(screen.getByRole('button', { name: 'Close pane Gamma-2' })).toBeTruthy();
  });

  it('toggles the active pane with Cmd/Ctrl+Shift+Enter', async () => {
    await renderArea();

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true, shiftKey: true });
    expect(maximizedSession()).toEqual(['Gamma-2']);

    fireEvent.keyDown(window, { key: 'Enter', metaKey: true, shiftKey: true });
    expect(maximizedCards()).toEqual([]);
  });

  it('ignores the shortcut when Alt is held or Shift is not', async () => {
    await renderArea();

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true, shiftKey: true, altKey: true });
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    expect(maximizedCards()).toEqual([]);
  });

  it('keeps the shortcut from reaching the terminal', async () => {
    await renderArea();
    const event = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves maximized view when the maximized pane is closed', async () => {
    await renderArea();

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true, shiftKey: true });
    expect(maximizedSession()).toEqual(['Gamma-2']);

    fireEvent.keyDown(window, { key: 'x', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(screen.getAllByTestId('terminal-tab').length).toBe(1));
    expect(maximizedCards()).toEqual([]);
  });

  it('does not carry focus mode over to another project', async () => {
    const { rerender } = await renderArea();
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true, shiftKey: true });
    expect(maximizedSession()).toEqual(['Gamma-2']);

    rerender(
      <TerminalArea
        project={{ name: 'Delta', path: '/tmp/delta' }}
        sessionStatus={otherSessions}
        onSessionStatusRefresh={() => {}}
        waitingSessionIds={new Set()}
      />
    );
    await waitFor(() => expect(document.querySelector('[data-testid="terminal-pane-card"][data-session-id="Delta-1"]')).not.toBeNull());
    expect(maximizedCards()).toEqual([]);
  });
});
