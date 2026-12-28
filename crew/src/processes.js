/**
 * The process groups a crew started and has not yet seen end, one file each, so that the start after
 * a crew was killed can end them (Spec §10.5). Before a group is signalled it is checked to be the
 * one recorded: a number alone may have been given to something else since.
 *
 * A record is written at once, with the clock of the crew: provisional. `ps` then gives the exact
 * start, which takes its place when it comes. Whoever starts a group never waits for `ps` or fails with it.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { absolute, demand, integer, isObject, text } from './guard.js';

const GRACE_MS = 2000;
const STEP_MS = 50;
/** How long a killed group may take to go before it is said. */
const KILLED_MS = 10_000;
/** A provisional record holds the clock of the crew, and `ps` gives whole seconds: that far apart they are the same start. */
const SAME_START_MS = 2000;
/** What `ps` may be off by where it computes a start from the time since boot. */
const PS_ROUNDING_MS = 1000;
const PS = ['-A', '-o', 'pid=,pgid=,stat=,lstart='];
const delay = () => new Promise(resolve => setTimeout(resolve, STEP_MS));

/** `ps` prints the start in the local zone and language, so both are fixed. `E` is one macOS is ending: it can no longer be signalled either. */
const psOptions = () => ({ encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 });
const table = () => rowsOf(execFileSync('ps', PS, psOptions()));

function rowsOf(output) {
  return output.split('\n').flatMap(line => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    return found ? [{ pid: Number(found[1]), group: Number(found[2]), ended: /^Z|E/.test(found[3]), started: found[4] }] : [];
  });
}

const startedAt = entry => Date.parse(`${entry.started} UTC`);

/**
 * Whether the group of a record is still there. While a group has members its number is not given to
 * a new process, so a group without a leader is the recorded one if none of it is older than that.
 */
function isOurs(record, processes) {
  const members = processes.filter(entry => entry.group === record.pid);
  if (!members.some(entry => !entry.ended)) return false;
  const leader = processes.find(entry => entry.pid === record.pid);
  const apart = record.exact ? 0 : SAME_START_MS;
  if (leader) return leader.group === record.pid && Math.abs(startedAt(leader) - startedAt(record)) <= apart;
  return members.every(entry => startedAt(entry) >= startedAt(record) - apart);
}

/** Signals a whole group, so that what a process started ends with it. */
export function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code === 'ESRCH') return;
    // macOS says EPERM for a group whose members have all ended and wait to be collected.
    if (error.code === 'EPERM' && !table().some(entry => entry.group === pid && !entry.ended)) return;
    throw error;
  }
}

/**
 * A killed worker can close its streams before the last process in its group is gone. It is waited
 * for without a limit, since what still runs can still write; `notice` is told once when it takes long.
 */
export async function waitForGroupExit(pid, { notice = () => {}, noticeMs = KILLED_MS } = {}) {
  const since = performance.now();
  let said = false;
  while (table().some(entry => entry.group === pid && !entry.ended)) {
    if (!said && performance.now() - since >= noticeMs) {
      said = true;
      notice(`process group ${pid} was killed and is still running; waiting for it to end`);
    }
    await delay();
  }
}

export function createProcessLog(folder, { killedMs = KILLED_MS } = {}) {
  absolute(folder, 'createProcessLog: folder');
  integer(killedMs, 'createProcessLog: killedMs', 1, 2 ** 31 - 1);
  /** Per tracked process the one request to `ps` that may still replace its record. */
  const asked = new Map();
  const fileOf = pid => path.join(folder, `${integer(pid, 'a recorded process: pid', 2, 2 ** 31 - 1)}.json`);

  function read(name) {
    const file = path.join(folder, name);
    let value;
    try {
      value = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error(`the process record ${file} is not JSON`);
    }
    demand(isObject(value), `the process record ${file} must be an object`);
    integer(value.pid, `the process record ${file}: pid`, 2, 2 ** 31 - 1);
    demand(`${value.pid}.json` === name, `the process record ${file}: pid must be the number in its name`);
    text(value.started, `the process record ${file}: started`);
    demand(Number.isFinite(startedAt(value)), `the process record ${file}: started must be a time`);
    // An older build did not say it.
    const { pid, started, exact = false } = value;
    demand(typeof exact === 'boolean', `the process record ${file}: exact must be a boolean`);
    return { pid, started, exact };
  }

  /** In one step, so that a crew killed meanwhile leaves the earlier record or this one, never half of one. */
  function write(file, content) {
    writeFileSync(`${file}.new`, content, { mode: 0o600 });
    renameSync(`${file}.new`, file);
  }

  /** Puts the start `ps` gave in the place of the provisional record, if that is still there and of the same process. */
  function settle(pid, request, provisional, output) {
    if (asked.get(pid) !== request) return;
    asked.delete(pid);
    const leader = rowsOf(output).find(entry => entry.pid === pid && entry.group === pid);
    // The recorded process was there when it was recorded: one that started later is another.
    if (!leader || !(startedAt(leader) <= startedAt(JSON.parse(provisional)) + PS_ROUNDING_MS)) return;
    const file = fileOf(pid);
    if (readFileSync(file, 'utf8') === provisional) write(file, JSON.stringify({ pid, started: leader.started, exact: true }));
  }

  function askStart(pid, provisional) {
    const request = Symbol(pid);
    asked.set(pid, request);
    try {
      const ps = execFile('ps', PS, { ...psOptions(), timeout: KILLED_MS }, (error, output) => {
        if (error) return;
        try {
          settle(pid, request, provisional, output);
        } catch {
          // The provisional record stays and serves: a start that cannot be made exact is no reason to end the crew.
        }
      });
      // The crew may end before the answer.
      ps.unref();
      ps.stdout.unref();
      ps.stderr.unref();
    } catch {
      // As above: without `ps` the provisional record stays.
    }
  }

  function records() {
    try {
      return readdirSync(folder).filter(name => name.endsWith('.json')).map(read);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  return {
    /** Called as soon as a group is started. It does not wait for `ps`: a crew killed meanwhile would leave no record. */
    track(pid) {
      const file = fileOf(pid);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const provisional = JSON.stringify({ pid, started: new Date().toUTCString().replace(' GMT', ''), exact: false });
      write(file, provisional);
      askStart(pid, provisional);
    },
    untrack(pid) {
      asked.delete(pid);
      rmSync(fileOf(pid), { force: true });
    },
    /**
     * Ends every recorded group that is still the recorded one, and forgets all of them. One that does not end
     * although it was killed keeps its record and fails this: nothing may start beside it.
     */
    async endLeftovers() {
      const found = records();
      if (found.length === 0) return [];
      const ours = found.filter(record => isOurs(record, table()));
      for (const record of ours) if (isOurs(record, table())) signalGroup(record.pid, 'SIGTERM');
      const remaining = () => {
        const now = table();
        return ours.filter(record => isOurs(record, now));
      };
      for (let waited = 0; waited < GRACE_MS && remaining().length > 0; waited += STEP_MS) await delay();
      for (const record of remaining()) if (isOurs(record, table())) signalGroup(record.pid, 'SIGKILL');
      const killed = performance.now();
      let left = remaining();
      while (left.length > 0 && performance.now() - killed < killedMs) {
        await delay();
        left = remaining();
      }
      for (const record of found) if (!left.includes(record)) this.untrack(record.pid);
      if (left.length > 0) {
        throw new Error(`process group ${left.map(record => record.pid).join(', ')} of an earlier start was killed and is still running: `
          + 'end it, or wait until it has ended, then start again');
      }
      return ours.map(record => record.pid);
    },
  };
}
