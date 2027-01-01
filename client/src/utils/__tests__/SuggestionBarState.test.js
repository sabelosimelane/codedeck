// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { FAILURE_REASONS, SUGGESTION_STATES, WITHHELD_REASONS } from '../../../../shared/prompt-suggestions.mjs';
import { DECLINED_TEXT, HIDDEN_BAR, isInsertShortcut, REASON_TEXT, suggestionBarReducer } from '../suggestionBar.js';

const TEXT = 'Compare the failure on the base branch.';
const extra = {
  visible: { id: 'example-1', text: TEXT },
  withheld: { reason: 'missing_objective' },
  failed: { reason: 'timeout' },
};
const message = (state, more = extra[state]) => ({ type: 'suggestion_state', state, ...more });
const show = (state, more) => ({ type: 'message', message: message(state, more) });
const run = (...events) => events.reduce(suggestionBarReducer, HIDDEN_BAR);

describe('what the bar shows', () => {
  it.each([
    ['inactive', 'hidden'], ['waiting', 'hidden'], ['finished', 'hidden'],
    ['pending', 'pending'], ['visible', 'visible'], ['withheld', 'withheld'], ['failed', 'failed'],
    ['declined', 'declined'],
  ])('shows the state %s as %s', (state, view) => {
    expect(run(show(state)).view).toBe(view);
    // Whatever was shown before.
    expect(run(show('visible', { id: 'before', text: 'Before.' }), show(state)).view).toBe(view);
  });

  it('knows every state of the protocol', () => {
    for (const state of SUGGESTION_STATES) expect(() => run(show(state))).not.toThrow();
  });

  it('keeps only the text of the current suggestion', () => {
    expect(run(show('visible'))).toMatchObject({ id: 'example-1', text: TEXT, reason: null, inserting: false });
    expect(run(show('visible'), show('withheld'))).toMatchObject({ id: null, text: null, reason: 'missing_objective' });
    expect(run(show('failed'), show('pending'))).toMatchObject({ id: null, text: null, reason: null });
  });

  it('hides without a message', () => {
    expect(run(show('visible'), { type: 'message', message: null })).toEqual(HIDDEN_BAR);
  });

  it('says so when the advisor declined, without a suggestion or a reason', () => {
    expect(run(show('pending'), show('declined'))).toEqual({ ...HIDDEN_BAR, view: 'declined' });
    expect(DECLINED_TEXT).toBe('No suggestion · Nothing to add. If the agent asked you something, that answer is yours.');
  });

  it('hides when the request ended otherwise, which arrives as finished after pending', () => {
    expect(run(show('pending'), show('finished'))).toEqual(HIDDEN_BAR);
  });

  it('changes nothing in the bar it was given', () => {
    const bar = Object.freeze(run(show('visible')));
    suggestionBarReducer(bar, { type: 'inserting', value: true });
    expect(bar.inserting).toBe(false);
    expect(Object.isFrozen(HIDDEN_BAR)).toBe(true);
  });
});

describe('inserting', () => {
  it('marks a visible suggestion and takes the mark back', () => {
    const inserting = run(show('visible'), { type: 'inserting', value: true });
    expect(inserting).toMatchObject({ view: 'visible', text: TEXT, inserting: true });
    expect(suggestionBarReducer(inserting, { type: 'inserting', value: false }).inserting).toBe(false);
  });

  it.each(['pending', 'withheld', 'failed', 'declined', 'finished'])('means nothing in the state %s', state => {
    expect(run(show(state), { type: 'inserting', value: true }).inserting).toBe(false);
  });

  it('ends with the next state, and belongs to one suggestion', () => {
    const inserting = run(show('visible'), { type: 'inserting', value: true });
    expect(suggestionBarReducer(inserting, show('visible')).inserting).toBe(true);
    expect(suggestionBarReducer(inserting, show('visible', { id: 'example-2', text: TEXT })).inserting).toBe(false);
    expect(suggestionBarReducer(inserting, show('finished'))).toEqual(HIDDEN_BAR);
  });
});

describe('dismissed', () => {
  it('hides the suggestion, also when the same one is shown again', () => {
    const dismissed = run(show('visible'), { type: 'dismissed', id: 'example-1' });
    expect(dismissed.view).toBe('hidden');
    expect(suggestionBarReducer(dismissed, show('visible')).view).toBe('hidden');
    expect(suggestionBarReducer(dismissed, show('visible', { id: 'example-2', text: TEXT })).view).toBe('visible');
  });

  it('leaves another suggestion alone', () => {
    expect(run(show('visible'), { type: 'dismissed', id: 'older' }).view).toBe('visible');
  });
});

describe('what it refuses', () => {
  it.each([
    ['an unknown state', show('thinking', {})],
    ['an unknown reason', show('withheld', { reason: 'because' })],
    ['a reason of another state', show('failed', { reason: 'missing_objective' })],
    ['a suggestion without text', show('visible', { id: 'example-1' })],
    ['a missing message', { type: 'message' }],
    ['a mark that is not true or false', { type: 'inserting', value: 'yes' }],
    ['a dismissal without an id', { type: 'dismissed' }],
    ['an unknown event', { type: 'opened' }],
    ['no event', null],
  ])('throws on %s', (_, event) => {
    expect(() => suggestionBarReducer(HIDDEN_BAR, event)).toThrow(TypeError);
  });
});

describe('the words for a reason', () => {
  it('has different plain words for every current reason, and no others', () => {
    const reasons = [...WITHHELD_REASONS, ...FAILURE_REASONS];
    expect(reasons).toHaveLength(12);
    expect(reasons).not.toContain('instructions_unavailable');
    expect(Object.keys(REASON_TEXT).sort()).toEqual([...reasons].sort());
    expect(new Set(Object.values(REASON_TEXT)).size).toBe(reasons.length);
    for (const words of Object.values(REASON_TEXT)) expect(words).toMatch(/^[A-Z][^_]{5,60}[^.]$/);
    expect(REASON_TEXT.missing_objective).toBe('Original request missing');
  });
});

describe('the shortcut', () => {
  const key = more => ({ code: 'Space', key: ' ', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, isComposing: false, repeat: false, ...more });

  it('is Ctrl+Shift+Space, also while it is held down', () => {
    expect(isInsertShortcut(key())).toBe(true);
    expect(isInsertShortcut(key({ repeat: true }))).toBe(true);
  });

  it.each([
    ['Ctrl+Space', { shiftKey: false }],
    ['Shift+Space', { ctrlKey: false }],
    ['Space', { ctrlKey: false, shiftKey: false }],
    ['Ctrl+Alt+Shift+Space', { altKey: true }],
    ['Cmd+Ctrl+Shift+Space', { metaKey: true }],
    ['a key of an input method', { isComposing: true }],
    ['Tab', { code: 'Tab', key: 'Tab', ctrlKey: false, shiftKey: false }],
    ['Enter', { code: 'Enter', key: 'Enter', ctrlKey: false, shiftKey: false }],
    ['Ctrl+Shift+Enter', { code: 'Enter', key: 'Enter' }],
    ['Escape', { code: 'Escape', key: 'Escape', ctrlKey: false, shiftKey: false }],
    ['ArrowRight', { code: 'ArrowRight', key: 'ArrowRight', ctrlKey: false, shiftKey: false }],
  ])('is not %s', (_, more) => {
    expect(isInsertShortcut(key(more))).toBe(false);
  });
});
