import { describe, expect, it } from 'vitest';

import { adviceIssues } from '../../shared/prompt-suggestions.mjs';
import { InvalidReplyError, readAdvisoryReply } from '../prompt-suggestions/reply.js';

const reply = { kind: 'suggestion', text: 'Run the focused test again.' };
const decline = '{"kind":"none"}';
const asJSON = value => Buffer.from(JSON.stringify(value));
const message = (text = JSON.stringify(reply)) => ({
  type: 'item.completed', item: { type: 'agent_message', text },
});
const turnCompleted = { type: 'turn.completed' };
const codex = (...events) => Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n');
const claude = result => asJSON({ type: 'result', is_error: false, result });

function expectInvalid(format, input, fault) {
  const parse = () => readAdvisoryReply(format, typeof input === 'string' ? Buffer.from(input) : input);
  expect(parse).toThrow(InvalidReplyError);
  try {
    parse();
  } catch (error) {
    expect(error.code).toBe('invalid_reply');
    expect(error.message).toMatch(fault);
    expect(error.message).not.toContain('PRIVATE_SENTINEL');
    expect(error).not.toHaveProperty('cause');
  }
}

describe('advisory reply', () => {
  it.each([['one scalar', 'a'], ['500 scalars', 'a'.repeat(500)],
    ['500 astral scalars', '🙂'.repeat(500)], ['joined emoji', '👩‍💻']])('accepts %s', (_, text) => {
    const value = { kind: 'suggestion', text };
    expect(readAdvisoryReply('json', asJSON(value))).toEqual(value);
  });

  it('accepts JSON whitespace and an explicit decline in each format', () => {
    expect(readAdvisoryReply('json', Buffer.from(' \t\r\n' + decline + ' \t\r\n'))).toEqual({ kind: 'none' });
    expect(readAdvisoryReply('json-result', claude(decline))).toEqual({ kind: 'none' });
    expect(readAdvisoryReply('codex-jsonl', codex(message(decline), turnCompleted))).toEqual({ kind: 'none' });
  });

  it.each([
    ['501 scalars', 'a'.repeat(501)], ['empty', ''], ['blank', ' '], ['leading space', ' a'],
    ['trailing space', 'a '], ['lone high surrogate', '\ud800'], ['lone low surrogate', '\udc00'],
    ['CR', 'a\rb'], ['LF', 'a\nb'], ['tab', 'a\tb'], ['ESC', 'a\x1b[31mb'],
    ['C1', 'a\x85b'], ['line separator', 'a\u2028b'], ['paragraph separator', 'a\u2029b'],
    ...Array.from('\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069',
      control => ['bidi U+' + control.codePointAt(0).toString(16), 'a' + control + 'b']),
  ])('rejects %s in the single-line text rule', (_, text) => {
    const candidate = { kind: 'suggestion', text };
    expect(adviceIssues(candidate)).toEqual([expect.objectContaining({ field: 'text' })]);
    expectInvalid('json', asJSON(candidate), /text/);
  });

  it.each(['\\u2028', '\\u2029', '\\ud800', '\\udc00'])('rejects the JSON escape %s in text', escape => {
    expectInvalid('json', '{"kind":"suggestion","text":"a' + escape + 'b"}', /text/);
  });

  it.each([
    ['', /empty/],
    [' \t\n', /empty/],
    ['\ufeff' + decline, /JSON/],
    ['\u00a0' + decline, /JSON/],
    ['[' + decline + ']', /object/],
    ['null', /object/],
    [decline + '\n' + decline, /JSON/],
    ['PRIVATE_SENTINEL ' + decline, /JSON/],
    [decline + ' PRIVATE_SENTINEL', /JSON/],
    ['```json\n' + decline + '\n```', /JSON/],
    ['{"kind":"suggestion","text":"first\nsecond"}', /JSON/],
    ['{"kind":"suggestion","text":PRIVATE_SENTINEL}', /JSON/],
    ['{"kind":"none"', /JSON/],
    ['{"kind":"none","text":"PRIVATE_SENTINEL"}', /fields/],
    ['{"kind":"suggestion","text":"a","extra":"PRIVATE_SENTINEL"}', /fields/],
    ['{"kind":"unknown","text":"PRIVATE_SENTINEL"}', /kind/],
    ['{"kind":"suggestion"}', /text/],
    ['{"kind":"suggestion","text":23}', /text/],
    ['{"kind":"none","kind":"none"}', /duplicate/],
    ['{"kind":"none","k\\u0069nd":"PRIVATE_SENTINEL"}', /duplicate/],
    ['{"kind":"none","extra":[{"a":1,"a":2}]}', /duplicate/],
  ])('rejects invalid JSON or schema case %#', (input, fault) => {
    expectInvalid('json', input, fault);
  });

  it('rejects invalid UTF-8, including attempted UTF-8 encoding of a raw lone surrogate', () => {
    for (const invalid of [[0xff], [0xed, 0xa0, 0x80]]) {
      const bytes = Buffer.concat([
        Buffer.from('{"kind":"suggestion","text":"'), Buffer.from(invalid), Buffer.from('"}'),
      ]);
      expectInvalid('json', bytes, /UTF-8/);
    }
  });

  it('rejects a string instead of bytes and an unknown format', () => {
    expectInvalid('json', new Uint8Array(Buffer.from(decline)), /bytes/);
    expectInvalid('unknown', decline, /format/);
    expectInvalid('toString', decline, /format/);
  });

  it('accepts JSON-looking literal text without scanning it for fields', () => {
    const value = { kind: 'suggestion', text: 'Try { "kind": "none", "kind": "none" } as a test fixture.' };
    expect(readAdvisoryReply('json', asJSON(value))).toEqual(value);
  });
});

