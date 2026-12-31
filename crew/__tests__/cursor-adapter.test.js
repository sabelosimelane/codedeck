import { describe, it, expect, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as cursor from '../src/adapters/cursor.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
const session = '734d399a-b971-4e66-b23c-f372e90adf63';
const turn = { model: 'auto', effort: null, conversationId: null, resume: false };
const help = 'Usage: cursor-agent [options] [command] [prompt...]\n\nStart the Cursor Agent\n';
const reply = (stdout, error = null, stderr = '') => execFile.mockImplementationOnce((_cmd, _args, _opts, callback) => callback(error, stdout, stderr));

describe('Cursor CLI', () => {
  it('starts the native CLI with stdin and resumes only the requested chat', () => {
    expect(cursor.command).toBe('cursor-agent');
    expect(cursor.newConversationId()).toBeNull();
    expect(cursor.note).toBe('may start its own');
    expect(cursor.efforts).toEqual([]);
    expect(cursor.env()).toEqual({});
    const flags = ['--print', '--output-format', 'stream-json', '--model', 'auto', '--force', '--trust'];
    expect(cursor.args(turn)).toEqual(flags);
    expect(cursor.args({ ...turn, resume: true, conversationId: session })).toEqual([...flags, '--resume', session]);
  });
  it.each([
    [{ model: null }, 'model'], [{ model: '--flag' }, 'model'], [{ effort: 'high' }, 'effort'],
    [{ resume: 'yes' }, 'resume'], [{ resume: true }, 'conversationId'], [{ conversationId: 'other' }, 'conversationId'],
    [{ resume: true, conversationId: '--flag' }, 'conversationId'],
  ])('rejects invalid CLI options %#', (patch, field) => {
    expect(() => cursor.args({ ...turn, ...patch })).toThrow(field);
  });
  it('parses the native model list, excluding descriptions, markers and UI text', async () => {
    reply(help);
    reply('Available models\n\n\u001b[32mauto\u001b[0m - Auto (current, default)\ncomposer-2.5 - Composer\n\nTip: use --model ID\n');
    await expect(cursor.models()).resolves.toEqual(['auto', 'composer-2.5']);
    expect(execFile).toHaveBeenLastCalledWith('cursor-agent', ['--list-models'], expect.any(Object), expect.any(Function));
  });
  it('keeps identity and catalog checks together inside the 15 second settings deadline', async () => {
    const start = execFile.mock.calls.length;
    reply(help);
    reply('Available models\nauto - Auto\n');
    await cursor.models();
    const deadlines = execFile.mock.calls.slice(start).map(call => call[2].timeout);
    expect(deadlines).toHaveLength(2);
    expect(deadlines[0] + deadlines[1]).toBeLessThan(15_000);
  });
  it.each(['not model output', 'Available models\n\n', 'Available models\n\n--invalid - example\n'])('rejects malformed models %#', async output => {
    reply(help); reply(output);
    await expect(cursor.models()).rejects.toThrow(/model/);
  });
  it('refuses the replacement CLI even when installed under Cursor’s name', async () => {
    reply('Grok Build TUI\nUsage: grok [OPTIONS]');
    await expect(cursor.models()).rejects.toThrow(/Grok Build/);
  });
  it('diagnoses authentication without disclosing CLI output', async () => {
    reply(help); reply('', { code: 1 }, 'Error: Authentication required. private');
    await expect(cursor.models()).rejects.toThrow(/^Cursor sign-in required$/);
  });
  it('retains the session on interruption and captures the terminal result and optional usage', () => {
    const first = JSON.stringify({ type: 'system', subtype: 'init', session_id: session });
    const end = { type: 'result', subtype: 'success', is_error: false, result: 'done', duration_ms: 1,
      duration_api_ms: 1, session_id: session, request_id: session };
    const read = (more) => cursor.read({ stdout: first + '\n' + JSON.stringify({ ...end, ...more }) });
    expect(cursor.read({ stdout: first })).toMatchObject({ outcome: 'failed', conversationId: session });
    expect(read({})).toMatchObject({ outcome: 'ok', conversationId: session, tokens: null, costUsd: null });
    expect(read({ usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 1 } }).tokens).toEqual({ input: 10, output: 3 });
    expect(read({ is_error: true, subtype: 'error', result: 'usage limit' }).outcome).toBe('usage_limit');
    expect(read({ session_id: 'invalid id' }).outcome).toBe('failed');
    expect(read({ usage: { inputTokens: -1, outputTokens: 4 } }).outcome).toBe('failed');
  });
});
