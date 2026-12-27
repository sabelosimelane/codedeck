import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSuggestionContext } from '../prompt-suggestions/context.js';
import { createConversationBinder, SuggestionConversationError } from '../prompt-suggestions/conversation-binder.js';
import { createSuggestionSessions } from '../prompt-suggestions/session-registry.js';
import { createTerminalProcesses } from '../prompt-suggestions/terminal-processes.js';

const [A, B, C] = ['1', '2', '3'].map(digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`);
const FIRST = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECOND = 'aaaaaaaa-0000-4000-8000-000000000002';
const SOCKET = '/private/tmp/tmux-501/default';
let home;
let cwd;
let live;
let running;
let sessions;
let port;
let findRoot;
let logger;
let binder;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'binder-')));
  cwd = path.join(home, 'app');
  fs.mkdirSync(cwd);
  live = new Map([['demo-1', { incarnationId: FIRST, paneId: '%1' }], ['demo-2', { incarnationId: SECOND, paneId: '%2' }]]);
  running = new Map();
  sessions = createSuggestionSessions({ identify: async ids => new Map(ids.map(id => [id, live.get(id) ?? null])) });
  port = { look: vi.fn(async paneId => (running.has(paneId) ? { cwd, tmuxSocketPath: SOCKET, processes: running.get(paneId) } : null)), openFiles: vi.fn(async () => []), sharesAiderHistory: vi.fn(async () => false) };
  findRoot = vi.fn(async () => home);
  logger = { info: vi.fn() };
  binder = createConversationBinder({ sessions, processes: port, home, fs, findRoot, logger });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const process_ = (pid, argv, extra = {}) => ({ pid, argv, startedAt: pid * 1000, ...extra });
const one = extra => ({ hostId: 'local', sessionId: 'demo-1', provider: 'claude', paneId: '%1', incarnationId: FIRST, ...extra });
const two = extra => ({ hostId: 'local', sessionId: 'demo-2', provider: 'claude', paneId: '%2', incarnationId: SECOND, ...extra });
const UNBOUND = { status: 'unbound' };
function record(pid, sessionId, extra = {}) {
  const file = path.join(home, `.claude/sessions/${pid}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid, sessionId, cwd, entrypoint: 'cli', ...extra }));
  return file;
}
const run = (paneId, ...processes) => running.set(paneId, processes);

describe('a conversation found', () => {
  it('is bound with every field, the root of its worktree and the start of its agent', async () => {
    run('%1', process_(90, ['-zsh']), process_(100, ['claude'])); record(100, A);
    const binding = { hostId: 'local', sessionId: 'demo-1', paneId: '%1', incarnationId: FIRST, provider: 'claude', conversationId: A, cwd, worktreeRoot: home, origin: 'start' };
    expect(await binder.bind(one())).toEqual({ status: 'bound', binding, agentStartedAt: 100_000 });
    expect(await sessions.current('demo-1', 'local')).toEqual(binding);
    expect(findRoot).toHaveBeenCalledWith(cwd);
  });

  it('keeps two terminals in one folder apart', async () => {
    run('%1', process_(100, ['claude'])); run('%2', process_(200, ['claude'])); record(100, A); record(200, B);
    const found = await Promise.all([binder.bind(one()), binder.bind(two())]);
    expect(found.map(({ binding }) => [binding.sessionId, binding.conversationId])).toEqual([['demo-1', A], ['demo-2', B]]);
  });

  it('keeps the very binding while the conversation is the same', async () => {
    run('%1', process_(100, ['claude'])); record(100, A);
    const { binding } = await binder.bind(one());
    expect((await binder.bind(one())).binding).toBe(binding);
    expect(findRoot).toHaveBeenCalledTimes(1);
  });

  it('follows /clear to the next conversation', async () => {
    run('%1', process_(100, ['claude'])); record(100, A);
    await binder.bind(one());
    record(100, B);
    expect(await binder.bind(one())).toMatchObject({ status: 'bound', binding: { conversationId: B } });
    expect(await sessions.current('demo-1', 'local')).toMatchObject({ conversationId: B });
  });

  it('is bound anew for a terminal opened again under the same name', async () => {
    run('%1', process_(100, ['claude'])); record(100, A);
    const { binding } = await binder.bind(one());
    live.set('demo-1', { incarnationId: SECOND, paneId: '%5' }); run('%5', process_(300, ['claude', '--resume', A])); record(300, A);
    const again = await binder.bind(one({ paneId: '%5', incarnationId: SECOND }));
    expect(again.binding).not.toBe(binding);
    expect(again.binding).toMatchObject({ incarnationId: SECOND, paneId: '%5', origin: 'resume' });
  });

  it('takes the latest start of an agent that runs as two processes', async () => {
    run('%1', process_(100, ['node', '/opt/bin/codex', 'resume', A]), process_(101, ['/opt/vendor/codex', 'resume', A]), process_(150, ['node', '/opt/tool.js']));
    expect(await binder.bind(one({ provider: 'codex' }))).toMatchObject({ agentStartedAt: 101_000, binding: { conversationId: A, origin: 'resume' } });
  });
});

