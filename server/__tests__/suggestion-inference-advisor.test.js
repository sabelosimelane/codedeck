import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAILURE_REASONS } from '../../shared/prompt-suggestions.mjs';
import { ADVISOR_BREAKER, createSuggestionAdvisor } from '../prompt-suggestions/advisor.js';

const AGENT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SECRET = 'invented-secret-marker';
const context = { objective: `Fix the login test ${SECRET}` };
const revisions = { agentId: AGENT, agentRevision: 3, backgroundRevision: 2, settingsRevision: 5 };
const coded = (code, message = `${code} ${SECRET}`) => Object.assign(new Error(message), { code });

const open = [];
afterEach(() => { for (const advisor of open.splice(0)) advisor.close(); vi.useRealTimers(); });

function bench(overrides = {}) {
  const invocation = { ...revisions, mode: 'auto', provider: 'claude', command: '/opt/example/claude', args: [SECRET], envNames: [], output: 'json-result', isolation: 'provider' };
  const parts = {
    resolver: { resolve: vi.fn(() => ({ status: 'ready', invocation })) },
    runner: { run: vi.fn(async () => Buffer.from('reply')) },
    buildInput: vi.fn(() => `input ${SECRET}`),
    readReply: vi.fn(() => ({ kind: 'suggestion', text: 'Run the same test on the base branch.' })),
    logger: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  const advisor = createSuggestionAdvisor(parts);
  open.push(advisor);
  const states = () => parts.logger.info.mock.calls.map(([, detail]) => detail.state);
  return { ...parts, advisor, invocation, states };
}

const failTimes = async (kit, times, code = 'exit') => {
  for (let i = 0; i < times; i += 1) {
    kit.runner.run.mockRejectedValueOnce(coded(code));
    await kit.advisor.suggest(context);
  }
};

describe('one request', () => {
  it('asks once with the built input and gives the text and the revisions it was asked for', async () => {
    const kit = bench();
    expect(await kit.advisor.suggest(context)).toEqual({ status: 'suggestion', text: 'Run the same test on the base branch.', revisions });
    expect(kit.buildInput).toHaveBeenCalledExactlyOnceWith(context);
    expect(kit.runner.run).toHaveBeenCalledExactlyOnceWith(kit.invocation, `input ${SECRET}`, { signal: expect.any(AbortSignal) });
    expect(kit.readReply).toHaveBeenCalledExactlyOnceWith('json-result', Buffer.from('reply'));
    expect(kit.logger.info).not.toHaveBeenCalled();
    expect(kit.logger.warn).not.toHaveBeenCalled();
  });

  it('gives an explicit none without a warning', async () => {
    const kit = bench({ readReply: () => ({ kind: 'none' }) });
    expect(await kit.advisor.suggest(context)).toEqual({ status: 'none', revisions });
    expect(kit.logger.warn).not.toHaveBeenCalled();
  });

  it('runs nothing without a selected advisor', async () => {
    const kit = bench({ resolver: { resolve: () => ({ status: 'inactive' }) } });
    expect(await kit.advisor.suggest(context)).toEqual({ status: 'inactive' });
    expect(kit.buildInput).not.toHaveBeenCalled();
    expect(kit.runner.run).not.toHaveBeenCalled();
  });

  it.each(['setup_required', 'agent_unavailable'])('passes on the resolver failure %s and runs nothing', async reason => {
    const kit = bench({ resolver: { resolve: () => ({ status: 'failed', reason, message: 'Select another saved agent.' }) } });
    expect(await kit.advisor.suggest(context)).toEqual({ status: 'failed', reason, message: 'Select another saved agent.' });
    expect(kit.runner.run).not.toHaveBeenCalled();
    expect(kit.logger.warn.mock.calls).toEqual([['suggestion.failed', { reason, code: 'resolver', agentId: null }]]);
  });

  it.each([
    ['timeout', 'timeout'],
    ['output_limit', 'execution_failed'],
    ['exit', 'execution_failed'],
    ['spawn_failed', 'agent_unavailable'],
    ['isolation_unavailable', 'agent_unavailable'],
    ['stopped', 'agent_unavailable'],
  ])('reports the runner fault %s as %s after a single call', async (code, reason) => {
    const kit = bench();
    kit.runner.run.mockRejectedValue(coded(code));
    const result = await kit.advisor.suggest(context);
    expect(result).toEqual({ status: 'failed', reason, message: expect.stringMatching(/\S/) });
    expect(FAILURE_REASONS).toContain(reason);
    expect(kit.runner.run).toHaveBeenCalledTimes(1);
    expect(kit.resolver.resolve).toHaveBeenCalledTimes(1);
    expect(kit.logger.warn.mock.calls).toEqual([['suggestion.failed', { reason, code, agentId: AGENT }]]);
  });

  it('reports an invalid reply', async () => {
    const kit = bench({ readReply: () => { throw coded('invalid_reply'); } });
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed', reason: 'invalid_reply' });
  });

  it('reports a bad packet as invalid data and runs nothing', async () => {
    const kit = bench({ buildInput: () => { throw new TypeError(SECRET); } });
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed', reason: 'invalid_data' });
    expect(kit.runner.run).not.toHaveBeenCalled();
    expect(kit.logger.warn.mock.calls).toEqual([['suggestion.failed', { reason: 'invalid_data', code: 'invalid_packet', agentId: AGENT }]]);
  });

  it('reports a damaged record as invalid data', async () => {
    const damaged = Object.assign(new Error(SECRET), { name: 'SuggestionRecordError', key: 'promptSuggestions.v1', fields: ['revision'] });
    const kit = bench({ resolver: { resolve: () => { throw damaged; } } });
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed', reason: 'invalid_data' });
    expect(kit.logger.warn.mock.calls).toEqual([['suggestion.failed', { reason: 'invalid_data', code: 'damaged_record', agentId: null }]]);
  });

  it.each([
    ['the resolver', { resolver: { resolve: () => { throw new RangeError(SECRET); } } }, null],
    ['the input builder', { buildInput: () => { throw new RangeError(SECRET); } }, AGENT],
    ['the runner', { runner: { run: vi.fn(async () => { throw new RangeError(SECRET); }) } }, AGENT],
    ['the reply reader', { readReply: () => { throw new RangeError(SECRET); } }, AGENT],
  ])('logs an unexpected error of %s by name only', async (_from, overrides, agentId) => {
    const kit = bench(overrides);
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed', reason: 'execution_failed' });
    expect(kit.logger.warn.mock.calls).toEqual([['suggestion.failed', { reason: 'execution_failed', code: 'RangeError', agentId }]]);
  });

  it('does not log an error name that is not a plain name', async () => {
    const kit = bench();
    kit.runner.run.mockRejectedValue(Object.assign(new Error('x'), { name: `${SECRET} x`, code: SECRET }));
    await kit.advisor.suggest(context);
    expect(kit.logger.warn.mock.calls[0][1].code).toBe('Error');
  });

  it.each([
    ['status', { status: 'maybe' }],
    ['reason', { status: 'failed', reason: 'odd', message: 'x' }],
    ['message', { status: 'failed', reason: 'setup_required', message: ' ' }],
    ...Object.entries({ agentId: 'x', agentRevision: 0, backgroundRevision: -1, settingsRevision: null, output: '' })
      .map(([field, bad]) => [field, { status: 'ready', invocation: { ...revisions, output: 'json', [field]: bad } }]),
  ])('refuses a resolver result with a bad %s and runs nothing', async (_field, resolved) => {
    const kit = bench({ resolver: { resolve: () => resolved } });
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed', reason: 'execution_failed' });
    expect(kit.runner.run).not.toHaveBeenCalled();
  });

  it('refuses advice that breaks the advice rules', async () => {
    const kit = bench({ readReply: () => ({ kind: 'suggestion', text: 'two\nlines' }) });
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed' });
  });

  it('lets no secret into a result or the log', async () => {
    const results = [];
    const logs = [];
    for (const overrides of [
      {},
      { buildInput: () => { throw new TypeError(SECRET); } },
      { readReply: () => { throw coded('invalid_reply'); } },
      { runner: { run: async () => { throw Object.assign(coded('exit'), { stderr: SECRET, cause: SECRET }); } } },
      { runner: { run: async () => { throw coded(SECRET); } } },
      { resolver: { resolve: () => { throw new Error(SECRET); } } },
    ]) {
      const kit = bench(overrides);
      for (let i = 0; i < 4; i += 1) results.push(await kit.advisor.suggest(context));
      logs.push(kit.logger.info.mock.calls, kit.logger.warn.mock.calls);
    }
    expect(results).toHaveLength(24);
    expect(JSON.stringify([results, logs])).not.toContain(SECRET);
  });

  it.each(['resolver', 'runner', 'buildInput', 'readReply', 'logger'])('needs a %s', name => {
    expect(() => bench({ [name]: undefined })).toThrow(name);
  });

  it.each(Object.keys({ failureThreshold: 1, rollingWindow: 1, resetTimeout: 1, timeout: 1 }))('refuses a bad breaker %s', name => {
    expect(() => bench({ breaker: { [name]: 0 } })).toThrow(name);
  });

  it('refuses an unknown breaker setting', () => {
    expect(() => bench({ breaker: { volume: 3 } })).toThrow('breaker');
  });
});

describe('cancellation and closing', () => {
  const hanging = () => ({
    run: vi.fn((_invocation, _input, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(coded('cancelled')), { once: true });
    })),
  });

  it('starts nothing for a signal that is already aborted', async () => {
    const kit = bench();
    expect(await kit.advisor.suggest(context, { signal: AbortSignal.abort() })).toEqual({ status: 'cancelled' });
    expect(kit.runner.run).not.toHaveBeenCalled();
  });

  it('passes the cancellation to the runner', async () => {
    const kit = bench({ runner: hanging() });
    const controller = new AbortController();
    const pending = kit.advisor.suggest(context, { signal: controller.signal });
    await vi.waitFor(() => expect(kit.runner.run).toHaveBeenCalled());
    controller.abort();
    expect(await pending).toEqual({ status: 'cancelled' });
    expect(kit.logger.warn).not.toHaveBeenCalled();
  });

  it('drops a reply that came after the cancellation', async () => {
    const controller = new AbortController();
    const kit = bench({ runner: { run: async () => { controller.abort(); return Buffer.from('late'); } } });
    expect(await kit.advisor.suggest(context, { signal: controller.signal })).toEqual({ status: 'cancelled' });
  });

  it('stops running work and refuses new work once closed', async () => {
    const kit = bench({ runner: hanging() });
    const pending = kit.advisor.suggest(context);
    await vi.waitFor(() => expect(kit.runner.run).toHaveBeenCalled());
    kit.advisor.close();
    kit.advisor.close();
    expect(await pending).toMatchObject({ status: 'failed', reason: 'agent_unavailable' });
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed', reason: 'agent_unavailable' });
    expect(kit.runner.run).toHaveBeenCalledTimes(1);
  });
});

