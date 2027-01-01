import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findConversation } from '../prompt-suggestions/conversation-binding.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SOCKET = '/private/tmp/tmux-501/default';
let home;
let cwd;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'binding-')));
  cwd = path.join(home, 'app');
  fs.mkdirSync(cwd);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function write(file, value) {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, value);
  return target;
}
const jsonl = rows => rows.map(row => `${JSON.stringify(row)}\n`).join('');
function find(provider, argvs, { files = {}, ...extra } = {}) {
  const processes = argvs.map((argv, index) => ({ pid: 100 + index, argv }));
  const input = { provider, cwd, paneId: '%1', tmuxSocketPath: SOCKET, processes, ...(provider === 'aider' ? { sharedHistory: false } : {}), ...extra };
  return findConversation(input, { home, fs, openFiles: vi.fn(async pid => files[pid] ?? []) });
}

describe('an id on the command line', () => {
  const resume = conversationId => ({ conversationId, origin: 'resume' });
  it.each([
    ['claude', ['claude', '--resume', A], resume(A)], ['claude', ['claude', '-r', A], resume(A)], ['claude', [`/opt/bin/claude`, `--resume=${A}`], resume(A)],
    ['claude', ['claude', '--session-id', A], { conversationId: A, origin: 'start' }],
    ['claude', ['node', '/opt/lib/claude-code/cli.js', '--resume', A], resume(A)],
    ['codex', ['codex', '-m', 'x', 'resume', '--yolo', A], resume(A)],
    ['cursor', ['agent', '--resume', A], resume(A)], ['cursor', ['/opt/node', '/opt/cursor-agent/versions/1/index.js', `--resume=${A}`], resume(A)],
    ['agy', ['agy', '--conversation', A], resume(A)],
    ['opencode', ['opencode', '-s', 'ses_abc123'], resume('ses_abc123')], ['opencode', ['opencode', '--session=ses_abc123'], resume('ses_abc123')],
    ['muse', ['muse', 'resume', A], resume(A)], ['muse', ['/opt/muse-bin-1.4.25', 'resume', A], resume(A)],
    ['kiro', ['kiro-cli', 'chat', '--resume-id', A], resume(A)],
  ])('%s: %j', async (provider, argv, expected) => { expect(await find(provider, [argv])).toEqual(expected); });

  it.each([
    ['claude', ['claude']], ['claude', ['claude', '--continue']], ['claude', ['claude', '--resume']], ['claude', ['claude', '--resume', 'my title']],
    ['claude', ['claude', '--resume', A, '--fork-session']], ['claude', ['claude', '--', '--resume', A]], ['claude', ['claude', `please --resume ${A}`]],
    ['claude', ['vim', '--resume', A]], ['claude', ['claude', '--resume', A, '--resume', B]],
    ['codex', ['codex', 'resume', '--last']], ['codex', ['codex', 'fork', A]], ['codex', ['codex', 'exec', 'resume', A]],
    ['cursor', ['agent', '--continue']], ['agy', ['agy', '--continue']], ['opencode', ['opencode', '-c']], ['opencode', ['opencode', '-s', 'ses_abc123', '--fork']],
    ['muse', ['muse', 'resume', '--last']], ['kiro', ['kiro-cli', 'chat', '--resume']],
  ])('%s: no evidence in %j', async (provider, argv) => { expect(await find(provider, [argv])).toBeNull(); });

  it('accepts a wrapper that repeats the id, and refuses processes that disagree', async () => {
    expect(await find('codex', [['zsh'], ['node', '/opt/bin/codex', 'resume', A], ['/opt/vendor/codex', 'resume', A]])).toEqual(resume(A));
    expect(await find('agy', [['agy', '--conversation', A], ['agy', '--conversation', B]])).toBeNull();
    expect(await find('agy', [['agy'], ['agy', '--conversation', B]])).toBeNull();
  });
});

