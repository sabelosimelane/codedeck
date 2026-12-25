import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { signalGroup } from '../processes.js';
import { launchPacket, panePid, readFrame, requirePane } from './pane-wire.js';

const runner = fileURLToPath(new URL('./member-pane.js', import.meta.url));

/** One pane per turn. No prompt or environment in tmux arguments, pane history or temporary files. */
export async function paneTurn({ packet, cwd, timeoutMs, signal, processes, output }) {
  const target = requirePane(packet.env.TMUX_PANE);
  const payload = JSON.stringify(launchPacket(packet));
  const folder = mkdtempSync('/tmp/cd-member-');
  const address = folder + '/io';
  const server = createServer();
  let pid, socket, frames, ended, timer;
  const end = reason => {
    ended ??= reason;
    // Destroying a socket does not emit EOF for the line iterator.
    frames?.close();
  };
  const abort = () => end('stopped');
  try {
    server.listen(address);
    await once(server, 'listening');
    if (signal?.aborted) return { ended: 'stopped', code: null };
    pid = panePid(execFileSync('tmux', [
      'split-window', '-d', '-v', '-l', '38%', '-c', cwd, '-P', '-F', '#{pane_pid}', '-t', target,
      process.execPath, runner, address,
    ], { encoding: 'utf8', timeout: 5000, env: { ...process.env, TMUX: packet.env.TMUX } }).trim());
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
      processes?.untrack(pid);
    }
    rmdirSync(folder);
  }
}
