import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { createCliNamingClient } from '../cli-naming-client.js';
import { createDriverMetrics } from '../terminal-driver/metrics.js';
import { createDriverModel } from '../terminal-driver/model.js';
import { repositoryRoots, runReplay } from '../terminal-driver/replay.js';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const HIDDEN = 'synthetic-hidden-value';
const ANSWER = '{"action":"prompt","prompt":"Which log line?","reason":"No evidence."}';
const COMMANDS = { claude: 'command claude --model chosen-model --dangerously-skip-permissions', codex: 'command codex --model chosen-model --dangerously-bypass-approvals-and-sandbox' };

const claudeEnvelope = (result = ANSWER, changes = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.01, session_id: 'fixture', ...changes });
const event = (type, item) => JSON.stringify(item === undefined ? { type } : { type, item });
const message = (text = ANSWER) => event('item.completed', { id: 'item_1', type: 'agent_message', text });
const jsonl = events => `${events.join('\n')}\n`;
const codexEvents = [event('thread.started'), event('turn.started'), event('item.completed', { id: 'item_0', type: 'reasoning', text: 'private' }), message(), event('turn.completed')];
const ENVELOPES = { claude: claudeEnvelope(), codex: jsonl(codexEvents) };

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

// A stand-in for execFile. By default the child answers at once; `respond` replaces that.
function fakeExecute(respond) {
  const calls = [];
  const execute = vi.fn((file, args, options, callback) => {
    const child = new EventEmitter();
    const call = { file, args, options, child, input: '', callback, cwdExisted: existsSync(options.cwd), cwdFiles: readdirSync(options.cwd), cwdMode: statSync(options.cwd).mode & 0o777 };
    child.stdin = new PassThrough();
    child.stdin.on('data', data => { call.input += data; });
    child.kill = vi.fn();
    calls.push(call);
    queueMicrotask(() => respond(call));
    return child;
  });
  return { execute, calls };
}
const answerWith = (stdout, { error = null, stderr = '' } = {}) => call => call.callback(error, Buffer.from(stdout), Buffer.from(stderr));

function setup({ provider = 'claude', command = COMMANDS[provider], respond = answerWith(ENVELOPES[provider]), environment = { PATH: '/usr/bin' } } = {}) {
  const { execute, calls } = fakeExecute(respond);
  const agentStore = { get: id => (id === AGENT_ID ? { id, launchCommand: command } : null) };
  const client = createCliNamingClient({ execute, agentStore, environment });
  cleanups.push(() => client.close());
  return { client, execute, calls, decide: (prompt = 'BRIEF {}', effort = null, options) => client.decide({ agentId: AGENT_ID, effort }, prompt, options) };
}
// vi.waitFor moves a fake clock forward while it waits; this does not.
const until = async ready => { while (!ready()) await new Promise(resolve => { setImmediate(resolve); }); };
const failure = promise => promise.then(() => { throw new Error('expected a failure'); }, error => error);

const CLAUDE_ARGS = ['--print', '--output-format', 'json', '--model', 'chosen-model', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--no-session-persistence', '--setting-sources', '', '--settings', '{"disableAllHooks":true}'];
const CODEX_ARGS = ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '--model', 'chosen-model', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"', '-',
  ...['apps', 'plugins', 'hooks', 'memories', 'image_generation', 'goals', 'unified_exec', 'browser_use', 'computer_use', 'tool_suggest', 'multi_agent'].flatMap(feature => ['-c', `features.${feature}=false`]),
  '-c', 'skills.include_instructions=false'];
const EXPECTED = {
  claude: { args: CLAUDE_ARGS, effort: ['--effort', 'high'] },
  codex: { args: CODEX_ARGS, effort: ['-c', 'model_reasoning_effort="high"'] },
};

