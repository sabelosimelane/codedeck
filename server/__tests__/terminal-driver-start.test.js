import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createStartRules, DriverConflictError, DriverRequestError } from '../terminal-driver/start-rules.js';
import { createTerminalTargets, driverTarget, TerminalUnavailableError } from '../terminal-driver/targets.js';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const INCARNATION = '22222222-2222-4222-8222-222222222222';
const OTHER_INCARNATION = '33333333-3333-4333-8333-333333333333';
const facts = (over = {}) => ({ sessionId: 'demo-1', host: 'local', incarnationId: INCARNATION, paneId: '%3', dead: false, foregroundCommand: 'codex', agentCli: 'codex', ...over });
const REMOTE = facts({ host: 'devbox', incarnationId: null, paneId: null, foregroundCommand: null, agentCli: null });
const TARGET = driverTarget(facts());
const MESSAGES = {
  already_driven: 'This terminal is already driven',
  remote: 'Remote terminals cannot be driven',
  workflow: 'A workflow owns this terminal',
  task_driver: 'A task driver owns this terminal',
  closing: 'This terminal is closing',
  no_agent: 'No verified agent prompt is available',
  terminal_changed: 'The terminal changed. Reopen Driver',
  agent_changed: 'The saved agent changed. Choose it again',
  cap_changed: 'The prompt limit changed. Review it again',
};

let agent;
let settings;
let runs;
let closing;
let readers;
let rules;
beforeEach(() => {
  agent = { id: AGENT_ID, name: 'Reviewer', launchCommand: 'command codex --model gpt-6-sol', revision: 2 };
  settings = { agentId: '', effort: null, promptCap: 15 };
  runs = [];
  closing = new Set();
  readers = new Set(['claude', 'codex', 'muse', 'kiro', 'cursor', 'aider', 'agy', 'opencode']);
  rules = createStartRules({
    agentStore: { get: id => (agent !== null && id === agent.id ? agent : null) },
    settingsStore: { get: () => settings },
    runStore: { list: () => runs },
    isClosing: id => closing.has(id),
    hasInputReader: id => readers.has(id),
  });
});
const body = (over = {}) => ({ sessionId: 'demo-1', objective: 'Find the cause', agentId: AGENT_ID, effort: 'high', agentRevision: 2, promptCap: 15, target: TARGET, ...over });
const step = (sessionId, priorSessionIds = []) => ({ sessionId, priorSessionIds });
const run = (over = {}) => ({ status: 'running', worktreeState: 'external', steps: [step('other-1')], ...over });
function conflict(over = {}, seen = facts(), driven = false) {
  try {
    rules.snapshot(rules.parse(body(over)), seen, { isDriven: () => driven });
  } catch (error) {
    if (!(error instanceof DriverConflictError)) throw error;
    expect(error.message).toBe(MESSAGES[error.code]);
    return error.code;
  }
  return null;
}
function refusal(value) {
  try { rules.parse(value); } catch (error) {
    expect(error).toBeInstanceOf(DriverRequestError);
    expect(error.errors.every(item => typeof item.message === 'string' && item.message !== '')).toBe(true);
    return error.errors.map(item => item.field);
  }
  return null;
}

