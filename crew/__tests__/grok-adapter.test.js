import { describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as grok from '../src/adapters/grok.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const id = 'e0850310-7703-4a03-aef9-f6f8c0c38a40';
const start = { model: 'grok-4.7', effort: 'high', conversationId: id, resume: false };
const catalog = 'Default model: grok-4.7\n\nAvailable models:\n  - default\n  * grok-4.7 (default)\n  - composer-2.5\n';
const init = { type: 'system', subtype: 'init', session_id: id };
const usage = { inputTokens: 42, outputTokens: 22, reasoningTokens: 10, cacheReadTokens: 12, cacheWriteTokens: 0 };
const result = changes => ({
  type: 'result', subtype: 'success', is_error: false, session_id: id, request_id: 'example', duration_ms: 128, duration_api_ms: 80,
  result: 'Complete', usage, ...changes,
});
const read = (...events) => grok.read({ stdout: events.map(event => JSON.stringify(event)).join('\n') + '\n' });

describe('Grok Build', () => {
  it('uses the explicit grok executable and one stdin turn, with no off-board workers', () => {
    expect(grok.command).toBe('grok');
    expect(grok.env()).toEqual({});
    expect(grok.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(grok.newConversationId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(grok.args(start)).toEqual([
      '-p', '--output-format', 'stream-json', '--no-subagents', '--always-approve',
      '--model', 'grok-4.7', '--reasoning-effort', 'high', '--session-id', id,
    ]);
  });

  it('resumes by UUID, never by a title or the latest session', () => {
    const resumed = grok.args({ ...start, resume: true, effort: null });
    expect(resumed.slice(-2)).toEqual(['--resume', id]);
    for (const flag of ['--reasoning-effort', '--continue', '--session-id']) expect(resumed).not.toContain(flag);
  });

  it.each([
    [{ model: null }, 'model'], [{ model: '--other' }, 'model'], [{ effort: 'unknown' }, 'effort'],
    [{ resume: 1 }, 'resume'], [{ conversationId: null }, 'conversationId'], [{ resume: true, conversationId: 'title' }, 'conversationId'],
  ])('refuses invalid arguments %#', (changes, name) => {
    expect(() => grok.args({ ...start, ...changes })).toThrow(name);
  });

  it('extracts model IDs from the installed CLI catalog, ignoring the login and default markers', async () => {
    execFile.mockImplementationOnce((program, args, options, done) => done(null, 'You are logged in.\n\n' + catalog));
    await expect(grok.models()).resolves.toEqual(['default', 'grok-4.7', 'composer-2.5']);
    expect(execFile).toHaveBeenCalledWith('grok', ['models'], expect.objectContaining({ timeout: 12000 }), expect.any(Function));
  });

  it.each(['', 'No models', 'Available models:\n', catalog + '  - bad id\n', catalog + '  - --flag\n'])('rejects bad lists %#', async stdout => {
    execFile.mockImplementationOnce((program, args, options, done) => done(null, stdout));
    await expect(grok.models()).rejects.toThrow(/model/);
  });

  it.each([['ENOENT', /not installed/], [1, /could not list/]])('keeps CLI diagnostics out of catalog errors %#', async (code, problem) => {
    execFile.mockImplementationOnce((program, args, options, done) => done({ code, message: 'private' }, '', 'private'));
    const request = grok.models();
    await expect(request).rejects.toThrow(problem);
    await expect(request).rejects.not.toThrow('private');
  });

  it('reports the final usage once, without inferring cost', () => {
    expect(grok.totals).toEqual({ tokens: false, cost: false });
    const events = ['user', 'thinking', 'assistant', 'tool_call'].map(type => ({ type, session_id: id }));
    expect(read(init, ...events, result())).toEqual({
      conversationId: id, outcome: 'ok', tokens: { input: 42, output: 22 }, costUsd: null,
    });
    expect(read(result())).toEqual(read(init, result()));
    expect(read(result({ usage: undefined, request_id: undefined }))).toMatchObject({ outcome: 'ok', tokens: null, costUsd: null });
    expect(read(result({ usage: { inputTokens: 0, outputTokens: 0 } })).tokens).toEqual({ input: 0, output: 0 });
  });

  it('recognizes failed results including usage limits, even after a normal launch', () => {
    const error = { subtype: 'error', is_error: true };
    expect(read(init, result({ ...error, result: 'failure' }))).toMatchObject({ outcome: 'failed', conversationId: id });
    expect(read(init, result({ ...error, result: 'Usage limit reached' }))).toMatchObject({
      outcome: 'usage_limit', retryAt: null, conversationId: id,
    });
    expect(read(init, result({ result: 'Usage limit reached' })).outcome).toBe('ok');
  });

  it('preserves an interrupted conversation without accepting truncated or duplicate output', () => {
    expect(read(init)).toEqual({ conversationId: id, outcome: 'failed', costUsd: null, tokens: null });
    expect(read().outcome).toBe('failed');
    expect(grok.read({ stdout: 'bad' }).outcome).toBe('failed');
    expect(read(init, result(), result()).outcome).toBe('failed');
    expect(read(init, result(), init).outcome).toBe('failed');
    expect(read(init, { type: 'error', session_id: id }, result()).outcome).toBe('failed');
  });

  it.each([
    { session_id: 'title' }, { session_id: '4f96b188-42b7-48e0-b625-8271ba6b4ee8' },
    { is_error: true }, { is_error: 'no' }, { subtype: 'retry' }, { result: null },
    { duration_ms: -1 }, { duration_api_ms: '42' }, { request_id: '' }, { usage: null },
    ...Object.keys(usage).map(field => ({ usage: { ...usage, [field]: -1 } })),
  ])('does not accept malformed or inconsistent events %#', changes => {
    expect(read(init, result(changes)).outcome).toBe('failed');
  });
});
