import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { runCommand, runCommands } from '../src/command.js';
import { createProcessLog } from '../src/processes.js';
import { temporaryFolder } from '../test-support/repo.js';

let folder;
afterEach(() => folder?.remove());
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
  for (let step = 0; step < 150 && !condition(); step += 1) await new Promise(resolve => setTimeout(resolve, 20));
  return condition();
};
const hang = 'sleep 30 & echo $! > inner; wait';
const options = () => {
  folder = temporaryFolder();
  const at = path.join(folder.root, 'processes');
  return { cwd: folder.root, env: { ...process.env }, processes: createProcessLog(at), at };
};
const inner = () => path.join(folder.root, 'inner');

describe('a command of a project', () => {
  it('that is interrupted is ended with everything it started, and recorded only while it runs', async () => {
    const { at, ...given } = options();
    const stop = new AbortController();

    const running = runCommand(hang, { ...given, signal: stop.signal });
    expect(await until(() => existsSync(inner()) && readFileSync(inner(), 'utf8').endsWith('\n'))).toBe(true);
    expect(readdirSync(at)).toHaveLength(1);
    stop.abort();
    const done = await running;

    expect(done.code === 0).toBe(false);
    expect(await until(() => !alive(Number(readFileSync(inner(), 'utf8'))))).toBe(true);
    expect(readdirSync(at)).toEqual([]);
  });

  it('is not started once interrupted, and no later command of a list is', async () => {
    const given = options();
    const stop = new AbortController();
    stop.abort();
    await expect(runCommands(['touch first', 'touch second'], 'setup', { ...given, signal: stop.signal })).rejects.toThrow(/interrupted/);
    expect(existsSync(path.join(folder.root, 'first'))).toBe(false);
    expect(existsSync(path.join(folder.root, 'second'))).toBe(false);
  });
});
