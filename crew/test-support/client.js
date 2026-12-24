// Scripted clients of a board's socket: the real `crew` command, and raw requests.
import { execFile } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

export const CLIENT = fileURLToPath(new URL('../bin/crew.cjs', import.meta.url));

/** Runs `crew` as a member does. Resolves with its exit code, output and error text. */
export function crew(env, args, { file = CLIENT } = {}) {
  return new Promise(resolve => {
    execFile(process.execPath, [file, ...args], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr, result: stdout ? JSON.parse(stdout) : null });
    });
  });
}

/** Sends bytes as they are and resolves with the reply. */
export function raw(socketPath, bytes) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath, () => socket.write(bytes));
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { text += chunk; });
    // A server that refuses an oversized request may close while it is still being written.
    socket.on('error', error => { if (!text) reject(error); });
    socket.on('close', () => resolve(text ? JSON.parse(text) : null));
  });
}

export const request = (socketPath, token, command, args = {}) => raw(socketPath, `${JSON.stringify({ token, command, args })}\n`);