describe('claude', () => {
  const pidFile = (pid, extra = {}) => write(`.claude/sessions/${pid}.json`, JSON.stringify({ pid, sessionId: A, cwd, entrypoint: 'cli', ...extra }));
  it('reads the session its own process recorded', async () => {
    pidFile(100);
    expect(await find('claude', [['claude']])).toEqual({ conversationId: A, origin: 'start' });
    expect(await find('claude', [['claude', '--resume', A]])).toEqual({ conversationId: A, origin: 'resume' });
  });
  it('follows /clear: the record wins over the command line', async () => {
    pidFile(100, { sessionId: B });
    expect(await find('claude', [['claude', '--resume', A]])).toEqual({ conversationId: B, origin: 'start' });
  });
  it('tells two tabs in one folder apart', async () => {
    pidFile(100); pidFile(200, { sessionId: B });
    const other = [{ pid: 200, argv: ['claude'] }];
    expect(await find('claude', [['claude']])).toMatchObject({ conversationId: A });
    expect(await find('claude', [], { processes: other })).toMatchObject({ conversationId: B });
  });
  it('gives nothing for a record of another folder, even with an id on the command line', async () => {
    pidFile(100, { cwd: '/srv/other' });
    expect(await find('claude', [['claude', '--resume', A]])).toBeNull();
  });
  it('sets aside a headless Claude the agent started, and refuses two interactive ones', async () => {
    pidFile(100); pidFile(101, { sessionId: B, entrypoint: 'sdk-cli' });
    expect(await find('claude', [['claude'], ['claude', '-p', 'x']])).toMatchObject({ conversationId: A });
    pidFile(101, { sessionId: B });
    expect(await find('claude', [['claude'], ['claude']])).toBeNull();
  });
  it.each([['pid', { pid: 7 }], ['sessionId', { sessionId: 'SECRET' }], ['cwd', { cwd: 'app' }], ['entrypoint', { entrypoint: 4 }]])('refuses a record with a bad %s', async (field, extra) => {
    pidFile(100, extra);
    await expect(find('claude', [['claude']])).rejects.toThrow(new RegExp(`100\\.json: invalid ${field}$`));
  });
  it('refuses a record that is not JSON', async () => {
    write('.claude/sessions/100.json', '{');
    await expect(find('claude', [['claude']])).rejects.toThrow('100.json: invalid JSON');
  });
});

describe('codex', () => {
  const rollout = (name, payload, tail = '\n') => write(`.codex/sessions/2026/01/02/rollout-${name}.jsonl`, `${JSON.stringify({ type: 'session_meta', payload: { id: A, cwd, source: 'cli', ...payload } })}${tail}`);
  it('takes the one thread its process holds open, leaving out sub-agents, exec runs and other files', async () => {
    const files = [rollout('a', { base_instructions: { text: 'é'.repeat(200_000) } }), rollout('b', { id: B, source: { subagent: {} } }), rollout('c', { id: B, source: 'exec' }), '/dev/null', '/srv/rollout-x.jsonl'];
    expect(await find('codex', [['codex']], { files: { 100: files } })).toEqual({ conversationId: A, origin: 'start' });
    expect(await find('codex', [['codex', 'resume', A]], { files: { 100: files } })).toEqual({ conversationId: A, origin: 'resume' });
  });
  it('believes the open file over a command line from before /new', async () => {
    expect(await find('codex', [['codex', 'resume', A]], { files: { 100: [rollout('b', { id: B })] } })).toEqual({ conversationId: B, origin: 'start' });
  });
  it('keeps two tabs apart, and gives nothing when one process holds two threads', async () => {
    const [a, b] = [rollout('a', {}), rollout('b', { id: B })];
    expect(await find('codex', [], { processes: [{ pid: 200, argv: ['codex'] }], files: { 100: [a], 200: [b] } })).toMatchObject({ conversationId: B });
    expect(await find('codex', [['codex', 'resume', A]], { files: { 100: [a, b] } })).toBeNull();
  });
  it('gives nothing for a thread of another folder, no open file, or a first record still being written', async () => {
    expect(await find('codex', [['codex']], { files: { 100: [rollout('a', { cwd: '/srv/other' })] } })).toBeNull();
    expect(await find('codex', [['codex']])).toBeNull();
    expect(await find('codex', [['codex']], { files: { 100: [rollout('a', {}, '')] } })).toBeNull();
  });
  it.each([['id', { id: 'SECRET' }], ['cwd', { cwd: 4 }], ['source', { source: 4 }]])('refuses a first record with a bad %s', async (field, payload) => {
    await expect(find('codex', [['codex']], { files: { 100: [rollout('a', payload)] } })).rejects.toThrow(new RegExp(`rollout-a\\.jsonl:1: invalid ${field}$`));
  });
  it('passes on a failed look at the open files, and refuses a malformed one', async () => {
    const input = { provider: 'codex', cwd, paneId: '%1', tmuxSocketPath: SOCKET, processes: [{ pid: 100, argv: ['codex'] }] };
    await expect(findConversation(input, { home, fs, openFiles: async () => { throw new Error('lsof failed'); } })).rejects.toThrow('lsof failed');
    await expect(findConversation(input, { home, fs, openFiles: async () => [4] })).rejects.toThrow('open files');
  });
});

