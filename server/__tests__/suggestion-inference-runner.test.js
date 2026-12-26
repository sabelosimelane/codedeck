// The advisor's process runner over real child processes: small invented scripts, short limits, nothing mocked.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADVISOR_LIMITS, AdvisorRunError, createAdvisorRunner, createFamily } from '../prompt-suggestions/process-runner.js';

// Of this test process alone: another run of this file may be going on beside it.
const PREFIX = `advisor-runner-test-${process.pid}-`;
const MARKER = 'INVENTED-SECRET-7731';
const LIMITS = { timeoutMs: 15000, outputBytes: 65536 };
const passThrough = ({ command, args }) => ({ command, args });

// Real processes on a busy machine; the runner's own limits are what is tested.
vi.setConfig({ testTimeout: 30000 });

let root;
let runners;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), PREFIX)));
  runners = [];
});

afterEach(async () => {
  await Promise.all(runners.map(runner => runner.close()));
  // A test that failed may have left a child behind; each one writes its pid here.
  for (const name of fs.readdirSync(root).filter(entry => entry.endsWith('.pid'))) {
    const pid = readPid(name);
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function createRunner(options = {}) {
  const runner = createAdvisorRunner({
    isolate: passThrough, environment: { PATH: process.env.PATH }, platform: process.platform, home: root, blockedPorts: [43001], limits: LIMITS, ...options,
  });
  runners.push(runner);
  return runner;
}

function invocation(command, args = [], extra = {}) {
  return { mode: 'explicit', provider: null, command, args, envNames: ['PATH'], output: 'json', isolation: 'sandbox', ...extra };
}

/** An invented advisor: a Node script that may use `file(name)`, a path in the test's folder. */
function advisor(source, extra) {
  const script = path.join(root, `advisor-${fs.readdirSync(root).length}.cjs`);
  fs.writeFileSync(script, `const fs = require('node:fs'); const { spawn } = require('node:child_process');
    const file = name => require('node:path').join(${JSON.stringify(root)}, name);\n${source}`);
  return invocation(process.execPath, [script], extra);
}

// What an advisor may start: a process that writes its pid and then stays for a minute.
const stay = (name, options, before = '') => `spawn(process.execPath, ['-e', ${JSON.stringify(`${before}require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 60000);`)}, file('${name}.pid')], ${options});`;
const readPid = name => Number(fs.readFileSync(path.join(root, name), 'utf8'));
const written = name => fs.existsSync(path.join(root, name)) && fs.readFileSync(path.join(root, name), 'utf8') !== '';
const whenWritten = names => `const ready = setInterval(() => { if (!${JSON.stringify(names)}.every(name => fs.existsSync(file(name)) && fs.readFileSync(file(name), 'utf8') !== '')) return; clearInterval(ready);`;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function until(check) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > end) throw new Error('the condition was not met in 10 seconds');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function failure(promise) {
  const error = await promise.then(() => { throw new Error('the run was expected to fail'); }, reason => reason);
  expect(error).toBeInstanceOf(AdvisorRunError);
  return error;
}

describe('what a child is started with', () => {
  it('has the bounds of the specification', () => {
    expect(ADVISOR_LIMITS).toEqual({ timeoutMs: 15000, outputBytes: 64 * 1024 });
  });

  it('passes every argument literally, without a shell', async () => {
    const args = ['two words', `"double" 'single'`, `$(touch ${root}/injected)`, `; touch ${root}/injected`, '`id`', '*', '~', '$HOME', '', 'a\nb', '--flag=ü'];
    const script = advisor(`process.stdout.write(JSON.stringify(process.argv.slice(2)))`);
    const output = await createRunner().run({ ...script, args: [...script.args, ...args] }, '{}');
    expect(Buffer.isBuffer(output)).toBe(true);
    expect(JSON.parse(output)).toEqual(args);
    expect(fs.existsSync(path.join(root, 'injected'))).toBe(false);
  });

  it('writes the input to stdin once, byte for byte, and closes it', async () => {
    const input = `{"text":"naïve 😀 \u2028 ${'x'.repeat(40000)}"}\n`;
    expect(await createRunner().run(invocation('/bin/cat'), input)).toEqual(Buffer.from(input, 'utf8'));
  });

  it('works in a new private folder that is gone afterwards', async () => {
    const report = advisor(`fs.writeFileSync('draft.txt', 'x'); process.stdout.write(JSON.stringify({ cwd: process.cwd(), tmp: process.env.TMPDIR, mode: fs.statSync('.').mode & 0o777 }))`);
    const runner = createRunner();
    const first = JSON.parse(await runner.run(report, '{}'));
    const second = JSON.parse(await runner.run(report, '{}'));
    expect(first.mode).toBe(0o700);
    expect(first.tmp).toBe(first.cwd);
    expect(first.cwd).not.toBe(second.cwd);
    expect(first.cwd.startsWith(process.cwd())).toBe(false);
    expect(fs.existsSync(first.cwd)).toBe(false);
    expect(fs.existsSync(second.cwd)).toBe(false);
  });

  it('gets only the named variables that exist, and its own TMPDIR', async () => {
    const environment = { PATH: '/usr/bin:/bin', LANG: 'en_ZA.UTF-8', TMPDIR: '/invented', INVENTED_TOKEN: MARKER };
    const output = await createRunner({ environment }).run(invocation('/usr/bin/env', [], { envNames: ['PATH', 'LANG', 'HOME', 'TMPDIR'] }), '{}');
    const lines = output.toString().trim().split('\n');
    expect(lines.map(line => line.split('=')[0]).sort()).toEqual(['LANG', 'PATH', 'TMPDIR']);
    expect(lines).toContain('PATH=/usr/bin:/bin');
    expect(lines).toContain('LANG=en_ZA.UTF-8');
    expect(lines).not.toContain('TMPDIR=/invented');
    expect(output.toString()).not.toContain(MARKER);
  });

  it('has a session of its own and no terminal', async () => {
    const [pid, group, terminal] = (await createRunner().run(invocation('/bin/sh', ['-c', 'ps -o pid=,pgid=,tty= -p $$']), '{}')).toString().trim().split(/\s+/);
    expect(group).toBe(pid);
    expect(terminal).toMatch(/^\?+$/);
  });

  it('starts what the isolation returns, which is told the work folder and the bounds', async () => {
    const seen = [];
    const isolate = (value, places) => {
      seen.push({ value, places, existed: fs.statSync(places.workDir).isDirectory() });
      return { command: '/bin/echo', args: ['wrapped', value.command] };
    };
    const wanted = invocation('/invented/advisor');
    expect((await createRunner({ isolate, blockedPorts: [43001, 43000] }).run(wanted, '{}')).toString()).toBe('wrapped /invented/advisor\n');
    expect(seen).toHaveLength(1);
    expect(seen[0].existed).toBe(true);
    expect(seen[0].value).toEqual(wanted);
    expect(seen[0].places).toEqual({ workDir: fs.realpathSync(path.dirname(seen[0].places.workDir)) + path.sep + path.basename(seen[0].places.workDir), home: root, platform: process.platform, blockedPorts: [43001, 43000] });
  });

  it('starts nothing when the isolation cannot be enforced', async () => {
    let workDir;
    const isolate = (_value, places) => {
      workDir = places.workDir;
      throw Object.assign(new Error(`no sandbox at ${MARKER}`), { code: 'isolation_unavailable' });
    };
    const error = await failure(createRunner({ isolate }).run(advisor(`fs.writeFileSync(file('started'), 'x')`), '{}'));
    expect(error.code).toBe('isolation_unavailable');
    expect(error.message).not.toContain(MARKER);
    expect(fs.existsSync(path.join(root, 'started'))).toBe(false);
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it('refuses isolation that returns no command to start', async () => {
    for (const isolated of [undefined, {}, { command: 'relative', args: [] }, { command: '/bin/echo', args: 'x' }, { command: '/bin/echo', args: [1] }]) {
      await expect(createRunner({ isolate: () => isolated }).run(invocation('/bin/echo'), '{}')).rejects.toThrow(/isolated/);
    }
  });
});

describe('how a run fails', () => {
  it('stops at the time limit', async () => {
    const error = await failure(createRunner({ limits: { ...LIMITS, timeoutMs: 300 } }).run(advisor(`fs.writeFileSync(file('child.pid'), String(process.pid)); setInterval(() => {}, 60000);`), '{}'));
    expect(error.code).toBe('timeout');
    if (written('child.pid')) expect(alive(readPid('child.pid'))).toBe(false);
  });

  it.each([
    ['stdout', `process.stdout.write('x'.repeat(1001))`],
    ['stderr', `process.stderr.write('x'.repeat(1001))`],
    ['both together', `process.stdout.write('x'.repeat(501)); process.stderr.write('x'.repeat(500))`],
    ['bytes, not characters', `process.stdout.write('é'.repeat(501))`],
  ])('stops a child that passes the output limit: %s', async (_name, write) => {
    const started = Date.now();
    const error = await failure(createRunner({ limits: { ...LIMITS, outputBytes: 1000 } }).run(advisor(`${write}; fs.writeFileSync(file('child.pid'), String(process.pid)); setInterval(() => {}, 60000);`), '{}'));
    expect(error.code).toBe('output_limit');
    expect(Date.now() - started).toBeLessThan(LIMITS.timeoutMs);
    if (written('child.pid')) expect(alive(readPid('child.pid'))).toBe(false);
  });

  it('accepts output of exactly the limit, and leaves stderr out of the reply', async () => {
    const output = await createRunner({ limits: { ...LIMITS, outputBytes: 1000 } }).run(advisor(`process.stdout.write('o'.repeat(600)); process.stderr.write('e'.repeat(400))`), '{}');
    expect(output.toString()).toBe('o'.repeat(600));
  });

  it.each([
    ['a nonzero exit', `process.exitCode = 3`],
    ['a signal', `process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 60000)`],
  ])('reports %s without anything the child wrote', async (_name, end) => {
    const script = advisor(`process.stdout.write('${MARKER}'); process.stderr.write('${MARKER}'); ${end}`);
    const error = await failure(createRunner().run({ ...script, args: [...script.args, MARKER] }, MARKER));
    expect(error.code).toBe('exit');
    const everything = [error.message, error.stack, JSON.stringify(error), ...Object.getOwnPropertyNames(error).map(name => String(error[name]))].join('\n');
    expect(everything).not.toContain(MARKER);
    expect(everything).not.toContain(script.args[0]);
    expect(error.cause).toBeUndefined();
  });

  it('reports a command that cannot be started, without its path', async () => {
    const plain = path.join(root, `${MARKER}.txt`);
    fs.writeFileSync(plain, 'not executable', { mode: 0o600 });
    for (const command of [path.join(root, MARKER), plain]) {
      const error = await failure(createRunner().run(invocation(command), '{}'));
      expect(error.code).toBe('spawn_failed');
      expect(`${error.message}${error.stack}`).not.toContain(MARKER);
    }
  });

  it('accepts a child that answers without reading its input', async () => {
    const output = await createRunner().run(invocation('/bin/echo', ['early']), 'x'.repeat(5_000_000));
    expect(output.toString()).toBe('early\n');
  });

  it('stops when it is cancelled', async () => {
    const abort = new AbortController();
    const run = failure(createRunner().run(advisor(`fs.writeFileSync(file('child.pid'), String(process.pid)); setInterval(() => {}, 60000);`), '{}', { signal: abort.signal }));
    await until(() => written('child.pid'));
    abort.abort(new Error(MARKER));
    const error = await run;
    expect(error.code).toBe('cancelled');
    expect(error.message).not.toContain(MARKER);
    expect(alive(readPid('child.pid'))).toBe(false);
  });

  it('starts nothing for a request that is already cancelled', async () => {
    let isolated = 0;
    const isolate = value => { isolated += 1; return passThrough(value); };
    const error = await failure(createRunner({ isolate }).run(advisor(`fs.writeFileSync(file('started'), 'x')`), '{}', { signal: AbortSignal.abort() }));
    expect(error.code).toBe('cancelled');
    expect(isolated).toBe(0);
    expect(fs.existsSync(path.join(root, 'started'))).toBe(false);
  });

  it('never starts a failed child again', async () => {
    await failure(createRunner().run(advisor(`fs.appendFileSync(file('starts'), 'x'); process.exitCode = 1`), '{}'));
    expect(fs.readFileSync(path.join(root, 'starts'), 'utf8')).toBe('x');
  });

  it('removes the work folder after a failure', async () => {
    await failure(createRunner().run(advisor(`fs.writeFileSync(file('cwd'), process.cwd()); process.exitCode = 1`), '{}'));
    expect(fs.existsSync(fs.readFileSync(path.join(root, 'cwd'), 'utf8'))).toBe(false);
  });
});

describe('what a child leaves behind', () => {
  const NAMES = ['grandchild.pid', 'detached.pid'];
  const family = `${stay('grandchild', `{ stdio: 'ignore' }`)} ${stay('detached', `{ stdio: 'ignore', detached: true }`)}`;
  const expectGone = names => {
    for (const name of names) expect(alive(readPid(name)), name).toBe(false);
  };

  it.each([
    ['a success', `process.stdout.write('done'); process.exit(0)`, null],
    ['a nonzero exit', `process.exit(4)`, 'exit'],
    ['too much output', `process.stdout.write('x'.repeat(70000))`, 'output_limit'],
  ])('ends its descendants after %s', async (_name, end, code) => {
    const run = createRunner().run(advisor(`${family} ${whenWritten(NAMES)} ${end} }, 5);`), '{}');
    if (code === null) expect((await run).toString()).toBe('done');
    else expect((await failure(run)).code).toBe(code);
    expectGone(NAMES);
  });

  it('ends its descendants on cancellation', async () => {
    const abort = new AbortController();
    const cancelled = failure(createRunner().run(advisor(`${family} setInterval(() => {}, 60000);`), '{}', { signal: abort.signal }));
    await until(() => NAMES.every(written));
    abort.abort();
    expect((await cancelled).code).toBe('cancelled');
    expectGone(NAMES);
  });

  it('ends its descendants at the time limit', async () => {
    expect((await failure(createRunner({ limits: { ...LIMITS, timeoutMs: 4000 } }).run(advisor(`${family} setInterval(() => {}, 60000);`), '{}'))).code).toBe('timeout');
    expectGone(NAMES);
  });

  it('finds a process that left the session, the folder and its parent', async () => {
    // The parent in between ends at once, so nothing but the inherited environment says where it came from.
    const between = path.join(root, 'between.cjs');
    fs.writeFileSync(between, `const { spawn } = require('node:child_process');
      spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 60000);", process.argv[2]], { stdio: 'ignore', detached: true, cwd: '/' }).unref();`);
    const output = await createRunner().run(advisor(`spawn(process.execPath, [${JSON.stringify(between)}, file('orphan.pid')], { stdio: 'ignore', detached: true });
      ${whenWritten(['orphan.pid'])} process.stdout.write('done'); process.exit(0); }, 5);`), '{}');
    expect(output.toString()).toBe('done');
    expectGone(['orphan.pid']);
  });

  it.each([['a success', 0, null], ['a nonzero exit', 7, 'exit']])('finds what a child started just before %s', async (_name, status, code) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const run = createRunner().run(advisor(`const late = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
        fs.writeFileSync(file('late.pid'), String(late.pid)); process.stdout.write('done', () => process.exit(${status}));`), '{}');
      if (code === null) expect((await run).toString()).toBe('done');
      else expect((await failure(run)).code).toBe(code);
      expectGone(['late.pid']);
    }
  });

  it('is not held up by a descendant that keeps stdout open', async () => {
    const started = Date.now();
    const output = await createRunner().run(advisor(`${stay('holder', `{ stdio: ['ignore', 'inherit', 'inherit'], detached: true }`)}
      ${whenWritten(['holder.pid'])} process.stdout.write('done', () => process.exit(0)); }, 5);`), '{}');
    expect(output.toString()).toBe('done');
    expect(Date.now() - started).toBeLessThan(10000);
    expectGone(['holder.pid']);
  });

  it('leaves other processes alone', async () => {
    const { spawn } = await import('node:child_process');
    const other = spawn('/bin/sleep', ['60'], { stdio: 'ignore', detached: true });
    try {
      await createRunner().run(invocation('/bin/echo', ['x']), '{}');
      expect(alive(other.pid)).toBe(true);
    } finally { other.kill('SIGKILL'); }
  });
});

describe('a pid that was given out again', () => {
  const row = (pid, parent, group, started, extra = {}) => ({ pid, parent, group, started, zombie: false, command: 'x', ...extra });
  const pids = rows => rows.map(({ pid }) => pid);
  const running = () => ({ pid: 500, exitCode: null, signalCode: null });

  it('is not taken for the descendant that had it', () => {
    const family = createFamily(running(), '/work', 'darwin');
    expect(pids(family.absorb([row(500, 1, 500, 'first'), row(501, 500, 501, 'first')]))).toEqual([500, 501]);
    expect(pids(family.absorb([row(501, 1, 501, 'first')]))).toEqual([501]);
    expect(family.absorb([row(501, 1, 501, 'later'), row(502, 501, 502, 'later')])).toEqual([]);
  });

  it('is not taken for the ended child, nor its group for the child\'s', () => {
    const child = running();
    const family = createFamily(child, '/work', 'darwin');
    family.absorb([row(500, 1, 500, 'first')]);
    child.exitCode = 0;
    expect(family.absorb([row(500, 1, 500, 'later'), row(503, 500, 500, 'later')])).toEqual([]);
    const unseen = createFamily({ pid: 500, exitCode: 0, signalCode: null }, '/work', 'darwin');
    expect(unseen.absorb([row(500, 1, 500, 'later'), row(503, 500, 500, 'later')])).toEqual([]);
  });

  it('leaves out zombies and never names this process', () => {
    const family = createFamily(running(), '/work', 'darwin');
    expect(pids(family.absorb([row(500, 1, 500, 'first'), row(504, 500, 500, 'first', { zombie: true }), row(process.pid, 500, 500, 'first')]))).toEqual([500]);
  });

  it('takes a process by its whole TMPDIR only', () => {
    const family = createFamily(running(), '/work', 'darwin');
    expect(pids(family.absorb([row(505, 1, 505, 'first', { command: 'x TMPDIR=/work' }), row(506, 1, 506, 'first', { command: 'x TMPDIR=/work2 A=b' })]))).toEqual([505]);
  });
});

describe('close', () => {
  it('ends every run and refuses new ones', async () => {
    const runner = createRunner();
    const runs = ['one', 'two'].map(name => failure(runner.run(advisor(`fs.writeFileSync(file('${name}.pid'), String(process.pid)); setInterval(() => {}, 60000);`), '{}')));
    await until(() => written('one.pid') && written('two.pid'));
    await runner.close();
    for (const run of runs) expect((await run).code).toBe('stopped');
    expect(alive(readPid('one.pid'))).toBe(false);
    expect(alive(readPid('two.pid'))).toBe(false);
    expect((await failure(runner.run(advisor(`fs.writeFileSync(file('late'), 'x')`), '{}'))).code).toBe('stopped');
    expect(fs.existsSync(path.join(root, 'late'))).toBe(false);
  });

  it('starts nothing for a run that was still being prepared', async () => {
    const runner = createRunner();
    const run = failure(runner.run(advisor(`fs.writeFileSync(file('started'), 'x')`), '{}'));
    await runner.close();
    expect((await run).code).toBe('stopped');
    expect(fs.existsSync(path.join(root, 'started'))).toBe(false);
  });
});

describe('what the runner refuses', () => {
  it.each([
    ['isolate', { isolate: undefined }],
    ['environment', { environment: null }],
    ['platform', { platform: '' }],
    ['home', { home: 'relative' }],
    ['blockedPorts', { blockedPorts: undefined }],
    ['blockedPorts', { blockedPorts: [0] }],
    ['limits.timeoutMs', { limits: { ...LIMITS, timeoutMs: 0 } }],
    ['limits.outputBytes', { limits: { ...LIMITS, outputBytes: 1.5 } }],
    ['limits', { limits: { ...LIMITS, retries: 1 } }],
  ])('a setup with a bad %s', (field, options) => {
    expect(() => createAdvisorRunner({ isolate: passThrough, blockedPorts: [], ...options })).toThrow(new RegExp(`^${field.replace('.', '\\.')}:`));
  });

  it.each([
    ['mode', { mode: 'guess' }], ['provider', { provider: 'other' }], ['command', { command: 'claude' }], ['command', { command: '/bin/\0' }],
    ['args', { args: 'x' }], ['args', { args: ['\0'] }], ['envNames', { envNames: ['A=B'] }], ['envNames', { envNames: null }],
    ['output', { output: 'text' }], ['isolation', { isolation: 'none' }],
  ])('an invocation with a bad %s', async (field, extra) => {
    await expect(createRunner().run(invocation('/bin/echo', [], extra), '{}')).rejects.toThrow(new RegExp(`^invocation\\.${field}:`));
  });

  it.each([[undefined], [''], ['\ud800'], [Buffer.from('x')]])('input that is not text', async input => {
    await expect(createRunner().run(invocation('/bin/echo'), input)).rejects.toThrow(/^input:/);
  });

  it('a signal that is none', async () => {
    await expect(createRunner().run(invocation('/bin/echo'), '{}', { signal: {} })).rejects.toThrow(/^signal:/);
  });

  it('an unknown error code', () => {
    expect(() => new AdvisorRunError('invented')).toThrow(TypeError);
  });
});

it('leaves no advisor process running', () => {
  expect(execFileSync('/bin/ps', ['-A', '-ww', '-o', 'command='], { maxBuffer: 64 * 1024 * 1024 }).toString()).not.toContain(PREFIX);
});
