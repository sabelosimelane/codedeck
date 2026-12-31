import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { signalGroup, waitForGroupExit } from '../processes.js';
import { launchPacket, parentSession, panePid, readFrame, requirePane } from './pane-wire.js';

/** One independently attachable session per turn. No prompt or environment in tmux arguments, pane history or temporary files. */
export async function paneTurn({ packet, cwd, timeoutMs, signal, processes, output, notice, noticeMs }) {
  const target = requirePane(packet.env.TMUX_PANE);
  const payload = JSON.stringify(launchPacket(packet));
  const folder = mkdtempSync('/tmp/cd-member-');
  const address = folder + '/io';
  const runner = import.meta.portable ? folder + '/member-pane.cjs' : fileURLToPath(new URL('./member-pane.js', import.meta.url));
  const server = createServer();
  let pid, socket, frames, ended, timer;
  const end = reason => {
    ended ??= reason;
    // Destroying a socket does not emit EOF for the line iterator.
    frames?.close();
  };
  const abort = () => end('stopped');
  try {
    // Keep tmux arguments short. This folder is private to the current turn.
    if (import.meta.portable) writeFileSync(runner, import.meta.crewPane, { mode: 0o600, flag: 'wx' });
    server.listen(address);
    await once(server, 'listening');
    if (signal?.aborted) return { ended: 'stopped', code: null };
    const tmux = args => execFileSync('tmux', args, {
      encoding: 'utf8', timeout: 5000, env: { ...process.env, TMUX: packet.env.TMUX },
    }).trimEnd();
    const parent = parentSession(tmux(['display-message', '-p', '-t', target, '#{session_name}']));
    // Unique per turn so even a delayed browser reconnect cannot land on the next developer.
    const session = `${parent}-worker-${packet.member}-${randomBytes(4).toString('hex')}`;
    pid = panePid(tmux([
      'new-session', '-d', '-s', session, '-x', '100', '-y', '32', '-c', cwd, '-P', '-F', '#{pane_pid}',
      process.execPath, runner, address,
    ]));
    processes?.track(pid);
    const [connection] = await once(server, 'connection', { signal: AbortSignal.timeout(5000) });
    socket = connection;
    server.close();
    if (signal?.aborted) return { ended: 'stopped', code: null };
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => end('timed_out'), timeoutMs);
    frames = createInterface({ input: socket });
    socket.end(payload);
    for await (const line of frames) {
      const [type, value] = readFrame(line);
      if (type === 'exit') return { code: value, ended };
      output(value, type === 'out');
    }
    if (!ended) throw new Error(`Worker ${packet.member} terminal closed before the CLI exited`);
    return { code: null, ended };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    socket?.destroy();
    if (server.listening) server.close();
    if (pid) {
      signalGroup(pid, 'SIGKILL');
      if (ended || signal?.aborted) await waitForGroupExit(pid, { notice, noticeMs });
      processes?.untrack(pid);
    }
    if (import.meta.portable) rmSync(runner, { force: true });
    rmdirSync(folder);
  }
}
