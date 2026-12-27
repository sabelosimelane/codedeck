// Acceptance of bounded execution (spec §6, §9.3 and §11 V3): the real advisor service, stores and
// child processes, with an invented provider on loopback behind an invented advisor program.
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdvisorBench } from './helpers/advisor-bench.js';
import { advisorSource, createAdvisorLoopback } from './helpers/advisor-loopback.js';

const TEXT = 'Compare the failure with the same test on the base branch.';
const REPLY = JSON.stringify({ kind: 'suggestion', text: TEXT });
const SECRETS = {
  context: 'invented-context-marker',
  args: 'invented-args-marker',
  allowedEnv: 'invented-allowed-environment-marker',
  otherEnv: 'invented-other-environment-marker',
  provider: 'invented-provider-marker',
};
const MESSAGES = {
  timeout: 'The suggestion agent did not answer in time.',
  execution_failed: 'The suggestion agent failed.',
  agent_unavailable: 'The suggestion agent is unavailable.',
  invalid_reply: 'The suggestion agent did not return a valid suggestion.',
};
const RESET = 400;
const TIMEOUT = 2_000;

// Each run also waits for the runner to find and end every process.
vi.setConfig({ testTimeout: 30_000 });

let bench;
let loopback;
let service;
let logs;
let results;

const lines = event => logs.filter(([, name]) => name === event).map(([, , detail]) => detail);

function installAdvisor(kind, options = {}) {
  const automatic = kind === 'automatic';
  return bench.installCli(automatic ? 'claude' : 'advise', advisorSource({
    origin: loopback.origin, name: 'advisor', envelope: automatic ? 'claude' : 'json', ...options,
  }));
}

/** Saves and selects the advisor under test. */
function setUp(kind, options) {
  const file = installAdvisor(kind, options);
  const agent = bench.saveAgent({
    name: 'Advisor', launchCommand: kind === 'automatic' ? 'command claude --model example-model' : 'start-work',
  });
  if (kind === 'explicit') bench.saveExplicit(agent.id, file, ['--note', SECRETS.args]);
  bench.selectAdvisor(agent.id);
  return { agent, file };
}

function start({ limits = { timeoutMs: 10_000 }, breaker = { resetTimeout: RESET } } = {}) {
  const log = level => (...entry) => { logs.push([level, ...entry]); };
  service = bench.service({
    limits,
    breaker,
    logger: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error'), log: log('log') },
    environment: {
      PATH: bench.bin, HOME: bench.home,
      LANG: SECRETS.allowedEnv, ANTHROPIC_API_KEY: SECRETS.allowedEnv, INVENTED_VARIABLE: SECRETS.otherEnv,
    },
  });
}

async function suggest(options) {
  const context = { ...bench.context, latestReply: `The test failed. ${SECRETS.context}` };
  const result = await service.suggest(context, options);
  results.push(result);
  return result;
}

const failure = reason => ({ status: 'failed', reason, message: MESSAGES[reason] });
const suggestion = agent => ({ status: 'suggestion', text: TEXT, revisions: expect.objectContaining({ agentId: agent.id }) });

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

/** Nothing any advisor started is left: itself, its child, its detached child and its work folder. */
async function expectNothingLeft(count, { secondRuns = 0 } = {}) {
  expect(loopback.starts).toHaveLength(count);
  expect(loopback.starts.filter(({ name }) => name === 'second')).toHaveLength(secondRuns);
  for (const { pids, cwd } of loopback.starts) {
    // The signal was sent before the result; the system may need a moment to finish the process.
    await vi.waitFor(() => expect(pids.map(isRunning)).toEqual([false, false, false]), { timeout: 1_000, interval: 10 });
    expect(existsSync(cwd)).toBe(false);
  }
}

beforeEach(async () => {
  logs = [];
  results = [];
  service = undefined;
  for (const level of ['debug', 'info', 'log', 'warn', 'error']) {
    vi.spyOn(console, level).mockImplementation((...entry) => { logs.push([`console.${level}`, ...entry]); });
  }
  bench = await createAdvisorBench();
  loopback = await createAdvisorLoopback({ reply: REPLY, failure: SECRETS.provider });
  // A second saved agent that works. Only a test that selects it may ever see it run.
  bench.installCli('codex', advisorSource({ origin: loopback.origin, name: 'second', envelope: 'codex' }));
  bench.saveAgent({ name: 'Second', launchCommand: 'command codex' });
});

