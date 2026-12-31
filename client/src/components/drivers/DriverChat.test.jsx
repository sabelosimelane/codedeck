import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRIVER_ID, driverBackend, driverRow, problem, promptTurn, reply, stoppedRow } from '../../utils/__tests__/driverFixture.js';
import DriverPanel from './DriverPanel.jsx';

const PATH = `/api/terminal-drivers/${DRIVER_ID}/chat`;
let backend;
beforeEach(() => {
  backend = driverBackend();
  backend.drivers = [driverRow()];
  vi.stubGlobal('fetch', backend.fetch);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const panel = (driver = driverRow()) => <DriverPanel title="Parser fix" record={{ driver, turns: [promptTurn(1), promptTurn(2)], turnsError: null }} stale={null} stopping={false} busy={false} onStop={vi.fn()} onDriveAgain={vi.fn()} onClose={vi.fn()} />;
const view = name => fireEvent.click(screen.getByRole('radio', { name }));
const box = () => screen.getByRole('textbox', { name: 'Ask the driver' });
const send = () => screen.getByRole('button', { name: /^(Ask|Asking…)$/ });
const type = value => fireEvent.change(box(), { target: { value } });
const posts = () => backend.sent('POST').filter(([, url]) => url === PATH);
async function openChat(driver) {
  const shown = render(panel(driver));
  view('Chat');
  await waitFor(() => expect(screen.queryByText('Reading the chat…')).toBeNull());
  return shown;
}

describe('the chat with a driver', () => {
  it('opens on the record and reads no chat before it is asked for', async () => {
    render(panel());
    expect(screen.getByRole('list', { name: 'Turns' })).toBeTruthy();
    expect(backend.calls).toEqual([]);
    view('Chat');
    expect(screen.queryByRole('list', { name: 'Turns' })).toBeNull();
    expect(screen.getByTestId('driver-state').textContent).toBe('Driving: waiting for the agent');
    await waitFor(() => expect(box().disabled).toBe(false));
    expect(screen.getByText(/It changes nothing/)).toBeTruthy();
  });

  it('sends the question once and shows its answer when it comes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openChat();
    type('  Are we going in the right direction? ');
    fireEvent.keyDown(box(), { key: 'Enter' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await screen.findByText('Are we going in the right direction?');
    expect(posts()).toEqual([['POST', PATH, { question: 'Are we going in the right direction?' }]]);
    expect(box().value).toBe('');
    expect(screen.getByText('Reviewer is looking at the session…')).toBeTruthy();
    expect(box().disabled).toBe(true);
    expect(send().disabled).toBe(true);
    backend.answerChat(DRIVER_ID, 'Yes.\n\n- The cause is **proven**.');
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect((await screen.findByText('proven')).tagName).toBe('STRONG');
    expect(screen.queryByText('Reviewer is looking at the session…')).toBeNull();
    expect(box().disabled).toBe(false);
    type('And then?');
    expect(send().disabled).toBe(false);
    const reads = backend.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(backend.calls).toHaveLength(reads);
  });

  it('locks the question and shows a loader from the click until the answer is there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openChat();
    let take;
    backend.before = ({ method }) => (method === 'POST' ? new Promise(resolve => { take = () => resolve(undefined); }) : undefined);
    const locked = () => [box().disabled, send().disabled, send().textContent, send().querySelector('.driver-chat-spinner') !== null];
    expect(locked()).toEqual([false, true, 'Ask', false]);
    type('Why?');
    box().focus();
    fireEvent.click(send());
    expect(locked()).toEqual([true, true, 'Asking…', true]);
    expect(box().value).toBe('Why?');
    await act(async () => { take(); await vi.advanceTimersByTimeAsync(50); });
    await screen.findByText('Reviewer is looking at the session…');
    expect(locked()).toEqual([true, true, 'Asking…', true]);
    backend.answerChat(DRIVER_ID, 'Because.');
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    await screen.findByText('Because.');
    expect(locked()).toEqual([false, true, 'Ask', false]);
    expect(document.activeElement).toBe(box());
  });

  it('unlocks the question again when it was refused, and when there is no answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openChat();
    type('password=hunter22');
    fireEvent.click(send());
    await screen.findByRole('alert');
    expect(box().disabled).toBe(false);
    type('Why?');
    fireEvent.click(send());
    await screen.findByText('Reviewer is looking at the session…');
    backend.failChat(DRIVER_ID, 'Agent Reviewer did not answer. Ask again.');
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    await screen.findByText('Agent Reviewer did not answer. Ask again.');
    expect(box().disabled).toBe(false);
  });

  it('does not take the focus from another control when the answer comes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    backend.askChat(DRIVER_ID, 'Why?');
    await openChat();
    screen.getByRole('button', { name: 'Switch off' }).focus();
    backend.answerChat(DRIVER_ID, 'Because.');
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    await screen.findByText('Because.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Switch off' }));
  });

  it('adds a line with Shift+Enter, and sends nothing empty or too long', async () => {
    await openChat();
    type('One');
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    type('   ');
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(send().disabled).toBe(true);
    type('x'.repeat(2001));
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('Use 1–2000 characters');
    expect(posts()).toEqual([]);
  });

  it('says why a question was refused, and keeps it', async () => {
    await openChat();
    type('password=hunter22');
    fireEvent.click(send());
    expect((await screen.findByRole('alert')).textContent).toBe('Remove the secret from this text');
    expect(box().value).toBe('password=hunter22');
    backend.before = ({ method }) => (method === 'POST' ? problem(503, 'The agent failed several times in a row', { path: PATH }) : undefined);
    type('Why?');
    fireEvent.click(send());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The agent failed several times in a row'));
    expect(box().value).toBe('Why?');
  });

  it('does not offer a question again that arrived although its response was lost', async () => {
    await openChat();
    backend.before = ({ method }) => {
      if (method !== 'POST') return undefined;
      backend.askChat(DRIVER_ID, 'Why?');
      throw new TypeError('Failed to fetch');
    };
    type('Why?');
    fireEvent.click(send());
    await screen.findByText('Reviewer is looking at the session…');
    expect(box().value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a slow old read does not hide the question that was sent after it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openChat();
    // A failed read makes the chat read again by itself; that read is held here with what it saw.
    let release;
    backend.before = () => problem(503, 'Busy', { path: PATH });
    type('First?');
    fireEvent.click(send());
    await screen.findByRole('status');
    backend.before = () => new Promise(resolve => { release = () => resolve(reply({ data: [], page: { currentPage: 0, size: 100, totalElements: 0, totalPages: 0, hasNextPage: false } })); });
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    backend.before = () => undefined;
    fireEvent.click(send());
    await screen.findByText('Reviewer is looking at the session…');
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(50); });
    expect(screen.getByText('Reviewer is looking at the session…')).toBeTruthy();
  });

  it('shows why there is no answer', async () => {
    backend.askChat(DRIVER_ID, 'Why?');
    backend.failChat(DRIVER_ID, 'Agent Reviewer did not answer. Ask again.');
    await openChat();
    expect(screen.getByText('Agent Reviewer did not answer. Ask again.')).toBeTruthy();
    expect(send().disabled).toBe(true);
    type('Again?');
    expect(send().disabled).toBe(false);
  });

  it('keeps asking for a pending answer after a failed read, and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    backend.askChat(DRIVER_ID, 'Why?');
    await openChat();
    backend.before = () => { throw new TypeError('Failed to fetch'); };
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect((await screen.findByRole('status')).textContent).toBe('The chat could not be read: Server unreachable');
    expect(screen.getByText('Why?')).toBeTruthy();
    backend.before = () => undefined;
    backend.answerChat(DRIVER_ID, 'Because.');
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect(await screen.findByText('Because.')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('refuses a chat that is not the one of the contract', async () => {
    backend.before = () => reply({ data: [{ seq: 2 }], page: { currentPage: 0, size: 100, totalElements: 1, totalPages: 1, hasNextPage: false } });
    render(panel());
    view('Chat');
    expect((await screen.findByRole('status')).textContent).toContain('invalid driver response');
  });

  it('can be read but not continued once the terminal is gone', async () => {
    backend.askChat(DRIVER_ID, 'Why?');
    backend.answerChat(DRIVER_ID, 'Because.');
    await openChat(stoppedRow({ currentTerminal: false }));
    expect(screen.getByText('Because.')).toBeTruthy();
    expect(box().disabled).toBe(true);
    expect(screen.getByText('The terminal is gone, so the driver cannot look at it any more.')).toBeTruthy();
  });

  it('keeps an unsent question while the record is looked at', async () => {
    await openChat();
    type('Half a quest');
    view('Record');
    expect(screen.getByRole('list', { name: 'Turns' })).toBeTruthy();
    view('Chat');
    expect(box().value).toBe('Half a quest');
  });
});
