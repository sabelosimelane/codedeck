// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { FAILURE_REASONS, WITHHELD_REASONS } from '../../../../shared/prompt-suggestions.mjs';
import { DECLINED_TEXT, REASON_TEXT } from '../../utils/suggestionBar.js';
import ShortcutsOverlay from '../ShortcutsOverlay.jsx';
import SuggestionBar from '../SuggestionBar.jsx';

afterEach(cleanup);

const TEXT = 'Compare the failure on the base branch.';
const message = (state, more) => ({ type: 'suggestion_state', state, ...more });
const visible = (text = TEXT, id = 'example-1') => message('visible', { id, text });
const bar = props => <SuggestionBar state={null} inserting={false} onInsert={() => {}} onDismiss={() => {}} {...props} />;
const status = () => screen.getByRole('status', { name: 'Suggested next prompt' });
const button = name => screen.getByRole('button', { name });

describe('what is shown', () => {
  it('lists only supported reasons for conversation-only suggestions', () => {
    expect(Object.keys(REASON_TEXT).sort()).toEqual([...WITHHELD_REASONS, ...FAILURE_REASONS].sort());
    expect(REASON_TEXT).not.toHaveProperty('instructions_unavailable');
  });

  it.each([
    ['nothing yet', null], ['inactive', message('inactive')],
    ['waiting', message('waiting')], ['finished', message('finished')],
  ])('draws nothing for %s', (_, state) => {
    expect(render(bar({ state })).container.innerHTML).toBe('');
  });

  it('says that a suggestion is being prepared, without a control', () => {
    render(bar({ state: message('pending') }));
    expect(status().dataset.state).toBe('pending');
    expect(within(status()).getByText('Preparing a suggestion…')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the suggestion with both controls, and the shortcut beside Insert', () => {
    render(bar({ state: visible() }));
    expect(status().dataset.state).toBe('visible');
    expect(within(status()).getByText(TEXT)).toBeTruthy();
    expect(button(/^Insert/).querySelector('kbd').textContent).toBe('Ctrl+Shift+Space');
    expect(button(/^Insert/).getAttribute('aria-keyshortcuts')).toBe('Control+Shift+Space');
    expect(button(/^Dismiss/)).toBeTruthy();
  });

  it.each([
    ...WITHHELD_REASONS.map(reason => ['withheld', reason]),
    ...FAILURE_REASONS.map(reason => ['failed', reason]),
  ])('%s: writes out the reason %s', (state, reason) => {
    const onDismiss = vi.fn();
    render(bar({ state: message(state, { reason }), onDismiss }));
    expect(status().dataset.state).toBe(state);
    expect(within(status()).getByText(`Suggestion unavailable · ${REASON_TEXT[reason]}`)).toBeTruthy();
    expect(status().querySelector('[title]')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Insert/ })).toBeNull();
    fireEvent.click(button('Dismiss'));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('says that the advisor has no suggestion, with Dismiss alone', () => {
    const onDismiss = vi.fn();
    render(bar({ state: message('declined'), onDismiss }));
    expect(status().dataset.state).toBe('declined');
    expect(within(status()).getByText(DECLINED_TEXT)).toBeTruthy();
    expect(status().textContent).not.toContain('unavailable');
    expect(screen.queryByRole('button', { name: /^Insert/ })).toBeNull();
    fireEvent.click(button('Dismiss'));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('refuses a state or reason it does not know', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(bar({ state: message('thinking') }))).toThrow(TypeError);
    expect(() => render(bar({ state: message('failed', { reason: 'because' }) }))).toThrow(TypeError);
    quiet.mockRestore();
  });

  it('shows markup in a suggestion as text', () => {
    const text = 'Remove <img src=x onerror="alert(1)"> and <b>try again</b>.';
    render(bar({ state: visible(text) }));
    expect(within(status()).getByText(text)).toBeTruthy();
    expect(status().querySelector('img, b')).toBeNull();
  });
});

describe('the controls', () => {
  it('calls back once per click', () => {
    const onInsert = vi.fn();
    const onDismiss = vi.fn();
    render(bar({ state: visible(), onInsert, onDismiss }));
    fireEvent.click(button(/^Insert/));
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(button(/^Dismiss/));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onInsert).toHaveBeenCalledTimes(1);
  });

  it('takes a dismissed suggestion away at once, and shows the next one', () => {
    const view = render(bar({ state: visible() }));
    fireEvent.click(button(/^Dismiss/));
    expect(screen.queryByRole('status')).toBeNull();
    view.rerender(bar({ state: visible('Run the failing test alone.', 'example-2') }));
    expect(screen.getByText('Run the failing test alone.')).toBeTruthy();
  });

  it('cannot be used while the suggestion is being inserted', () => {
    const onInsert = vi.fn();
    const onDismiss = vi.fn();
    render(bar({ state: visible(), inserting: true, onInsert, onDismiss }));
    for (const name of [/^Insert/, /^Dismiss/]) {
      expect(button(name).disabled).toBe(true);
      fireEvent.click(button(name));
    }
    expect(onInsert).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByText(TEXT)).toBeTruthy();
  });

  it('can be reached with the keyboard, Insert first', () => {
    render(bar({ state: visible() }));
    const buttons = screen.getAllByRole('button');
    expect(buttons.map(item => item.textContent.startsWith('Insert'))).toEqual([true, false]);
    for (const item of buttons) {
      expect(item.tagName).toBe('BUTTON');
      expect(item.type).toBe('button');
      expect(item.tabIndex).toBe(0);
      item.focus();
      expect(document.activeElement).toBe(item);
    }
  });
});