describe('advisory provider envelopes', () => {
  it('unwraps one Claude result or one Codex message amid lifecycle and reasoning events', () => {
    expect(readAdvisoryReply('json-result', claude(JSON.stringify(reply)))).toEqual(reply);
    expect(readAdvisoryReply('codex-jsonl', codex(
      { type: 'thread.started' }, { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'reasoning', text: 'PRIVATE_SENTINEL' } },
      message(), turnCompleted,
    ))).toEqual(reply);
  });

  it.each([
    ['tool call', codex({ type: 'item.completed', item: { type: 'command_execution' } }, message(), turnCompleted)],
    ['second message', codex(message(), message(), turnCompleted)],
    ['error', codex({ type: 'error', message: 'PRIVATE_SENTINEL' }, message(), turnCompleted)],
    ['event after completion', codex(message(), turnCompleted, { type: 'item.started', item: { type: 'reasoning' } })],
    ['missing completion', codex(message())],
  ])('rejects Codex %s', (_, bytes) => {
    expectInvalid('codex-jsonl', bytes, /envelope/);
  });

  it.each([
    { type: 'result', is_error: true, result: 'PRIVATE_SENTINEL' },
    { type: 'result', is_error: false },
  ])('rejects a failed or missing Claude result %#', envelope => {
    expectInvalid('json-result', asJSON(envelope), /envelope/);
  });

  it('rejects duplicate keys inside envelopes and inside the wrapped reply', () => {
    expectInvalid('codex-jsonl',
      '{"type":"item.completed","item":{"type":"agent_message","t\\u0065xt":"PRIVATE_SENTINEL","text":"{}"}}\n'
      + '{"type":"turn.completed"}\n', /duplicate/);
    expectInvalid('json-result',
      '{"type":"result","is_error":false,"meta":[{"a":1,"a":2}],"result":"PRIVATE_SENTINEL"}', /duplicate/);
    const duplicateReply = '{"kind":"none","kind":"PRIVATE_SENTINEL"}';
    expectInvalid('json-result', claude(duplicateReply), /duplicate/);
    expectInvalid('codex-jsonl', codex(message(duplicateReply), turnCompleted), /duplicate/);
  });

  it('rejects a byte order mark and empty output for each envelope format', () => {
    for (const [format, bytes] of [['json-result', claude(decline)], ['codex-jsonl', codex(message(), turnCompleted)]]) {
      expectInvalid(format, Buffer.concat([Buffer.from('\ufeff'), bytes]), /JSON/);
      expectInvalid(format, Buffer.alloc(0), /empty/);
    }
  });
});