describe('agy', () => {
  const C = '33333333-3333-4333-8333-333333333333';
  const root = '.gemini/antigravity-cli';
  const shown = id => `I0102 03:04:05.000001    2512 conversation_manager.go:2512] Streaming conversation ${id}\n`;
  const created = id => `I0102 03:04:05.000000    1563 server.go:1563] Created conversation ${id} (backend=X)\n${shown(id)}`;
  // Agy keeps the folder of every conversation it visited open, and the database of a working one.
  const visited = id => {
    fs.mkdirSync(path.join(home, root, 'brain', id), { recursive: true });
    return path.join(home, root, 'brain', id);
  };
  const log = text => write(`${root}/log/cli-20260102_030405.log`, text);
  const agy = (files, argv = ['agy']) => find('agy', [argv], { files: { 100: files } });

  it('finds the conversation of an agent started without an id', async () => {
    expect(await agy([log(created(A)), visited(A), `${visited(A)}/scratch`])).toEqual({ conversationId: A, origin: 'start' });
  });
  it('takes one it did not create for a resumed one', async () => {
    expect(await agy([log(shown(A)), visited(A)])).toEqual({ conversationId: A, origin: 'resume' });
    expect(await agy([log(shown(A)), visited(A)], ['agy', '--conversation', A])).toEqual({ conversationId: A, origin: 'resume' });
  });
  it('follows /clear, also over the id on the command line', async () => {
    const files = [log(shown(A) + created(B)), visited(A), visited(B)];
    expect(await agy(files)).toEqual({ conversationId: B, origin: 'start' });
    expect(await agy(files, ['agy', '--conversation', A])).toEqual({ conversationId: B, origin: 'start' });
  });
  it('follows a switch back, also while the one it left still works', async () => {
    const files = [log(created(A) + created(B) + shown(A)), visited(A), visited(B), path.join(home, root, `conversations/${B}.db`)];
    expect(await agy(files)).toMatchObject({ conversationId: A });
  });
  it('leaves out a sub-agent, which is never logged as shown', async () => {
    expect(await agy([log(created(A)), visited(A), visited(C)])).toMatchObject({ conversationId: A });
  });
  it('gives nothing when the log does not say which one is shown', async () => {
    expect(await agy([visited(A), visited(B)])).toBeNull();
    expect(await agy([visited(A), visited(B)], ['agy', '--conversation', A])).toBeNull();
    expect(await agy([log('I0102 another line\n'), visited(A), visited(B)])).toBeNull();
    expect(await agy([log(`I0102 03:04:05.000000    1 a.go:1] said: ${shown(A)}`), visited(A), visited(B)])).toBeNull();
  });
  it('does not read a line that is still being written', async () => {
    expect(await agy([log(created(A) + shown(B).trimEnd()), visited(A), visited(B)])).toMatchObject({ conversationId: A });
  });
  it('gives nothing when the log names one the process does not hold', async () => {
    expect(await agy([log(created(B)), visited(A)])).toBeNull();
  });
  it('takes the only one it holds when there is no log, as a resumed one', async () => {
    expect(await agy([visited(A)])).toEqual({ conversationId: A, origin: 'resume' });
  });
  it('ignores folders of another home and names that are no id', async () => {
    expect(await agy([`/srv/other/${root}/brain/${A}`, path.join(home, root, 'brain'), path.join(home, root, 'brain/notes')])).toBeNull();
  });
  it('keeps two tabs in one folder apart, and refuses two agents that show different ones', async () => {
    const files = { 100: [visited(A)], 200: [visited(B)] };
    expect(await find('agy', [], { processes: [{ pid: 200, argv: ['agy'] }], files })).toMatchObject({ conversationId: B });
    expect(await find('agy', [['agy'], ['agy']], { files: { 100: [visited(A)], 101: [visited(B)] } })).toBeNull();
    expect(await find('agy', [['agy'], ['agy']], { files: { 100: [visited(A)] } })).toBeNull();
  });
  it('passes on a failed look at the open files, and refuses a malformed one', async () => {
    const input = { provider: 'agy', cwd, paneId: '%1', tmuxSocketPath: SOCKET, processes: [{ pid: 100, argv: ['agy'] }] };
    await expect(findConversation(input, { home, fs, openFiles: async () => { throw new Error('lsof failed'); } })).rejects.toThrow('lsof failed');
    await expect(findConversation(input, { home, fs, openFiles: async () => [4] })).rejects.toThrow('open files');
  });
});

