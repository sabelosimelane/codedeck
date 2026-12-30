// @vitest-environment jsdom
// The bar against the table that suggestion-journey-matrix.test.js holds the server to: the same
// providers, reasons, words and texts (server/__tests__/helpers/suggestion-matrix.js).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import React from 'react';
import {
  ACCEPTED_TEXTS, PROVIDER_MATRIX, REASON_MATRIX, REFUSED_TEXTS, STATE_MATRIX,
} from '../../../../server/__tests__/helpers/suggestion-matrix.js';
import {
  FAILURE_REASONS, SUGGESTION_PROVIDERS, SUGGESTION_STATES, WITHHELD_REASONS,
} from '../../../../shared/prompt-suggestions.mjs';
import { HIDDEN_BAR, REASON_TEXT, suggestionBarReducer } from '../../utils/suggestionBar.js';
import SuggestionBar from '../SuggestionBar.jsx';

afterEach(cleanup);

const message = (state, more) => ({ type: 'suggestion_state', state, ...more });
const shown = (text, id = 'example-1') => message('visible', { id, text });
const reduce = (...messages) => messages.reduce((bar, value) => suggestionBarReducer(bar, { type: 'message', message: value }), HIDDEN_BAR);
const bar = (state, props) => <SuggestionBar state={state} inserting={false} onInsert={() => {}} onDismiss={() => {}} {...props} />;
const status = () => screen.queryByRole('status', { name: 'Suggested next prompt' });
// By role, so a button that only holds its place is not one: it cannot be seen, reached or pressed.
const buttons = () => screen.queryAllByRole('button').map(item => item.textContent);
const reasonsOf = state => Object.keys(REASON_MATRIX).filter(reason => REASON_MATRIX[reason].state === state);

it('covers every provider, state and reason, and the bar has words for no other', () => {
  expect(Object.keys(PROVIDER_MATRIX).sort()).toEqual([...SUGGESTION_PROVIDERS].sort());
  expect(Object.keys(STATE_MATRIX).sort()).toEqual([...SUGGESTION_STATES].sort());
  expect(reasonsOf('withheld').sort()).toEqual([...WITHHELD_REASONS].sort());
  expect(reasonsOf('failed').sort()).toEqual([...FAILURE_REASONS].sort());
  expect(REASON_TEXT).toEqual(Object.fromEntries(Object.entries(REASON_MATRIX).map(([reason, { words }]) => [reason, words])));
});

// One complete message for every state, and for every reason of a state that has some.
const everyMessage = Object.entries(STATE_MATRIX).flatMap(([state, expected]) => {
  const reasons = reasonsOf(state);
  if (reasons.length) return reasons.map(reason => [`${state}, ${reason}`, message(state, { reason }), expected]);
  return [[state, state === 'visible' ? shown('Run the test.') : message(state), expected]];
});

describe.each(everyMessage)('%s', (_, state, expected) => {
  it(expected.bar ? 'has a bar' : 'has no bar', () => {
    expect(reduce(state).view).toBe(expected.bar ? state.state : 'hidden');
    const { container } = render(bar(state));
    if (expected.bar) expect(status().dataset.state).toBe(state.state);
    else expect(container.innerHTML).toBe('');
    expect(buttons()).toEqual(expected.buttons);
  });

  it('takes away the suggestion that was there before it', () => {
    const view = render(bar(shown('Push the fix.', 'example-0')));
    view.rerender(bar(state));
    expect(screen.queryByText('Push the fix.')).toBeNull();
    expect(reduce(shown('Push the fix.', 'example-0'), state)).toEqual(reduce(state));
  });
});

it.each(Object.entries(REASON_MATRIX))('says why for %s, in words anybody can read', (reason, { state, words }) => {
  render(bar(message(state, { reason })));
  expect(within(status()).getByText(`Suggestion unavailable · ${words}`)).toBeTruthy();
  expect(status().textContent).not.toContain(reason);
});

describe.each(Object.entries(PROVIDER_MATRIX))('%s', (_, { suggestion, missing }) => {
  it('goes from preparing to its suggestion to nothing', () => {
    const onInsert = vi.fn();
    const onDismiss = vi.fn();
    const view = render(bar(message('pending'), { onInsert, onDismiss }));
    expect(buttons()).toEqual([]);
    view.rerender(bar(shown(suggestion), { onInsert, onDismiss }));
    expect(within(status()).getByText(suggestion)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Insert/ }));
    expect([onInsert, onDismiss].map(({ mock }) => mock.calls.length)).toEqual([1, 0]);
    view.rerender(bar(message('finished'), { onInsert, onDismiss }));
    expect(status()).toBeNull();
  });

  it('keeps a dismissed suggestion away and shows the one after it', () => {
    const onDismiss = vi.fn();
    const view = render(bar(shown(suggestion), { onDismiss }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    view.rerender(bar(shown(suggestion), { onDismiss }));
    expect(status()).toBeNull();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    view.rerender(bar(shown(suggestion, 'example-2'), { onDismiss }));
    expect(within(status()).getByText(suggestion)).toBeTruthy();
  });

  it(`allows dismissal without the ${missing.field}`, () => {
    const onDismiss = vi.fn();
    render(bar(message('withheld', { reason: missing.reason }), { onDismiss }));
    expect(within(status()).getByText(`Suggestion unavailable · ${REASON_MATRIX[missing.reason].words}`)).toBeTruthy();
    expect(screen.queryByText(suggestion)).toBeNull();
    expect(buttons()).toEqual(['Dismiss']);
    fireEvent.click(within(status()).getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

describe('the text of a suggestion', () => {
  it.each(Object.entries(ACCEPTED_TEXTS))('shows %s as it is', (_, text) => {
    render(bar(shown(text)));
    expect(status().querySelector('.suggestion-bar-text').textContent).toBe(text);
  });

  it.each(Object.entries(REFUSED_TEXTS))('refuses %s', (_, text) => {
    expect(() => reduce(shown(text))).toThrow('text: ');
  });

  it.each(Object.keys(REASON_MATRIX))('refuses the reason %s under another state', reason => {
    for (const state of Object.keys(STATE_MATRIX).filter(name => name !== REASON_MATRIX[reason].state)) {
      expect(() => reduce(message(state, { reason })), state).toThrow('reason: ');
    }
  });
});