describe('circuit breaker', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it('pins its bounds', () => {
    expect(ADVISOR_BREAKER).toEqual({ failureThreshold: 3, rollingWindow: 120_000, resetTimeout: 60_000, timeout: 20_000 });
  });

  it.each(['timeout', 'output_limit', 'exit', 'spawn_failed'])('opens after three failures (%s) and then runs nothing', async code => {
    const kit = bench();
    await failTimes(kit, 2, code);
    expect(kit.states()).toEqual([]);
    await failTimes(kit, 1, code);
    expect(kit.states()).toEqual(['open']);
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'failed', reason: 'agent_unavailable' });
    expect(kit.runner.run).toHaveBeenCalledTimes(3);
    expect(kit.logger.warn).toHaveBeenLastCalledWith('suggestion.failed', { reason: 'agent_unavailable', code: 'circuit_open', agentId: AGENT });
  });

  it('counts invalid replies', async () => {
    const kit = bench({ readReply: () => { throw coded('invalid_reply'); } });
    for (let i = 0; i < 4; i += 1) await kit.advisor.suggest(context);
    expect(kit.runner.run).toHaveBeenCalledTimes(3);
  });

  it('holds three failures that are 15 seconds of timeout each', async () => {
    const kit = bench();
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(30_000);
      await failTimes(kit, 1, 'timeout');
    }
    expect(kit.states()).toEqual(['open']);
  });

  it('forgets failures older than the window', async () => {
    const kit = bench();
    await failTimes(kit, 2);
    await vi.advanceTimersByTimeAsync(120_001);
    await failTimes(kit, 2);
    expect(kit.states()).toEqual([]);
    await failTimes(kit, 1);
    expect(kit.states()).toEqual(['open']);
  });

  it('closes after a good trial and starts counting afresh', async () => {
    const kit = bench();
    await failTimes(kit, 3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'suggestion' });
    expect(kit.states()).toEqual(['open', 'halfOpen', 'close']);
    await failTimes(kit, 2);
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'suggestion' });
  });

  it('opens again after a failed trial', async () => {
    const kit = bench();
    await failTimes(kit, 3);
    await vi.advanceTimersByTimeAsync(60_000);
    await failTimes(kit, 1);
    await kit.advisor.suggest(context);
    expect(kit.runner.run).toHaveBeenCalledTimes(4);
    expect(kit.states()).toEqual(['open', 'halfOpen', 'open']);
  });

  it('never counts none, a cancellation, missing isolation or a bad packet', async () => {
    const kit = bench();
    for (let i = 0; i < 5; i += 1) {
      kit.readReply.mockReturnValueOnce({ kind: 'none' });
      await kit.advisor.suggest(context);
      kit.buildInput.mockImplementationOnce(() => { throw new TypeError('bad'); });
      await kit.advisor.suggest(context);
      await failTimes(kit, 1, 'isolation_unavailable');
      const controller = new AbortController();
      kit.runner.run.mockImplementationOnce(async () => { controller.abort(); throw coded('cancelled'); });
      await kit.advisor.suggest(context, { signal: controller.signal });
    }
    expect(kit.states()).toEqual([]);
    // Nor do they hide real failures.
    await failTimes(kit, 3);
    expect(kit.states()).toEqual(['open']);
  });

  it('is not closed and not stuck after a cancelled trial', async () => {
    const kit = bench();
    await failTimes(kit, 3);
    await vi.advanceTimersByTimeAsync(60_000);
    const controller = new AbortController();
    kit.runner.run.mockImplementationOnce(async () => { controller.abort(); throw coded('cancelled'); });
    expect(await kit.advisor.suggest(context, { signal: controller.signal })).toEqual({ status: 'cancelled' });
    expect(kit.states()).not.toContain('close');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'suggestion' });
  });

  it.each([{ agentId: OTHER }, { agentRevision: 4 }, { backgroundRevision: 3 }])('starts closed for a changed advisor %o', async change => {
    const kit = bench();
    await failTimes(kit, 3);
    const timers = vi.getTimerCount();
    kit.resolver.resolve.mockReturnValue({ status: 'ready', invocation: { ...kit.invocation, ...change } });
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'suggestion', revisions: { ...revisions, ...change } });
    // The old breaker is shut down: its reset timer is gone and no second set of timers runs.
    expect(vi.getTimerCount()).toBeLessThan(timers);
  });

  it('stays open when only a provider switch changed', async () => {
    const kit = bench();
    await failTimes(kit, 3);
    kit.resolver.resolve.mockReturnValue({ status: 'ready', invocation: { ...kit.invocation, settingsRevision: 6 } });
    expect(await kit.advisor.suggest(context)).toMatchObject({ reason: 'agent_unavailable' });
  });

  it('ends a runner that outlives its own limit', async () => {
    let seen;
    const kit = bench({ runner: { run: (_invocation, _input, { signal }) => { seen = signal; return new Promise(() => {}); } } });
    const pending = kit.advisor.suggest(context);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await pending).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(seen.aborted).toBe(true);
  });

  it('takes shorter bounds for tests', async () => {
    const kit = bench({ breaker: { failureThreshold: 1, resetTimeout: 50 } });
    await failTimes(kit, 1);
    expect(kit.states()).toEqual(['open']);
    await vi.advanceTimersByTimeAsync(50);
    expect(await kit.advisor.suggest(context)).toMatchObject({ status: 'suggestion' });
  });
});
