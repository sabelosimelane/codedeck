/**
 * One named test, run by CodeDeck itself: the command is built here, without a shell, and its output
 * is read strictly. Only a run of exactly that test counts as a pass or a failure (Spec §6.3).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { Refused } from './board/errors.js';
import { validateCheck } from './check-identity.js';
import { absolute, demand, integer, isObject, text } from './guard.js';
import { signalGroup } from './processes.js';

const TIMEOUT_MS = 300_000;
const GRACE_MS = 5000;
const PIPES_MS = 1000;
const MOST_OUTPUT = 8 * 1024 * 1024;

const literal = value => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** The file as the runner's folder sees it. It starts with a dot, so it is never taken for an option. */
function fileFrom({ cwd, file }) {
  const relative = path.posix.relative(cwd, file);
  return relative.startsWith('../') ? relative : `./${relative}`;
}

/** Node takes the file as a glob, in which a class of one character stands for itself. A brace and a backslash cannot be written so. */
function globFor(file) {
  if (/[{}\\]/.test(file)) throw new Refused(`${file}: the node runner cannot take a path with a brace or a backslash literally`);
  return file.replace(/[*?[\]()+@|]/g, '[$&]');
}

/** The program and its arguments. A name or a path is always one argument, or part of one. */
export function argvOf(check) {
  validateCheck(check);
  const file = fileFrom(check);
  const { runner, name } = check;
  if (runner === 'node') return [process.execPath, '--test', '--test-reporter=tap', `--test-name-pattern=^${literal(name)}$`, globFor(file)];
  if (runner === 'vitest') {
    return ['npx', '--no-install', 'vitest', 'run', '--maxWorkers=1', '--reporter=verbose', file, `--testNamePattern=(?:^| )${literal(name)}$`];
  }
  return ['python3', '-m', 'pytest', '-v', `${file}::${name}`];
}

// TAP escapes a hash and a backslash in a name.
const unescaped = name => name.replace(/\\([\\#])/g, '$1');
// A runner names a file from a folder of its own choice, so one of the two paths may be the end of the other.
const sameFile = (one, other) => one === other || one.endsWith(`/${other}`) || other.endsWith(`/${one}`);
/** Vitest takes the file as a part of a path, so that it may run others as well: a line counts only for the file that was asked for. */
const READERS = {
  node(line, name) {
    const found = /^(not ok|ok) \d+ - (.*?)(?: # (SKIP|TODO)\b.*)?$/.exec(line);
    if (!found || unescaped(found[2]) !== name) return null;
    if (found[3]) return 'skip';
    return found[1] === 'ok' ? 'pass' : 'fail';
  },
  vitest(line, name, file) {
    const found = /^([×✓↓]) (?:\|[^|]+\| )?(.+?)(?: \d+ms)?$/.exec(line);
    if (!found || !found[2].endsWith(` > ${name}`) || !sameFile(found[2].split(' > ')[0], file)) return null;
    return { '✓': 'pass', '×': 'fail', '↓': 'skip' }[found[1]];
  },
  pytest(line, name, file) {
    const found = /^(.+?) (PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)(?: \(.*\))?(?:\s+\[.*\])?$/.exec(line);
    if (!found || !found[1].endsWith(`::${name}`) || !sameFile(found[1].split('::')[0], file)) return null;
    return { PASSED: 'pass', FAILED: 'fail', SKIPPED: 'skip', XFAIL: 'skip', XPASS: 'skip' }[found[2]] ?? null;
  },
};
const ASSERTION = /AssertionError|ERR_ASSERTION|^E\s+assert /m;

/** An exit code alone cannot tell an assertion from a missing dependency, or from a run without a test. */
export function readResult({ runner, file, name, code, signal, output }) {
  demand(Object.hasOwn(READERS, runner), 'readResult: runner must be a known runner');
  text(file, 'readResult: file');
  text(name, 'readResult: name');
  demand(typeof output === 'string', 'readResult: output must be text');
  if (signal !== null || code === null) return 'error';
  const plain = stripVTControlCharacters(output);
  const seen = plain.split(/\r?\n/).map(line => READERS[runner](line.trim(), name, file)).filter(Boolean);
  if (seen.length !== 1) return 'error';
  const [result] = seen;
  if (result === 'fail') return code === 1 && ASSERTION.test(plain) ? 'fail' : 'error';
  return code === 0 ? result : 'error';
}

/** Runs it in a process group of its own, so that all it started ends with it. `ended` says who ended it early. */
export function runFocused({ argv, cwd, env, processes, signal: stop, timeoutMs = TIMEOUT_MS }) {
  demand(Array.isArray(argv) && argv.length > 0 && argv.every(entry => typeof entry === 'string' && !entry.includes('\0')), 'runFocused: argv must be a list of text');
  absolute(cwd, 'runFocused: cwd');
  demand(isObject(env), 'runFocused: env must be an object');
  integer(timeoutMs, 'runFocused: timeoutMs', 1, 2 ** 31 - 1);
  if (stop?.aborted) return Promise.resolve({ code: null, signal: null, output: '', ended: 'interrupted' });
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: { ...env, PWD: cwd }, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0;
    let ended = null;
    let grace = null;
    let pipes = null;
    const end = why => {
      if (ended) return;
      ended = why;
      signalGroup(child.pid, 'SIGTERM');
      grace = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), GRACE_MS);
    };
    const abort = () => end('interrupted');
    const timer = setTimeout(() => end('timeout'), timeoutMs);
    const settle = () => {
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(pipes);
      stop?.removeEventListener('abort', abort);
      if (child.pid !== undefined) processes?.untrack(child.pid);
    };
    if (child.pid !== undefined) {
      processes?.track(child.pid);
      stop?.addEventListener('abort', abort, { once: true });
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        // A result read from half of an output could miss a second test of that name.
        if (size > MOST_OUTPUT) return;
        size += chunk.length;
        chunks.push(chunk);
        if (size > MOST_OUTPUT) end('output');
      });
    }
    child.once('error', error => {
      settle();
      reject(error);
    });
    // What it left running holds the pipes open. A process that made a session of its own is not in the group:
    // it is not found here, but nobody waits for it either.
    child.once('exit', () => {
      signalGroup(child.pid, 'SIGKILL');
      pipes = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, PIPES_MS);
    });
    child.once('close', (code, signal) => {
      settle();
      resolve({ code, signal, output: Buffer.concat(chunks).toString('utf8'), ended });
    });
  });
}
