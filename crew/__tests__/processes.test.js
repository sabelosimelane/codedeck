import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createProcessLog, waitForGroupExit } from '../src/processes.js';
import { adapterOf } from '../src/adapters/index.js';
import { runTurn } from '../src/turns.js';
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
  vi.unstubAllEnvs();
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
const recordOf = (at, pid) => JSON.parse(readFileSync(path.join(at, `${pid}.json`), 'utf8'));
/** The start `ps` gives, in its own words, moved by `offset`. */
const startOf = (pid, offset = 0) => {
  const given = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim();
  return new Date(Date.parse(`${given} UTC`) + offset).toUTCString().replace(' GMT', '');
};
/** Puts another `ps` in front of the real one, which `script` can still call as /bin/ps. */
const replacePs = script => {
  const bin = path.join(folder.root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\n${script}\n`);
  chmodSync(path.join(bin, 'ps'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
};
const write = (at, pid, record) => {
  mkdirSync(at, { recursive: true });
  writeFileSync(path.join(at, `${pid}.json`), JSON.stringify({ pid, ...record }));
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

  // A provisional record holds the crew's clock and `ps` whole seconds, so up to two seconds apart is the same start.
  // An exact one holds what `ps` said, so any difference is another process.
  it.each([
    ['provisional', -1000, true], ['provisional', 1000, true], ['provisional', -10_000, false], ['provisional', 10_000, false],
    ['exact', 0, true], ['exact', -1000, false], ['exact', 1000, false],
  ])('with a %s record %i ms off the start ps gives, ends it: %s', async (kind, offset, ends) => {
    const { processes, at } = log();
    const one = await group();
    write(at, one.pid, { started: startOf(one.pid, offset), exact: kind === 'exact' });

    expect(await processes.endLeftovers()).toEqual(ends ? [one.pid] : []);
    expect(await until(() => !alive(one.pid))).toBe(ends);
    expect(readdirSync(at)).toEqual([]);
  });

  it('takes a record of an older build, which does not say its kind, as provisional', async () => {
    const { processes, at } = log();
    const one = await group();
    write(at, one.pid, { started: startOf(one.pid, -1000) });
    expect(await processes.endLeftovers()).toEqual([one.pid]);
    expect(await until(() => !alive(one.pid))).toBe(true);
  });

  it('writes the record at once and puts the exact start in it when ps has answered', async () => {
    const { processes, at } = log();
    const one = await group();
    processes.track(one.pid);
    expect(recordOf(at, one.pid)).toMatchObject({ pid: one.pid, exact: false });
    expect(await until(() => recordOf(at, one.pid).exact)).toBe(true);
    expect(Date.parse(recordOf(at, one.pid).started)).toBe(Date.parse(startOf(one.pid)));
    expect(readdirSync(at)).toEqual([`${one.pid}.json`]);
  });

  it('ends the group of a crew that was killed before ps answered', async () => {
    const { processes, at } = log();
    const one = await group();
    replacePs('sleep 20; exec /bin/ps "$@"');
    const before = Date.now();
    processes.track(one.pid);
    expect(Date.now() - before).toBeLessThan(1000);
    vi.unstubAllEnvs();
    expect(recordOf(at, one.pid).exact).toBe(false);
    expect(await createProcessLog(at).endLeftovers()).toEqual([one.pid]);
    expect(await until(() => !alive(one.pid))).toBe(true);
  });

  it('writes the record although ps cannot be run, and keeps it', async () => {
    const { processes, at } = log();
    const one = await group();
    vi.stubEnv('PATH', folder.root);
    expect(() => processes.track(one.pid)).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 200));
    vi.unstubAllEnvs();
    expect(recordOf(at, one.pid)).toMatchObject({ pid: one.pid, exact: false });
    expect(await processes.endLeftovers()).toEqual([one.pid]);
    expect(await until(() => !alive(one.pid))).toBe(true);
  });

  it.each([
    ['removed', (processes, pid) => processes.untrack(pid), () => null],
    ['written anew by another crew', (_processes, pid, at) => write(at, pid, { started: 'Mon, 01 Jan 2001 00:00:00', exact: true }),
      pid => ({ pid, started: 'Mon, 01 Jan 2001 00:00:00', exact: true })],
  ])('does not touch a record that was %s before ps answered', async (_what, change, expected) => {
    const { processes, at } = log();
    const one = await group();
    const answered = path.join(folder.root, 'answered');
    replacePs(`sleep 0.3; /bin/ps "$@"; : > "${answered}"`);
    processes.track(one.pid);
    change(processes, one.pid, at);
    expect(await until(() => existsSync(answered))).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(existsSync(path.join(at, `${one.pid}.json`)) ? recordOf(at, one.pid) : null).toEqual(expected(one.pid));
  });

  it.each([
    ['a process that started after the record', 'Mon Jan  1 00:00:00 2035', pid => pid],
    ['a member of another group', 'Mon Jan  1 00:00:00 2001', () => 1],
  ])('does not take the start of %s for the recorded one', async (_what, start, groupOf) => {
    const { processes, at } = log();
    const one = await group();
    const answered = path.join(folder.root, 'answered');
    replacePs(`echo "${one.pid} ${groupOf(one.pid)} S ${start}"; : > "${answered}"`);
    processes.track(one.pid);
    const provisional = recordOf(at, one.pid);
    expect(await until(() => existsSync(answered))).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(recordOf(at, one.pid)).toEqual(provisional);
    expect(provisional.exact).toBe(false);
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
    ['started', { pid: 4242, started: 'some time ago' }],
    ['pid', { pid: 4243, started: 'Mon Jan  1 00:00:00 2001' }],
    ['exact', { pid: 4242, started: 'Mon Jan  1 00:00:00 2001', exact: 'yes' }],
  ])('refuses a record with a bad %s, naming the field, and signals nothing', async (field, value) => {
    const { processes, at } = log();
    const one = await group();
    processes.track(one.pid);
    writeFileSync(path.join(at, '4242.json'), JSON.stringify(value));
    await expect(processes.endLeftovers()).rejects.toThrow(new RegExp(`4242\\.json: ${field}`));
  });
});

describe('a group that does not end although it was killed', () => {
  /** `ps` goes on naming the group until `gone` exists. */
  const stuck = pid => {
    const gone = path.join(folder.root, 'gone');
    replacePs(`/bin/ps "$@"\n[ -f "${gone}" ] || echo "${pid} ${pid} U Mon Jan  1 00:00:00 2001"`);
    return () => writeFileSync(gone, '');
  };

  it('fails the start with its number, and keeps only its record for the next', async () => {
    const { at } = log();
    write(at, 4_000_001, { started: 'Mon Jan  1 00:00:00 2001', exact: true });
    write(at, 4_000_002, { started: 'Mon Jan  1 00:00:00 2001', exact: true });
    const end = stuck(4_000_001);
    await expect(createProcessLog(at, { killedMs: 100 }).endLeftovers()).rejects.toThrow(/4000001.*still running/);
    expect(readdirSync(at)).toEqual(['4000001.json']);
    end();
    expect(await createProcessLog(at).endLeftovers()).toEqual([]);
    expect(readdirSync(at)).toEqual([]);
  }, 15_000);

  it('is named once by the turn that waits for it, which does not end before the group', async () => {
    log();
    const end = stuck(4_000_001);
    const said = [];
    let over = false;
    const waiting = waitForGroupExit(4_000_001, { notice: text => said.push(text), noticeMs: 100 }).then(() => { over = true; });
    expect(await until(() => said.length > 0)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(said).toEqual([expect.stringMatching(/process group 4000001.*still running/)]);
    expect(over).toBe(false);
    end();
    await waiting;
    expect(said).toHaveLength(1);
  });

  it('is said by a turn that ran out of time', async () => {
    log();
    const own = path.join(folder.root, 'own');
    const gone = path.join(folder.root, 'gone');
    replacePs(`/bin/ps "$@"\n[ -f "${gone}" ] || echo "$(cat "${own}") $(cat "${own}") U Mon Jan  1 00:00:00 2001"`);
    writeFileSync(path.join(folder.root, 'bin/claude'), `#!/bin/sh\necho $$ > "${own}"; sleep 30\n`);
    chmodSync(path.join(folder.root, 'bin/claude'), 0o755);
    const said = [];
    const turn = runTurn({
      adapter: adapterOf('claude'), model: 'opus', effort: null, conversationId: null, prompt: 'x', cwd: folder.root,
      env: { ...process.env }, logFile: path.join(folder.root, 'log'), timeoutMs: 500, graceMs: 100,
      notice: text => { said.push(text); writeFileSync(gone, ''); }, noticeMs: 100,
    });
    // Without a notice nothing would end the turn.
    const late = setTimeout(() => writeFileSync(gone, ''), 4000);
    expect(await turn).toMatchObject({ outcome: 'timed_out' });
    clearTimeout(late);
    expect(said).toEqual([expect.stringMatching(/still running/)]);
  }, 15_000);
});
