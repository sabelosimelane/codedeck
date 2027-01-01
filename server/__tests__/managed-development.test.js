import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { brotliCompressSync, inflateRawSync } from 'node:zlib';
import { execFile, spawnSync } from 'node:child_process';
import { createCrewSettings } from '../crew-settings.js';

const host = 'build-host';
const remote = randomUUID(), local = randomUUID();
const program = '/Users/local only/codedeck-crew.mjs';
const profile = {
  staffing: 'self', reporter: 'builder', skipPermissions: true,
  members: [{ name: 'builder', provider: 'codex', model: 'gpt-6-sol', count: 1, effort: 'high' }],
  limits: { active: 6, total: 6, minutes: 60, tokens: null, turnsPerPiece: 8, turnMinutes: 30 },
};
const agents = [{ id: 'launch', launchCommand: 'node "/Users/local only/codedeck-crew.mjs" run --profile other' }];
const select = { host, agents, intent: 'deliver', profile: 'trial' };
const source = { pieces: [], costUsd: 2.5, closed: 1, costTurns: 1, unresolved: 0 };
const portable = brotliCompressSync('console.log(JSON.stringify(process.argv.slice(2)))').toString('base64');
let home, service, runner, resolveHostTools, lookup, build;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'managed-development-'));
  mkdirSync(join(home, '.codedeck-crew'));
  writeFileSync(join(home, '.codedeck-crew', 'profiles.json'), JSON.stringify({
    version: 1, enabled: true, profiles: { other: { ...profile, staffing: 'fixed' }, trial: profile },
  }));
  runner = { kind: 'ssh', run: vi.fn(async () => ({ stdout: JSON.stringify(source) })) };
  resolveHostTools = vi.fn(name => {
    if (name !== host) throw new Error('Unknown host');
    return { runner, host };
  });
  lookup = vi.fn(id => id === remote ? { host, definition: { steps: [{ kind: 'node', agent: {
    launchCommand: 'node "' + program + '" run --profile trial --auto-checks',
  } }] } } : { host: 'local' });
  build = vi.fn((_command, args, options, callback) => {
    if (args[1] !== 'portable') return execFile(_command, args, options, callback);
    queueMicrotask(() => callback(null, portable + '\n', ''));
  });
  service = createCrewSettings({ execFile: build, env: { HOME: home, PATH: '/usr/bin:/bin' }, resolveHostTools, workflowRun: lookup });
});
afterEach(() => rmSync(home, { recursive: true }));

/**
 * Runs what was sent to the host as that host would. Its Node has the built-in SQLite that `database`
 * describes, whatever Node runs this test: the launcher refuses a Node without transaction support.
 */
function runOnHost([command, args], input, database = 'class { isTransaction = false; close() {} }') {
  const sqlite = join(home, 'host-sqlite.cjs');
  writeFileSync(sqlite, `
    const Module = require('node:module');
    const load = Module._load;
    Module._load = function (name, ...rest) {
      if (name !== 'node:sqlite') return load.call(this, name, ...rest);
      return { DatabaseSync: ${database} };
    };
  `);
  expect(command).toBe('node');
  return spawnSync(process.execPath, ['--require', sqlite, ...args], { cwd: home, encoding: 'utf8', input });
}

it('accepts the configured host name regardless of case but rejects a different host', async () => {
  resolveHostTools.mockReturnValueOnce({ host: host.toUpperCase(), runner });
  await expect(service.adaptiveAgent(select)).resolves.toMatchObject({ agent: { id: 'launch' } });
  resolveHostTools.mockReturnValueOnce({ host: 'other-host', runner });
  await expect(service.adaptiveAgent(select)).rejects.toMatchObject({ status: 409 });
});

it('distinguishes a known offline host from an invalid assignment without exposing connection details', async () => {
  resolveHostTools.mockImplementationOnce(() => { throw Object.assign(new Error('private'), { status: 503 }); });
  await expect(service.adaptiveAgent(select)).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('private') });
  expect(runner.run).not.toHaveBeenCalled();
});

