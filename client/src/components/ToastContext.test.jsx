import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ReplyComposer, ToastProvider, useToast } from './ToastContext.jsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup() {
  let notify;
  const open = vi.fn();
  const terminalEvent = vi.fn();
  function Terminal() {
    notify = useToast().showToast;
    return <input aria-label="Terminal" />;
  }
  render(<div onKeyDown={terminalEvent} onKeyUp={terminalEvent} onPaste={terminalEvent}>
    <ToastProvider><Terminal /></ToastProvider>
  </div>);
  const show = (props) => act(() => {
    notify({
      type: 'warning', message: 'Driver needs you', detail: 'Deploy now?',
      action: { label: 'Open terminal', onClick: open }, ...props,
    });
  });
  return { show, open, terminalEvent };
}

const editor = () => screen.getByRole('textbox', { name: 'Your reply' });
const send = () => screen.getByRole('button', { name: 'Send reply' });
const type = value => fireEvent.change(editor(), { target: { value } });

describe('driver replies in notifications', () => {
  it('keeps focus in the terminal, isolates editing, and sends only on explicit request', async () => {
    const { show, open, terminalEvent } = setup();
    const terminal = screen.getByLabelText('Terminal');
    terminal.focus();
    const reply = vi.fn().mockResolvedValue();
    show({ reply });
    expect(document.activeElement).toBe(terminal);
    expect(screen.getByText(/driver and its AI provider/i)).toBeTruthy();
    editor().focus();
    type('  Wait.\nCheck the tests.  ');
    fireEvent.keyDown(editor(), { key: 'Enter' });
    fireEvent.keyUp(editor(), { key: 'Enter' });
    fireEvent.paste(editor());
    expect(terminalEvent).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(send()));
    expect(reply).toHaveBeenCalledWith('Wait.\nCheck the tests.');
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByText('Deploy now?')).toBeNull();
  });

  it('requires a valid reply and never truncates a long decision', () => {
    const reply = vi.fn();
    setup().show({ reply });
    expect(send().disabled).toBe(true);
    type('   \n');
    expect(send().disabled).toBe(true);
    type('Yes\tplease');
    expect(send().disabled).toBe(true);
    expect(screen.getByText('Remove control characters')).toBeTruthy();
    type('a'.repeat(1001));
    expect(send().disabled).toBe(true);
    expect(editor().value.length).toBe(1001);
    expect(screen.getByText('Use 1–1000 characters')).toBeTruthy();
    type('a'.repeat(1000));
    expect(send().disabled).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });

  it('prevents duplicate sends and allows manual retry with the original draft after failure', async () => {
    let fail;
    const reply = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValue();
    setup().show({ reply });
    type('Wait for review.');
    const button = send();
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(editor().disabled).toBe(true);
    fireEvent.click(button);
    expect(reply).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error('Connection lost. Try again.')));
    expect(screen.getByText('Connection lost. Try again.')).toBeTruthy();
    expect(editor().value).toBe('Wait for review.');
    expect(reply).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(send()));
    expect(reply).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Deploy now?')).toBeNull();
  });

  it('retains distinct drafts through expiry and eviction of transient notifications', async () => {
    vi.useFakeTimers();
    const { show } = setup();
    const first = vi.fn();
    const second = vi.fn();
    show({ reply: first });
    type('Hold');
    show({ reply: second, detail: 'Merge now?' });
    const merge = screen.getAllByLabelText('Your reply')[1];
    fireEvent.change(merge, { target: { value: 'Merge' } });
    for (let i = 0; i < 6; i++) show({ message: 'Alert ' + i, detail: 'Delivery failed' });
    expect(screen.getAllByText('Delivery failed')).toHaveLength(4);
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.queryByText('Delivery failed')).toBeNull();
    expect(screen.getAllByLabelText('Your reply').map(el => el.value)).toEqual(['Hold', 'Merge']);
    await act(async () => fireEvent.click(screen.getAllByText('Send reply')[1]));
    expect(second).toHaveBeenCalledWith('Merge');
    expect(first).not.toHaveBeenCalled();
    expect(editor().value).toBe('Hold');
  });

  it('can dismiss or open the terminal without sending and keeps technical alerts read-only', () => {
    const { show, open } = setup();
    const reply = vi.fn();
    show({ reply });
    type('No');
    fireEvent.click(screen.getByTitle('Dismiss notification'));
    expect(screen.queryByText('Deploy now?')).toBeNull();
    show({ reply });
    fireEvent.click(screen.getByText('Open terminal'));
    expect(open).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    show({ detail: 'Delivery failed' });
    expect(screen.queryByLabelText('Your reply')).toBeNull();
    fireEvent.click(screen.getByText('Open terminal'));
    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Delivery failed')).toBeNull();
  });

  it('refuses a malformed reply callback before creating a notification', () => {
    const { show } = setup();
    expect(() => show({ reply: null })).toThrow(/reply.*function/);
  });

  it('keeps the panel composer disabled after submission until the question disappears', async () => {
    const reply = vi.fn().mockResolvedValue();
    render(<ReplyComposer reply={reply} />);
    type('Wait.');
    const button = send();
    await act(async () => fireEvent.click(button));
    expect(button.disabled).toBe(true);
    expect(editor().disabled).toBe(true);
    expect(screen.getByText('Sent')).toBeTruthy();
  });
});

it('keeps the reply draft when opening the terminal was refused', () => {
  const { show, open } = setup();
  open.mockReturnValueOnce(false);
  show({ reply: vi.fn() });
  type('Wait for tests');
  fireEvent.click(screen.getByText('Open terminal'));
  expect(editor().value).toBe('Wait for tests');
  fireEvent.click(screen.getByText('Open terminal'));
  expect(screen.queryByLabelText('Your reply')).toBeNull();
});

it('shows answer validation, keeps the draft and allows correction', async () => {
  const reply = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Bad request'), {
    status: 400, errors: [{ field: 'answer', message: 'Remove the secret from this text' }],
  })).mockResolvedValueOnce();
  render(<ReplyComposer reply={reply} />);
  type('Wait.');
  await act(async () => send().click());
  expect(screen.getByRole('alert').textContent).toBe('Remove the secret from this text');
  expect(editor().value).toBe('Wait.');
  type('Corrected.');
  await act(async () => send().click());
  expect(reply).toHaveBeenLastCalledWith('Corrected.');
});

it('locks synchronously even if another submit fires before React repaints', async () => {
  const reply = vi.fn().mockImplementationOnce(() => {
    send().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return new Promise(() => {});
  });
  render(<ReplyComposer reply={reply} />);
  type('Wait.');
  await act(async () => send().click());
  expect(reply).toHaveBeenCalledTimes(1);
  expect(editor().disabled).toBe(true);
});