// A conversation that was reopened has completed turns nobody asked for now.
describe('the origin', () => {
  it.each([[['claude', '--resume', A]], [['claude', '--continue']], [['claude', '-c']], [['claude', '--resume']]])('is a resume for %j', async argv => {
    run('%1', process_(100, argv)); record(100, A);
    expect(await binder.bind(one())).toMatchObject({ binding: { conversationId: A, origin: 'resume' } });
  });
  it('is a resume when the arguments are not known', async () => {
    run('%1', process_(100, ['claude'], { partial: true })); record(100, A);
    expect(await binder.bind(one())).toMatchObject({ binding: { origin: 'resume' } });
  });
  it('is a start for other arguments', async () => {
    run('%1', process_(100, ['claude', '--model', 'opus', '--session-id', A]));
    expect(await binder.bind(one())).toMatchObject({ binding: { origin: 'start' } });
  });
});

describe('no conversation', () => {
  beforeEach(async () => { run('%1', process_(100, ['claude'])); record(100, A); await binder.bind(one()); });
  const forgotten = async () => expect(await sessions.current('demo-1', 'local')).toBeNull();

  it('is unbound when the agent ended, the pane is gone or nothing names one', async () => {
    run('%1', process_(90, ['-zsh']));
    expect(await binder.bind(one())).toEqual(UNBOUND); await forgotten();
    run('%1', process_(400, ['claude']));
    expect(await binder.bind(one())).toEqual(UNBOUND); await forgotten();
    running.clear();
    expect(await binder.bind(one())).toEqual(UNBOUND); await forgotten();
  });
  it('is unbound for a terminal that was replaced meanwhile', async () => {
    live.set('demo-1', { incarnationId: SECOND, paneId: '%1' });
    expect(await binder.bind(one())).toEqual(UNBOUND);
  });
  it('is unbound when another live terminal has it, and forgets the one it had', async () => {
    run('%2', process_(200, ['claude'])); record(200, B); await binder.bind(two());
    record(100, B);
    expect(await binder.bind(one())).toEqual(UNBOUND); await forgotten();
    expect(await sessions.current('demo-2', 'local')).toMatchObject({ conversationId: B });
    expect(logger.info).toHaveBeenCalledWith('suggestion.unbound', { sessionId: 'demo-1', provider: 'claude', code: 'conversation_in_use' });
  });
  it('is unbound when Codex ended while its files were looked up', async () => {
    run('%1', process_(100, ['codex', 'resume', C])); port.openFiles.mockResolvedValue(null);
    expect(await binder.bind(one({ provider: 'codex' }))).toEqual(UNBOUND); await forgotten();
  });
  it('is unbound when the terminal was released while it was looked at', async () => {
    record(100, B);
    findRoot.mockImplementation(async () => { live.delete('demo-1'); sessions.release({ hostId: 'local', sessionId: 'demo-1' }); return home; });
    expect(await binder.bind(one())).toEqual(UNBOUND); await forgotten();
  });
});

describe('Aider', () => {
  const aider = () => binder.bind(one({ provider: 'aider' }));
  beforeEach(() => fs.writeFileSync(path.join(cwd, '.aider.chat.history.md'), '\n# aider chat started at 2026-01-02 10:00:00\n\n'));
  it('is bound when nobody shares its history', async () => {
    run('%1', process_(100, ['aider']));
    expect(await aider()).toMatchObject({ binding: { conversationId: `${cwd}/.aider.chat.history.md#2026-01-02 10:00:00`, origin: 'start' } });
    expect(port.sharesAiderHistory).toHaveBeenCalledWith({ cwd, pids: [100] });
  });
  it('is unbound when its history is shared or its arguments are not known', async () => {
    run('%1', process_(100, ['aider'])); port.sharesAiderHistory.mockResolvedValue(true);
    expect(await aider()).toEqual(UNBOUND);
    run('%1', process_(100, ['aider'], { partial: true })); port.sharesAiderHistory.mockResolvedValue(false);
    expect(await aider()).toEqual(UNBOUND);
  });
});