describe('2.4 who may be driven', () => {
  it('takes the snapshot from the request, the saved agent and the terminal', () => {
    const request = rules.parse(body({ objective: '  Find the cause\r\nthen fix it\t ' }));
    expect(rules.snapshot(request, facts(), { isDriven: () => false })).toEqual({
      sessionId: 'demo-1', incarnationId: INCARNATION, paneId: '%3', agentCli: 'codex', objective: 'Find the cause\nthen fix it',
      agentId: AGENT_ID, agentName: 'Reviewer', agentRevision: 2, effort: 'high', promptCap: 15,
    });
  });

  it.each([
    ['claude', '2.1.321'], ['codex', 'codex'], ['muse', 'muse'], ['muse', 'muse-bin-1.3'], ['kiro', 'kiro-cli'], ['kiro', 'kiro-cli-chat'],
    ['cursor', 'agent'], ['cursor', 'cursor-agent'], ['aider', 'aider'], ['agy', 'agy'], ['opencode', 'opencode'],
  ])('accepts %s running as %s, whatever agent decides', (agentCli, foregroundCommand) => {
    const seen = facts({ agentCli, foregroundCommand });
    expect(conflict({}, seen)).toBeNull();
    expect(rules.snapshot(rules.parse(body()), seen, { isDriven: () => false }).agentCli).toBe(agentCli);
  });

  it.each([
    ['a shell', { foregroundCommand: 'zsh', agentCli: null }],
    ['a shell that Kiro runs inside', { foregroundCommand: 'zsh', agentCli: 'kiro' }],
    ['an agent known only from its screen', { foregroundCommand: 'node', agentCli: 'codex' }],
    ['Aider known only from its screen', { foregroundCommand: 'python3', agentCli: 'aider' }],
    ['another program', { foregroundCommand: 'vim', agentCli: null }],
    ['a command and a screen that disagree', { foregroundCommand: 'codex', agentCli: 'claude' }],
    ['a command whose agent was not recognised', { foregroundCommand: 'codex', agentCli: null }],
    ['no readable foreground', { foregroundCommand: null, agentCli: 'codex' }],
    ['a dead pane', { dead: true }],
    ['a missing main pane', { paneId: null }],
    ['no incarnation', { incarnationId: null }],
  ])('refuses %s', (_name, over) => {
    expect(conflict({ target: over.paneId === null || over.incarnationId === null ? 'a'.repeat(64) : TARGET }, facts(over))).toBe('no_agent');
  });

  it('refuses an agent whose input nobody can read yet', () => {
    readers.delete('codex');
    expect(conflict()).toBe('no_agent');
  });

  it('does not mind a detached terminal: whether a browser shows it is not part of the reading', async () => {
    const read = createTerminalTargets({ inspect: async () => facts(), identify: async () => new Map() });
    expect(conflict({}, await read.inspect('demo-1'))).toBeNull();
    const attached = createTerminalTargets({ inspect: async () => facts({ attached: false }), identify: async () => new Map() });
    await expect(attached.inspect('demo-1')).rejects.toThrow(/exactly the fields/);
  });

  it('refuses a remote terminal', () => expect(conflict({}, REMOTE)).toBe('remote'));

  it.each([
    ['the current terminal of a step', run({ steps: [step('other-1'), step('demo-1')] })],
    ['an earlier terminal of a step', run({ steps: [step('other-1', ['x-1', 'demo-1'])] })],
    ['an earlier terminal of a step without a current one', run({ steps: [step(null, ['demo-1'])] })],
    ['a finished run that is still open', run({ status: 'complete', steps: [step('demo-1')] })],
    ['a run whose worktree could not be removed', run({ status: 'stopped', worktreeState: 'removal_blocked', steps: [step('demo-1')] })],
  ])('refuses %s', (_name, owner) => {
    runs = [run(), owner];
    expect(conflict()).toBe('workflow');
  });

  it('does not take a closed run, or one that merely shares the project, for an owner', () => {
    runs = [run({ worktreeState: 'removed', steps: [step('demo-1', ['demo-1'])] }), run({ project: 'demo', worktreePath: '/srv/app', steps: [step('demo-2')] })];
    expect(conflict()).toBeNull();
  });

  it('refuses to guess about a run whose steps cannot be read', () => {
    runs = [run({ steps: [{ sessionId: 'x-1' }] })];
    expect(() => conflict()).toThrow(/priorSessionIds/);
  });

  it('refuses a terminal that is closing', () => {
    closing.add('demo-1');
    expect(conflict()).toBe('closing');
  });

  it('refuses a reused session ID and a replaced pane', () => {
    expect(conflict({}, facts({ incarnationId: OTHER_INCARNATION }))).toBe('terminal_changed');
    expect(conflict({}, facts({ paneId: '%4' }))).toBe('terminal_changed');
  });

  it('refuses an agent that was edited or deleted after it was shown', () => {
    expect(conflict({ agentRevision: 1 })).toBe('agent_changed');
    expect(conflict({ agentRevision: 3 })).toBe('agent_changed');
    const request = rules.parse(body());
    const commit = () => rules.snapshot(request, facts(), { isDriven: () => false });
    const original = agent;
    agent = { ...original, revision: 3, name: 'Other' };
    expect(commit).toThrow(MESSAGES.agent_changed);
    agent = null;
    expect(commit).toThrow(MESSAGES.agent_changed);
    agent = { ...original, launchCommand: 'command muse' };
    expect(commit).toThrow(MESSAGES.agent_changed);
  });

  it('refuses a prompt limit other than the saved one', () => {
    settings = { ...settings, promptCap: 20 };
    expect(conflict()).toBe('cap_changed');
    expect(conflict({ promptCap: 20 })).toBeNull();
  });

  it('names the first conflict that applies, in the fixed order', () => {
    settings = { ...settings, promptCap: 20 };
    const over = { agentRevision: 1, target: 'b'.repeat(64) };
    const local = facts({ foregroundCommand: 'zsh', agentCli: null });
    runs = [run({ steps: [step('demo-1')] })];
    closing.add('demo-1');
    expect(conflict(over, REMOTE, true)).toBe('already_driven');
    expect(conflict(over, REMOTE)).toBe('remote');
    expect(conflict(over, local)).toBe('workflow');
    runs = [];
    rules = createStartRules({
      agentStore: { get: id => (agent !== null && id === agent.id ? agent : null) },
      settingsStore: { get: () => settings },
      runStore: { list: () => runs },
      isClosing: id => closing.has(id),
      hasInputReader: id => readers.has(id),
      ownedByTaskDriver: () => true,
    });
    expect(conflict(over, local)).toBe('task_driver');
    rules = createStartRules({
      agentStore: { get: id => (agent !== null && id === agent.id ? agent : null) },
      settingsStore: { get: () => settings },
      runStore: { list: () => runs },
      isClosing: id => closing.has(id),
      hasInputReader: id => readers.has(id),
    });
    expect(conflict(over, local)).toBe('closing');
    closing.clear();
    expect(conflict(over, local)).toBe('no_agent');
    expect(conflict(over)).toBe('terminal_changed');
    expect(conflict({ agentRevision: 1 })).toBe('agent_changed');
    expect(conflict()).toBe('cap_changed');
  });
});

