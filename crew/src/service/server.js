/** The board's socket: one JSON request on a line, one JSON reply (Spec §8.1). */
import { timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { absolute, demand, isObject } from '../guard.js';
import { Refused } from '../board/errors.js';
import { ProblemsError } from '../errors.js';
import { readCommand, readEnvelope } from './protocol.js';

const MOST_BYTES = 64 * 1024;
// macOS keeps a socket's path in 104 bytes, the last of them a zero.
const LONGEST_PATH = 103;
const IDLE_MS = 30_000;

export function socketPathFor(home, runId) {
  absolute(home, 'socketPathFor: home');
  demand(typeof runId === 'string' && /^[0-9a-f]{8}-/.test(runId), 'socketPathFor: runId must be the id of a run');
  const socketPath = path.join(home, 's', `${runId.slice(0, 8)}.sock`);
  demand(Buffer.byteLength(socketPath) <= LONGEST_PATH, `the socket path ${socketPath} is too long: it may have ${LONGEST_PATH} bytes`);
  return socketPath;
}

/** Whether a crew service answers at this socket. */
export const crewListens = socketPath => new Promise((resolve, reject) => {
  const probe = net.connect(socketPath, () => { probe.destroy(); resolve(true); });
  probe.on('error', error => (['ECONNREFUSED', 'ENOENT'].includes(error.code) ? resolve(false) : reject(error)));
});

/** Removes what a killed service left behind, and nothing that is in use or is not a socket. */
async function clearSocket(socketPath) {
  let found;
  try {
    found = lstatSync(socketPath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  demand(found.isSocket(), `${socketPath} is not a socket`);
  if (await crewListens(socketPath)) throw new Error(`a crew service already listens at ${socketPath}`);
  unlinkSync(socketPath);
}

export function createCrewServer({ board, runId, socketPath, owner, onRequest = () => {}, onError = error => process.stderr.write(`codedeck-crew: ${error?.message || error}\n`) } = {}) {
  demand(isObject(board), 'createCrewServer: board must be a board');
  demand(typeof runId === 'string' && runId !== '', 'createCrewServer: runId must be text');
  absolute(socketPath, 'createCrewServer: socketPath');
  demand(typeof onError === 'function', 'createCrewServer: onError must be a function');

  function failure(error) {
    if (error instanceof ProblemsError) return { code: 2, error: 'the request is not valid', problems: error.problems };
    if (error instanceof Refused) return { code: 3, error: error.message };
    onError(error);
    return { code: 5, error: `internal error: ${error?.message || error}` };
  }
  const done = result => ({ code: 0, result });

  // Replies of long commands still to come; `close` waits for them.
  const pending = new Set();

  // Both are 64 hex digits, as the envelope demands of the one given.
  const isOwner = token => {
    const known = owner?.token();
    return Boolean(known) && timingSafeEqual(Buffer.from(token), Buffer.from(known));
  };

  async function answer(line, reply) {
    try {
      const { token, command, args } = readEnvelope(line);
      if (isOwner(token)) {
        if (command !== 'board' && command !== 'recovery.answer') throw new Refused('the owner’s token answers a blocked repair, reads the board and nothing else');
        const { args: checked } = readCommand(command, args);
        if (command === 'board') return reply(done(owner.board()));
        // Two runs can share a socket's name: the one asked for does not run.
        if (checked.crewRunId !== runId) return reply(done({ state: 'offline', reason: 'another crew runs at this socket' }));
        return reply(done(await owner.recoveryAnswer(checked)));
      }
      if (command === 'recovery.answer') throw new Refused('a blocked repair is the owner’s to answer');
      if (command === 'board') throw new Refused('the board is the owner’s to print: `crew status` and `crew piece list` show yours');
      const memberId = board.memberOfToken(runId, token);
      if (!memberId) throw new Refused('this token belongs to no member of the crew: a retired member’s no longer works');
      const { run, args: checked, long } = readCommand(command, args);
      const result = board[run]({ runId, memberId }, checked);
      if (!long) return reply(done(await result));
      const later = Promise.resolve(result).then(done, failure).then(reply).catch(onError).finally(() => { pending.delete(later); onRequest(); });
      pending.add(later);
    } catch (error) {
      reply(failure(error));
    } finally {
      // It may have added a piece or sent a message, which can start or wake a member.
      onRequest();
    }
  }

  // One request at a time, in the order they arrived complete: that is what makes a claim atomic.
  let queue = Promise.resolve();
  const open = new Set();

  function connection(socket) {
    open.add(socket);
    const chunks = [];
    let bytes = 0;
    let taken = false;
    const reply = value => socket.end(`${JSON.stringify(value)}\n`);
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    socket.on('close', () => open.delete(socket));
    // A client that goes away takes its reply with it; there is nothing to do but note it.
    socket.on('error', error => { if (!['EPIPE', 'ECONNRESET'].includes(error.code)) onError(error); });
    socket.on('data', chunk => {
      if (taken) return;
      const end = chunk.indexOf(10);
      bytes += end < 0 ? chunk.length : end;
      if (bytes > MOST_BYTES) {
        taken = true;
        reply({ code: 2, error: 'the request is not valid', problems: ['request: is at most 64 KiB'] });
        return;
      }
      chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
      if (end < 0) return;
      taken = true;
      socket.setTimeout(0);
      const line = Buffer.concat(chunks).toString('utf8');
      queue = queue.then(() => answer(line, reply)).catch(onError);
    });
  }

  let server = null;
  return {
    async listen() {
      demand(server === null, 'the service already listens');
      mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      chmodSync(path.dirname(socketPath), 0o700);
      await clearSocket(socketPath);
      const next = net.createServer(connection);
      await new Promise((resolve, reject) => {
        next.once('error', reject);
        next.listen(socketPath, () => { next.off('error', reject); resolve(); });
      });
      chmodSync(socketPath, 0o600);
      next.on('error', onError);
      server = next;
    },
    async close() {
      if (!server) return;
      const closing = server;
      server = null;
      const closed = new Promise(resolve => closing.close(resolve));
      await queue;
      await Promise.all(pending);
      for (const socket of open) socket.destroy();
      await closed;
    },
  };
}
