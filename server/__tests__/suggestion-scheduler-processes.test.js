import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminalProcesses, runReadOnly, TerminalProcessesError } from '../prompt-suggestions/terminal-processes.js';

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SOCKET = '/private/tmp/tmux-501/default';
const AT = 'Sat Jan  3 10:00:07 2026';
const at = Date.UTC(2026, 0, 3, 10, 0, 7);
const pane = ({ id = '%1', dead = '0', pid = '100', tty = '/dev/ttys001', socket = SOCKET, cwd = '/srv/app' } = {}) => `${[id, dead, pid, tty, socket, cwd].join('\t')}\n`;
const row = (pid, ppid, args, { tty = 'ttys001', stat = 'S+', time = AT } = {}) => `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${tty.padEnd(8)} ${stat.padEnd(4)} ${time}     ${args}\n`;
const failure = extra => Object.assign(new Error('Command failed: SECRET'), { code: 1, stdout: '', stderr: '', killed: false, ...extra });

/** `run` over invented output; a value that is an error is what the command fails with. */
function processes({ tmux = pane(), ps = '', lsof = {} } = {}) {
  const give = value => { if (value instanceof Error) throw value; return value; };
  const run = vi.fn(async (command, args) => {
    if (command === 'tmux') return give(tmux);
    if (command === '/bin/ps') return give(ps);
    if (command === '/usr/sbin/lsof') return give(lsof[args[args.indexOf('-p') + 1]] ?? failure());
    throw new Error(`unexpected ${command}`);
  });
  return { run, port: createTerminalProcesses({ run }) };
}
const looked = async (args, options) => (await processes({ ps: row(100, 1, args, options) }).port.look('%1')).processes[0];

describe('the processes of a pane', () => {
  it('gives the pane its folder, tmux server and own processes', async () => {
    const { port, run } = processes({ ps: row(100, 1, '-zsh', { stat: 'Ss' }) + row(101, 100, `claude --resume ${ID}`) + row(102, 101, 'node /opt/tool.js') });
    expect(await port.look('%1')).toEqual({ cwd: '/srv/app', tmuxSocketPath: SOCKET, processes: [
      { pid: 100, argv: ['-zsh'], startedAt: at }, { pid: 101, argv: ['claude', '--resume', ID], startedAt: at }, { pid: 102, argv: ['node', '/opt/tool.js'], startedAt: at },
    ] });
    for (const [command, args] of run.mock.calls) { expect(typeof command).toBe('string'); expect(args.every(arg => typeof arg === 'string')).toBe(true); }
  });

  it('leaves out other terminals, processes that left the terminal, zombies and lookalikes on the same tty', async () => {
    const { port } = processes({ ps: row(100, 1, '-zsh') + row(101, 100, 'codex') + row(102, 101, 'codex exec', { tty: '??' }) + row(103, 100, 'codex', { stat: 'Z' })
      + row(200, 1, 'codex', { tty: 'ttys002' }) + row(300, 1, 'codex') });
    expect((await port.look('%1')).processes.map(({ pid }) => pid)).toEqual([100, 101]);
  });

  it('keeps a folder with spaces, tabs and other scripts', async () => {
    expect(await processes({ tmux: pane({ cwd: '/srv/a é\tb c' }), ps: row(100, 1, 'zsh') }).port.look('%1')).toMatchObject({ cwd: '/srv/a é\tb c' });
  });

  it.each([['the pane is gone', { tmux: '' }], ['the pane is dead', { tmux: pane({ dead: '1' }) }], ['its process ended meanwhile', { ps: row(200, 1, 'zsh') }]])('is null when %s', async (_name, output) => {
    expect(await processes(output).port.look('%1')).toBeNull();
  });

  it('takes a pane that is listed for two linked sessions once', async () => {
    expect(await processes({ tmux: pane() + pane(), ps: row(100, 1, 'zsh') }).port.look('%1')).toMatchObject({ cwd: '/srv/app' });
  });

  it.each([
    ['tmux', { tmux: failure({ stderr: 'no server running' }) }], ['tmux', { tmux: failure({ code: null, killed: true }) }],
    ['ps', { ps: failure() }], ['ps', { ps: failure({ code: 'ENOENT' }) }],
  ])('a failed or late %s throws and quotes nothing', async (tool, output) => {
    const error = await processes(output).port.look('%1').catch(caught => caught);
    expect(error).toBeInstanceOf(TerminalProcessesError);
    expect(error.message).toContain(tool);
    expect(error.message).not.toContain('SECRET');
  });

  it.each([
    ['pane_id', pane({ id: '%7' })], ['pane_dead', pane({ dead: 'x' })], ['pane_pid', pane({ pid: '0' })], ['pane_tty', pane({ tty: 'ttys001' })],
    ['socket_path', pane({ socket: 'x' })], ['pane_current_path', pane({ cwd: '' })], ['fields', '%1\t0\n'], ['lines', pane() + pane({ cwd: '/srv/b' })],
  ])('refuses tmux output with a bad %s', async (field, tmux) => {
    await expect(processes({ tmux, ps: row(100, 1, 'zsh') }).port.look('%1')).rejects.toThrow(field);
  });

  it.each([['line 1', 'SECRET\n'], ['start time', row(100, 1, 'zsh', { time: 'Sat Foo  3 10:00:07 2026' })]])('refuses ps output with a bad %s', async (field, ps) => {
    const error = await processes({ ps }).port.look('%1').catch(caught => caught);
    expect(error).toBeInstanceOf(TerminalProcessesError);
    expect(error.message).toContain(field);
    expect(error.message).not.toContain('SECRET');
  });

  it.each([undefined, '1', '%x', '%1;'])('refuses pane %j before any command', async paneId => {
    const { port, run } = processes();
    await expect(port.look(paneId)).rejects.toThrow('paneId');
    expect(run).not.toHaveBeenCalled();
  });
});

