import { DRIVER_PAUSES } from '../../../../shared/driver-attention.mjs';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { askTurn, blockedRow, closingTurn, driverRow, promptTurn, stoppedRow } from '../../utils/__tests__/driverFixture.js';
import DriverPanel from './DriverPanel.jsx';

const WARNING = 'Input may remain in the terminal. Inspect it before typing.';
function show(driver, turns = [], props = {}) {
  const on = { onStop: vi.fn(), onDriveAgain: vi.fn(), onClose: vi.fn() };
  const element = next => <DriverPanel title="Parser fix" record={{ driver, turns, turnsError: null, ...next }} stale={null} stopping={false} busy={false} {...on} {...props} />;
  const view = render(element());
  return { ...on, update: next => view.rerender(element(next)) };
}
const rows = () => within(screen.getByRole('list', { name: 'Turns' })).getAllByRole('listitem');
const status = () => screen.getByTestId('driver-state').textContent;
const button = name => screen.queryByRole('button', { name });

afterEach(cleanup);

describe('5.5 the record panel', () => {
  it('can answer the current decision after the alert is dismissed, never a stale record', async () => {
    const message = 'Deploy?\n\nWhy it matters\nLive system.\n\nRecommendation\nWait.';
    const onReply = vi.fn();
    const driver = blockedRow({ promptsSent: 0, message, questionSeq: 1 });
    const { update } = show(driver, [askTurn(1, { message })], { onReply });
    fireEvent.change(screen.getByRole('textbox', { name: 'Your reply' }), { target: { value: 'Wait.' } });
    fireEvent.click(button('Send reply'));
    await waitFor(() => expect(onReply).toHaveBeenCalledWith(driver, 1, 'Wait.'));
    update({ driver: { ...driver, questionSeq: 2 }, turns: [askTurn(1, { message }), askTurn(2, { message })] });
    expect(screen.getByRole('textbox', { name: 'Your reply' }).value).toBe('');
    update({ turnsError: 'Failed' });
    expect(button('Send reply')).toBeNull();
    update({ turns: [askTurn(1)] });
    expect(button('Send reply')).toBeNull();
  });

  it('shows the objective, agent, effort and count', () => {
    show(driverRow({ objective: 'Find\nthe cause', promptsSent: 0 }));
    const dialog = screen.getByRole('dialog', { name: 'Driver — Parser fix' });
    for (const text of ['Reviewer', 'high', '0 of 15 prompts']) expect(within(dialog).getByText(text)).toBeTruthy();
    expect(screen.getByTestId('driver-objective').textContent).toBe('Find\nthe cause');
    cleanup();
    show(driverRow({ effort: null }), [promptTurn(1), promptTurn(2)]);
    expect(screen.getByText('CLI default')).toBeTruthy();
  });

  it.each([
    ['waiting_for_agent', 'Driving: waiting for the agent'], ['deciding', 'Driving: deciding'], ['sending', 'Driving: sending a prompt'],
  ])('says what it is doing while %s, and can be switched off', (activity, text) => {
    const { onStop } = show(driverRow({ activity, promptsSent: 1 }), [promptTurn(1)]);
    expect(status()).toBe(text);
    fireEvent.click(button('Switch off'));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(button('Drive again')).toBeNull();
  });

  it.each([
    ['owner', 'Switched off'], ['needs_owner', 'Needs you'], ['end_state_reached', 'End state reached'], ['prompt_cap', 'Prompt limit reached'], ['no_progress', 'Repeated prompt'],
    ['prompt_not_accepted', 'Prompt not accepted'], ['terminal_changing', 'Terminal kept changing'], ['session_ended', 'Terminal no longer eligible'], ['driver_failed', 'Driver failed'],
  ])('says why it stopped: %s', (stopReason, label) => {
    const message = stopReason === 'owner' ? null : 'What to do\nnow';
    const { onDriveAgain } = show(stoppedRow({ stopReason, message }));
    expect(status()).toBe(`Stopped: ${label}`);
    expect(screen.queryByTestId('driver-message')?.textContent ?? null).toBe(message);
    expect(button('Switch off')).toBeNull();
    fireEvent.click(button('Drive again'));
    expect(onDriveAgain).toHaveBeenCalledTimes(1);
  });

  it('lists every turn in order, 10 after 9 and the closing one last', () => {
    const turns = [...Array.from({ length: 22 }, (_, index) => promptTurn(index + 1)), closingTurn(23, 'done')];
    show(stoppedRow({ stopReason: 'end_state_reached', message: 'Fixed', promptCap: 50, promptsSent: 22 }), turns);
    expect(rows().map(row => row.dataset.seq)).toEqual(turns.map(turn => String(turn.seq)));
    expect(rows()[9].textContent).toContain('Question 10');
    expect(rows()[9].textContent).toContain('Why 10');
    expect(rows()[22].textContent).toContain('End state reached');
    expect(rows()[22].textContent).toContain('The test passes');
  });
  it('says when it handed back', () => {
    show(stoppedRow({ stopReason: 'needs_owner', message: 'Approve?', promptsSent: 0 }), [closingTurn(1, 'ask_owner')]);
    expect(rows()[0].textContent).toContain('Handed back to you');
  });

  it('shows what a blocked driver asks and how it goes on, and can only be switched off', () => {
    const { onStop } = show(blockedRow({ promptsSent: 1, message: 'Approve\nthe deploy?' }), [promptTurn(1), askTurn(2, { message: 'Approve\nthe deploy?' })]);
    expect([status(), screen.getByTestId('driver-state').dataset.state]).toEqual(['Blocked: needs you', 'blocked']);
    expect(screen.getByTestId('driver-message').textContent).toBe('Approve\nthe deploy?');
    expect(screen.getByText('Answer in the terminal. The driver goes on when the agent works again.')).toBeTruthy();
    expect(button('Drive again')).toBeNull();
    fireEvent.click(button('Switch off'));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
  it('asks the question first, explains the impact and recommends an option without approving it', () => {
    const reason = 'Live users will see the change.';
    const message = `Deploy release 4?\n\nWhy it matters\n${reason}\n\nRecommendation\nWait for the final checks.`;
    const { onClose, onStop } = show(blockedRow({ message }), [askTurn(1, { message, reason })]);
    expect(status()).toBe('Needs you');
    expect(screen.getByTestId('driver-message').textContent).toBe('Deploy release 4?');
    for (const label of ['Why it matters', 'Recommendation']) expect(screen.getByRole('heading', { name: label })).toBeTruthy();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.getByText('Wait for the final checks.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Turns' })).toBeNull();
    fireEvent.click(button('Answer in terminal'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onStop).not.toHaveBeenCalled();
  });
  it('keeps a delivery issue separate when history is unavailable', () => {
    const driver = blockedRow({ message: 'Input could not be confirmed. Inspect the terminal before continuing.' });
    show(driver, [], { record: { driver, turns: null, turnsError: 'Offline' } });
    expect(status()).toBe('Delivery issue');
    expect(screen.queryByText(/Answer in the terminal/)).toBeNull();
    expect(button('Answer in terminal')).toBeNull();
  });
  it('labels operational pauses separately in the panel and history', () => {
    const message = 'Agent Reviewer did not return a valid decision.';
    show(blockedRow({ message }), [askTurn(1, { message })]);
    expect(status()).toBe('Driver paused');
    expect(within(rows()[0]).getByTestId('turn-status').textContent).toBe('Paused');
    expect(screen.queryByText(/Answer in the terminal/)).toBeNull();
  });
  it('gives that hint to no driver that is not blocked', () => {
    for (const driver of [driverRow({ promptsSent: 0 }), stoppedRow({ promptsSent: 0 })]) {
      show(driver);
      expect(screen.queryByText(/The driver goes on when/)).toBeNull();
      cleanup();
    }
  });
  it('keeps every question it asked in the list, told apart from a prompt', () => {
    show(driverRow({ promptsSent: 1 }), [askTurn(1), promptTurn(2)]);
    expect(rows()[0].textContent).toContain('Approve the deploy?');
    expect(rows()[0].textContent).toContain('It needs you');
    expect(within(rows()[0]).getByTestId('turn-status').textContent).toBe('Asked you');
    expect(within(rows()[1]).queryByTestId('turn-status')).toBeNull();
  });
  it('shows the current draft and reason before the history and returns to the terminal without sending', () => {
    const message = 'Input could not be confirmed. Inspect the terminal before continuing.';
    const reason = 'The text above the input changed, so the driver paused before pressing Enter.';
    const turns = [
      promptTurn(1, { status: 'unconfirmed' }), askTurn(2, { message }),
      promptTurn(3, { status: 'unconfirmed', prompt: 'Work locally. Do not push.' }), askTurn(4, { message, reason }),
    ];
    const { onClose, onStop, onDriveAgain } = show(blockedRow({ message, questionSeq: 4 }), turns);
    expect(status()).toBe('Review the draft in the terminal');
    const review = screen.getByRole('region', { name: 'Prompt from turn 3' });
    expect(review.textContent).toContain('Work locally. Do not push.');
    expect(review.textContent).not.toContain('Question 1');
    expect(screen.getByTestId('driver-message').textContent).toBe(reason);
    expect(screen.getByText(/press Enter once/i)).toBeTruthy();
    expect(screen.getByText(/don’t send it again/i)).toBeTruthy();
    expect(screen.queryByText(/Answer in the terminal/)).toBeNull();
    expect(screen.queryByText(WARNING)).toBeNull();
    expect(review.compareDocumentPosition(screen.getByTestId('driver-objective')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Turns' })).toBeNull();
    const history = button('Turn history (4)');
    expect(history.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(history);
    expect(rows()).toHaveLength(4);
    expect(within(rows()[3]).getByTestId('turn-status').textContent).toBe('Delivery issue');
    expect(screen.queryByText('Asked you')).toBeNull();
    expect(history.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(button('Review in terminal'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
    expect(onDriveAgain).not.toHaveBeenCalled();
  });
  it('explains how to check delivery when the saved record predates specific reasons', () => {
    const message = 'Input could not be confirmed. Inspect the terminal before continuing.';
    show(blockedRow({ promptsSent: 1, message }), [
      promptTurn(1, { status: 'unconfirmed' }), askTurn(2, { message, reason: 'The prompt may still stand in the terminal' }),
    ]);
    expect(screen.getByTestId('driver-message').textContent).toBe('The driver couldn’t verify delivery. Some or all of this prompt may still be in the input box.');
    expect(screen.getByText(/If the input is empty/)).toBeTruthy();
  });
  it('distinguishes a prompt already submitted with no response from a possible draft', () => {
    const message = DRIVER_PAUSES.notAccepted;
    show(blockedRow({ promptsSent: 1, message }), [promptTurn(1, { status: 'not_accepted' }), askTurn(2, { message })]);
    expect(status()).toBe('Check whether the agent started');
    expect(screen.getByTestId('driver-state').dataset.attention).toBe('delivery');
    fireEvent.click(button('Turn history (2)'));
    expect(within(rows()[1]).getByTestId('turn-status').textContent).toBe('Delivery issue');
    expect(screen.getByRole('region', { name: 'Prompt from turn 1' }).textContent).toContain('Question 1');
    expect(screen.getByText(/already pressed Enter/)).toBeTruthy();
    expect(screen.queryByText(/press Enter once/i)).toBeNull();
  });
  it('keeps the Grok blank line diagnosis visible without suggesting another submission', () => {
    const message = DRIVER_PAUSES.grokDraft;
    const { onClose } = show(blockedRow({ promptsSent: 1, message }), [
      promptTurn(1, { status: 'not_accepted' }), askTurn(2, { message }),
    ]);
    expect(screen.getByTestId('driver-message').textContent).toBe(message);
    expect(status()).toBe('Review the draft in the terminal');
    expect(screen.getByText(/already pressed Enter/)).toBeTruthy();
    expect(screen.getByText(/don’t paste the prompt again/i)).toBeTruthy();
    expect(screen.queryByText(/press Enter once/i)).toBeNull();
    expect(screen.getByRole('region', { name: 'Prompt from turn 1' }).textContent).toContain('Question 1');
    fireEvent.click(button('Review in terminal'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('never recommends submitting an outdated or mismatched draft', () => {
    const turns = [promptTurn(1, { status: 'unconfirmed' }), askTurn(2)];
    const driver = blockedRow({ promptsSent: 1 });
    for (const props of [{ stale: 'Offline' }, { record: { driver, turns, turnsError: 'Offline' } },
      { record: { driver: blockedRow({ message: 'What next?' }), turns, turnsError: null } },
      { record: { driver, turns: [...turns, promptTurn(3)], turnsError: null } }]) {
      show(driver, turns, props);
      expect(screen.queryByText(/press Enter once/i)).toBeNull();
      expect(button('Review in terminal')).toBeNull();
      cleanup();
    }
  });
  it('shows the review only until the owner has acted', () => {
    const turns = [promptTurn(1, { status: 'unconfirmed' }), askTurn(2)];
    const { update } = show(blockedRow({ promptsSent: 1 }), turns);
    expect(button('Review in terminal')).toBeTruthy();
    update({ driver: driverRow({ promptsSent: 1 }) });
    expect(button('Review in terminal')).toBeNull();
    expect(screen.queryByText(WARNING)).toBeNull();
    // It went on and asked something else.
    update({ driver: blockedRow({ promptsSent: 1 }), turns: [...turns, askTurn(3)] });
    expect(button('Review in terminal')).toBeNull();
    expect(screen.queryByText(WARNING)).toBeNull();
    update({ driver: stoppedRow({ promptsSent: 2 }), turns: [...turns, promptTurn(3)] });
    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it.each([['pending', 'Pending'], ['unconfirmed', 'Unconfirmed'], ['not_accepted', 'Not accepted']])('labels a %s prompt', (state, label) => {
    show(state === 'pending' ? driverRow({ promptsSent: 2, activity: 'sending' }) : blockedRow(), [promptTurn(1), promptTurn(2, { status: state }), ...(state === 'pending' ? [] : [askTurn(3)])]);
    if (state !== 'pending') fireEvent.click(button('Turn history (3)'));
    expect(within(rows()[1]).getByText(label)).toBeTruthy();
    expect(within(rows()[0]).queryByTestId('turn-status')).toBeNull();
    expect(button('Review in terminal') !== null).toBe(state !== 'pending');
  });
  it('follows a turn whose status alone changed', () => {
    const { update } = show(driverRow({ promptsSent: 1 }), [promptTurn(1, { status: 'pending' })]);
    update({ turns: [promptTurn(1, { status: 'sent' })] });
    expect(within(rows()[0]).queryByTestId('turn-status')).toBeNull();
    update({ driver: stoppedRow({ promptsSent: 1 }), turns: [promptTurn(1, { status: 'unconfirmed' })] });
    expect(within(rows()[0]).getByText('Unconfirmed')).toBeTruthy();
    // An owner's stop has no message of its own, so the warning must not depend on one.
    expect(screen.getByText(WARNING)).toBeTruthy();
  });

  it('can be switched off when its turns cannot be read, and never calls them empty', () => {
    const { onStop } = show(driverRow(), null, { record: { driver: driverRow(), turns: null, turnsError: 'Driver records are busy. Try again' } });
    expect(screen.getByRole('alert').textContent).toContain('Driver records are busy. Try again');
    expect(screen.queryByText('No prompts yet.')).toBeNull();
    fireEvent.click(button('Switch off'));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
  it('says that it may be out of date', () => {
    show(driverRow({ promptsSent: 0 }), [], { stale: 'Server unreachable' });
    expect(screen.getByRole('status').textContent).toContain('may be out of date: Server unreachable');
  });
  it('takes one Switch off and one Drive again at a time', () => {
    const { onStop } = show(driverRow({ promptsSent: 0 }), [], { stopping: true });
    expect(button('Switching off…').disabled).toBe(true);
    fireEvent.click(button('Switching off…'));
    expect(onStop).not.toHaveBeenCalled();
    cleanup();
    show(stoppedRow({ promptsSent: 0 }), [], { busy: true });
    expect(button('Drive again').disabled).toBe(true);
  });

  it('says that its limits are an instruction and that sent input stays sent', () => {
    show(driverRow({ promptsSent: 0 }));
    expect(screen.getByText(/ask before high-stakes actions.*model can miss a risk/i)).toBeTruthy();
    expect(screen.getByText(/cannot take back input that was already sent/)).toBeTruthy();
  });
  it('shows markup from the agent as text', () => {
    show(stoppedRow({ stopReason: 'needs_owner', message: '<img src=x onerror=alert(1)>', promptsSent: 1 }), [promptTurn(1, { prompt: '<b>bold</b>' }), closingTurn(2, 'ask_owner')]);
    expect(document.querySelector('img, b')).toBeNull();
    expect(screen.getByText('<b>bold</b>')).toBeTruthy();
  });
  it('takes the focus back from a terminal that grabs it, so keys never reach it', () => {
    const terminal = document.body.appendChild(document.createElement('textarea'));
    show(driverRow({ promptsSent: 0 }));
    button('Switch off').focus();
    terminal.focus();
    expect(document.activeElement).toBe(button('Switch off'));
    cleanup();
    terminal.focus();
    expect(document.activeElement).toBe(terminal);
    terminal.remove();
  });
  it('keeps Tab inside and closes with Escape', () => {
    const { onClose } = show(driverRow({ promptsSent: 0 }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    button('Switch off').focus();
    fireEvent.keyDown(document.activeElement, { key: 'Tab' });
    expect(document.activeElement).toBe(button('Close'));
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it.each([['stale', { stale: 'Offline' }], ['stopping', { stopping: true }], ['replaced', {}]])('hides both answers when %s', (reason, props) => {
  const message = 'Deploy?\n\nWhy it matters\nLive system.\n\nRecommendation\nWait.';
  const driver = blockedRow({ promptsSent: 0, message, questionSeq: 1, currentTerminal: reason !== 'replaced' });
  show(driver, [askTurn(1, { message })], { onReply: vi.fn(), ...props });
  expect(button('Send reply')).toBeNull();
  expect(button('Answer in terminal')).toBeNull();
  expect(screen.queryByText(/Answer in the terminal/)).toBeNull();
});

it('withholds draft submission guidance when a later question has the same wording', () => {
  const message = DRIVER_PAUSES.unconfirmed;
  show(blockedRow({ message, questionSeq: 3, promptsSent: 1 }), [
    promptTurn(1, { status: 'unconfirmed' }), askTurn(2, { message }),
  ]);
  expect(button('Review in terminal')).toBeNull();
  expect(screen.queryByText(/press Enter once/i)).toBeNull();
});
