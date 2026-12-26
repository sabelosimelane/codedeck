// Runs one advisor process inside fixed bounds and leaves nothing of it behind: no process, no folder, no text in an error.
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const ADVISOR_LIMITS = Object.freeze({ timeoutMs: 15000, outputBytes: 65536 });

const MESSAGES = {
  timeout: 'The advisor did not answer in time.',
  output_limit: 'The advisor wrote more than it may.',
  cancelled: 'The advisor request was cancelled.',
  exit: 'The advisor ended with an error.',
  spawn_failed: 'The advisor could not be started.',
  isolation_unavailable: 'The advisor could not be kept isolated.',
  stopped: 'The advisor runner is stopped.',
};

/** A run gave no output. Its text is fixed: nothing of the child, its arguments or its paths, and no cause. */
export class AdvisorRunError extends Error {
  constructor(code) {
    if (!Object.hasOwn(MESSAGES, code)) throw new TypeError('code: expected a known advisor run failure');
    super(MESSAGES[code]);
    this.name = 'AdvisorRunError';
    this.code = code;
  }
}

const SAMPLE_MS = 250;
const HELPER_MS = 5000;
const SWEEP_ROUNDS = 10;
const DRAIN_MS = 1000;

function requireField(field, valid, expectation) {
  if (!valid) throw new TypeError(`${field}: ${expectation}`);
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isArgument = value => typeof value === 'string' && !value.includes('\0');
const isAbsolute = value => isArgument(value) && path.isAbsolute(value);
const isPort = value => Number.isInteger(value) && value >= 1 && value <= 65535;

function requireLimits(limits) {
  requireField('limits', isRecord(limits) && Object.keys(limits).every(key => Object.hasOwn(ADVISOR_LIMITS, key)), 'expected only timeoutMs and outputBytes');
  const all = { ...ADVISOR_LIMITS, ...limits };
  for (const [key, value] of Object.entries(all)) requireField(`limits.${key}`, Number.isSafeInteger(value) && value > 0, 'expected a positive integer');
  return all;
}

function requireInvocation(invocation) {
  requireField('invocation', isRecord(invocation), 'expected an object');
  const { mode, provider, command, args, envNames, output, isolation } = invocation;
  requireField('invocation.mode', ['auto', 'explicit'].includes(mode), 'expected auto or explicit');
  requireField('invocation.provider', ['claude', 'codex', null].includes(provider), 'expected claude, codex or null');
  requireField('invocation.command', isAbsolute(command), 'expected an absolute path');
  requireField('invocation.args', Array.isArray(args) && args.every(isArgument), 'expected texts without NUL');
  requireField('invocation.envNames', Array.isArray(envNames) && envNames.every(name => typeof name === 'string' && /^[A-Za-z_]\w*$/.test(name)), 'expected variable names');
  requireField('invocation.output', ['json-result', 'codex-jsonl', 'json'].includes(output), 'expected a known output format');
  requireField('invocation.isolation', ['provider', 'sandbox'].includes(isolation), 'expected provider or sandbox');
}

// Runs one of the system's own tools. Its error may quote arguments and is replaced.
function readTool(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: { LC_ALL: 'C' }, timeout: HELPER_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error('process table: a system tool failed'));
      else resolve(stdout);
    });
  });
}

/** Every process as `{ pid, parent, group, zombie, started, command }`; `command` ends with the environment when asked for. */
async function readProcesses(withEnvironment) {
  const args = ['-A', '-ww', ...(withEnvironment ? ['-E'] : []), '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='];
  return (await readTool('/bin/ps', args)).split('\n').filter(line => line.trim() !== '').map(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})(?:\s(.*))?$/.exec(line);
    if (fields === null) throw new Error('process table: a line cannot be read');
    const [, pid, parent, group, stat, started, command = ''] = fields;
    return { pid: Number(pid), parent: Number(parent), group: Number(group), zombie: stat.startsWith('Z'), started, command };
  });
}

/** The processes that stand in `folder` or below it. */
async function readProcessesIn(folder) {
  const pids = [];
  let pid = null;
  for (const line of (await readTool('/usr/sbin/lsof', ['-w', '-a', '-u', String(process.getuid()), '-d', 'cwd', '-Fpn'])).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line === `n${folder}` || line.startsWith(`n${folder}/`)) pids.push(pid);
  }
  return pids;
}

/**
 * Knows the processes that come from one child, also those that left its process group.
 * A process is known by its pid and its start time, so a pid that was given out again is never taken for ours.
 * While the child runs they are found by parent. Afterwards, when a parent in between may be gone, by what a
 * process inherits: on macOS its TMPDIR, which is the run's own folder, and its working folder. A process that
 * lost its parent between two samples, its group, its environment and its folder is not found.
 */