describe('the terminal keeps its focus and its keys', () => {
  it('never takes the focus when it appears or changes', () => {
    const page = props => <><textarea aria-label="terminal" />{bar(props)}</>;
    const view = render(page({}));
    const terminal = screen.getByLabelText('terminal');
    terminal.focus();
    for (const props of [
      { state: message('pending') }, { state: visible() }, { state: visible(), inserting: true },
      { state: message('withheld', { reason: 'missing_reply' }) }, { state: message('failed', { reason: 'timeout' }) },
      { state: message('finished') },
    ]) {
      view.rerender(page(props));
      expect(document.activeElement).toBe(terminal);
    }
  });

  it('does not move the focus when it is pressed with a pointer', () => {
    render(bar({ state: visible() }));
    // fireEvent answers false when the default action, moving the focus, was prevented.
    for (const target of [status(), screen.getByText(TEXT), button(/^Insert/), button(/^Dismiss/)]) {
      expect(fireEvent.mouseDown(target)).toBe(false);
    }
  });

  it.each([
    ['Tab', {}], ['Enter', {}], ['Escape', {}], ['ArrowRight', {}],
    [' ', { code: 'Space', ctrlKey: true }], ['a', {}],
  ])('leaves the key "%s" alone, inside and outside the bar', (key, more) => {
    const onInsert = vi.fn();
    const onDismiss = vi.fn();
    render(<><textarea aria-label="terminal" />{bar({ state: visible(), onInsert, onDismiss })}</>);
    for (const target of [screen.getByLabelText('terminal'), status(), button(/^Insert/)]) {
      expect(fireEvent.keyDown(target, { key, code: key, ...more })).toBe(true);
    }
    expect(onInsert).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByText(TEXT)).toBeTruthy();
  });
});

describe('the layout', () => {
  const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../suggestion-bar.css'), 'utf8');
  const rule = selector => {
    const found = css.split('}').find(part => part.split('{')[0].trim() === selector);
    if (!found) throw new Error(`no rule for ${selector}`);
    return found.split('{')[1];
  };

  it('wraps a long suggestion, also one word of 500 characters, down to 240 px', () => {
    const word = 'x'.repeat(500);
    render(bar({ state: visible(word) }));
    expect(screen.getByText(word).className).toBe('suggestion-bar-text');
    expect(rule('.suggestion-bar-text')).toMatch(/overflow-wrap: anywhere/);
    expect(rule('.suggestion-bar-text')).toMatch(/white-space: normal/);
    expect(rule('.suggestion-bar')).toMatch(/flex-wrap: wrap/);
    expect(rule('.suggestion-bar-body')).toMatch(/min-width: 0/);
    // Nothing is wider than what 240 px leave inside the padding.
    for (const [, px] of css.matchAll(/(?:min-width|width|flex): (?:\d+ \d+ )?(\d+)px/g)) {
      expect(Number(px)).toBeLessThanOrEqual(200);
    }
    expect(css).not.toMatch(/text-overflow|white-space: nowrap;[^}]*overflow: hidden/);
  });

  it('stays inside the reserved footer and scrolls instead of growing the terminal', () => {
    expect(rule('.suggestion-bar')).toMatch(/flex: none/);
    expect(rule('.suggestion-bar')).toMatch(/max-height: 100%/);
    expect(rule('.suggestion-bar')).toMatch(/overflow-y: auto/);
    expect(rule('.suggestion-bar')).not.toMatch(/max-height: 50%/);
  });

  it('already has the lines and the button row of a one-line suggestion while pending', () => {
    const shape = element => [...element.querySelectorAll('*')].map(item => `${item.tagName}.${item.className}`);
    const view = render(bar({ state: message('pending') }));
    const pending = shape(status());
    const reserved = status().querySelector('.suggestion-bar-actions');
    expect(reserved.style.visibility).toBe('hidden');
    view.rerender(bar({ state: visible() }));
    expect(shape(status())).toEqual(pending);
    expect(status().querySelector('.suggestion-bar-actions').style.visibility).toBe('');
  });

  it('lets a press on a disabled button reach the bar, which keeps the focus in the terminal', () => {
    expect(rule('.suggestion-bar button:disabled')).toMatch(/pointer-events: none/);
  });

  it('shows which button has the keyboard, and takes every color from the theme', () => {
    expect(rule('.suggestion-bar button:focus-visible')).toMatch(/outline: 2px solid var\(--accent\)/);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });
});

it('is listed among the keyboard shortcuts', () => {
  render(<ShortcutsOverlay onClose={() => {}} />);
  const row = screen.getByText('Insert suggested prompt').closest('.shortcuts-row');
  const keys = [...row.querySelectorAll('kbd')].map(kbd => kbd.textContent);
  expect(keys.slice(1)).toEqual(['⇧', 'Space']);
  expect(['⌃', 'Ctrl']).toContain(keys[0]);
});