// ps puts one space between arguments, so `claude "please --resume <id>"` reads like four of them.
describe('arguments that ps runs together', () => {
  it.each([
    ['claude'], [`claude --resume ${ID}`], [`/opt/bin/claude --dangerously-skip-permissions --model opus --resume=${ID}`], [`codex -m x resume --yolo ${ID}`], [`node /opt/bin/codex resume ${ID}`],
    [`kiro-cli chat --resume-id ${ID}`], ['opencode -s ses_abc123'], [`muse resume ${ID}`], ['claude --continue'], ['aider --chat-history-file notes/chat.md'], ['python3.12 /opt/bin/aider --model x'],
  ])('are told apart in %s', async args => {
    const found = await looked(args);
    expect(found).toEqual({ pid: 100, argv: args.split(' '), startedAt: at });
  });

  it.each([
    [`claude please --resume ${ID}`, ['claude']], [`claude fix`, ['claude']], [`claude --resume ${ID} fix the tests`, ['claude']],
    [`claude --append-system-prompt x --resume ${ID}`, ['claude']], [`claude --system-prompt=x --resume ${ID}`, ['claude']],
    [`agy -i fix --conversation ${ID}`, ['agy']], [`agent  --resume ${ID}`, ['agent']], [`agent --note a\\012b --resume ${ID}`, ['agent']], [`agent --resume ${ID} --`, ['agent']],
    [`node /opt/bin/codex please resume ${ID}`, ['node', '/opt/bin/codex']], ['aider --chat-history-file my chat.md', ['aider']], [`/srv/my tools/agent --resume ${ID}`, ['/srv/my']],
  ])('are left out of %s', async (args, argv) => {
    expect(await looked(args)).toEqual({ pid: 100, argv, startedAt: at, partial: true });
  });
});

describe('open files', () => {
  it('gives the paths a process holds open', async () => {
    const { port } = processes({ lsof: { 100: 'p100\nfcwd\nn/srv/app\nf3\nn/srv/a b.jsonl\nf4\nn->0xabc\nf5\nn*:4300\n' } });
    expect(await port.openFiles(100)).toEqual(['/srv/app', '/srv/a b.jsonl']);
  });
  it('says so when the process is gone', async () => { expect(await processes().port.openFiles(100)).toBeNull(); });
  it.each([['late', { killed: true, code: null }], ['refused', { stderr: 'lsof: SECRET' }], ['partial', { stdout: 'p100\nfcwd\n' }], ['missing', { code: 'ENOENT' }]])('throws when lsof is %s', async (_name, extra) => {
    const error = await processes({ lsof: { 100: failure(extra) } }).port.openFiles(100).catch(caught => caught);
    expect(error).toBeInstanceOf(TerminalProcessesError);
    expect(error.message).not.toContain('SECRET');
  });
  it('refuses output about another process, and a bad pid', async () => {
    await expect(processes({ lsof: { 100: 'p7\nn/srv/app\n' } }).port.openFiles(100)).rejects.toThrow('lsof');
    await expect(processes().port.openFiles(0)).rejects.toThrow('pid');
  });
});

describe('a shared Aider history', () => {
  const own = row(100, 1, 'aider');
  const shares = (others, lsof = {}, mine = own) => processes({ ps: mine + others, lsof }).port.sharesAiderHistory({ cwd: '/srv/app', pids: [100] });
  const standsIn = folder => ({ 200: `p200\nfcwd\nn${folder}\n` });
  it('is not shared without another Aider', async () => {
    expect(await shares(row(200, 1, 'claude') + row(201, 1, 'tmux new-session -s aider') + row(202, 1, 'vim aider') + row(203, 1, 'aider', { stat: 'Z' }))).toBe(false);
  });
  it('is not shared with one in an unrelated folder', async () => { expect(await shares(row(200, 1, 'aider'), standsIn('/srv/app-two'))).toBe(false); });
  it.each([['the same folder', '/srv/app'], ['a folder inside', '/srv/app/lib'], ['a folder around it', '/srv']])('is shared with one in %s', async (_name, folder) => {
    expect(await shares(row(200, 1, '/opt/Python /opt/bin/aider --model x', { tty: '??' }), standsIn(folder))).toBe(true);
  });
  it('counts what is not known as shared', async () => {
    expect(await shares(row(200, 1, 'aider'))).toBe(true);
    expect(await shares(row(200, 1, 'aider'), { 200: 'p200\n' })).toBe(true);
    expect(await shares(row(200, 1, 'aider --chat-history-file /srv/app/x.md'), standsIn('/srv/two'))).toBe(true);
    expect(await shares(row(200, 1, 'aider fix the tests'), standsIn('/srv/two'))).toBe(true);
    expect(await shares(row(200, 1, 'aider'), standsIn('/srv/two'), row(100, 1, 'aider --chat-history-file=/srv/two/x.md'))).toBe(true);
  });
  it('throws when the processes cannot be listed, and refuses bad input', async () => {
    await expect(processes({ ps: failure() }).port.sharesAiderHistory({ cwd: '/srv/app', pids: [100] })).rejects.toThrow(TerminalProcessesError);
    await expect(processes().port.sharesAiderHistory({ cwd: 'app', pids: [100] })).rejects.toThrow('cwd');
    await expect(processes().port.sharesAiderHistory({ cwd: '/srv/app', pids: ['1'] })).rejects.toThrow('pids');
  });
});

