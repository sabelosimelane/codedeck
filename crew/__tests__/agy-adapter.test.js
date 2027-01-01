import { describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as agy from '../src/adapters/agy.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const id = '3e287df2-9039-4d8b-aa31-e50c4cfd43ea';
const options = { model: 'gemini-4-neon-high', effort: 'high', resume: false, conversationId: null };
const init = { event: 'init', conversation_id: id };
const step = { event: 'step_update', step_update: { conversation_id: id, step_type: 'agent_response', text_delta: 'Done' } };
const usage = { input_tokens: 10, output_tokens: 5, thinking_tokens: 3, cache_read_tokens: 9, total_tokens: 15 };
const result = changes => ({ event: 'result', result: {
  status: 'SUCCESS', conversation_id: id, response: 'Done', duration_seconds: 2.5, num_turns: 1, usage, ...changes,
} });
const read = (...events) => agy.read({ stdout: events.map(event => JSON.stringify(event)).join('\n') + '\n' });

const catalog = (models, name = 'models') => JSON.stringify({
  status: 'SUCCESS', command: { name, data: { models } },
});

describe('Antigravity', () => {
  it('starts a private CLI process for the Crew worktree and frames a single stdin turn', () => {
    expect(agy.command).toBe('agy');
    expect(agy.newConversationId()).toBeNull();
    expect(agy.env()).toEqual({});
    expect(agy.note).toBe('may start its own');
    expect(agy.efforts).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(agy.args(options)).toEqual([
      '--no-server', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--disable-slash-commands', '--dangerously-skip-permissions', '--model', options.model, '--effort', 'high',
    ]);
    const prompt = 'First line\n{"event":"user"}\nlast line';
    expect(agy.input(prompt)).toBe(JSON.stringify({
      event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] },
    }) + '\n');
    for (const invalid of ['', null, 'bad\0prompt']) expect(() => agy.input(invalid)).toThrow(/prompt/);
  });

  it('resumes the specific conversation, omitting an unset effort', () => {
    const args = agy.args({ ...options, resume: true, conversationId: id, effort: null });
    expect(args.slice(-2)).toEqual(['--conversation', id]);
    expect(args).not.toContain('--effort');
    expect(args).not.toContain('--continue');
  });

  it.each([
    [{ model: null }, 'model'], [{ model: '--other' }, 'model'], [{ effort: 'wild' }, 'effort'],
    [{ resume: 'yes' }, 'resume'], [{ resume: true }, 'conversationId'],
    [{ resume: true, conversationId: 'bad id' }, 'conversationId'], [{ conversationId: id }, 'conversationId'],
  ])('rejects bad invocation fields %#', (changes, field) => {
    expect(() => agy.args({ ...options, ...changes })).toThrow(field);
  });

  it('reads the terminal result without counting intermediate events or thinking twice', () => {
    expect(agy.totals).toEqual({ tokens: true, cost: false });
    expect(read(init, step, result())).toEqual({
      conversationId: id, outcome: 'ok', tokens: { input: 10, output: 5 }, costUsd: null,
    });
    expect(read(result())).toEqual(read(init, step, result()));
  });

  it('keeps the conversation on interrupted or failed turns and recognizes quota exhaustion only on failure', () => {
    for (const early of [init, step]) {
      expect(read(early)).toEqual({ conversationId: id, outcome: 'failed', tokens: null, costUsd: null });
    }
    expect(read(init, result({ status: 'ERROR', error: 'failure' }))).toMatchObject({ conversationId: id, outcome: 'failed' });
    expect(read(init, result({ status: 'ERROR', error: 'quota exceeded' }))).toMatchObject({
      conversationId: id, outcome: 'usage_limit', retryAt: null,
    });
    expect(read(init, result({ response: 'usage limit' })).outcome).toBe('ok');
    expect(read({ event: 'error', error: 'usage limit' })).toMatchObject({ outcome: 'usage_limit', retryAt: null });
    expect(read(init, { event: 'error', error: 'broke' }, result()).outcome).toBe('failed');
  });

  // Recorded from Antigravity 1.6.7.
  it('reads a reached quota as a usage limit, with the time it resets', () => {
    vi.useFakeTimers({ now: Date.parse('2030-01-01T00:00:00Z') });
    try {
      const refused = wait => read(init, result({ status: 'ERROR', response: '',
        error: `Individual quota reached. Please upgrade your subscription to increase your limits.${wait}` }));
      expect(refused(' Resets in 83h48m18s.')).toEqual({
        conversationId: id, outcome: 'usage_limit', tokens: null, costUsd: null, retryAt: '2030-01-04T11:48:18.000Z',
      });
      expect(refused(' Resets in 12m5s.').retryAt).toBe('2030-01-01T00:12:05.000Z');
      expect(refused(' Resets in 40s.').retryAt).toBe('2030-01-01T00:00:40.000Z');
      for (const unclear of ['', ' Resets in a while.']) expect(refused(unclear)).toMatchObject({ outcome: 'usage_limit', retryAt: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { status: 'UNKNOWN' }, { conversation_id: 'bad id' }, { conversation_id: 'other' },
    { duration_seconds: -1 }, { response: null }, { num_turns: 0 }, { error: 'error' }, { usage: null },
    ...Object.keys(usage).map(field => ({ usage: { ...usage, [field]: '1' } })),
    { usage: { ...usage, total_tokens: 40 } },
  ])('refuses a malformed or mismatched result %#', changes => {
    expect(read(init, result(changes)).outcome).toBe('failed');
  });

  it('requires exactly one terminal result', () => {
    expect(read().outcome).toBe('failed');
    expect(read(init, result(), result()).outcome).toBe('failed');
    expect(read(init, result(), step).outcome).toBe('failed');
    expect(agy.read({ stdout: 'not json' }).outcome).toBe('failed');
  });

  it('lists the actual CLI model IDs, excluding labels', async () => {
    execFile.mockImplementationOnce((command, args, options, done) => done(null, catalog([{ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' }])));
    await expect(agy.models()).resolves.toEqual(['gemini-4-neon-high']);
    expect(execFile).toHaveBeenCalledWith('agy', ['--no-server', '--output-format', 'json', 'models'], expect.objectContaining({ timeout: 12000 }), expect.any(Function));
  });

  it.each([
    '', 'unrecognized response', catalog(null), catalog([]), catalog([{ id: 'id', label: 'label' }], 'agents'),
    catalog([{ id: '--invalid', label: 'label' }]), catalog([{ id: null, label: 'label' }]),
    catalog([{ id: 'id', label: '' }]), catalog([null]), catalog([{ id: 'id', label: 'label' }]).replace('SUCCESS', 'ERROR'),
  ])('rejects bad model listings %#', async stdout => {
    execFile.mockImplementationOnce((command, args, options, done) => done(null, stdout));
    await expect(agy.models()).rejects.toThrow(/model/);
  });

  it.each([['ENOENT', /not installed/], [1, /could not list/]])('does not leak errors listing models %#', async (code, problem) => {
    execFile.mockImplementationOnce((command, args, options, done) => done({ code, message: 'private' }, '', 'private'));
    const request = agy.models();
    await expect(request).rejects.toThrow(problem);
    await expect(request).rejects.not.toThrow('private');
  });
});
