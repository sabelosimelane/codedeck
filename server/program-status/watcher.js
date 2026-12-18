/**
 * Receives the raw output of tmux panes so that the OSC 7501 status an agent CLI reports reaches
 * CodeDeck. tmux redraws a pane for its clients and drops escape sequences it does not know, so the
 * attached terminal never sees them; `tmux pipe-pane` hands the pane's output, as the program wrote
 * it, to a shell command. That command says a one-time token and streams the output into this
 * backend's Unix socket through `nc -U`. The token names the pane the connection belongs to.
 */

import { randomBytes } from 'node:crypto';
import { chmod, lstat, unlink } from 'node:fs/promises';
import net from 'node:net';
import { isAbsolute } from 'node:path';
import { createOsc7501Parser } from './osc7501.js';
import { createProgramStatusRecords } from './records.js';

const PANE_ID = /^%\d+$/;
const TOKEN = /^[0-9a-f]{32}$/;
// Quoted into a shell command between single quotes: nothing that could end the quote.
const SAFE_SOCKET_PATH = /^[A-Za-z0-9_./ -]+$/;
const MAX_HELLO_BYTES = 64;

function assertPaneId(paneId) {
  if (typeof paneId !== 'string' || !PANE_ID.test(paneId)) throw new Error(`Program status pane id must be a tmux pane id like %12, got ${JSON.stringify(paneId)}`);
}

/**
 * The shell command tmux pipes a pane through. The pane's status must end when the pane does, which
 * the backend sees as its connection closing. OpenBSD netcat as Linux ships it keeps the connection
 * open after its input ends unless told `-N`; the netcat on macOS closes it by itself and may not know
 * the flag. So `-N` is tried first: a netcat without it refuses the flag before reading anything, and
 * the plain one takes over the same input, token included. Should the first fail later, the second
 * arrives without a token and is turned away.
 */
export function pipeCommand(token, socketPath) {
  return `(echo ${token}; cat) | { nc -N -U '${socketPath}' 2>/dev/null || nc -U '${socketPath}'; }`;
}

export function createPaneStatusWatcher({ socketPath, runTmux, now = Date.now, log = console, retryMs = 10_000, records = createProgramStatusRecords() }) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath)) throw new Error('Program status socket path must be absolute');
  if (!SAFE_SOCKET_PATH.test(socketPath)) throw new Error('Program status socket path has characters other than letters, digits, spaces and _ . / -');
  if (typeof runTmux !== 'function') throw new Error('Program status watcher requires runTmux');
  if (typeof now !== 'function') throw new Error('Program status watcher requires a now() clock');
  if (!log || typeof log.warn !== 'function' || typeof log.error !== 'function') throw new Error('Program status watcher requires a log with warn and error');
  if (!Number.isSafeInteger(retryMs) || retryMs <= 0) throw new Error('Program status retry time must be a positive integer of milliseconds');

  let server = null;
  const pending = new Map(); // token -> { paneId, at }
  const piping = new Map(); // paneId -> token awaiting its connection
  const connections = new Map(); // paneId -> socket

  function bind(socket, paneId) {
    connections.get(paneId)?.destroy();
    connections.set(paneId, socket);
    const parser = createOsc7501Parser();
    return chunk => {
      for (const event of parser.push(chunk)) {
        if (event.type === 'report') records.apply(paneId, event.report, now());
        else if (event.type === 'rejected') log.warn(`[program-status] pane ${paneId}: OSC 7501 report dropped (${event.reason})`);
      }
    };
  }

  function accept(socket) {
    let hello = Buffer.alloc(0);
    let onData = null;
    let paneId = null;
    socket.on('data', chunk => {
      if (onData) { onData(chunk); return; }
      hello = Buffer.concat([hello, chunk]);
      const newline = hello.indexOf(0x0a);
      if (newline < 0) {
        if (hello.length > MAX_HELLO_BYTES) {
          log.error('[program-status] connection refused: no token on its first line');
          socket.destroy();
        }
        return;
      }
      const token = hello.subarray(0, newline).toString('latin1');
      const claim = TOKEN.test(token) ? pending.get(token) : undefined;
      if (!claim) {
        log.error('[program-status] connection refused: unknown token');
        socket.destroy();
        return;
      }
      pending.delete(token);
      if (piping.get(claim.paneId) === token) piping.delete(claim.paneId);
      paneId = claim.paneId;
      onData = bind(socket, paneId);
      const rest = hello.subarray(newline + 1);
      hello = null;
      if (rest.length) onData(rest);
    });
    socket.on('error', error => {
      log.warn(`[program-status] pane ${paneId ?? '(unclaimed)'} connection error: ${error.message}`);
    });
    socket.on('close', () => {
      if (paneId && connections.get(paneId) === socket) {
        connections.delete(paneId);
        // Nothing more can be seen from this pane: a working or blocked report can no longer end.
        records.endLive(paneId);
      }
    });
  }

  async function removeStaleSocket() {
    let stat;
    try {
      stat = await lstat(socketPath);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (!stat.isSocket()) throw new Error(`Program status socket path ${socketPath} exists and is not a socket`);
    await unlink(socketPath);
  }

  return {
    async start() {
      if (server) throw new Error('Program status watcher already started');
      await removeStaleSocket();
      const listening = net.createServer(accept);
      await new Promise((resolve, reject) => {
        listening.once('error', reject);
        listening.listen(socketPath, () => { listening.off('error', reject); resolve(); });
      });
      listening.on('error', error => log.error(`[program-status] socket error: ${error.message}`));
      await chmod(socketPath, 0o600);
      server = listening;
    },

    /**
     * Makes sure a pane's output reaches the socket. Pipes it unless it is connected, or was piped
     * within the retry time and its connection may still be on its way. `pipe-pane` with a command
     * replaces a pipe the pane already has, such as one left by an earlier backend.
     */
    async ensure(paneId) {
      assertPaneId(paneId);
      if (!server) throw new Error('Program status watcher not started');
      if (connections.has(paneId)) return;
      const waiting = piping.get(paneId);
      if (waiting && now() - pending.get(waiting).at <= retryMs) return;
      if (waiting) pending.delete(waiting);
      const token = randomBytes(16).toString('hex');
      pending.set(token, { paneId, at: now() });
      piping.set(paneId, token);
      await runTmux(['pipe-pane', '-t', paneId, pipeCommand(token, socketPath)]);
    },

    /** The root status the pane's program last reported, or null. */
    status(paneId) {
      return records.root(paneId);
    },

    /** The agent in this pane is gone (a shell is in front again): its working or blocked status ends with it. */
    agentGone(paneId) {
      records.endLive(paneId);
    },

    async close() {
      for (const socket of connections.values()) socket.destroy();
      connections.clear();
      pending.clear();
      piping.clear();
      if (!server) return;
      const closing = server;
      server = null;
      await new Promise(resolve => closing.close(resolve));
    },
  };
}
