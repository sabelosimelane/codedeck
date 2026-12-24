/**
 * The process groups a crew started and has not yet seen end, one file each, so that the start after
 * a crew was killed can end them (Spec §10.5). Before a group is signalled it is checked to be the
 * one recorded: a number alone may have been given to something else since.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { absolute, demand, integer, isObject, text } from './guard.js';

const GRACE_MS = 2000;
const STEP_MS = 50;
/** A record holds the clock of the crew, and `ps` gives whole seconds: that far apart they are the same start. */
const SAME_START_MS = 2000;

/** `ps` prints the start in the local zone and language, so both are fixed. `E` is one macOS is ending: it can no longer be signalled either. */
function table() {
  const output = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat=,lstart='], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 });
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
  const leader = processes.find(entry => entry.pid === record.pid);
  if (leader) return Math.abs(startedAt(leader) - startedAt(record)) <= SAME_START_MS;
  const members = processes.filter(entry => entry.group === record.pid);
  return members.length > 0 && members.every(entry => startedAt(entry) >= startedAt(record) - SAME_START_MS);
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

export function createProcessLog(folder) {
  absolute(folder, 'createProcessLog: folder');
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
    text(value.started, `the process record ${file}: started`);
    return value;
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
      writeFileSync(file, JSON.stringify({ pid, started: new Date().toUTCString().replace(' GMT', '') }), { mode: 0o600 });
    },
    untrack(pid) {
      rmSync(fileOf(pid), { force: true });
    },
    /** Ends every recorded group that is still the recorded one, and forgets all of them. */
    async endLeftovers() {
      const found = records();
      if (found.length === 0) return [];
      const ours = found.filter(record => isOurs(record, table()));
      for (const { pid } of ours) signalGroup(pid, 'SIGTERM');
      const remaining = () => {
        const now = table();
        return ours.filter(record => isOurs(record, now));
      };
      for (let waited = 0; waited < GRACE_MS && remaining().length > 0; waited += STEP_MS) await new Promise(resolve => setTimeout(resolve, STEP_MS));
      for (const { pid } of remaining()) signalGroup(pid, 'SIGKILL');
      for (const { pid } of found) this.untrack(pid);
      return ours.map(record => record.pid);
    },
  };
}