describe('2.4 what a Start must say', () => {
  it('reports every bad field together, before any conflict', () => {
    settings = { ...settings, promptCap: 20 };
    expect(refusal({ sessionId: '', objective: ' ', agentId: 'x', effort: 'huge', agentRevision: 0, promptCap: 51, target: 'A', more: 1 })).toEqual(['sessionId', 'objective', 'agentId', 'effort', 'agentRevision', 'promptCap', 'target', 'more']);
    expect(refusal({})).toEqual(['sessionId', 'objective', 'agentId', 'effort', 'agentRevision', 'promptCap', 'target']);
    for (const value of [null, [], 'text', 5]) expect(refusal(value)).toEqual(['body']);
  });

  it.each([
    ['sessionId', [null, 5, ' demo-1', 'a\nb', 'a'.repeat(257)]], ['objective', [null, 5, '', 'a'.repeat(2001), 'bell\u0007', '\ud800', 'password=hunter2hunter2']],
    ['agentId', [null, 5, '', '44444444-4444-4444-8444-444444444444']], ['effort', ['', 5, 'max', 'minimal']],
    ['agentRevision', [null, '2', 0, 1.5]], ['promptCap', [null, '15', 0, 51, 1.5]], ['target', [null, 5, TARGET.toUpperCase(), TARGET.slice(1), `${TARGET}0`]],
  ])('refuses a wrong %s alone', (field, values) => {
    for (const value of values) expect(refusal(body({ [field]: value })), `${JSON.stringify(value)}`).toEqual([field]);
    const missing = body();
    delete missing[field];
    expect(refusal(missing)).toEqual([field]);
  });

  it('names a missing agent beside a wrong effort', () => {
    expect(refusal(body({ agentId: '44444444-4444-4444-8444-444444444444', effort: 'huge' }))).toEqual(['effort', 'agentId']);
  });

  it.each(['command claude --verbose', 'command muse', 'command agy', 'codex'])('refuses the saved agent %s as a decision maker', launchCommand => {
    agent = { ...agent, launchCommand };
    expect(refusal(body())).toEqual(['agentId']);
  });

  it('refuses a saved name that holds a secret or a control character', () => {
    for (const name of ['secret=abcdefgh', 'two\u0085lines']) {
      agent = { ...agent, name };
      expect(refusal(body())).toEqual(['agentId']);
    }
  });

  it('takes an effort only the chosen provider knows, or none', () => {
    agent = { ...agent, launchCommand: 'command claude' };
    expect(refusal(body({ effort: 'max' }))).toBeNull();
    expect(refusal(body({ effort: null }))).toBeNull();
  });

  it.each(['agentStore', 'settingsStore', 'runStore', 'isClosing', 'hasInputReader'])('requires %s', missing => {
    const deps = { agentStore: { get() {} }, settingsStore: { get() {} }, runStore: { list() {} }, isClosing() {}, hasInputReader() {} };
    delete deps[missing];
    expect(() => createStartRules(deps)).toThrow(new RegExp(missing));
  });
});