describe('the root of a worktree', () => {
  const root = answer => createTerminalProcesses({ run: async () => { if (answer instanceof Error) throw answer; return answer; } }).findRoot('/srv/app/lib');
  it('is the Git top level, or the folder itself outside a repository', async () => {
    expect(await root('/srv/app\n')).toBe('/srv/app');
    expect(await root(failure({ code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' }))).toBe('/srv/app/lib');
    expect(await root(failure({ code: 128, stderr: 'fatal: this operation must be run in a work tree' }))).toBe('/srv/app/lib');
  });
  it('throws for any other failure', async () => {
    await expect(root(failure({ code: 128, stderr: 'fatal: detected dubious ownership' }))).rejects.toThrow(TerminalProcessesError);
    await expect(root(failure({ killed: true }))).rejects.toThrow('git');
    await expect(root('app\n')).rejects.toThrow('git');
  });
});

it('ends a command that is late', async () => {
  await expect(runReadOnly('/bin/sleep', ['5'], { timeoutMs: 50 })).rejects.toMatchObject({ killed: true });
});

// The suite gives every test a private TMUX_TMPDIR; this one takes a folder of its own as well.
describe.skipIf(process.platform !== 'darwin')('over a real tmux server', () => {
  let folder;
  const before = {};
  const tmux = (...args) => execFileSync('tmux', ['-u', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  beforeEach(() => {
    for (const name of ['TMUX', 'TMUX_TMPDIR']) before[name] = process.env[name];
    // Short: a socket path has at most 104 bytes.
    folder = fs.realpathSync(fs.mkdtempSync('/tmp/cdp-'));
    process.env.TMUX_TMPDIR = folder;
    delete process.env.TMUX;
  });
  afterEach(() => {
    try { tmux('kill-server'); } finally {
      for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('reads two invented CLIs in one folder, each with its own arguments and files', async () => {
    const cwd = path.join(folder, 'my é app');
    fs.mkdirSync(cwd);
    const cli = path.join(folder, 'agent');
    fs.writeFileSync(cli, '#!/bin/sh\nexec 9>"$OPENED"\nwhile :; do sleep 1; done\n', { mode: 0o755 });
    const open = (name, ...args) => tmux('-f', '/dev/null', 'new-session', '-d', '-s', name, '-c', cwd, '-e', `OPENED=${folder}/${name}.jsonl`, '-P', '-F', '#{pane_id}', cli, ...args);
    const started = Math.floor(Date.now() / 1000) * 1000;
    const first = open('one', '--resume', ID);
    const second = open('two', `please --resume ${OTHER}`);
    const port = createTerminalProcesses();
    const agentOf = async paneId => {
      const found = await port.look(paneId);
      return { ...found, agent: found?.processes.find(({ argv }) => argv.includes(cli)) };
    };
    await vi.waitFor(async () => {
      for (const [paneId, name] of [[first, 'one'], [second, 'two']]) expect(await port.openFiles((await agentOf(paneId)).agent.pid)).toContain(`${folder}/${name}.jsonl`);
    }, { timeout: 10_000, interval: 100 });

    const one = await agentOf(first);
    expect(one).toMatchObject({ cwd, tmuxSocketPath: `${folder}/tmux-${process.getuid()}/default` });
    expect(one.agent.argv).toEqual(['/bin/sh', cli, '--resume', ID]);
    expect(one.agent.startedAt).toBeGreaterThanOrEqual(started);
    expect(one.agent.startedAt).toBeLessThanOrEqual(Date.now());
    const two = await agentOf(second);
    expect(two.agent).toMatchObject({ argv: ['/bin/sh', cli], partial: true });
    expect(two.processes.map(({ pid }) => pid)).not.toContain(one.agent.pid);

    tmux('kill-session', '-t', 'two');
    expect(await port.look(second)).toBeNull();
    await vi.waitFor(async () => expect(await port.openFiles(two.agent.pid)).toBeNull(), { timeout: 5000 });
    expect(await port.findRoot(cwd)).toBe(cwd);
  }, 30_000);
});