export function createFamily(child, workDir, platform) {
  const known = new Map();
  const mark = ` TMPDIR=${workDir}`;
  const childRuns = () => child.exitCode === null && child.signalCode === null;

  function absorb(rows, standing = []) {
    const byPid = new Map(rows.map(row => [row.pid, row]));
    const isKnown = row => row !== undefined && known.get(row.pid) === row.started;
    const leader = byPid.get(child.pid);
    // A child that has not been reaped yet still owns its pid.
    if (leader && !known.has(child.pid) && childRuns()) known.set(child.pid, leader.started);
    // The pid of an ended child, and with it the number of its group, may belong to someone else by now.
    const groupIsOurs = leader === undefined || isKnown(leader);
    const isOurs = row => (groupIsOurs && row.group === child.pid)
      || isKnown(byPid.get(row.parent))
      || standing.includes(row.pid)
      || `${row.command} `.includes(`${mark} `);
    let grown = true;
    while (grown) {
      grown = false;
      for (const row of rows) {
        if (row.pid <= 1 || row.pid === process.pid || isKnown(row) || !isOurs(row)) continue;
        known.set(row.pid, row.started);
        grown = true;
      }
    }
    return rows.filter(row => isKnown(row) && !row.zombie);
  }

  function kill(pid) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      // ESRCH: it is gone already. EPERM: a group of zombies on macOS, or a process we may not end, which the next look finds again.
      if (!['ESRCH', 'EPERM'].includes(error.code)) throw error;
    }
  }

  return {
    /** Takes in one reading of the process table; returns the family's processes in it that still run. */
    absorb,
    async sample() { absorb(await readProcesses(false)); },
    /** Only while the child is not reaped, or at once when it ends: later the number may be another group's. */
    killGroup() { kill(-child.pid); },
    /** Ends every process of the family; false when some are left. */
    async sweep() {
      const mac = platform === 'darwin';
      for (let round = 0; round < SWEEP_ROUNDS; round += 1) {
        const [rows, standing] = await Promise.all([readProcesses(mac), mac ? readProcessesIn(workDir) : []]);
        const left = absorb(rows, standing);
        // One that stands in the folder but is not in the table yet has just started: look again.
        if (left.length === 0 && standing.every(pid => rows.some(row => row.pid === pid))) return true;
        for (const row of left) kill(row.pid);
      }
      return false;
    },
  };
}

/** Whether `promise` settles within `ms`. */
function settlesWithin(promise, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Runs a started child to its end. Resolves to `{ failure, output }` once it and its descendants are gone. */
async function supervise(child, { input, workDir, platform, limits, active }) {
  const family = createFamily(child, workDir, platform);
  const chunks = [];
  let bytes = 0;
  let ended = false;
  let failure = null;
  let timer;
  let sampler;

  // The first failure counts. Later ones are what stopping the child brings about.
  const fail = code => {
    failure ??= code;
    if (!ended) family.killGroup();
  };
  const exited = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      if (code !== 0 || signal !== null) failure ??= 'exit';
      family.killGroup();
      ended = true;
      resolve();
    });
  });
  const closed = new Promise(resolve => { child.once('close', resolve); });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > limits.outputBytes) {
        chunks.length = 0;
        fail('output_limit');
      } else if (stream === child.stdout) chunks.push(chunk);
    });
    stream.on('error', () => fail('exit'));
  }
  // A child may answer or end without reading all of its input (EPIPE): its output and exit code decide.
  child.stdin.on('error', () => {});
  child.stdin.end(input);

  const watch = async () => {
    try {
      await family.sample();
    } catch {
      // One missed look; the sweep after the end looks again and fails the run when it cannot.
    }
    if (!ended) sampler = setTimeout(watch, SAMPLE_MS);
  };

  active.stop = fail;
  // Stopped between the last check and here.
  if (active.failure !== null) fail(active.failure);
  timer = setTimeout(() => fail('timeout'), limits.timeoutMs);
  watch();
  await exited;
  clearTimeout(timer);
  clearTimeout(sampler);

  let clean = false;
  try {
    clean = await family.sweep();
  } catch {
    // The process table could not be read, so nobody can say that the descendants are gone.
  }
  // With every process gone the streams end by themselves; one still held open means that a process was missed.
  if (!await settlesWithin(closed, DRAIN_MS)) clean = false;
  child.stdout.destroy();
  child.stderr.destroy();
  if (!clean) failure ??= 'isolation_unavailable';
  return { failure, output: Buffer.concat(chunks) };
}

