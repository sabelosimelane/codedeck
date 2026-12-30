import { describe, expect, it } from 'vitest';
import { adapterOf } from '../src/adapters/index.js';

const claude = adapterOf('claude');
const codex = adapterOf('codex');
const ID = '0b7c0f6e-4c1a-4a53-9d55-0d0f1e2a3b4c';
const lines = (...events) => events.map(event => JSON.stringify(event)).join('\n');

// Recorded shapes of each CLI's output, with invented content.
const claudeResult = (more = {}) => JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, num_turns: 3, result: 'Built the form.', session_id: ID,
  total_cost_usd: 0.42, usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 3000, output_tokens: 50 }, ...more,
});
const codexTurn = lines(
  { type: 'thread.started', thread_id: ID },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Built the form.' } },
  { type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 600, output_tokens: 70 } },
);

describe('the Claude Code adapter', () => {
  it.each([false, true])('sets only the excluded plugins on each launch (resume %s)', resume => {
    const options = { model: 'opus', effort: null, conversationId: ID, resume, visible: resume };
    const agentPluginsOff = ['remember@claude-plugins-official', 'a.b_2@Hub'];
    const args = claude.args({ ...options, agentPluginsOff });
    expect(args.filter(arg => arg === '--settings')).toHaveLength(1);
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({
      enabledPlugins: { 'remember@claude-plugins-official': false, 'a.b_2@Hub': false },
    });
    expect(claude.args({ ...options, agentPluginsOff: [] })).toEqual(claude.args(options));
    expect(claude.args(options)).not.toContain('--settings');
    for (const adapter of [codex, adapterOf('opencode')]) {
      expect(adapter.args({ ...options, agentPluginsOff })).toEqual(adapter.args(options));
    }
  });
  it.each([null, 'a@b', ['bad id@hub'], ['a@b', 'a@b']])('rejects invalid launch exclusions %#', agentPluginsOff => {
    expect(() => claude.args({ model: 'opus', effort: null, conversationId: ID, resume: false, agentPluginsOff })).toThrow(/plugin/i);
  });
  it('starts a conversation with its own id, prompt on stdin, without sub-agents or permission prompts', () => {
    expect(claude.command).toBe('claude');
    expect(claude.newConversationId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
    expect(claude.args({ model: 'opus', effort: 'high', conversationId: ID, resume: false })).toEqual([
      '-p', '--output-format', 'json', '--model', 'opus', '--effort', 'high', '--dangerously-skip-permissions',
      '--disallowedTools=Task,Agent', '--session-id', ID,
    ]);
  });

  it('continues it, and leaves out an effort that is not set', () => {
    const args = claude.args({ model: 'opus', effort: null, conversationId: ID, resume: true });
    expect(args.slice(-2)).toEqual(['--resume', ID]);
    expect(args).not.toContain('--effort');
  });

  it.each([false, true])('streams activity in a visible terminal and reads the final result (resume %s)', resume => {
    const options = { model: 'opus', effort: 'high', conversationId: ID, resume };
    const args = claude.args({ ...options, visible: true });
    expect(args.slice(0, 4)).toEqual(['-p', '--output-format', 'stream-json', '--verbose']);
    expect(args.slice(4)).toEqual(claude.args(options).slice(3));
    const stdout = lines({ type: 'system', subtype: 'init' }, { type: 'assistant', message: { content: [] } }, JSON.parse(claudeResult()));
    expect(claude.read({ stdout })).toEqual(claude.read({ stdout: claudeResult() }));
  });

  it.each([null, 'yes', 1])('rejects an invalid terminal flag %j', visible => {
    expect(() => claude.args({ model: 'opus', effort: null, conversationId: ID, resume: false, visible })).toThrow(/visible/);
  });

  it('reads the conversation, all the tokens and the cost', () => {
    expect(claude.read({ stdout: claudeResult() })).toEqual({ conversationId: ID, outcome: 'ok', tokens: { input: 3120, output: 50 }, costUsd: 0.42 });
  });

  it('gives null for what is not reported, never zero', () => {
    expect(claude.read({ stdout: claudeResult({ usage: undefined, total_cost_usd: undefined }) })).toMatchObject({ tokens: null, costUsd: null });
  });

  it('tells a usage limit, with the time when one is given', () => {
    expect(claude.read({ stdout: claudeResult({ is_error: true, result: 'Claude AI usage limit reached|1893456000' }) }))
      .toMatchObject({ outcome: 'usage_limit', retryAt: '2030-01-01T00:00:00.000Z' });
    expect(claude.read({ stdout: claudeResult({ is_error: true, result: "You've hit your limit · resets 3pm" }) }))
      .toMatchObject({ outcome: 'usage_limit', retryAt: null });
  });

  it('counts an error as failed', () => {
    expect(claude.read({ stdout: claudeResult({ is_error: true, subtype: 'error_during_execution', result: 'boom' }) }).outcome).toBe('failed');
  });

  it.each([
    ['nothing', ''], ['not JSON', 'Segmentation fault'], ['another document', '{"type":"other"}'],
    ['a result without a session', claudeResult({ session_id: undefined })], ['a bad token count', claudeResult({ usage: { input_tokens: -1, output_tokens: 1 } })],
  ])('reads %s as a failed turn', (_, stdout) => {
    expect(claude.read({ stdout })).toEqual({ conversationId: null, outcome: 'failed', tokens: null, costUsd: null });
  });

  const event = (type, more = {}) => JSON.stringify({ type, session_id: ID, ...more });

  it('names the conversation of a turn that ended before its result, once the agent has answered in it', () => {
    const stdout = [event('system', { subtype: 'init' }), event('assistant'), event('user'), '{"type":"assis'].join('\n');
    expect(claude.read({ stdout })).toEqual({ conversationId: ID, outcome: 'failed', tokens: null, costUsd: null });
  });

  it.each([
    ['only started', event('system', { subtype: 'init' })],
    ['answered without naming its conversation', event('assistant', { session_id: undefined })],
    ['answered with a conversation that is no id', event('assistant', { session_id: '../x y' })],
  ])('names no conversation for a turn without a result that %s', (_, stdout) => {
    expect(claude.read({ stdout }).conversationId).toBeNull();
  });

  it('gives its shell the time of a whole turn, for the checks of a merge', () => {
    expect(claude.env({ timeoutMs: 2_700_000 })).toEqual({ BASH_DEFAULT_TIMEOUT_MS: '2700000', BASH_MAX_TIMEOUT_MS: '2700000' });
  });
});

describe('the Codex adapter', () => {
  it('starts a conversation, prompt on stdin, without sub-agents, approvals or a sandbox', () => {
    expect(codex.command).toBe('codex');
    expect(codex.newConversationId()).toBeNull();
    expect(codex.args({ model: 'gpt-6-sol', effort: 'medium', conversationId: null, resume: false })).toEqual([
      'exec', '--json', '--no-subagents', '--model', 'gpt-6-sol', '-c', 'model_reasoning_effort="medium"', '-c', 'shell_environment_policy.inherit="all"', '--dangerously-bypass-approvals-and-sandbox', '-',
    ]);
  });

  it('gives the shells of every turn all variables, whatever the owner set for their own sessions', () => {
    for (const resume of [false, true]) {
      const given = codex.args({ model: 'gpt-6-sol', effort: null, conversationId: resume ? ID : null, resume });
      expect(given[given.indexOf('shell_environment_policy.inherit="all"') - 1]).toBe('-c');
    }
  });

  it('continues it', () => {
    expect(codex.args({ model: 'gpt-6-sol', effort: null, conversationId: ID, resume: true })).toEqual([
      'exec', 'resume', '--json', '--model', 'gpt-6-sol', '-c', 'shell_environment_policy.inherit="all"', '--dangerously-bypass-approvals-and-sandbox', ID, '-',
    ]);
  });

  it('says which figures are those of the whole conversation, as the others do', () => {
    expect(['claude', 'codex', 'opencode'].map(name => adapterOf(name).totals)).toEqual([
      { tokens: false, cost: true }, { tokens: true, cost: false }, { tokens: false, cost: false },
    ]);
  });

  it('reads the conversation and the tokens; it reports no cost', () => {
    expect(codex.read({ stdout: `Reading prompt from stdin...\n${codexTurn}\n` })).toEqual({ conversationId: ID, outcome: 'ok', tokens: { input: 900, output: 70 }, costUsd: null });
  });

  it('tells a usage limit and a failed turn', () => {
    const failed = message => lines({ type: 'thread.started', thread_id: ID }, { type: 'turn.failed', error: { message } });
    expect(codex.read({ stdout: failed("You've hit your usage limit. Try again later.") })).toMatchObject({ outcome: 'usage_limit', retryAt: null, conversationId: ID });
    expect(codex.read({ stdout: failed('stream disconnected') })).toMatchObject({ outcome: 'failed', conversationId: ID });
  });

  it.each([
    ['nothing', ''], ['not JSON', 'panic'], ['a turn that never ended', lines({ type: 'thread.started', thread_id: ID })],
    ['a bad token count', lines({ type: 'turn.completed', usage: { input_tokens: 'many', output_tokens: 1 } })],
  ])('reads %s as a failed turn', (_, stdout) => {
    expect(codex.read({ stdout }).outcome).toBe('failed');
  });
});

// Events as `opencode run --format json` writes them, with invented content.
const SESSION = 'ses_4a1f0c2b9d8e7f6a';
const event = (type, more = {}) => ({ type, timestamp: 1893456000000, sessionID: SESSION, ...more });
const step = (more = {}) => event('step_finish', {
  part: { type: 'step-finish', reason: 'stop', cost: 0.25, tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 3000, write: 20 } }, ...more },
});
const openTurn = lines(event('step_start', { part: { type: 'step-start' } }), event('text', { part: { type: 'text', text: 'Built the form.' } }), step());

