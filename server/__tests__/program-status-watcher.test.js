import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { createPaneStatusWatcher, pipeCommand } from '../program-status/watcher.js';

const ESC = '\x1b';
const osc = body => `${ESC}]7501;${body}${ESC}\\`;
const cleanup = [];

async function until(check, what, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function setup(options = {}) {
  // A short folder: a Unix socket path is limited to about 104 bytes on macOS.
  const dir = mkdtempSync(path.join('/tmp', 'cd-ps-'));
  const socketPath = path.join(dir, 'status.sock');
  const calls = [];
  const logged = [];
  let clock = 1000;
  const log = { warn: (...args) => logged.push(['warn', args.join(' ')]), error: (...args) => logged.push(['error', args.join(' ')]) };
  const watcher = createPaneStatusWatcher({
    socketPath,
    runTmux: async args => { calls.push(args); },
    now: () => clock,
    log,
    retryMs: 5000,
    ...options,
  });
  cleanup.push(async () => { await watcher.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, socketPath, watcher, calls, logged, tick: ms => { clock += ms; } };
}

/** Plays the part of the `nc -U` that tmux runs: says the token, then sends the pane's output. */
function connectAs(socketPath, token) {
  const client = net.createConnection(socketPath);
  client.write(`${token}\n`);
  cleanup.push(async () => client.destroy());
  return client;
}
const tokenFrom = args => args.at(-1).match(/echo ([0-9a-f]{32})\b/)[1];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

describe('pane status watcher', () => {
  it('pipes a pane\'s output to its socket through nc, with a token that names the pane', async () => {
    const { watcher, calls, socketPath } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    expect(calls).toHaveLength(1);
    const [verb, flag, target, command] = calls[0];
    expect([verb, flag, target]).toEqual(['pipe-pane', '-t', '%7']);
    // `-N` closes the connection when the pane's output ends (Linux); a netcat without the flag falls back.
    expect(command).toBe(`(echo ${tokenFrom(calls[0])}; cat) | { nc -N -U '${socketPath}' 2>/dev/null || nc -U '${socketPath}'; }`);
  });

  it('records what a piped pane reports', async () => {
    const { watcher, calls, socketPath } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    const client = connectAs(socketPath, tokenFrom(calls[0]));
    const working = osc('state=working:app=opencode');
    client.write(`output${working.slice(0, 12)}`);
    client.write(working.slice(12));
    await until(() => watcher.status('%7')?.state === 'working', 'the report split over two writes');
    client.write(osc('state=blocked:kind=question:app=opencode'));
    await until(() => watcher.status('%7')?.state === 'blocked', 'the blocked report');
    expect(watcher.status('%7')).toMatchObject({ state: 'blocked', kind: 'question', app: 'opencode', at: 1000 });
  });

  it('does not pipe a pane again while its connection is open, nor while one is on its way', async () => {
    const { watcher, calls, socketPath, tick } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    await watcher.ensure('%7');
    expect(calls).toHaveLength(1);
    connectAs(socketPath, tokenFrom(calls[0])).write(osc('state=idle'));
    await until(() => watcher.status('%7')?.state === 'idle', 'the idle report');
    tick(60_000);
    await watcher.ensure('%7');
    expect(calls).toHaveLength(1);
  });

  it('pipes a pane again when no connection came within the retry time', async () => {
    const { watcher, calls, tick } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    tick(5001);
    await watcher.ensure('%7');
    expect(calls).toHaveLength(2);
    expect(tokenFrom(calls[1])).not.toBe(tokenFrom(calls[0]));
  });

  it('pipes a pane again once its connection closed, and ends its working and blocked status', async () => {
    const { watcher, calls, socketPath } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    const client = connectAs(socketPath, tokenFrom(calls[0]));
    client.write(osc('state=working'));
    await until(() => watcher.status('%7')?.state === 'working', 'the working report');
    client.end();
    await until(() => watcher.status('%7') === null, 'the working status to end');
    await watcher.ensure('%7');
    expect(calls).toHaveLength(2);
  });

  it('turns away and reports a connection with an unknown token', async () => {
    const { watcher, socketPath, logged } = setup();
    await watcher.start();
    const client = connectAs(socketPath, 'f'.repeat(32));
    await until(() => client.destroyed || client.readyState === 'closed', 'the connection to close');
    expect(logged).toEqual([['error', expect.stringMatching(/unknown token/)]]);
  });

  it('turns away a connection whose first line is too long to be a token', async () => {
    const { watcher, socketPath, logged } = setup();
    await watcher.start();
    const client = net.createConnection(socketPath);
    cleanup.push(async () => client.destroy());
    client.write('x'.repeat(500));
    await until(() => logged.length === 1, 'the refusal');
    expect(logged[0][1]).toMatch(/no token/);
  });

  it('reports a rejected sequence with its pane and reason, never its content', async () => {
    const { watcher, calls, socketPath, logged } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    connectAs(socketPath, tokenFrom(calls[0])).write(osc('state=sleeping:msg=c2VjcmV0'));
    await until(() => logged.length === 1, 'the warning');
    expect(logged[0]).toEqual(['warn', expect.stringMatching(/%7.*unknown_state/)]);
    expect(logged[0][1]).not.toMatch(/c2VjcmV0|secret/);
  });

  it('ends a pane\'s live status when the agent is gone', async () => {
    const { watcher, calls, socketPath } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    connectAs(socketPath, tokenFrom(calls[0])).write(osc('state=working'));
    await until(() => watcher.status('%7')?.state === 'working', 'the working report');
    watcher.agentGone('%7');
    expect(watcher.status('%7')).toBeNull();
  });

  it('replaces a stale socket file left by an earlier backend and keeps the socket private', async () => {
    const { watcher, socketPath } = setup();
    const stale = net.createServer();
    await new Promise(resolve => stale.listen(socketPath, resolve));
    await new Promise(resolve => stale.close(resolve));
    await watcher.start();
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
  });

  it('refuses to replace a file at the socket path that is not a socket', async () => {
    const { watcher, socketPath } = setup();
    writeFileSync(socketPath, 'keep me');
    await expect(watcher.start()).rejects.toThrow(/not a socket/);
  });

  it.each([
    ['a relative socket path', { socketPath: 'status.sock' }, /absolute/],
    ['a socket path with a quote', { socketPath: "/tmp/it's.sock" }, /characters/],
    ['no tmux runner', { runTmux: null }, /runTmux/],
  ])('refuses %s', (_, options, message) => {
    expect(() => createPaneStatusWatcher({ socketPath: '/tmp/x.sock', runTmux: async () => {}, now: Date.now, log: console, ...options })).toThrow(message);
  });

  it('refuses a pane id that is not a tmux pane id', async () => {
    const { watcher } = setup();
    await watcher.start();
    await expect(watcher.ensure('7')).rejects.toThrow(/pane id/);
  });

  it('refuses to pipe before it listens', async () => {
    const { watcher } = setup();
    await expect(watcher.ensure('%7')).rejects.toThrow(/not started/);
  });
});

// The command itself, run by a real shell as tmux runs it, with the pane's output on its input.
describe('the pipe command, when the pane\'s output ends', () => {
  // A stand-in for a netcat that does not know `-N` and closes by itself at the end of input, as on macOS.
  const withoutFlag = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('-N')) { console.error('nc: invalid option -- N'); process.exit(1); }
const socket = require('node:net').createConnection(args.at(-1));
process.stdin.pipe(socket);
socket.on('close', () => process.exit(0));
`;
  async function pipe(paneOutput, shim) {
    const { dir, socketPath, watcher, calls } = setup();
    await watcher.start();
    await watcher.ensure('%7');
    if (shim) {
      writeFileSync(path.join(dir, 'nc'), shim);
      chmodSync(path.join(dir, 'nc'), 0o755);
    }
    const env = { ...process.env, ...(shim ? { PATH: dir + path.delimiter + process.env.PATH } : {}) };
    const child = spawn('sh', ['-c', pipeCommand(tokenFrom(calls[0]), socketPath)], { env, stdio: ['pipe', 'ignore', 'ignore'] });
    cleanup.push(async () => child.kill('SIGKILL'));
    child.stdin.write(paneOutput);
    await until(() => watcher.status('%7')?.state === 'working', 'the report through the pipe');
    child.stdin.end();
    await until(() => watcher.status('%7') === null, 'the status to end with the pane\'s output');
    await watcher.ensure('%7');
    expect(calls).toHaveLength(2);
  }
  it('closes the connection with the netcat installed here', async () => {
    await pipe(osc('state=working:app=demo'));
  });
  it('falls back, token included, to a netcat that does not know -N', async () => {
    await pipe(osc('state=working:app=demo'), withoutFlag);
  });
});
