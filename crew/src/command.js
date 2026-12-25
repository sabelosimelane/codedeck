/** A command of `crew.json`, trusted as the project's own scripts are, run by the shell. */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { absolute, demand, isObject, text } from './guard.js';
import { signalGroup } from './processes.js';

const GRACE_MS = 5000;

export const lastLines = (output, count) => String(output).replace(/\r?\n$/, '').split('\n').slice(-count);

/**
 * With `signal` or `processes` the command has a process group of its own, so that all it started
 * ends with it: when interrupted, or at the next start after the crew was killed. Without them it
 * stays in the terminal's group, where Ctrl-C reaches it. `output` is given all it prints, of which
 * only the last lines are returned.
 */
export function runCommand(command, { cwd, env, lines = 40, signal: stop, processes, output = () => {} }) {
  text(command, 'runCommand: command');
  absolute(cwd, 'runCommand: cwd');
  demand(isObject(env), 'runCommand: env must be an object');
  demand(typeof output === 'function', 'runCommand: output must be a function');
  if (stop?.aborted) return Promise.resolve({ code: null, signal: 'SIGTERM', tail: ['interrupted before it started'] });
  const grouped = Boolean(stop || processes);
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env: { ...env, PWD: cwd }, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    let kept = '';
    let grace = null;
    const end = () => {
      signalGroup(child.pid, 'SIGTERM');
      grace = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), GRACE_MS);
    };
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder('utf8');
      stream.on('data', chunk => {
        output(chunk);
        kept += decoder.write(chunk);
        if (kept.length > 256 * 1024) kept = kept.slice(-128 * 1024);
      });
    }
    child.once('error', reject);
    if (child.pid !== undefined) {
      processes?.track(child.pid);
      stop?.addEventListener('abort', end, { once: true });
    }
    // What it left running holds the pipes open.
    child.once('exit', () => { if (grouped) signalGroup(child.pid, 'SIGKILL'); });
    child.once('close', (code, signal) => {
      clearTimeout(grace);
      stop?.removeEventListener('abort', end);
      if (child.pid !== undefined) processes?.untrack(child.pid);
      resolve({ code, signal, tail: lastLines(kept, lines) });
    });
  });
}

/** Runs the commands in order and stops at the first that fails, naming it. */
export async function runCommands(commands, what, options) {
  for (const command of commands) {
    if (options.signal?.aborted) throw new Error(`${what} was interrupted`);
    const { code, signal, tail } = await runCommand(command, options);
    if (code !== 0) {
      throw new Error(`${what} failed: \`${command}\` ended with ${signal ? `signal ${signal}` : `exit code ${code}`}\n${tail.join('\n')}`);
    }
  }
}