describe('2.4 what is read from the terminal', () => {
  const targets = (port, options) => createTerminalTargets({ inspect: async () => null, identify: async () => new Map(), ...port }, options);

  it('is digested from the session, the incarnation and the pane, in that order', () => {
    expect(TARGET).toBe(createHash('sha256').update(`["demo-1","${INCARNATION}","%3"]`).digest('hex'));
    expect(TARGET).toMatch(/^[0-9a-f]{64}$/);
    expect(() => driverTarget({ sessionId: 'demo-1', incarnationId: INCARNATION, paneId: null })).toThrow(/paneId/);
  });

  it('passes on a found terminal, a remote one and a confirmed absence', async () => {
    const inspect = vi.fn(async id => ({ 'demo-1': facts(), 'demo-2': { ...REMOTE, sessionId: 'demo-2' } })[id] ?? null);
    const read = targets({ inspect });
    expect(await read.inspect('demo-1')).toEqual(facts());
    expect((await read.inspect('demo-2')).host).toBe('devbox');
    expect(await read.inspect('gone-1')).toBeNull();
    expect(inspect.mock.calls).toEqual([['demo-1'], ['demo-2'], ['gone-1']]);
  });

  it.each([
    ['sessionId', 'demo-9'], ['host', ''], ['host', null], ['incarnationId', 'x'], ['paneId', '3'], ['dead', 'no'], ['dead', null], ['foregroundCommand', ''], ['foregroundCommand', 5], ['agentCli', 'vim'], ['agentCli', undefined],
  ])('refuses a reading whose %s is %s', async (field, value) => {
    await expect(targets({ inspect: async () => facts({ [field]: value }) }).inspect('demo-1')).rejects.toThrow(new RegExp(`field ${field}`));
  });

  it('refuses a reading with a missing or surplus field, or none at all', async () => {
    const { dead, ...missing } = facts();
    expect(dead).toBe(false);
    await expect(targets({ inspect: async () => missing }).inspect('demo-1')).rejects.toThrow(/exactly the fields/);
    await expect(targets({ inspect: async () => facts({ more: 1 }) }).inspect('demo-1')).rejects.toThrow(/exactly the fields/);
    await expect(targets({ inspect: async () => undefined }).inspect('demo-1')).rejects.toThrow(/exactly the fields/);
    await expect(targets({ inspect: async () => ({ ...REMOTE, paneId: '%1' }) }).inspect('demo-1')).rejects.toThrow(/remote/i);
  });

  it('identifies several terminals in one lookup, and none without one', async () => {
    const identify = vi.fn(async () => new Map([['demo-1', { incarnationId: INCARNATION, paneId: '%3' }], ['demo-2', null]]));
    const read = targets({ identify });
    expect(await read.identify(['demo-1', 'demo-2'])).toEqual(new Map([['demo-1', { incarnationId: INCARNATION, paneId: '%3' }], ['demo-2', null]]));
    expect(await read.identify([])).toEqual(new Map());
    expect(identify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a missing session', new Map()], ['another session', new Map([['demo-1', null], ['demo-9', null]])], ['no map', {}],
    ['a bad incarnation', new Map([['demo-1', { incarnationId: 'x', paneId: '%3' }]])], ['a bad pane', new Map([['demo-1', { incarnationId: INCARNATION, paneId: 'x' }]])],
    ['an unknown state', new Map([['demo-1', undefined]])], ['a surplus field', new Map([['demo-1', { incarnationId: INCARNATION, paneId: '%3', host: 'local' }]])],
  ])('refuses identities with %s', async (_name, reply) => {
    await expect(targets({ identify: async () => reply }).identify(['demo-1'])).rejects.toThrow(/terminal identity/);
  });

  it('keeps a failed lookup apart from an absence', async () => {
    const unreachable = Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' });
    for (const failure of [unreachable, new TerminalUnavailableError()]) {
      await expect(targets({ inspect: async () => { throw failure; } }).inspect('demo-1')).rejects.toBeInstanceOf(TerminalUnavailableError);
      await expect(targets({ identify: async () => { throw failure; } }).identify(['demo-1'])).rejects.toBeInstanceOf(TerminalUnavailableError);
    }
    const fault = new Error('a bug');
    await expect(targets({ inspect: async () => { throw fault; } }).inspect('demo-1')).rejects.toBe(fault);
  });

  it('gives up on a lookup at its deadline, 2 seconds unless told otherwise', async () => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise(() => {});
      let outcome = null;
      targets({ inspect: never }).inspect('demo-1').catch(error => { outcome = error; });
      await vi.advanceTimersByTimeAsync(1999);
      expect(outcome).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBeInstanceOf(TerminalUnavailableError);
      await targets().inspect('demo-1');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['inspect', 'identify'])('requires %s', missing => {
    expect(() => targets({ [missing]: undefined })).toThrow(new RegExp(missing));
  });
});