it('keeps the saved launcher for ordinary and adaptive work, including spaces in paths', async () => {
  const { agent, profile: pinned } = await service.adaptiveAgent(select);
  const ordinary = await service.developAgent(select);
  expect(agent.launchCommand).toBe(ordinary.launchCommand + ' --policy adaptive-v2 --intent deliver');
  expect(ordinary.launchCommand).toContain('node "' + program + '" run --profile trial --profile-data ');
  const data = ordinary.launchCommand.split('--profile-data ')[1].split(' ')[0];
  expect(JSON.parse(inflateRawSync(Buffer.from(data, 'base64url')))).toEqual(profile);
  expect(pinned.limits).toEqual(profile.limits);
  expect(service.isCrewLaunch(agent.launchCommand)).toBe(true);
  runner.run.mockResolvedValueOnce({ stdout: JSON.stringify({ ready: true, bootstrap: true }) });
  await service.checkDevelopRoot('/srv/docs', { host, intent: 'deliver', launchCommand: agent.launchCommand });
  const [command, args, options] = runner.run.mock.calls[0];
  expect(args.join(' ')).not.toContain(program);
  expect(args.join(' ')).not.toContain(portable);
  expect(options.input).toEqual(Buffer.from(portable));
  const child = runOnHost([command, args], options.input);
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual(['checks', '--worktree', '/srv/docs', '--intent', 'deliver']);
  const bad = runOnHost([command, args], Buffer.from(portable + 'corrupted'));
  expect(bad.status).not.toBe(0);
  expect(bad.stdout).toBe('');
  expect(bad.stderr).not.toContain(portable);
});

it.each([
  ['without built-in SQLite', "(() => { throw new Error('No such built-in module: node:sqlite'); })()"],
  ['whose SQLite cannot tell a transaction', 'class { close() {} }'],
])('runs nothing on a host with a Node %s, and ends with the code for it', async (_name, database) => {
  runner.run.mockResolvedValueOnce({ stdout: JSON.stringify({ ready: true }) });
  await service.checkDevelopRoot('/srv/docs', { host, launchCommand: agents[0].launchCommand });
  const [command, args, options] = runner.run.mock.calls[0];
  expect(runOnHost([command, args], options.input, database)).toMatchObject({ status: 78, stdout: '' });
});

it('sends the selected committed base as a separate argument for remote checks', async () => {
  for (const base of ['HEAD', 'refs/heads/release/next']) {
    runner.run.mockResolvedValueOnce({ stdout: JSON.stringify({ ready: true }) });
    await service.checkDevelopRoot('/repo', { host, launchCommand: agents[0].launchCommand, base });
    const [, args] = runner.run.mock.lastCall;
    expect(args.slice(-7)).toEqual(['checks', '--worktree', '/repo', '--intent', 'deliver', '--base', base]);
  }
});

it('refuses invalid base refs before building or contacting the host', async () => {
  for (const base of [null, false, '', 'main', 'HEAD~1', 'refs/tags/main', 'refs/heads/', 'refs/heads/a..b', 'refs/heads/bad ref']) {
    await expect(service.checkDevelopRoot('/repo', { host, launchCommand: agents[0].launchCommand, base })).rejects.toThrow(/base/);
  }
  expect(build).not.toHaveBeenCalled();
  expect(runner.run).not.toHaveBeenCalled();
});

it('refuses missing hosts, invalid check replies and unavailable commands without a local retry', async () => {
  await expect(service.adaptiveAgent({ ...select, host: 'unknown' })).rejects.toMatchObject({ status: 409 });
  const check = (intent = 'deliver', launchCommand = 'codedeck-crew run --profile trial') =>
    service.checkDevelopRoot('/repo', { host, intent, launchCommand });
  await expect(check('other')).rejects.toThrow(/intent/);
  await expect(check('deliver', 'node $(x) codedeck-crew run --profile trial')).rejects.toThrow(/launcher/);
  expect(runner.run).not.toHaveBeenCalled();
  runner.run.mockRejectedValueOnce({ code: 1, stdout: JSON.stringify({ refused: 'unreadable', problems: ['missing checks'] }) });
  await expect(check('diagnose')).rejects.toMatchObject({ status: 409, message: 'missing checks' });
  expect(runner.run).toHaveBeenCalledExactlyOnceWith('node', expect.arrayContaining(['checks', '--worktree', '/repo', '--intent', 'diagnose']),
    expect.objectContaining({ input: Buffer.from(portable) }));
  runner.run.mockResolvedValueOnce({ stdout: '{"ready":true,"bootstrap":"yes"}' });
  await expect(check()).rejects.toThrow(/bootstrap/);
  runner.run.mockRejectedValueOnce(new Error('private connection data'));
  await expect(check()).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('private') });
  runner.run.mockRejectedValueOnce({ code: 78, stderr: 'private' });
  await expect(check()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Node.*SQLite.*build-host/i) });
  runner.run.mockRejectedValueOnce({ code: 127, stderr: 'private' });
  await expect(check()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Node.*build-host/i) });
});

it('reads evidence from the pinned host in mixed batches, preserving order, without installing anything', async () => {
  const scopes = [local, remote].map(workflowRunId => ({ workflowRunId, crewRunId: null }));
  const results = await service.quality(scopes);
  expect(results[0].costTurns).toBe(0);
  expect(results[1].costUsd).toBe(2.5);
  expect(runner.run).toHaveBeenCalledTimes(1);
  expect(runner.run.mock.calls[0][1]).not.toContain(program);
  expect(runner.run.mock.calls[0][2].input).toEqual(Buffer.from(portable));
  expect(runner.run.mock.calls[0][1]).toContain(JSON.stringify(scopes[1]));
  runner.run.mockRejectedValue(new Error('private'));
  await expect(service.activity({ workflowRunId: remote, afterSeq: 0, size: 10 })).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('private') });
  expect(runner.run.mock.calls[1][1]).toContain('activity');
});

