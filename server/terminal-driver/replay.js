// Optional: asks a real agent for one decision about a transcript the owner chose.
// It runs only for CODEDECK_DRIVER_LIVE=1, and never attaches to tmux or writes to SQLite.
import { constants, readFileSync, statSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DRIVER_LIMITS, DRIVER_SETTINGS_DEFAULTS, normalizeText, parseDriverPreset } from '../../shared/terminal-driver.mjs';
import { createCliNamingClient } from '../cli-naming-client.js';
import { createDriverMetrics } from './metrics.js';
import { createDriverModel } from './model.js';
import { secretError } from './redaction.js';

const AGENT = Object.freeze({ id: '00000000-0000-4000-8000-000000000000', name: 'Replay', revision: 1 });
const refuse = (name, message) => { throw new Error(`${name}: ${message}`); };

/** This checkout and, for a linked worktree, the checkout it belongs to. */
export function repositoryRoots(root = fileURLToPath(new URL('../..', import.meta.url))) {
  const top = path.resolve(root);
  const git = path.join(top, '.git');
  if (!statSync(git, { throwIfNoEntry: false })?.isFile()) return [top];
  const link = /^gitdir: (.+)[/\\]\.git[/\\]worktrees[/\\][^/\\]+\s*$/.exec(readFileSync(git, 'utf8'));
  return link ? [top, path.resolve(top, link[1])] : [top];
}

const isInside = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

function readObjective(env) {
  const name = 'CODEDECK_DRIVER_OBJECTIVE';
  const { value, error } = normalizeText('objective', env[name]);
  if (error !== null) refuse(name, error);
  const secret = secretError(value);
  return secret === null ? value : refuse(name, secret);
}

function readCommand(env) {
  const name = 'CODEDECK_DRIVER_COMMAND';
  const command = env[name];
  if (typeof command !== 'string' || parseDriverPreset(command) === null) refuse(name, 'Use an exact Claude Code or Codex preset command without an effort');
  return command;
}

async function readTranscript(env, roots) {
  const name = 'CODEDECK_DRIVER_TRANSCRIPT';
  const chosen = env[name];
  if (typeof chosen !== 'string' || !path.isAbsolute(chosen)) refuse(name, 'Use an absolute path');
  let file;
  let handle;
  try {
    file = await realpath(chosen);
    // A pipe would otherwise hold the open call until something writes to it.
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    // The system's message repeats the path.
    refuse(name, 'The file cannot be opened');
  }
  try {
    for (const root of roots) if (isInside(await realpath(root), file)) refuse(name, 'Use a file outside the repository');
    if (!(await handle.stat()).isFile()) refuse(name, 'Use a regular file');
    const limit = DRIVER_LIMITS.transcriptBytes;
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) refuse(name, `Use a file of at most ${limit} bytes`);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
    } catch {
      refuse(name, 'Use a UTF-8 text file');
    }
    return text.trim() === '' ? refuse(name, 'Use a nonempty file') : text;
  } finally {
    await handle.close();
  }
}

/** `{ skipped: true }`, or the validated decision, which is the only thing printed. */
export async function runReplay({ env = process.env, execute, print = text => console.log(text), roots } = {}) {
  if (env.CODEDECK_DRIVER_LIVE !== '1') return { skipped: true };
  const objective = readObjective(env);
  const launchCommand = readCommand(env);
  const text = await readTranscript(env, roots ?? repositoryRoots());

  const agentStore = { get: id => (id === AGENT.id ? { ...AGENT, launchCommand } : null) };
  const client = createCliNamingClient({ execute, agentStore, environment: env });
  const model = createDriverModel({ client, agentStore, metrics: createDriverMetrics(), logger: { info() { /* Only the decision is printed. */ } } });
  try {
    const decision = await model.decide({
      agentId: AGENT.id,
      agentName: AGENT.name,
      agentRevision: AGENT.revision,
      effort: null,
      packet: { objective, promptCap: DRIVER_SETTINGS_DEFAULTS.promptCap, turns: [], capture: { text, historyOmitted: false } },
    });
    print(JSON.stringify(decision));
    return { skipped: false, decision };
  } finally {
    model.close();
    client.close();
  }
}