describe('the OpenCode adapter', () => {
  const opencode = () => adapterOf('opencode');

  it('starts a conversation with a private server of its own, so that its shell has the member’s environment', () => {
    expect(opencode().command).toBe('opencode');
    expect(opencode().newConversationId()).toBeNull();
    expect(opencode().args({ model: 'zen/big-model', effort: 'high', conversationId: null, resume: false })).toEqual([
      'run', '--standalone', '--format', 'json', '--model', 'zen/big-model#high', '--auto',
    ]);
  });

  it('continues it, and leaves out an effort that is not set', () => {
    expect(opencode().args({ model: 'zen/big-model', effort: null, conversationId: SESSION, resume: true })).toEqual([
      'run', '--standalone', '--format', 'json', '--model', 'zen/big-model', '--auto', '--session', SESSION,
    ]);
  });

  it('says that it may start sub-agents of its own, as it has no switch against them', () => {
    expect(opencode().note).toBe('may start its own');
  });

  it('reads the conversation, and the tokens and cost of every step', () => {
    expect(opencode().read({ stdout: `${openTurn}\n${lines(step())}\n` }))
      .toEqual({ conversationId: SESSION, outcome: 'ok', tokens: { input: 6240, output: 100 }, costUsd: 0.5 });
  });

  it('gives null for what is not reported, never zero', () => {
    expect(opencode().read({ stdout: lines(step({ tokens: undefined, cost: undefined })) })).toMatchObject({ outcome: 'ok', tokens: null, costUsd: null });
  });

  it('tells a usage limit and a failed turn', () => {
    const failed = error => lines(step(), event('error', { error }));
    expect(opencode().read({ stdout: failed({ name: 'APIError', data: { message: "You've hit your usage limit." } }) }))
      .toMatchObject({ outcome: 'usage_limit', retryAt: null, conversationId: SESSION });
    expect(opencode().read({ stdout: failed({ type: 'unknown', message: 'stream disconnected' }) })).toMatchObject({ outcome: 'failed', conversationId: SESSION });
  });

  // Recorded from OpenCode 2.6.6: a provider's rate limit, after its own retries, names no usage limit.
  it('tells a provider’s rate limit, past the retries, as a usage limit', () => {
    const error = { type: 'provider.rate-limit', message: 'Provider returned error', status: 429 };
    const stdout = lines(event('step_start'), event('retry', { attempt: 2, error }), event('error', { error }));
    expect(opencode().read({ stdout })).toMatchObject({ outcome: 'usage_limit', retryAt: null, conversationId: SESSION });
  });

  it('counts a turn that succeeded after a retry', () => {
    const error = { type: 'provider.rate-limit', message: 'Provider returned error', status: 429 };
    expect(opencode().read({ stdout: lines(event('retry', { attempt: 2, error }), step()) }).outcome).toBe('ok');
  });

  it.each([
    ['nothing', ''], ['not JSON', 'panic'], ['a turn with no finished step', lines(event('step_start'))],
    ['a bad token count', lines(step({ tokens: { input: -1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }))],
    ['a bad cost', lines(step({ cost: 'much' }))], ['no session', JSON.stringify({ type: 'step_finish', part: {} })],
  ])('reads %s as a failed turn', (_, stdout) => {
    expect(opencode().read({ stdout })).toMatchObject({ outcome: 'failed', tokens: null, costUsd: null });
  });
});

it('knows no other provider', () => {
  expect(() => adapterOf('aider')).toThrow(/no adapter/);
  expect(() => adapterOf('toString')).toThrow(/no adapter/);
});