afterEach(async () => {
  try {
    await service?.close();
    const said = JSON.stringify([logs, results], (_key, value) => (
      value instanceof Error ? { ...value, message: value.message, stack: value.stack, cause: value.cause } : value
    ));
    for (const [place, secret] of Object.entries(SECRETS)) {
      expect(said.includes(secret), `the ${place} marker must not be told`).toBe(false);
    }
  } finally {
    for (const pid of loopback.starts.flatMap(({ pids }) => pids)) if (isRunning(pid)) process.kill(pid, 'SIGKILL');
    vi.restoreAllMocks();
    await bench.close();
  }
});

describe.each(['explicit', 'automatic'])('an %s advisor', kind => {
  it('gives its suggestion and leaves nothing running', async () => {
    const { agent } = setUp(kind);
    start();
    expect(await suggest()).toEqual(suggestion(agent));
    await expectNothingLeft(1);
    expect(loopback.requests()).toBe(1);
    expect(logs).toEqual([]);
  });

  it.each([
    ['never answers', 'hang'],
    ['sends its body too slowly', 'slow'],
  ])('is stopped at the time limit when its provider %s', async (_case, answer) => {
    const { agent } = setUp(kind);
    loopback.answer(answer);
    start({ limits: { timeoutMs: TIMEOUT } });
    const began = performance.now();

    expect(await suggest()).toEqual(failure('timeout'));

    const elapsed = performance.now() - began;
    expect(elapsed).toBeGreaterThanOrEqual(TIMEOUT - 50);
    expect(elapsed).toBeLessThan(TIMEOUT + 2_000);
    await expectNothingLeft(1);
    expect(loopback.requests()).toBe(1);
    expect(lines('suggestion.failed')).toEqual([{ reason: 'timeout', code: 'timeout', agentId: agent.id }]);
  });

  it.each([
    ['stdout alone', { act: 'flood-stdout', leak: false }],
    ['stdout and stderr together', { act: 'flood-both' }],
  ])('is stopped as soon as %s pass 64 KiB', async (_case, options) => {
    const { agent } = setUp(kind, options);
    start();
    expect(await suggest()).toEqual(failure('execution_failed'));
    await expectNothingLeft(1);
    expect(lines('suggestion.failed')).toEqual([{ reason: 'execution_failed', code: 'output_limit', agentId: agent.id }]);
  });

  it('starts nothing when the request was cancelled before', async () => {
    setUp(kind);
    start();
    expect(await suggest({ signal: AbortSignal.abort() })).toEqual({ status: 'cancelled' });
    await expectNothingLeft(0);
    expect(loopback.requests()).toBe(0);
  });

  it('is stopped when the request is cancelled while it runs', async () => {
    setUp(kind);
    loopback.answer('hang');
    start();
    const controller = new AbortController();
    const pending = suggest({ signal: controller.signal });
    await loopback.untilStarted(1);
    controller.abort();
    expect(await pending).toEqual({ status: 'cancelled' });
    await expectNothingLeft(1);
    expect(logs).toEqual([]);
  });

  it.each([
    ['its provider answers 500', 'fail'],
    ['its provider drops the connection', 'drop'],
  ])('fails safely when it exits with an error because %s', async (_case, answer) => {
    const { agent } = setUp(kind);
    loopback.answer(answer);
    start();
    expect(await suggest()).toEqual(failure('execution_failed'));
    await expectNothingLeft(1);
    expect(loopback.requests()).toBe(1);
    expect(lines('suggestion.failed')).toEqual([{ reason: 'execution_failed', code: 'exit', agentId: agent.id }]);
  });

  it('fails safely when a signal ends it', async () => {
    const { agent } = setUp(kind);
    loopback.answer('hang');
    start();
    const pending = suggest();
    await loopback.untilStarted(1);
    process.kill(loopback.starts[0].pids[0], 'SIGKILL');
    expect(await pending).toEqual(failure('execution_failed'));
    await expectNothingLeft(1);
    expect(lines('suggestion.failed')).toEqual([{ reason: 'execution_failed', code: 'exit', agentId: agent.id }]);
  });

  it('is unavailable when its executable is gone', async () => {
    const { file } = setUp(kind);
    rmSync(file);
    start();
    expect(await suggest()).toEqual({ status: 'failed', reason: 'agent_unavailable', message: expect.any(String) });
    await expectNothingLeft(0);
  });

  it('has its reply refused when it is anything but the one object', async () => {
    const { agent } = setUp(kind, { act: 'garbage' });
    start();
    expect(await suggest()).toEqual(failure('invalid_reply'));
    await expectNothingLeft(1);
    expect(lines('suggestion.failed')).toEqual([{ reason: 'invalid_reply', code: 'invalid_reply', agentId: agent.id }]);
  });

  it('is not asked again after three failures, until one good trial closes the circuit', async () => {
    const { agent } = setUp(kind);
    loopback.answer('fail');
    // Long enough that the refused request below cannot be taken for the trial.
    start({ breaker: { resetTimeout: 1_500 } });
    for (let count = 0; count < 3; count += 1) expect(await suggest()).toEqual(failure('execution_failed'));
    expect(lines('suggestion.circuit')).toEqual([{ state: 'open' }]);

    loopback.answer('reply');
    expect(await suggest()).toEqual(failure('agent_unavailable'));
    expect(loopback.requests()).toBe(3);
    await expectNothingLeft(3);

    await sleep(1_600);
    expect(await suggest()).toEqual(suggestion(agent));
    expect(await suggest()).toEqual(suggestion(agent));
    expect(loopback.requests()).toBe(5);
    await expectNothingLeft(5);
    expect(lines('suggestion.circuit').map(({ state }) => state)).toEqual(['open', 'halfOpen', 'close']);
  });
});

