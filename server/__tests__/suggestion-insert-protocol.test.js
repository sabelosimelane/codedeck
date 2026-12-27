import { describe, expect, it } from 'vitest';
import {
  actionMessageIssues, insertMessageIssues, requireActionMessage, requireInsertMessage,
} from '../../shared/suggestion-protocol.mjs';

const action = { type: 'suggestion_action', id: 'offer-1', action: 'insert' };
const insert = { type: 'suggestion_insert', id: 'offer-1', inputGeneration: 0 };

describe('suggestion insertion messages', () => {
  it('accepts exact insert and dismiss actions and an insertion authorization', () => {
    expect(requireActionMessage(action)).toBe(action);
    expect(actionMessageIssues({ ...action, action: 'dismiss' })).toEqual([]);
    expect(requireInsertMessage(insert)).toBe(insert);
    expect(insertMessageIssues({ ...insert, inputGeneration: Number.MAX_SAFE_INTEGER })).toEqual([]);
  });

  it.each([
    [requireActionMessage, action, 'type', 'private'],
    [requireActionMessage, action, 'id', 'private text'],
    [requireActionMessage, action, 'id', 'a'.repeat(129)],
    [requireActionMessage, action, 'action', 'private'],
    [requireInsertMessage, insert, 'type', 'private'],
    [requireInsertMessage, insert, 'id', undefined],
    [requireInsertMessage, insert, 'inputGeneration', -1],
    [requireInsertMessage, insert, 'inputGeneration', Number.MAX_SAFE_INTEGER + 1],
    [requireInsertMessage, insert, 'inputGeneration', '0'],
  ])('rejects invalid fields without leaking values', (requireFrame, frame, field, value) => {
    expect(() => requireFrame({ ...frame, [field]: value })).toThrow(new RegExp(field));
    expect(() => requireFrame({ ...frame, [field]: value })).not.toThrow(/private/);
  });

  it.each([[requireActionMessage, action], [requireInsertMessage, insert]])(
    'rejects non-records and extra fields without exposing unknown names or values',
    (requireFrame, frame) => {
      expect(() => requireFrame(null)).toThrow(/Expected an object/);
      expect(() => requireFrame({ ...frame, text: 'private' })).toThrow(/text: Unexpected field/);
      expect(() => requireFrame({ ...frame, privateKey: 'private' })).toThrow(/\(unknown\): Unexpected field/);
      expect(() => requireFrame({ ...frame, privateKey: 'private' })).not.toThrow(/private/);
    },
  );
});
