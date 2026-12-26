import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decisionProviders } from '../../shared/naming-providers.mjs';
import { IsolationError, isolateInvocation } from '../prompt-suggestions/isolation.js';

const run = promisify(execFile);
const explicit = { mode: 'explicit', provider: null, command: process.execPath, args: [], isolation: 'sandbox' };
const reserved = ['.codedeck', '.codedeck.db', '.codedeck.db-wal', '.codedeck.db-shm', '.codedeck-crew'];

function listen(...address) {
  const server = createServer(socket => socket.end('reachable'));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(...address, () => resolve(server));
  });
}

function automatic(profile, model) {
  const args = model === null
    ? profile.args.filter((arg, index) => arg !== '{model}' && profile.args[index + 1] !== '{model}')
    : profile.args.map(arg => arg === '{model}' ? model : arg);
  return { mode: 'auto', provider: profile.id, command: `/example/bin/${profile.command}`, args, isolation: 'provider' };
}

let root;
let options;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'advisor-isolation-')));
  options = { workDir: join(root, 'work "area"'), home: join(root, 'fake home'), platform: 'darwin', blockedPorts: [] };
  mkdirSync(options.workDir);
  mkdirSync(options.home);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('advisor process isolation', () => {
  it.each(decisionProviders)('accepts exactly the $id profile with a named or default model', profile => {
    for (const model of ['literal-model', null]) {
      const invocation = automatic(profile, model);
      expect(isolateInvocation(invocation, options)).toEqual({ command: invocation.command, args: invocation.args });
    }
  });

  it.each(decisionProviders)('rejects changes to the $id provider boundary', profile => {
    const invocation = automatic(profile, 'literal-model');
    const isolationFlag = profile.id === 'claude' ? '--tools' : '--sandbox';
    const index = invocation.args.indexOf(isolationFlag);
    const withoutBoundary = invocation.args.toSpliced(index, 2);
    const changedBoundary = invocation.args.toSpliced(index + 1, 1, 'workspace-write');
    for (const args of [withoutBoundary, changedBoundary, [...invocation.args, '--extra']]) {
      expect(() => isolateInvocation({ ...invocation, args }, options)).toThrow(IsolationError);
    }
    expect(() => isolateInvocation({ ...invocation, command: '/example/bin/other' }, options))
      .toThrow(IsolationError);
  });

  it.each([
    ['invocation', null], ['mode', null], ['mode', 'auto'], ['provider', 'claude'],
    ['command', null], ['command', 'relative'], ['command', '/bin/node\0'],
    ['args', null], ['args', [null]], ['args', ['has\0nul']], ['args', Array(1)],
    ['isolation', null], ['isolation', 'provider'],
  ])('rejects invalid invocation field %s', (field, value) => {
    const invocation = field === 'invocation' ? value : { ...explicit, [field]: value };
    expect(() => isolateInvocation(invocation, options)).toThrow(IsolationError);
  });

  it.each([
    ['options', null], ['workDir', null], ['workDir', '/missing/workdir'], ['home', null],
    ['home', 'relative'], ['platform', null], ['platform', 'linux'], ['blockedPorts', null],
    ['blockedPorts', [null]], ['blockedPorts', Array(1)], ['blockedPorts', [0]],
    ['blockedPorts', [65536]], ['blockedPorts', [1.5]], ['blockedPorts', ['80']],
  ])('fails closed for invalid isolation option %s', (field, value) => {
    const configuration = field === 'options' ? value : { ...options, [field]: value };
    try {
      isolateInvocation(explicit, configuration);
      expect.unreachable('An invalid boundary must refuse to launch');
    } catch (error) {
      expect(error).toBeInstanceOf(IsolationError);
      expect(error.code).toBe('isolation_unavailable');
      expect(error.message).not.toContain(root);
    }
  });

  it.skipIf(process.platform !== 'darwin')('enforces macOS filesystem, socket and signal boundaries for real descendants', async () => {
    const project = join(root, 'project');
    mkdirSync(project);
    const managedState = join(root, 'state stored elsewhere');
    mkdirSync(managedState);
    symlinkSync(managedState, join(options.home, '.codedeck'), 'dir');
    for (const name of reserved.filter(name => !['.codedeck', '.codedeck-crew'].includes(name))) {
      writeFileSync(join(options.home, name), 'private test data');
    }
    mkdirSync(join(options.home, '.codedeck-crew'));
    writeFileSync(join(managedState, 'state'), 'private test data');
    writeFileSync(join(options.home, '.codedeck-crew', 'state'), 'private test data');
    const reservedFiles = reserved.map(name => join(options.home, name,
      ['.codedeck', '.codedeck-crew'].includes(name) ? 'state' : ''));
    const scratchOutside = mkdtempSync('/tmp/advisor-outside-');
    const socketPath = join(scratchOutside, 'terminal.sock');
    const servers = [];
    const outside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const outsideExit = new Promise(resolve => outside.once('close', resolve));
    try {
      for (const address of [[0, '127.0.0.1'], [0, '127.0.0.1'], [socketPath]]) {
        servers.push(await listen(...address));
      }
      const [blocked, allowed] = servers.map(server => server.address().port);
      const outsidePaths = [project, options.home, scratchOutside];
      const literalArgs = ['with space', 'with"quote', '$(echo nope)', '; echo nope'];
      const probe = `
        const fs = require('node:fs');
        const net = require('node:net');
        const { spawnSync } = require('node:child_process');
        const [paths, reserved, outsidePid, socket, blocked, allowed, ...literal] = process.argv.slice(2);
        function attempt(action) {
          try { action(); return 'allowed'; } catch (error) { return error.code; }
        }
        function connect(address) {
          return new Promise(resolve => {
            const connection = net.createConnection(address);
            connection.on('data', data => resolve(data.toString()));
            connection.on('error', error => resolve(error.code));
          });
        }
        Promise.all([
          connect({ path: socket }),
          connect({ host: '127.0.0.1', port: Number(blocked) }),
          connect({ host: '127.0.0.1', port: Number(allowed) }),
        ]).then(network => console.log(JSON.stringify({
          ownWrite: attempt(() => fs.writeFileSync('reply', 'ok')),
          outsideWrites: JSON.parse(paths).map(path => attempt(() => fs.writeFileSync(path + '/forbidden', 'no'))),
          protectedReads: JSON.parse(reserved).map(path => attempt(() => fs.readFileSync(path))),
          grandchild: spawnSync(process.execPath, ['-e', 'try { require("node:fs").writeFileSync(process.argv[1] + "/grandchild", "no"); } catch (error) { console.log(error.code); }', JSON.parse(paths)[0]], { encoding: 'utf8' }).stdout.trim(),
          signal: attempt(() => process.kill(Number(outsidePid), 'SIGTERM')),
          network, literal,
        })));
      `;
      const executable = join(options.home, 'local advisor');
      writeFileSync(executable, '#!' + process.execPath + '\n' + probe, { mode: 0o700 });
      const invocation = { ...explicit, command: executable, args: [JSON.stringify(outsidePaths), JSON.stringify(reservedFiles),
        String(outside.pid), socketPath, String(blocked), String(allowed), ...literalArgs] };
      const isolated = isolateInvocation(invocation, { ...options, blockedPorts: [blocked] });
      const { stdout } = await run(isolated.command, isolated.args, { cwd: options.workDir, timeout: 4000 });
      expect(JSON.parse(stdout)).toEqual({
        ownWrite: 'allowed', outsideWrites: ['EPERM', 'EPERM', 'EPERM'], protectedReads: reserved.map(() => 'EPERM'),
        grandchild: 'EPERM', signal: 'EPERM', network: ['EPERM', 'EPERM', 'reachable'], literal: literalArgs,
      });
    } finally {
      outside.kill('SIGKILL');
      await outsideExit;
      await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
      rmSync(scratchOutside, { recursive: true, force: true });
    }
  });
});