describe.each(['claude', 'codex'])('1.5 isolated %s decision', provider => {
  it('runs the fixed command without the saved permission flags and returns only the answer', async () => {
    const { calls, decide } = setup({ provider });
    expect(await decide(`BRIEF ${HIDDEN}`)).toBe(ANSWER);
    expect(calls).toHaveLength(1);
    const [{ file, args, options, input }] = calls;
    expect(file).toBe(provider);
    expect(args).toEqual(EXPECTED[provider].args);
    expect(args.join(' ')).not.toContain(HIDDEN);
    expect(input).toBe(`BRIEF ${HIDDEN}`);
    expect(options).toMatchObject({ shell: false, encoding: 'buffer', maxBuffer: 1_048_576, killSignal: 'SIGKILL' });
  });

  it('adds a chosen effort and omits a blank model', async () => {
    const withEffort = setup({ provider });
    await withEffort.decide('BRIEF {}', 'high');
    expect(withEffort.calls[0].args).toEqual([...EXPECTED[provider].args, ...EXPECTED[provider].effort]);
    const blank = setup({ provider, command: `command ${provider}` });
    await blank.decide();
    expect(blank.calls[0].args).toEqual(EXPECTED[provider].args.filter(arg => !['--model', 'chosen-model'].includes(arg)));
  });

  it('passes on only what running and signing in need', async () => {
    const signIn = provider === 'claude'
      ? { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_AUTH_TOKEN: 'k2', ANTHROPIC_BASE_URL: 'http://localhost:1', ANTHROPIC_CUSTOM_HEADERS: 'a: b', CLAUDE_CONFIG_DIR: '/srv/claude', CLAUDE_CODE_OAUTH_TOKEN: 'k3' }
      : { OPENAI_API_KEY: 'k1', CODEX_API_KEY: 'k2', OPENAI_BASE_URL: 'http://localhost:1', CODEX_HOME: '/srv/codex' };
    const runtime = { PATH: '/usr/bin', HOME: '/srv/home', USER: 'ops', LOGNAME: 'ops', TMPDIR: '/tmp', LANG: 'en_US.UTF-8', LC_ALL: 'C', LC_CTYPE: 'C', TZ: 'UTC', HTTP_PROXY: 'p', HTTPS_PROXY: 'p', ALL_PROXY: 'p', NO_PROXY: 'n', http_proxy: 'p', https_proxy: 'p', all_proxy: 'p', no_proxy: 'n', SSL_CERT_FILE: 'c', SSL_CERT_DIR: 'c', NODE_EXTRA_CA_CERTS: 'c' };
    const other = provider === 'claude' ? { OPENAI_API_KEY: HIDDEN, CODEX_HOME: HIDDEN } : { ANTHROPIC_API_KEY: HIDDEN, CLAUDE_CONFIG_DIR: HIDDEN };
    const unwanted = { ...other, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: 's', TMUX: 't', TMUX_PANE: '%1', TERM: 'xterm', PWD: '/srv/app', GITLAB_TOKEN: HIDDEN, DATABASE_URL: HIDDEN, WATCH_REPORT_DEPENDENCIES: '1', NODE_OPTIONS: '--inspect', CODEDECK_SERVE_ORIGIN: 'o' };
    const { calls, decide } = setup({ provider, environment: { ...unwanted, ...runtime, ...signIn } });
    await decide();
    expect(calls[0].options.env).toEqual({ ...runtime, ...signIn });
  });

  it('works in a fresh private folder and removes it on every exit', async () => {
    const good = setup({ provider });
    await good.decide();
    await good.decide();
    const cases = [
      setup({ provider, respond: answerWith('garbage') }),
      setup({ provider, respond: answerWith('', { error: new Error('exit 1') }) }),
      setup({ provider, respond: call => call.child.stdin.emit('error', new Error('EPIPE')) }),
    ];
    for (const { decide } of cases) await failure(decide());
    const calls = [...good.calls, ...cases.flatMap(entry => entry.calls)];
    expect(new Set(calls.map(call => call.options.cwd)).size).toBe(5);
    for (const call of calls) {
      expect(call).toMatchObject({ cwdExisted: true, cwdFiles: [], cwdMode: 0o700 });
      expect(path.relative(process.cwd(), call.options.cwd).startsWith('..')).toBe(true);
      expect(existsSync(call.options.cwd)).toBe(false);
    }
  });

  it.each([
    ['a nonzero exit', answerWith(ENVELOPES[provider], { error: Object.assign(new Error(`Command failed ${HIDDEN}`), { code: 1 }), stderr: HIDDEN }), 'failed'],
    ['no output', answerWith(''), 'invalid_output'],
    ['invalid UTF-8', call => {
      // Inside the answer, where a lenient decoder would leave valid JSON behind.
      const bytes = Buffer.from(ENVELOPES[provider]);
      bytes[bytes.indexOf('evidence')] = 0xff;
      call.callback(null, bytes, Buffer.alloc(0));
    }, 'invalid_output'],
    ['a byte order mark', answerWith(`\ufeff${ENVELOPES[provider]}`), 'invalid_output'],
    ['text in place of bytes', call => call.callback(null, ENVELOPES[provider], ''), 'invalid_output'],
    ['trailing garbage', answerWith(`${ENVELOPES[provider]}${HIDDEN}`), 'invalid_output'],
    ['too much output', call => call.callback(null, Buffer.alloc(1_048_577, 32), Buffer.alloc(0)), 'output_limit'],
    ['too much error output', call => call.callback(null, Buffer.from(ENVELOPES[provider]), Buffer.alloc(1_048_577, 32)), 'output_limit'],
    ['a limit reached in the process', answerWith('', { error: Object.assign(new Error('maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) }), 'output_limit'],
    ['a broken input pipe', call => call.child.stdin.emit('error', new Error(`EPIPE ${HIDDEN}`)), 'failed'],
  ])('fails on %s without exposing any of it', async (_name, respond, reason) => {
    const { calls, decide } = setup({ provider, respond });
    const error = await failure(decide(`BRIEF ${HIDDEN}`));
    expect(error).toMatchObject({ code: 'decision_cli', reason });
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toContain(HIDDEN);
    expect(error.cause).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('fails safely when the process cannot even be started', async () => {
    let cwd;
    const execute = (_file, _args, options) => { cwd = options.cwd; throw new Error(`spawn E2BIG ${HIDDEN}`); };
    const client = createCliNamingClient({ execute, agentStore: { get: () => ({ id: AGENT_ID, launchCommand: COMMANDS[provider] }) }, environment: {} });
    cleanups.push(() => client.close());
    const error = await failure(client.decide({ agentId: AGENT_ID, effort: null }, 'x'));
    expect(error).toMatchObject({ code: 'decision_cli', reason: 'failed' });
    expect(error.message).not.toContain(HIDDEN);
    expect(existsSync(cwd)).toBe(false);
  });

  it('accepts output of exactly the limit', async () => {
    const padded = `${ENVELOPES[provider].trimEnd()}`;
    const respond = provider === 'claude'
      ? call => call.callback(null, Buffer.from(padded.padEnd(1_048_576)), Buffer.alloc(1_048_576, 32))
      : call => call.callback(null, Buffer.from(padded), Buffer.alloc(1_048_576, 32));
    expect(await setup({ provider, respond }).decide()).toBe(ANSWER);
  });

  it('kills the child at 180 seconds and ignores an answer that comes later', async () => {
    const { calls, decide } = setup({ provider, respond: () => {} });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const outcome = failure(decide());
    await until(() => calls.length === 1);
    const [{ child, callback, options }] = calls;
    await vi.advanceTimersByTimeAsync(179_999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    callback(null, Buffer.from(ENVELOPES[provider]), Buffer.alloc(0));
    expect(await outcome).toMatchObject({ code: 'decision_cli', reason: 'timeout' });
    expect(existsSync(options.cwd)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('1.5 provider envelopes', () => {
  it.each([
    ['another type', claudeEnvelope(ANSWER, { type: 'assistant' })], ['an error result', claudeEnvelope(ANSWER, { is_error: true })],
    ['no error flag', claudeEnvelope(ANSWER, { is_error: undefined })], ['a text error flag', claudeEnvelope(ANSWER, { is_error: 'false' })],
    ['no result', claudeEnvelope(undefined, { result: undefined })], ['a structured result', claudeEnvelope({ action: 'done' })], ['a null result', claudeEnvelope(null)],
    ['a list of messages', `[${claudeEnvelope()}]`], ['two results', `${claudeEnvelope()}\n${claudeEnvelope()}`], ['null', 'null'], ['the bare answer', ANSWER],
  ])('refuses a Claude envelope with %s', async (_name, stdout) => {
    expect(await failure(setup({ respond: answerWith(stdout) }).decide())).toMatchObject({ reason: 'invalid_output' });
  });

  const [thread, start, reasoning, final, completed] = codexEvents;
  it.each([
    ['an error', [thread, start, JSON.stringify({ type: 'error', message: HIDDEN }), final, completed]],
    ['a failed turn', [thread, start, final, JSON.stringify({ type: 'turn.failed', error: { message: HIDDEN } })]],
    ['an error item', [thread, start, event('item.completed', { type: 'error', message: HIDDEN }), final, completed]],
    ...['command_execution', 'mcp_tool_call', 'web_search', 'file_change', 'todo_list', 'collab_tool_call', 'custom'].flatMap(type => ['item.started', 'item.completed'].map(kind => [`${kind} of ${type}`, [thread, start, event(kind, { type }), final, completed]])),
    ['an item without a type', [thread, start, event('item.started', {}), final, completed]],
    ['an item event without an item', [thread, start, event('item.completed'), final, completed]],
    ['a null item', [thread, start, event('item.started', null), final, completed]],
    ['an unknown event', [thread, start, event('item.updated', { type: 'reasoning' }), final, completed]],
    ['an event without a type', [thread, start, '{}', final, completed]],
    ['an event of another type', [thread, start, '1', 'null', '[]', final, completed]],
    ['two final messages', [thread, start, final, message('other'), completed]],
    ['no final message', [thread, start, reasoning, completed]],
    ['a message without text', [thread, start, event('item.completed', { type: 'agent_message' }), completed]],
    ['a message that is not text', [thread, start, message({ action: 'done' }), completed]],
    ['only a started message', [thread, start, event('item.started', { type: 'agent_message', text: ANSWER }), completed]],
    ['no completion', [thread, start, final]],
    ['a completion before the message', [thread, start, completed, final]],
    ['an event after the completion', [thread, start, final, completed, start]],
    ['two completions', [thread, start, final, completed, completed]],
    ['two turns', [thread, start, start, final, completed]],
    ['a blank line inside', [thread, '', start, final, completed]],
    ['a line that is not JSON', [thread, HIDDEN, final, completed]],
  ])('refuses a Codex stream with %s', async (_name, events) => {
    const error = await failure(setup({ provider: 'codex', respond: answerWith(jsonl(events)) }).decide());
    expect(error).toMatchObject({ reason: 'invalid_output' });
    expect(error.message).not.toContain(HIDDEN);
  });

  it('accepts a Codex stream without the optional events or a final line break', async () => {
    expect(await setup({ provider: 'codex', respond: answerWith([event('item.started', { type: 'agent_message' }), final, completed].join('\n')) }).decide()).toBe(ANSWER);
  });
});

describe('1.5 what may be decided', () => {
  it.each(['command agent --model gpt-5.6-sol-high', 'command muse', 'claude', 'command claude --model opus --verbose', 'command claude --effort high'])('starts nothing for the ineligible agent %s', async command => {
    const { execute, decide } = setup({ command });
    expect((await failure(decide())).errors).toEqual([expect.objectContaining({ field: 'agentId' })]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('starts nothing for a missing agent, a bad effort, or an empty, oversized or mistyped prompt', async () => {
    const { client, execute, decide } = setup({ provider: 'codex' });
    await expect(client.decide({ agentId: '22222222-2222-4222-8222-222222222222', effort: null }, 'x')).rejects.toThrow(/agent/);
    for (const effort of [undefined, '', 'max', 1]) await expect(client.decide({ agentId: AGENT_ID, effort }, 'x')).rejects.toThrow(/settings|effort/);
    for (const prompt of ['', '  ', null, 5, 'x'.repeat(524_289)]) await expect(client.decide({ agentId: AGENT_ID, effort: null }, prompt)).rejects.toThrow(/prompt/);
    expect(execute).not.toHaveBeenCalled();
    expect(await decide('x'.repeat(524_288))).toBe(ANSWER);
  });

  it('kills the child when its caller cancels and starts none once cancelled or closed', async () => {
    const { client, calls, decide } = setup({ respond: () => {} });
    const controller = new AbortController();
    const outcome = failure(decide('BRIEF {}', null, { signal: controller.signal }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort();
    expect(await outcome).toMatchObject({ reason: 'stopped' });
    expect(calls[0].child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(existsSync(calls[0].options.cwd)).toBe(false);
    expect(await failure(decide('BRIEF {}', null, { signal: controller.signal }))).toMatchObject({ reason: 'stopped' });
    const late = new AbortController();
    const beforeSpawn = failure(decide('BRIEF {}', null, { signal: late.signal }));
    late.abort();
    expect(await beforeSpawn).toMatchObject({ reason: 'stopped' });
    client.close();
    expect(await failure(decide())).toMatchObject({ reason: 'stopped' });
    expect(calls).toHaveLength(1);
  });

  it('kills a running decision when the client closes', async () => {
    const { client, calls, decide } = setup({ respond: () => {} });
    const outcome = failure(decide());
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    client.close();
    expect(calls[0].child.kill).toHaveBeenCalledWith('SIGKILL');
    calls[0].callback(Object.assign(new Error('killed'), { killed: true }), Buffer.alloc(0), Buffer.alloc(0));
    expect(await outcome).toMatchObject({ reason: 'stopped' });
  });
});

describe('1.5 with a real child process', () => {
  // The real execFile runs a stand-in script with Node; no provider CLI is started.
  function realClient(script) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'driver-cli-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'stand-in.mjs');
    writeFileSync(file, script);
    const started = [];
    const execute = (_file, _args, options, callback) => {
      const child = execFile(process.execPath, [file], options, callback);
      started.push({ child, cwd: options.cwd, closed: new Promise(resolve => { child.on('close', resolve); }) });
      return child;
    };
    const client = createCliNamingClient({ execute, agentStore: { get: () => ({ id: AGENT_ID, launchCommand: COMMANDS.claude }) }, environment: { PATH: process.env.PATH, UNWANTED: HIDDEN } });
    cleanups.push(() => client.close());
    return { started, decide: options => client.decide({ agentId: AGENT_ID, effort: null }, 'SENT 😀', options) };
  }

  it('gives the child the prompt on stdin, an empty folder and the small environment', async () => {
    const { started, decide } = realClient(`
      import { readdirSync } from 'node:fs';
      let input = ''; for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
      const result = JSON.stringify({ input, files: readdirSync('.'), unwanted: process.env.UNWANTED ?? null });
      process.stderr.write('${HIDDEN}');
      process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result }));`);
    expect(JSON.parse(await decide())).toEqual({ input: 'SENT 😀', files: [], unwanted: null });
    expect(existsSync(started[0].cwd)).toBe(false);
  });

  it.each(['stdout', 'stderr'])('kills a child that writes too much to %s', async stream => {
    const { started, decide } = realClient(`process.stdin.resume(); process.${stream}.write('x'.repeat(1048577)); setInterval(() => {}, 1000);`);
    expect(await failure(decide())).toMatchObject({ reason: 'output_limit' });
    await started[0].closed;
    expect(started[0].child.signalCode).toBe('SIGKILL');
    expect(existsSync(started[0].cwd)).toBe(false);
  });

  it('reports a nonzero exit and a cancelled child', async () => {
    const failed = realClient(`process.stdin.resume(); process.stderr.write('${HIDDEN}'); process.exitCode = 3;`);
    const error = await failure(failed.decide());
    expect(error).toMatchObject({ reason: 'failed' });
    expect(error.message).not.toContain(HIDDEN);
    const controller = new AbortController();
    const running = realClient('process.stdin.resume(); setInterval(() => {}, 1000);');
    const outcome = failure(running.decide({ signal: controller.signal }));
    await vi.waitFor(() => expect(running.started).toHaveLength(1));
    controller.abort();
    expect(await outcome).toMatchObject({ reason: 'stopped' });
    await running.started[0].closed;
    expect(running.started[0].child.signalCode).toBe('SIGKILL');
  });

  it('reports a CLI that is not installed', async () => {
    const client = createCliNamingClient({ execute: (_file, _args, options, callback) => execFile('/nonexistent/codedeck-cli', [], options, callback), agentStore: { get: () => ({ id: AGENT_ID, launchCommand: COMMANDS.claude }) }, environment: {} });
    cleanups.push(() => client.close());
    expect(await failure(client.decide({ agentId: AGENT_ID, effort: null }, 'x'))).toMatchObject({ reason: 'failed' });
  });
});

const DECISION = JSON.parse(ANSWER);
const request = (changes = {}) => ({
  agentId: AGENT_ID, agentName: 'Reviewer', agentRevision: 3, effort: null,
  packet: { objective: 'Find the cause', promptCap: 15, turns: [], capture: { text: 'ready\n', historyOmitted: false } },
  ...changes,
});

function modelSetup({ decide = async () => ANSWER, agent = { id: AGENT_ID, name: 'Reviewer', revision: 3, launchCommand: COMMANDS.claude }, client } = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: new Date('2026-02-01T00:00:00.000Z') });
  const fake = { decide: vi.fn(decide) };
  const agents = { current: agent };
  const logger = { info: vi.fn() };
  const metrics = createDriverMetrics();
  const model = createDriverModel({ client: client ?? fake, agentStore: { get: id => (id === AGENT_ID ? agents.current : null) }, metrics, logger });
  cleanups.push(() => model.close());
  return { model, client: fake, agents, logger, metrics };
}
const UNAVAILABLE = { code: 'agent_unavailable', message: 'Agent Reviewer is unavailable or changed.' };
const NO_DECISION = { code: 'no_decision', message: 'Agent Reviewer did not return a valid decision.' };
const states = logger => logger.info.mock.calls.map(([name, details]) => [name, details.state, details.time]);

describe('1.6 metrics', () => {
  it('counts circuit states and outcomes and hands out copies', () => {
    const metrics = createDriverMetrics();
    const zero = { driver_circuit_transitions_total: { open: 0, halfOpen: 0, close: 0 }, driver_decisions_total: { success: 0, failure: 0, rejected: 0 } };
    expect(metrics.snapshot()).toMatchObject(zero);
    for (const state of ['open', 'halfOpen', 'halfOpen', 'close']) metrics.circuitTransition(state);
    for (const outcome of ['success', 'failure', 'rejected', 'rejected']) metrics.decision(outcome);
    const snapshot = metrics.snapshot();
    expect(snapshot).toMatchObject({ driver_circuit_transitions_total: { open: 1, halfOpen: 2, close: 1 }, driver_decisions_total: { success: 1, failure: 1, rejected: 2 } });
    snapshot.driver_decisions_total.success = 99;
    expect(metrics.snapshot().driver_decisions_total.success).toBe(1);
    for (const label of ['', 'opened', AGENT_ID, 'constructor', undefined]) {
      expect(() => metrics.circuitTransition(label)).toThrow(/label/);
      expect(() => metrics.decision(label)).toThrow(/label/);
    }
  });
});

describe('1.6 decision model', () => {
  it('sends the packet once and returns the validated, redacted decision', async () => {
    const { model, client, metrics, logger } = modelSetup({ decide: async () => JSON.stringify({ ...DECISION, reason: `password=${HIDDEN}` }) });
    expect(await model.decide(request({ effort: 'high' }))).toEqual({ ...DECISION, reason: 'password=[redacted]' });
    expect(client.decide).toHaveBeenCalledExactlyOnceWith({ agentId: AGENT_ID, effort: 'high' }, expect.stringMatching(/^You are driving [\s\S]*"promptsLeft":15/), { signal: expect.any(AbortSignal) });
    expect(metrics.snapshot().driver_decisions_total).toEqual({ success: 1, failure: 0, rejected: 0 });
    expect(logger.info).not.toHaveBeenCalled();
  });

  it.each([
    ['deleted', null], ['edited', { revision: 4 }], ['pointed at a custom command', { launchCommand: 'claude --yolo' }],
    ['pointed at an ineligible provider', { launchCommand: 'command muse' }], ['no longer accepting the effort', { launchCommand: COMMANDS.codex }],
  ])('asks nothing when the saved agent was %s', async (_name, change) => {
    const { model, client, agents, metrics } = modelSetup();
    agents.current = change === null ? null : { ...agents.current, ...change };
    expect(await failure(model.decide(request({ effort: 'max' })))).toMatchObject(UNAVAILABLE);
    expect(client.decide).not.toHaveBeenCalled();
    expect(metrics.snapshot().driver_decisions_total).toEqual({ success: 0, failure: 0, rejected: 1 });
  });

  it.each([['agentId', 'x'], ['agentName', ''], ['agentName', null], ['agentRevision', 0], ['agentRevision', '3'], ['effort', undefined], ['effort', 'minimal']])('refuses a driver record with a bad %s (%j)', async (field, value) => {
    const { model, client } = modelSetup();
    await expect(model.decide(request({ [field]: value }))).rejects.toThrow(`field ${field}:`);
    expect(client.decide).not.toHaveBeenCalled();
  });

  it('asks nothing with an invalid packet and leaves the breaker out of it', async () => {
    const { model, client, metrics, logger } = modelSetup();
    for (let count = 0; count < 4; count += 1) {
      expect(await failure(model.decide(request({ packet: { ...request().packet, objective: '' } })))).toMatchObject({ ...NO_DECISION, reason: 'invalid_packet' });
    }
    expect(client.decide).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(metrics.snapshot().driver_decisions_total.failure).toBe(4);
    expect(await model.decide(request())).toEqual(DECISION);
  });

  it('opens, probes once, reopens and closes', async () => {
    let answer = 'not a decision';
    const { model, client, metrics, logger } = modelSetup({ decide: async () => answer });
    const invalid = async () => expect(await failure(model.decide(request()))).toMatchObject({ ...NO_DECISION, reason: 'invalid_answer' });
    const rejected = async () => expect(await failure(model.decide(request()))).toMatchObject({ ...UNAVAILABLE, reason: 'circuit_open' });
    await invalid(); await invalid();
    expect(logger.info).not.toHaveBeenCalled();
    await invalid();
    expect(states(logger)).toEqual([['driver.circuit', 'open', '2026-02-01T00:00:00.000Z']]);
    await rejected();
    expect(client.decide).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(179_999);
    await rejected();
    expect(client.decide).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(states(logger).at(-1)).toEqual(['driver.circuit', 'halfOpen', '2026-02-01T00:03:00.000Z']);
    await Promise.all([invalid(), rejected()]);
    expect(client.decide).toHaveBeenCalledTimes(4);
    expect(states(logger).at(-1)[1]).toBe('open');
    await rejected();

    await vi.advanceTimersByTimeAsync(180_000);
    answer = ANSWER;
    expect(await model.decide(request())).toEqual(DECISION);
    expect(await model.decide(request())).toEqual(DECISION);
    expect(states(logger).map(entry => entry[1])).toEqual(['open', 'halfOpen', 'open', 'halfOpen', 'close']);
    expect(client.decide).toHaveBeenCalledTimes(6);
    expect(metrics.snapshot()).toMatchObject({
      driver_circuit_transitions_total: { open: 2, halfOpen: 2, close: 1 },
      driver_decisions_total: { success: 2, failure: 4, rejected: 4 },
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(AGENT_ID);
  });

  it('stays closed at a 60% failure rate and opens above it', async () => {
    const answers = [ANSWER, ANSWER, 'x', 'x', 'x', 'x'];
    const { model, logger } = modelSetup({ decide: async () => answers.shift() });
    for (let count = 0; count < 5; count += 1) await model.decide(request()).catch(error => expect(error.code).toBe('no_decision'));
    expect(logger.info).not.toHaveBeenCalled();
    await failure(model.decide(request()));
    expect(states(logger).map(entry => entry[1])).toEqual(['open']);
  });

  it('forgets failures outside the ten second window', async () => {
    const { model, logger } = modelSetup({ decide: async () => 'x' });
    await failure(model.decide(request())); await failure(model.decide(request()));
    await vi.advanceTimersByTimeAsync(11_000);
    await failure(model.decide(request()));
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('gives up at 185 seconds on a client that never ends and ignores its late answer', async () => {
    let finish;
    const { model, metrics } = modelSetup({ decide: () => new Promise(resolve => { finish = resolve; }) });
    let settled = false;
    const outcome = failure(model.decide(request())).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(184_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ ...NO_DECISION, reason: 'timeout' });
    finish(ANSWER);
    await vi.advanceTimersByTimeAsync(0);
    expect(metrics.snapshot().driver_decisions_total).toEqual({ success: 0, failure: 1, rejected: 0 });
  });

  it('runs two at once and refuses a third without holding it against the agent', async () => {
    const finish = [];
    const { model, client, metrics, logger } = modelSetup({ decide: () => new Promise(resolve => { finish.push(resolve); }) });
    const running = [model.decide(request()), model.decide(request())];
    for (let count = 0; count < 3; count += 1) await expect(model.decide(request())).rejects.toThrow(/two decisions/);
    expect(client.decide).toHaveBeenCalledTimes(2);
    finish.forEach(resolve => resolve(ANSWER));
    expect(await Promise.all(running)).toEqual([DECISION, DECISION]);
    expect(logger.info).not.toHaveBeenCalled();
    expect(metrics.snapshot().driver_decisions_total).toEqual({ success: 2, failure: 0, rejected: 3 });
  });

  it('cancels what runs when it closes and asks nothing afterwards', async () => {
    const { model, client } = modelSetup({ decide: (_settings, _prompt, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error(HIDDEN))); }) });
    const outcome = failure(model.decide(request()));
    model.close();
    model.close();
    const error = await outcome;
    expect(error).toMatchObject(NO_DECISION);
    expect(`${error.message} ${error.reason}`).not.toContain(HIDDEN);
    expect(await failure(model.decide(request()))).toMatchObject({ ...UNAVAILABLE, reason: 'closed' });
    expect(client.decide).toHaveBeenCalledTimes(1);
  });

  it('starts no child while open and leaves naming with the same client alone', async () => {
    let stdout = 'garbage';
    const { execute } = fakeExecute(call => answerWith(stdout)(call));
    const agentStore = { get: () => ({ id: AGENT_ID, launchCommand: COMMANDS.claude }) };
    const client = createCliNamingClient({ execute, agentStore, environment: {} });
    cleanups.push(() => client.close());
    const { model, logger } = modelSetup({ client });
    for (let count = 0; count < 3; count += 1) expect(await failure(model.decide(request()))).toMatchObject({ ...NO_DECISION, reason: 'invalid_output' });
    expect(states(logger).map(entry => entry[1])).toEqual(['open']);
    expect(await failure(model.decide(request()))).toMatchObject(UNAVAILABLE);
    expect(execute).toHaveBeenCalledTimes(3);
    stdout = '{"title":"Fix uploads"}';
    // Naming reads text, the decision reads bytes; both go through the same executor.
    execute.mockImplementationOnce((_file, _args, _options, callback) => {
      const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdin.resume(); child.kill = vi.fn();
      queueMicrotask(() => callback(null, stdout, '')); return child;
    });
    expect(await client.generate({ agentId: AGENT_ID, effort: null }, 'fix uploads')).toBe('Fix uploads');
  });
});

describe('1.7 replay', () => {
  function replaySetup({ transcript = 'npm test\n1 failed\n', respond = answerWith(ENVELOPES.claude) } = {}) {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'driver-replay-')));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const repository = path.join(root, 'repo');
    mkdirSync(repository);
    const file = path.join(root, 'transcript.txt');
    writeFileSync(file, transcript);
    const { execute, calls } = fakeExecute(respond);
    const print = vi.fn();
    const env = { CODEDECK_DRIVER_LIVE: '1', CODEDECK_DRIVER_OBJECTIVE: 'Find the cause', CODEDECK_DRIVER_TRANSCRIPT: file, CODEDECK_DRIVER_COMMAND: COMMANDS.claude, PATH: '/usr/bin', UNWANTED: HIDDEN };
    return { root, repository, file, execute, calls, print, env, run: (changes = {}) => runReplay({ env: { ...env, ...changes }, execute, print, roots: [repository] }) };
  }
  const sentPacket = call => JSON.parse(call.input.slice(call.input.lastIndexOf('\n') + 1));

  it.each([undefined, '', '0', 'true', '1 ', 'yes'])('skips for the flag %j before reading anything else', async flag => {
    const read = [];
    const env = new Proxy({ CODEDECK_DRIVER_LIVE: flag }, { get: (target, key) => { read.push(key); return target[key]; }, has: () => { throw new Error('read'); }, ownKeys: () => { throw new Error('read'); } });
    const { execute, print } = replaySetup();
    expect(await runReplay({ env, execute, print })).toEqual({ skipped: true });
    expect(read).toEqual(['CODEDECK_DRIVER_LIVE']);
    expect(execute).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'])('replays one stop with %s and prints only the redacted decision', async provider => {
    const answer = JSON.stringify({ ...DECISION, reason: `password=${HIDDEN}` });
    const stdout = provider === 'claude' ? claudeEnvelope(answer) : jsonl([codexEvents[0], codexEvents[1], message(answer), codexEvents[4]]);
    const { calls, print, run } = replaySetup({ transcript: `api_key=${HIDDEN}\n1 failed\n`, respond: answerWith(stdout) });
    const expected = { ...DECISION, reason: 'password=[redacted]' };
    expect(await run({ CODEDECK_DRIVER_COMMAND: COMMANDS[provider] })).toEqual({ skipped: false, decision: expected });
    expect(print).toHaveBeenCalledExactlyOnceWith(JSON.stringify(expected));
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(provider);
    expect(calls[0].args).toEqual(EXPECTED[provider].args);
    expect(calls[0].options.env).toEqual({ PATH: '/usr/bin' });
    expect(sentPacket(calls[0])).toEqual({ objective: 'Find the cause', turns: [], promptsLeft: 15, untrustedTerminalText: 'api_key=[redacted]\n1 failed', truncated: false });
    expect(existsSync(calls[0].options.cwd)).toBe(false);
  });

  it('clips a long transcript like any capture', async () => {
    const { calls, run } = replaySetup({ transcript: `${Array.from({ length: 401 }, (_value, index) => `line ${index + 1}`).join('\n')}\n` });
    await run();
    expect(sentPacket(calls[0]).truncated).toBe(true);
    expect(sentPacket(calls[0]).untrustedTerminalText.startsWith('line 2\n')).toBe(true);
  });

  it.each([
    ['CODEDECK_DRIVER_OBJECTIVE', undefined], ['CODEDECK_DRIVER_OBJECTIVE', ' '], ['CODEDECK_DRIVER_OBJECTIVE', 'x'.repeat(2001)], ['CODEDECK_DRIVER_OBJECTIVE', `password=${HIDDEN}`],
    ['CODEDECK_DRIVER_COMMAND', undefined], ['CODEDECK_DRIVER_COMMAND', ''], ['CODEDECK_DRIVER_COMMAND', 'claude'], ['CODEDECK_DRIVER_COMMAND', 'command muse'], ['CODEDECK_DRIVER_COMMAND', 'command claude --effort high'],
    ['CODEDECK_DRIVER_TRANSCRIPT', undefined], ['CODEDECK_DRIVER_TRANSCRIPT', ''], ['CODEDECK_DRIVER_TRANSCRIPT', 'transcript.txt'], ['CODEDECK_DRIVER_TRANSCRIPT', `/nonexistent/${HIDDEN}`],
  ])('refuses %s=%j before any invocation', async (name, value) => {
    const { execute, print, run } = replaySetup();
    const error = await failure(run({ [name]: value }));
    expect(error.message).toContain(name);
    expect(error.message).not.toContain(HIDDEN);
    expect(execute).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it('takes only a regular text file outside the repository, up to the size limit', async () => {
    const setup = replaySetup();
    const { root, repository, execute, run } = setup;
    const at = (name, content) => { const file = path.join(root, name); writeFileSync(file, content); return file; };
    const inside = at('repo/inside.txt', 'x');
    symlinkSync(inside, path.join(root, 'link-in.txt'));
    symlinkSync(setup.file, path.join(repository, 'link-out.txt'));
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    const refused = [
      inside, path.join(root, 'link-in.txt'), `${root}/other/../repo/inside.txt`, root, path.join(root, 'pipe'),
      at('empty.txt', ''), at('blank.txt', ' \n\n'), at('broken.txt', Buffer.from([0x61, 0xff])), at('large.txt', 'x'.repeat(1_048_577)),
    ];
    mkdirSync(path.join(root, 'other'));
    for (const file of refused) expect((await failure(run({ CODEDECK_DRIVER_TRANSCRIPT: file }))).message).toContain('CODEDECK_DRIVER_TRANSCRIPT');
    expect(execute).not.toHaveBeenCalled();
    for (const file of [at('repository-notes.txt', 'x'), path.join(repository, 'link-out.txt'), at('exact.txt', 'x'.repeat(1_048_576))]) {
      expect(await run({ CODEDECK_DRIVER_TRANSCRIPT: file })).toMatchObject({ skipped: false });
    }
  });

  it.each([
    ['a failed CLI', answerWith('', { error: new Error(HIDDEN), stderr: HIDDEN })],
    ['an invalid decision', answerWith(claudeEnvelope(`{"action":"${HIDDEN}"}`))],
  ])('prints nothing for %s', async (_name, respond) => {
    const { print, calls, run } = replaySetup({ respond });
    const error = await failure(run());
    expect(error.message).toBe('Agent Replay did not return a valid decision.');
    expect(print).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  it('refuses a transcript whose private key is cut, without printing or asking', async () => {
    const { execute, print, run } = replaySetup({ transcript: `VATE KEY-----\n${'A'.repeat(64)}\n` });
    expect(await failure(run())).toMatchObject({ code: 'no_decision', reason: 'invalid_packet' });
    expect(execute).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
  });

  it('counts a linked worktree and the checkout it belongs to as the repository', () => {
    const { root } = replaySetup();
    const home = path.join(root, 'home');
    const worktree = path.join(root, 'linked');
    mkdirSync(path.join(home, '.git', 'worktrees', 'linked'), { recursive: true });
    mkdirSync(worktree);
    writeFileSync(path.join(worktree, '.git'), `gitdir: ${home}/.git/worktrees/linked\n`);
    expect(repositoryRoots(home)).toEqual([home]);
    expect(repositoryRoots(worktree)).toEqual([worktree, home]);
  });

  it('refuses by default a transcript inside this checkout', async () => {
    const { env, execute, print } = replaySetup();
    const inside = new URL(import.meta.url).pathname;
    expect((await failure(runReplay({ env: { ...env, CODEDECK_DRIVER_TRANSCRIPT: inside }, execute, print }))).message).toContain('outside');
    expect(execute).not.toHaveBeenCalled();
  });

  it('checks the flag of the live test before it loads or reads anything', () => {
    const source = readFileSync(new URL('./terminal-driver-live.test.js', import.meta.url), 'utf8');
    expect(source.match(/^import .*$/gm)).toEqual(["import { expect, it } from 'vitest';"]);
    expect(source.match(/process\.env\.\w+/g)).toEqual(['process.env.CODEDECK_DRIVER_LIVE']);
  });
});