describe('muse', () => {
  const record = (payload_type, payload, id = A) => ({ stream: { kind: 'session', id }, payload_type, payload });
  const facts = (extra = {}, id = A) => record('runtime.session.route_facts', { kind: 'route_facts', record: { cwd, pid: 100, tmux_pane: '%1', tmux_socket_path: SOCKET, ...extra } }, id);
  const started = (previous, id = A) => record('session.started', { previous_session_stream: previous && { kind: 'session', id: previous } }, id);
  const session = (id, rows) => write(`.local/share/muse/sessions/2026/01/02/${id}/session.jsonl`, jsonl(rows));
  const muse = extra => find('muse', [['muse']], extra);

  it('finds the session that names this process and pane', async () => {
    session(A, [started(null), facts()]);
    session(B, [facts({ pid: 200, tmux_pane: '%2' }, B)]);
    expect(await muse()).toEqual({ conversationId: A, origin: 'start' });
    expect(await muse({ paneId: '%2', processes: [{ pid: 200, argv: ['muse', 'resume', B] }] })).toEqual({ conversationId: B, origin: 'resume' });
  });
  it('unwraps a frame of records', async () => {
    session(A, [{ retained_frame: 'x', children: [{ child_index: 0, record_json: JSON.stringify(facts()) }] }]);
    expect(await muse()).toMatchObject({ conversationId: A });
  });
  it.each([['folder', { cwd: '/srv/other' }], ['pane', { tmux_pane: '%9' }], ['tmux server', { tmux_socket_path: '/tmp/other' }], ['process', { pid: 1001 }], ['terminal (none)', { tmux_pane: null, tmux_socket_path: null }]])('gives nothing for another %s', async (_name, extra) => {
    session(A, [facts(extra)]);
    expect(await muse()).toBeNull();
  });
  it('uses the latest facts of a session', async () => {
    session(A, [facts(), facts({ pid: 300 })]);
    expect(await muse()).toBeNull();
  });
  it('follows /clear to the session that came after, and leaves out an ended one', async () => {
    session(A, [facts()]); session(B, [started(A, B), facts({}, B)]);
    expect(await muse()).toMatchObject({ conversationId: B });
    session(B, [facts({}, B), record('session.end', { kind: 'session_end' }, B)]);
    expect(await muse()).toMatchObject({ conversationId: A });
  });
  it('gives nothing when two sessions name the same pane', async () => {
    session(A, [facts()]); session(B, [facts({}, B)]);
    expect(await muse()).toBeNull();
  });
  it.each([['cwd', { cwd: 4 }], ['tmux_pane', { tmux_pane: 4 }], ['tmux_socket_path', { tmux_socket_path: 4 }]])('refuses facts with a bad %s', async (field, extra) => {
    session(A, [started(null), facts(extra)]);
    await expect(muse()).rejects.toThrow(new RegExp(`session\\.jsonl:2: invalid ${field}$`));
  });
});

