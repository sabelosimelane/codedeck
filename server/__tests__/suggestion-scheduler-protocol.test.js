import { describe, expect, it } from 'vitest';
import {
  focusMessageIssues, requireFocusMessage, stateMessageIssues, requireStateMessage,
} from '../../shared/suggestion-protocol.mjs';
import { FAILURE_REASONS, WITHHELD_REASONS } from '../../shared/prompt-suggestions.mjs';

const focus = { type: 'suggestion_focus', active: true, inputGeneration: 0 };
const state = (state, fields = {}) => ({ type: 'suggestion_state', state, ...fields });
const visible = state('visible', { id: 'opaque_1', text: 'Check the base branch.' });
const withheld = state('withheld', { reason: 'missing_objective' });
const failed = state('failed', { reason: 'invalid_data' });

function expectRejected(issuesFor, requireMessage, message, field) {
  expect(issuesFor(message)).toEqual(expect.arrayContaining([
    { field, message: expect.any(String) },
  ]));
  expect(() => requireMessage(message)).toThrow(TypeError);
  expect(() => requireMessage(message)).toThrow(field);
}

describe.each([
  ['focus', focusMessageIssues, requireFocusMessage, [focus]],
  ['state', stateMessageIssues, requireStateMessage, [visible, withheld, failed]],
])('%s message boundary', (_name, issuesFor, requireMessage, frames) => {
  it.each([null, undefined, [], 42, 'frame', new Date()])('rejects non-record input %s', value => {
    expectRejected(issuesFor, requireMessage, value, 'value');
  });

  it.each(frames.flatMap(frame => Object.keys(frame).map(field => [frame, field])))(
    'requires own field %j %s to be present and non-null',
    (frame, field) => {
      const missing = { ...frame };
      delete missing[field];
      expectRejected(issuesFor, requireMessage, missing, field);
      expectRejected(issuesFor, requireMessage, { ...frame, [field]: null }, field);
    },
  );

  it('rejects surplus fields without echoing their names or values', () => {
    const message = { ...frames[0], ['privateExtraName']: 'privateExtraValue' };
    expectRejected(issuesFor, requireMessage, message, '(unknown)');
    expect(JSON.stringify(issuesFor(message))).not.toMatch(/privateExtra/);
    expect(() => requireMessage(message)).not.toThrow(/privateExtra/);
  });
});

describe('suggestion_focus', () => {
  it.each([
    focus,
    { ...focus, active: false, inputGeneration: Number.MAX_SAFE_INTEGER },
  ])('accepts a complete focus frame %j', frame => {
    expect(focusMessageIssues(frame)).toEqual([]);
    expect(requireFocusMessage(frame)).toBe(frame);
  });

  it.each([
    ['type', 3], ['type', 'suggestion_state'], ['active', 1], ['active', 'false'],
    ['inputGeneration', '4'], ['inputGeneration', -1], ['inputGeneration', 0.5],
    ['inputGeneration', Number.MAX_SAFE_INTEGER + 1], ['inputGeneration', Infinity],
    ['inputGeneration', NaN],
  ])('rejects invalid %s (%s)', (field, value) => {
    expectRejected(focusMessageIssues, requireFocusMessage, { ...focus, [field]: value }, field);
  });

  it.each(['sessionId', 'controllerId', 'paneId', 'hostId', 'incarnationId'])(
    'rejects client-supplied identity %s',
    field => {
      expectRejected(focusMessageIssues, requireFocusMessage, { ...focus, [field]: 'forged' }, '(unknown)');
    },
  );
});

describe('suggestion_state', () => {
  it.each([
    state('inactive'), state('waiting'), state('pending'), state('finished'), state('declined'), visible,
    state('visible', { id: '-', text: 'x' }),
    state('visible', { id: 'a'.repeat(128), text: '😀'.repeat(500) }),
    ...WITHHELD_REASONS.map(reason => state('withheld', { reason })),
    ...FAILURE_REASONS.map(reason => state('failed', { reason })),
  ])('accepts the fields for %j', frame => {
    expect(stateMessageIssues(frame)).toEqual([]);
    expect(requireStateMessage(frame)).toBe(frame);
  });

  it.each([
    ['type', false], ['type', 'suggestion_focus'], ['state', []], ['state', 'unrecognized'],
    ['id', 1], ['id', ''], ['id', 'a'.repeat(129)], ['id', 'opaque.id'], ['id', 'opaque/id'],
    ['id', 'opaque\n'], ['id', ' opaque'], ['id', 'é'],
    ['text', []], ['text', ''], ['text', ' leading'], ['text', 'trailing '],
    ['text', 'line\nline'], ['text', 'bell\x07sound'], ['text', 'escape\x1bsequence'],
    ['text', 'bidi\u202Emark'], ['text', 'paragraph\u2029separator'],
    ['text', '\ud800'], ['text', '😀'.repeat(501)],
  ])('rejects invalid %s (%s)', (field, value) => {
    expectRejected(stateMessageIssues, requireStateMessage, { ...visible, [field]: value }, field);
  });

  it.each([
    [withheld, false], [withheld, 'invalid_data'], [withheld, 'privateReason'],
    [failed, 0], [failed, 'missing_objective'], [failed, 'privateReason'],
  ])('rejects a reason outside the matching state (%j, %s)', (frame, reason) => {
    const invalid = { ...frame, reason };
    expectRejected(stateMessageIssues, requireStateMessage, invalid, 'reason');
    expect(() => requireStateMessage(invalid)).not.toThrow(/privateReason/);
  });

  it.each([
    ...['inactive', 'waiting', 'pending', 'finished', 'declined'].flatMap(name => (
      ['id', 'text', 'reason'].map(field => [state(name), field])
    )),
    [withheld, 'id'], [withheld, 'text'], [failed, 'id'], [failed, 'text'], [visible, 'reason'],
  ])('rejects a known field when its state does not allow it (%j, %s)', (frame, field) => {
    expectRejected(stateMessageIssues, requireStateMessage, { ...frame, [field]: 'surplus' }, field);
  });

  it('keeps invalid text and IDs out of diagnostics', () => {
    const frame = { ...visible, id: 'private/id', text: 'private\ntext' };
    expectRejected(stateMessageIssues, requireStateMessage, frame, 'id');
    expectRejected(stateMessageIssues, requireStateMessage, frame, 'text');
    expect(JSON.stringify(stateMessageIssues(frame))).not.toContain('private');
    expect(() => requireStateMessage(frame)).not.toThrow(/private/);
  });
});