// The rules of a project are those of the folder the agent works in now.
describe('a changed working folder', () => {
  let old;
  let next;
  let context;
  beforeEach(() => {
    old = cwd;
    next = path.join(home, 'other');
    fs.mkdirSync(next);
    findRoot.mockImplementation(async folder => folder);
    const events = [
      { turnId: 't1', kind: 'prompt', seq: 1, source: 'typed', text: 'Review the change' },
      { turnId: 't1', kind: 'reply', seq: 2, text: 'Reviewed' }, { turnId: 't1', kind: 'completed', seq: 3 },
    ];
    const reader = { conversation: async asked => ({ ...asked, fromStart: true, events }) };
    const instructions = ({ cwd: folder, worktreeRoot }) => ({
      instructions: [{ path: 'AGENTS.md', text: `rules of ${folder} in ${worktreeRoot}` }],
    });
    context = createSuggestionContext({
      sessions, readersFor: () => new Proxy({}, { get: () => reader }), report: vi.fn(),
      instructionsFor: instructions,
      instructionsNow: instructions,
    });
  });
  const rules = async () => {
    const outcome = await context.read('demo-1', 'local');
    return outcome.state === 'ready' ? outcome.packet.instructions.map(({ text }) => text) : outcome;
  };
  const rulesOf = folder => [`rules of ${folder} in ${folder}`];
  const WITHHELD = { state: 'withheld', reason: 'unbound_session' };

  // Each names the same conversation in every folder.
  const REOPENED = [
    ['claude', () => ['claude', '--resume', A]], ['codex', () => ['codex', 'resume', A]], ['cursor', () => ['agent', '--resume', A]],
    ['agy', () => ['agy', '--conversation', A]], ['opencode', () => ['opencode', '--session', 'ses_example']], ['kiro', () => ['kiro-cli', '--resume-id', A]],
    ['muse', () => ['muse', 'resume', A]], ['aider', () => ['aider', '--chat-history-file', path.join(home, 'chat.md')]],
  ];
  describe.each(REOPENED)('of %s', (provider, argv) => {
    const bind = () => binder.bind(one({ provider }));
    beforeEach(() => {
      fs.writeFileSync(path.join(home, 'chat.md'), '\n# aider chat started at 2026-01-02 10:00:00\n\n');
      run('%1', process_(100, argv()));
    });

    it('gives another binding with the rules of the new folder, also on the way back', async () => {
      const first = await bind();
      expect(first).toMatchObject({ status: 'bound', binding: { cwd: old, worktreeRoot: old } });
      expect(await rules()).toEqual(rulesOf(old));
      cwd = next;
      const second = await bind();
      expect(second).toMatchObject({ status: 'bound', binding: { cwd: next, worktreeRoot: next, conversationId: first.binding.conversationId } });
      expect(second.binding).not.toBe(first.binding);
      expect(await rules()).toEqual(rulesOf(next));
      expect((await bind()).binding).toBe(second.binding);
      expect(findRoot.mock.calls).toEqual([[old], [next]]);
      cwd = old;
      const third = await bind();
      expect(third.binding).not.toBe(first.binding);
      expect(third.binding).toEqual(first.binding);
      expect(await rules()).toEqual(rulesOf(old));
    });

    it('leaves no binding while the root of the new folder cannot be found, and binds once it can', async () => {
      await bind();
      cwd = next;
      findRoot.mockRejectedValueOnce(new Error('git did not answer'));
      await expect(bind()).rejects.toThrow('git did not answer');
      expect(await rules()).toEqual(WITHHELD);
      expect(await bind()).toMatchObject({ status: 'bound', binding: { cwd: next } });
      expect(await rules()).toEqual(rulesOf(next));
    });
  });

  it('is withheld while the record of Claude still names the old folder, and followed once it names the new one', async () => {
    run('%1', process_(100, ['claude'])); record(100, A);
    await binder.bind(one());
    cwd = next;
    expect(await binder.bind(one())).toEqual(UNBOUND);
    expect(await rules()).toEqual(WITHHELD);
    record(100, A);
    expect(await binder.bind(one())).toMatchObject({ status: 'bound', binding: { cwd: next } });
    expect(await rules()).toEqual(rulesOf(next));
  });

  it('is withheld for a running Muse that recorded the old folder', async () => {
    const file = path.join(home, `.local/share/muse/sessions/2026/01/02/${A}/session.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const facts = { pid: 100, cwd: old, tmux_pane: '%1', tmux_socket_path: SOCKET };
    fs.writeFileSync(file, `${JSON.stringify({ payload_type: 'runtime.session.route_facts', payload: { record: facts } })}\n`);
    run('%1', process_(100, ['muse']));
    expect(await binder.bind(one({ provider: 'muse' }))).toMatchObject({ status: 'bound', binding: { cwd: old } });
    cwd = next;
    expect(await binder.bind(one({ provider: 'muse' }))).toEqual(UNBOUND);
    expect(await rules()).toEqual(WITHHELD);
  });

  it('gives Aider the conversation of the history file in the new folder', async () => {
    for (const folder of [old, next]) {
      fs.mkdirSync(path.join(folder, '.git'));
      fs.writeFileSync(path.join(folder, '.aider.chat.history.md'), '\n# aider chat started at 2026-01-02 10:00:00\n\n');
    }
    run('%1', process_(100, ['aider']));
    await binder.bind(one({ provider: 'aider' }));
    cwd = next;
    expect(await binder.bind(one({ provider: 'aider' }))).toMatchObject({ binding: { cwd: next, conversationId: `${next}/.aider.chat.history.md#2026-01-02 10:00:00` } });
    expect(await rules()).toEqual(rulesOf(next));
  });
});

describe('faults', () => {
  it('names the file and field of a malformed record and never its value', async () => {
    run('%1', process_(100, ['claude'])); const file = record(100, 'SECRET');
    const error = await binder.bind(one()).catch(caught => caught);
    expect(error).toBeInstanceOf(SuggestionConversationError);
    expect(error.message).toBe(`${file}: invalid sessionId`);
    fs.writeFileSync(file, '{"SECRET"');
    await expect(binder.bind(one())).rejects.toMatchObject({ name: 'SuggestionConversationError', message: `${file}: invalid JSON` });
  });
  it.each(['look', 'openFiles', 'sharesAiderHistory'])('passes on a failing %s and never takes it for an ended agent', async name => {
    run('%1', process_(100, ['codex', 'resume', A]));
    const { binding } = await binder.bind(one({ provider: 'codex' }));
    const provider = name === 'sharesAiderHistory' ? 'aider' : 'codex';
    run('%1', process_(100, [provider]));
    const fault = new Error('late'); port[name].mockRejectedValue(fault);
    await expect(binder.bind(one({ provider }))).rejects.toBe(fault);
    expect(await sessions.current('demo-1', 'local')).toBe(binding);
  });
  it('passes on a record that cannot be read and a failing findRoot', async () => {
    run('%1', process_(100, ['claude'])); const file = record(100, A);
    findRoot.mockRejectedValue(new Error('late'));
    await expect(binder.bind(one())).rejects.toThrow('late');
    fs.rmSync(file); fs.mkdirSync(file);
    await expect(binder.bind(one())).rejects.toMatchObject({ code: 'EISDIR' });
  });
  it.each([['hostId', ''], ['sessionId', null], ['provider', 'other'], ['paneId', '1'], ['incarnationId', 'x']])('refuses a bad %s before looking', async (field, value) => {
    await expect(binder.bind(one({ [field]: value }))).rejects.toThrow(field);
    expect(port.look).not.toHaveBeenCalled();
  });
  it.each([['processes', 4], ['processes[0].startedAt', [{ pid: 1, argv: ['claude'] }]], ['processes[0].partial', [process_(1, ['claude'], { partial: 1 })]], ['processes[0].pid', [process_(0, ['claude'])]]])('refuses a look with bad %s', async (field, processes) => {
    running.set('%1', processes);
    await expect(binder.bind(one())).rejects.toThrow(field);
  });
  it.each(['sessions', 'processes', 'home', 'fs', 'findRoot', 'logger'])('needs %s', name => {
    expect(() => createConversationBinder({ sessions, processes: port, home, fs, findRoot, logger, [name]: undefined })).toThrow(name);
  });
});

it('works over the real reading of ps', async () => {
  const line = (pid, parent, args) => `${pid} ${parent} ttys001 S+ Sat Jan  3 10:00:07 2026     ${args}\n`;
  const processes = createTerminalProcesses({ run: async command => (command === 'tmux' ? `%1\t0\t90\t/dev/ttys001\t${SOCKET}\t${cwd}\n` : line(90, 1, '-zsh') + line(100, 90, `agent fix --resume ${B}`)) });
  const real = createConversationBinder({ sessions, processes, home, fs, findRoot, logger });
  expect(await real.bind(one({ provider: 'cursor' }))).toEqual(UNBOUND);
});