describe('aider', () => {
  const header = time => `\n# aider chat started at ${time}\n\n`;
  const T1 = '2026-01-02 10:00:00';
  const T2 = '2026-01-02 11:00:00';
  it('names the last start in the default history file of the folder', async () => {
    const file = write('app/.aider.chat.history.md', `${header(T1)}#### hi  \n${header(T2)}`);
    for (const argv of [['aider'], ['/opt/python3.12', '/opt/bin/aider', '--model', 'x']]) expect(await find('aider', [argv])).toEqual({ conversationId: `${file}#${T2}`, origin: 'start' });
  });
  it('reads the file named on the command line', async () => {
    const file = write('app/notes/chat.md', header(T1));
    for (const args of [['--chat-history-file', 'notes/chat.md'], [`--chat-history-file=${file}`]]) expect(await find('aider', [['aider', ...args]])).toMatchObject({ conversationId: `${file}#${T1}` });
  });
  it('gives nothing when another aider writes the same file', async () => {
    write('app/.aider.chat.history.md', header(T1));
    expect(await find('aider', [['aider']], { sharedHistory: true })).toBeNull();
  });
  it('gives nothing without a file or start line, or when aider keeps its file at a repository root above', async () => {
    expect(await find('aider', [['aider']])).toBeNull();
    write('app/.aider.chat.history.md', 'text\n');
    expect(await find('aider', [['aider']])).toBeNull();
    write('app/.aider.chat.history.md', header(T1));
    fs.mkdirSync(path.join(home, '.git'));
    expect(await find('aider', [['aider']])).toBeNull();
    fs.mkdirSync(path.join(cwd, '.git'));
    expect(await find('aider', [['aider']])).toMatchObject({ origin: 'start' });
  });
  it('needs to be told whether the file is shared', async () => {
    await expect(find('aider', [['aider']], { sharedHistory: undefined })).rejects.toThrow('sharedHistory');
    await expect(find('codex', [['codex']], { sharedHistory: false })).rejects.toThrow('sharedHistory');
  });
});

describe('the edges', () => {
  it.each([
    ['provider', 'other'], ['cwd', 'app'], ['paneId', '1'], ['tmuxSocketPath', 'x'], ['processes', {}], ['processes[0].pid', [{ pid: 0, argv: ['claude'] }]],
    ['processes[0].argv', [{ pid: 1, argv: [] }]], ['processes[0].argv', [{ pid: 1, argv: ['claude', 4] }]], ['surplus', 1],
  ])('refuses a bad %s', async (field, value) => {
    await expect(find('claude', [['claude']], { [field.split('[')[0]]: value })).rejects.toThrow(field);
  });
  it('refuses missing ports, and finds nothing in a pane without the agent', async () => {
    const input = { provider: 'claude', cwd, paneId: '%1', tmuxSocketPath: SOCKET, processes: [] };
    await expect(findConversation(input, { home: 'x', fs, openFiles: async () => [] })).rejects.toThrow('home');
    await expect(findConversation(input, { home, openFiles: async () => [] })).rejects.toThrow('fs');
    await expect(findConversation(input, { home, fs })).rejects.toThrow('openFiles');
    expect(await find('claude', [])).toBeNull();
  });
});