describe('an automatic advisor that is there but cannot start', () => {
  it('is unavailable, and the other agent is not tried', async () => {
    const { agent, file } = setUp('automatic');
    writeFileSync(file, '#!/invented/missing-interpreter\n');
    start();
    expect(await suggest()).toEqual(failure('agent_unavailable'));
    await expectNothingLeft(0);
    expect(lines('suggestion.failed')).toEqual([{ reason: 'agent_unavailable', code: 'spawn_failed', agentId: agent.id }]);
  });
});

describe('the output limit', () => {
  it('lets through a reply that stays under it with everything on stderr', async () => {
    const { agent } = setUp('explicit', { act: 'large' });
    start();
    expect(await suggest()).toEqual(suggestion(agent));
    await expectNothingLeft(1);
  });
});

describe('the circuit', () => {
  async function open() {
    loopback.answer('fail');
    for (let count = 0; count < 3; count += 1) expect(await suggest()).toEqual(failure('execution_failed'));
  }

  it('opens again when the trial fails, and still recovers later', async () => {
    const { agent } = setUp('explicit');
    start({ breaker: { resetTimeout: 1_500 } });
    await open();
    await sleep(1_600);
    expect(await suggest()).toEqual(failure('execution_failed'));
    expect(loopback.requests()).toBe(4);

    loopback.answer('reply');
    expect(await suggest()).toEqual(failure('agent_unavailable'));
    expect(loopback.requests()).toBe(4);
    await expectNothingLeft(4);

    await sleep(1_600);
    expect(await suggest()).toEqual(suggestion(agent));
    expect(lines('suggestion.circuit').map(({ state }) => state))
      .toEqual(['open', 'halfOpen', 'open', 'halfOpen', 'close']);
  });

  async function cancelOne() {
    const controller = new AbortController();
    const pending = suggest({ signal: controller.signal });
    await loopback.untilStarted(loopback.starts.length + 1);
    controller.abort();
    expect(await pending).toEqual({ status: 'cancelled' });
  }

  it('stays closed over cancelled requests', async () => {
    const { agent } = setUp('explicit');
    loopback.answer('hang');
    start();
    for (let count = 0; count < 4; count += 1) await cancelOne();
    expect(lines('suggestion.circuit')).toEqual([]);

    loopback.answer('reply');
    expect(await suggest()).toEqual(suggestion(agent));
    await expectNothingLeft(5);
  });

  it('is not stuck after its trial was cancelled', async () => {
    const { agent } = setUp('explicit');
    start();
    await open();
    await sleep(RESET + 100);
    loopback.answer('hang');
    await cancelOne();

    loopback.answer('reply');
    await sleep(RESET + 100);
    expect(await suggest()).toEqual(suggestion(agent));
    await expectNothingLeft(5);
  });

  it('starts closed for another advisor, which runs only once the owner chose it', async () => {
    setUp('explicit');
    start({ breaker: { resetTimeout: 60_000 } });
    await open();
    expect(await suggest()).toEqual(failure('agent_unavailable'));
    expect(loopback.starts.map(({ name }) => name)).toEqual(['advisor', 'advisor', 'advisor']);

    loopback.answer('reply');
    const second = bench.agents.list().find(({ name }) => name === 'Second');
    bench.selectAdvisor(second.id);
    expect(await suggest()).toEqual(suggestion(second));
    expect(loopback.starts.map(({ name }) => name)).toEqual(['advisor', 'advisor', 'advisor', 'second']);
    await expectNothingLeft(4, { secondRuns: 1 });
  });
});
