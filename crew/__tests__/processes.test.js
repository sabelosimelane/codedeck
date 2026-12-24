import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createProcessLog } from '../src/processes.js';
import { temporaryFolder } from '../test-support/repo.js';

let folder;
const started = [];
afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  folder?.remove();
});

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};
const until = async condition => {
  for (let step = 0; step < 100 && !condition(); step += 1) await new Promise(resolve => setTimeout(resolve, 20));
  return condition();
};
/** A group of its own with a child in it; both wait. `script` picks what the leader does next. */
const group = async (script = 'wait') => {
  const child = spawn('/bin/sh', ['-c', `sleep 30 & echo $!; ${script}`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(child.pid);
  const inner = await new Promise(resolve => child.stdout.once('data', chunk => resolve(Number(chunk))));
  return { leader: child, pid: child.pid, inner };
};
const log = () => {
  folder = temporaryFolder();
  return { processes: createProcessLog(path.join(folder.root, 'p')), at: path.join(folder.root, 'p') };
};

describe('the processes a crew records as its own', () => {
  it('ends a recorded group, with what it started, and forgets it', async () => {
    const { processes, at } = log();
    const one = await group();
    processes.track(one.pid);

    const ended = await createProcessLog(at).endLeftovers();

    expect(ended).toEqual([one.pid]);
    expect(await until(() => !alive(one.pid) && !alive(one.inner))).toBe(true);
    expect(readdirSync(at)).toEqual([]);
  });

  it('ends what a leader that is gone left running', async () => {
    const { processes, at } = log();
    const one = await group('sleep 0.3');
    processes.track(one.pid);
    await new Promise(resolve => one.leader.once('exit', resolve));
    expect(alive(one.inner)).toBe(true);

    await processes.endLeftovers();

    expect(await until(() => !alive(one.inner))).toBe(true);
    expect(readdirSync(at)).toEqual([]);
  });

  it('leaves a process that only has the number of a recorded one', async () => {
    const { processes, at } = log();
    const other = await group();
    processes.track(other.pid);
    const file = path.join(at, `${other.pid}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), started: 'Mon Jan  1 00:00:00 2001' }));

    expect(await processes.endLeftovers()).toEqual([]);

    expect(alive(other.pid)).toBe(true);
    expect(alive(other.inner)).toBe(true);
    expect(readdirSync(at)).toEqual([]);
  });

  // The record holds the crew's clock and `ps` whole seconds, so up to two seconds apart is the same start.
  it.each([[-1000, true], [1000, true], [-10_000, false], [10_000, false]])('with a recorded start %i ms off, ends it: %s', async (offset, ends) => {
    const { processes, at } = log();
    const one = await group();
    processes.track(one.pid);
    const file = path.join(at, `${one.pid}.json`);
    const record = JSON.parse(readFileSync(file, 'utf8'));
    const shifted = new Date(Date.parse(`${record.started} UTC`) + offset).toUTCString().replace(' GMT', '');
    writeFileSync(file, JSON.stringify({ ...record, started: shifted }));

    expect(await processes.endLeftovers()).toEqual(ends ? [one.pid] : []);
    expect(await until(() => !alive(one.pid))).toBe(ends);
  });

  it('records a group without asking ps, so a crew killed at once still has the record', async () => {
    const { processes, at } = log();
    const one = await group();
    vi.stubEnv('PATH', folder.root);
    try {
      processes.track(one.pid);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readdirSync(at)).toEqual([`${one.pid}.json`]);
  });

  it('forgets a process that ended as expected', async () => {
    const { processes, at } = log();
    const one = await group();
    processes.track(one.pid);
    processes.untrack(one.pid);
    expect(await processes.endLeftovers()).toEqual([]);
    expect(alive(one.pid)).toBe(true);
    expect(readdirSync(at)).toEqual([]);
  });

  it.each([
    ['pid', { pid: 1, started: 'x' }],
    ['started', { pid: 4242, started: '' }],
  ])('refuses a record with a bad %s, naming the field, and signals nothing', async (field, value) => {
    const { processes, at } = log();
    const one = await group();
    processes.track(one.pid);
    writeFileSync(path.join(at, '4242.json'), JSON.stringify(value));
    await expect(processes.endLeftovers()).rejects.toThrow(new RegExp(`4242\\.json: ${field}`));
  });
});