function started(child) {
  return new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
}

/**
 * Runs advisors, each in a session and an empty folder of its own, with only the named variables.
 * `isolate(invocation, { workDir, home, platform, blockedPorts })` says what is really started; when it
 * cannot enforce the isolation (code `isolation_unavailable`), nothing is.
 */
export function createAdvisorRunner({ isolate, environment = process.env, platform = process.platform, home = os.homedir(), blockedPorts, limits = ADVISOR_LIMITS } = {}) {
  requireField('isolate', typeof isolate === 'function', 'expected a function');
  requireField('environment', isRecord(environment), 'expected an object');
  requireField('platform', typeof platform === 'string' && platform !== '', 'expected a platform name');
  requireField('home', isAbsolute(home), 'expected an absolute path');
  requireField('blockedPorts', Array.isArray(blockedPorts) && blockedPorts.every(isPort), 'expected port numbers');
  const bounds = requireLimits(limits);
  const runs = new Set();
  let closed = false;

  function childEnvironment(names, workDir) {
    const present = names.filter(name => environment[name] !== undefined).map(name => {
      requireField(`environment.${name}`, isArgument(environment[name]), 'expected text without NUL');
      return [name, environment[name]];
    });
    return { ...Object.fromEntries(present), TMPDIR: workDir };
  }

  function isolated(invocation, workDir) {
    let result;
    try {
      result = isolate(invocation, { workDir, home, platform, blockedPorts: [...blockedPorts] });
    } catch (error) {
      if (error?.code === 'isolation_unavailable') throw new AdvisorRunError('isolation_unavailable');
      throw error;
    }
    requireField('isolated', isRecord(result), 'expected an object');
    requireField('isolated.command', isAbsolute(result.command), 'expected an absolute path');
    requireField('isolated.args', Array.isArray(result.args) && result.args.every(isArgument), 'expected texts without NUL');
    return result;
  }

  async function runIn(workDir, invocation, input, active) {
    if (active.failure !== null) throw new AdvisorRunError(active.failure);
    const { command, args } = isolated(invocation, workDir);
    const env = childEnvironment(invocation.envNames, workDir);
    let child;
    try {
      child = spawn(command, args, { cwd: workDir, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      if (child.pid === undefined) await started(child);
    } catch {
      // Its text names the command and is dropped.
      throw new AdvisorRunError('spawn_failed');
    }
    // Later errors are of a signal that could not be sent; the sweep finds a child that still runs.
    child.on('error', () => {});
    const { failure, output } = await supervise(child, { input, workDir, platform, limits: bounds, active });
    if (failure !== null) throw new AdvisorRunError(failure);
    return output;
  }

  async function runOnce(invocation, input, active) {
    let workDir;
    try {
      workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codedeck-advisor-')));
    } catch {
      // Its text names the folder and is dropped.
      throw new AdvisorRunError('spawn_failed');
    }
    let outcome;
    try {
      outcome = { output: await runIn(workDir, invocation, input, active) };
    } catch (error) {
      outcome = { error };
    }
    try {
      await rm(workDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // What the advisor wrote is still there; the text would name it.
      outcome.error ??= new AdvisorRunError('isolation_unavailable');
    }
    if (outcome.error) throw outcome.error;
    return outcome.output;
  }

  return {
    /** Runs the invocation once with `input` on stdin and resolves to its stdout; rejects with an AdvisorRunError. */
    async run(invocation, input, { signal } = {}) {
      requireInvocation(invocation);
      requireField('input', typeof input === 'string' && input !== '' && input.isWellFormed(), 'expected nonempty Unicode text');
      requireField('signal', signal === undefined || signal instanceof AbortSignal, 'expected an AbortSignal');
      if (closed) throw new AdvisorRunError('stopped');
      if (signal?.aborted) throw new AdvisorRunError('cancelled');
      // Until the child is there, stopping a run is remembered and starts nothing.
      const active = { failure: null, stop(code) { active.failure ??= code; } };
      const cancel = () => active.stop('cancelled');
      signal?.addEventListener('abort', cancel, { once: true });
      active.done = runOnce(invocation, input, active);
      runs.add(active);
      try {
        return await active.done;
      } finally {
        runs.delete(active);
        signal?.removeEventListener('abort', cancel);
      }
    },
    /** Ends all runs, kills their children at once, and resolves when nothing of them is left. */
    async close() {
      closed = true;
      const ending = [...runs];
      for (const active of ending) active.stop('stopped');
      await Promise.allSettled(ending.map(active => active.done));
    },
  };
}
