/** One turn of a member: one run of its CLI, from prompt to exit (Spec §9.5). */
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import { absolute, demand, integer, isObject, text } from './guard.js';
import { paneTurn } from './terminal/pane.js';
import { signalGroup, waitForGroupExit } from './processes.js';

const GRACE_MS = 5000;
const MOST_OUTPUT = 32 * 1024 * 1024;

export async function runTurn({ adapter, model, effort, conversationId, prompt, cwd, env, logFile, timeoutMs, graceMs = GRACE_MS, signal, processes, visible = false, role, notice = () => {}, noticeMs, agentPluginsOff }) {
  demand(typeof visible === 'boolean', 'runTurn: visible must be a boolean');
  demand(isObject(env), 'runTurn: env must be an object');
  text(model, 'runTurn: model');
  text(prompt, 'runTurn: prompt');
  absolute(cwd, 'runTurn: cwd');
  absolute(logFile, 'runTurn: logFile');
  integer(timeoutMs, 'runTurn: timeoutMs', 1, 2 ** 31 - 1);
  demand(typeof notice === 'function', 'runTurn: notice must be a function');
  if (noticeMs !== undefined) integer(noticeMs, 'runTurn: noticeMs', 1, 2 ** 31 - 1);
  const stopped = { conversationId, outcome: 'stopped', exitCode: null, tokens: null, costUsd: null };
  if (signal?.aborted) return stopped;

  if (adapter.preflight) {
    await adapter.preflight(env);
    if (signal?.aborted) return stopped;
  }
  const input = adapter.input ? text(adapter.input(prompt), 'runTurn: input') : prompt;
  const id = conversationId ?? adapter.newConversationId();
  const args = adapter.args({ model, effort, conversationId: id, resume: conversationId !== null, visible, agentPluginsOff });
  mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  const log = openSync(logFile, 'a', 0o600);
  try {
    const out = [];
    let size = 0;
    const output = (chunk, isStdout) => {
      writeSync(log, chunk);
      if (!isStdout) return;
      size += chunk.length;
      out.push(chunk);
      // The result is at the end of the output.
      while (size > MOST_OUTPUT && out.length > 1) size -= out.shift().length;
    };
    const variables = { ...env, ...adapter.env({ timeoutMs }), PWD: cwd };
    const { code, ended } = visible ? await paneTurn({
      packet: {
        command: adapter.command, args, env: Object.fromEntries(Object.entries(variables).filter(([, v]) => v !== undefined)),
        member: path.basename(path.dirname(logFile)), model, role, prompt: input,
      },
      cwd, timeoutMs, signal, processes, output, notice, noticeMs,
    }) : await new Promise((resolve, reject) => {
      const child = spawn(adapter.command, args, { cwd, env: variables, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      if (child.pid !== undefined) processes?.track(child.pid);
      let how = null;
      let exit = null;
      let grace = null;
      const end = reason => {
        how ??= reason;
        signalGroup(child.pid, 'SIGTERM');
        grace ??= setTimeout(() => signalGroup(child.pid, 'SIGKILL'), graceMs);
      };
      const timer = setTimeout(() => end('timed_out'), timeoutMs);
      const abort = () => end('stopped');
      signal?.addEventListener('abort', abort, { once: true });
      const settle = () => {
        clearTimeout(timer);
        clearTimeout(grace);
        signal?.removeEventListener('abort', abort);
      };
      child.stdout.on('data', chunk => output(chunk, true));
      child.stderr.on('data', chunk => output(chunk, false));
      // A CLI that ends before reading its prompt has failed, and its exit says so.
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
      child.on('error', error => { settle(); reject(new Error(`${adapter.command} cannot be started: ${error.message}`)); });
      // What it left running holds the pipes open and would work on between turns.
      child.on('exit', code => { exit = code; signalGroup(child.pid, 'SIGKILL'); });
      child.on('close', () => {
        settle();
        const finished = async () => {
          if (child.pid !== undefined) {
            if (how) await waitForGroupExit(child.pid, { notice, noticeMs });
            processes?.untrack(child.pid);
          }
          return { code: exit, ended: how };
        };
        finished().then(resolve, reject);
      });
      child.stdin.end(input);
    });
    const found = adapter.read({ stdout: Buffer.concat(out).toString('utf8'), conversationId });
    if (ended) {
      // An id named at the start may never have been created: only one the CLI reported, or one resumed, is kept.
      return { ...found, outcome: ended, exitCode: code, conversationId: found.conversationId ?? conversationId };
    }
    const outcome = found.outcome === 'ok' && code !== 0 ? 'failed' : found.outcome;
    // A failed turn that names no conversation may have been given one that was never created: the next starts anew.
    return { ...found, outcome, exitCode: code, conversationId: found.conversationId ?? (outcome === 'failed' ? null : conversationId) };
  } finally {
    closeSync(log);
  }
}