it('starts a remote developer from CodeDeck without putting the Mac path or program in the terminal', async () => {
  const { agent } = await service.adaptiveAgent(select);
  const managed = { host, launchCommand: agent.launchCommand };
  const one = await service.terminalLaunch(managed);
  const two = await service.terminalLaunch(managed);
  expect(runner.run).not.toHaveBeenCalled();
  expect(one.command).not.toBe(two.command);
  expect(one.command).not.toContain(program);
  expect(one.command).not.toContain(portable);
  expect(one.command).toContain('--profile-data');
  expect(one.command).toMatch(/--policy adaptive-v2 --intent deliver$/);
  expect(one.command.length).toBeLessThan(4096);
  await one.prepare();
  const [exe, args, options] = runner.run.mock.calls[0];
  expect(exe).toBe('tmux');
  expect(args).toEqual(['load-buffer', '-b', expect.stringMatching(/^cd-[a-z0-9-]+$/), '-']);
  expect(options.input).toEqual(Buffer.from(portable));
  expect(one.command).toContain(args[2]);
  await one.release();
  expect(runner.run.mock.calls[1].slice(0, 2)).toEqual(['tmux', ['delete-buffer', '-b', args[2]]]);
  expect(build.mock.calls.filter(call => call[1][1] === 'portable')).toHaveLength(1);
});

it.each(['adaptive-v1', 'adaptive-v2'])('preserves %s when rebuilding a pinned remote diagnostic launch', async pinnedPolicy => {
  const { agent } = await service.adaptiveAgent({ ...select, intent: 'diagnose', pinnedPolicy });
  const suffix = ` --auto-checks --policy ${pinnedPolicy} --intent diagnose`;
  expect(agent.launchCommand.endsWith(suffix)).toBe(true);
  const launch = await service.terminalLaunch({ host, launchCommand: agent.launchCommand });
  expect(launch.command.endsWith(suffix)).toBe(true);
  expect(runner.run).not.toHaveBeenCalled();
});

it('rejects malformed remote launch arguments and invalid module data before any SSH request', async () => {
  const { agent } = await service.adaptiveAgent(select);
  for (const launchCommand of [null, 'other', agents[0].launchCommand, agent.launchCommand.replace('--profile-data ', '--profile-data ?'), agent.launchCommand + ' ; false', agent.launchCommand + ' --brief /tmp/x']) {
    await expect(service.terminalLaunch({ host, launchCommand })).rejects.toThrow(/launcher/i);
  }
  await expect(service.terminalLaunch({ host: 'local', launchCommand: agent.launchCommand })).rejects.toThrow(/remote/i);
  for (const data of [null, '', 'not valid base64', 'YWJj', 'AB==', 'A'.repeat(1048580)]) {
    build.mockImplementationOnce((_node, _args, _options, callback) => callback(null, data, ''));
    await expect(service.terminalLaunch({ host, launchCommand: agent.launchCommand })).rejects.toThrow(/program/i);
  }
  expect(runner.run).not.toHaveBeenCalled();
});

it('never sends an unavailable module or exposes SSH errors on a failed transfer', async () => {
  const { agent } = await service.adaptiveAgent(select);
  const managed = { host, launchCommand: agent.launchCommand };
  build.mockImplementationOnce((_node, _args, _options, callback) => callback(new Error('private')));
  await expect(service.terminalLaunch(managed)).rejects.toThrow(/program/i);
  expect(runner.run).not.toHaveBeenCalled();
  const launch = await service.terminalLaunch(managed);
  runner.run.mockRejectedValueOnce(new Error('private'));
  await expect(launch.prepare()).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('private') });
  runner.run.mockRejectedValueOnce(new Error('private'));
  await expect(launch.release()).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('private') });
});


it('validates the complete launcher before a remote preview and never runs extra shell content', async () => {
  for (const suffix of ['; echo private', ' --profile-data %', ' --auto-checks --policy adaptive-v1 --intent invalid',
    ' --auto-checks --policy adaptive-v2 --intent invalid', ' --auto-checks --policy adaptive-v3 --intent deliver']) {
    await expect(service.checkDevelopRoot('/srv/demo', { host, launchCommand: agents[0].launchCommand + suffix })).rejects.toThrow(/launcher/);
  }
  expect(runner.run).not.toHaveBeenCalled();
  expect(build).not.toHaveBeenCalled();
});
