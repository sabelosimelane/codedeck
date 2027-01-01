import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { executablePath } from '../executable-path.js';
import { createTerminalRuntime } from '../terminal-runtime.js';
import { createLocalRunner } from '../command-runner.js';

let root;
let first;
let second;
const savedPath = process.env.PATH;
const program = (dir, name, body = '', mode = 0o755) => {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, mode);
  return file;
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'executable-path-'));
  [first, second] = ['first', 'second'].map(name => path.join(root, name));
  mkdirSync(first);
  mkdirSync(second);
});
afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(root, { recursive: true, force: true });
});

describe('executablePath', () => {
  const env = (...dirs) => ({ PATH: dirs.join(path.delimiter) });

  it('takes the first folder on PATH that holds the program', () => {
    const tool = program(second, 'tool');
    expect(executablePath('tool', env(path.join(root, 'missing'), first, second))).toBe(tool);
    const earlier = program(first, 'tool');
    expect(executablePath('tool', env(path.join(root, 'missing'), first, second))).toBe(earlier);
  });

  it('passes over a folder of that name and a file that cannot be run', () => {
    mkdirSync(path.join(first, 'tool'));
    const plain = path.join(root, 'plain');
    mkdirSync(plain);
    program(plain, 'tool', '', 0o644);
    const tool = program(second, 'tool');
    expect(executablePath('tool', env(first, plain, second))).toBe(tool);
  });

  it('leaves a path, and a program it cannot find, to the system', () => {
    expect(executablePath('/opt/tool', env(first))).toBe('/opt/tool');
    expect(executablePath('./tool', env(first))).toBe('./tool');
    expect(executablePath('tool', env(first))).toBe('tool');
    expect(executablePath('tool', {})).toBe('tool');
  });

  it.each([undefined, null, '', 7])('refuses %s as a program name', name => {
    expect(() => executablePath(name)).toThrow('executable path: name must be nonempty text');
  });
});

// macOS tries a bare name in every PATH folder by starting a process there, so $0 tells whether we were spared that.
describe('launches by full path', () => {
  const started = () => readFileSync(path.join(root, 'started'), 'utf8').trim().split('\n');
  const recorder = name => program(second, name, `echo "$0" >> '${root}/started'`);
  const searchPath = () => { process.env.PATH = [first, second, savedPath].join(path.delimiter); };
  /** The bare name resolves to the same file, so what Node was asked to start is read from the launch itself. */
  const spawned = async run => {
    const { ChildProcess } = await import('node:child_process');
    const original = ChildProcess.prototype.spawn;
    const files = [];
    ChildProcess.prototype.spawn = function spawn(options) { files.push(options.file); return original.call(this, options); };
    try { await run(); } finally { ChildProcess.prototype.spawn = original; }
    return files;
  };

  it('starts tmux for the local terminal status', async () => {
    const tmux = recorder('tmux');
    searchPath();
    const runtime = createTerminalRuntime();
    const files = await spawned(() => runtime.getSessionCwdAsync({ cwd: '/srv/app' }, 'app-1'));
    expect(files).toEqual([tmux]);
    expect(started().at(-1)).toBe(tmux);
  });

  it('starts the programs of the local command runner', async () => {
    const tool = recorder('tool');
    searchPath();
    expect(await spawned(() => createLocalRunner().run('tool'))).toEqual([tool]);
  });

  it('still reports a program that is not installed', async () => {
    searchPath();
    await expect(createLocalRunner().run('codedeck-no-such-tool')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('runs the recorder itself', () => {
    const tool = recorder('tool');
    execFileSync(tool);
    expect(started()).toEqual([tool]);
  });
});
