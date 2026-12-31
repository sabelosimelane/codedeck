import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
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
let home, service, runner, resolveHostTools, lookup;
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
  service = createCrewSettings({ env: { HOME: home, PATH: '/usr/bin:/bin' }, resolveHostTools, workflowRun: lookup });
});
afterEach(() => rmSync(home, { recursive: true }));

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
  expect(agent.launchCommand).toBe(ordinary.launchCommand + ' --policy adaptive-v1 --intent deliver');
  expect(ordinary.launchCommand).toContain('node "' + program + '" run --profile trial --profile-data ');
  const data = ordinary.launchCommand.split('--profile-data ')[1].split(' ')[0];
  expect(JSON.parse(inflateRawSync(Buffer.from(data, 'base64url')))).toEqual(profile);
  expect(pinned.limits).toEqual(profile.limits);
  expect(service.isCrewLaunch(agent.launchCommand)).toBe(true);
  runner.run.mockResolvedValueOnce({ stdout: JSON.stringify({ ready: true, bootstrap: true }) });
  await service.checkDevelopRoot('/srv/docs', { host, intent: 'deliver', launchCommand: agent.launchCommand });
  expect(runner.run).toHaveBeenCalledExactlyOnceWith('node', [program, 'checks', '--worktree', '/srv/docs', '--intent', 'deliver'], expect.any(Object));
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
  expect(runner.run).toHaveBeenCalledExactlyOnceWith('codedeck-crew', ['checks', '--worktree', '/repo', '--intent', 'diagnose'], expect.any(Object));
  runner.run.mockResolvedValueOnce({ stdout: '{"ready":true,"bootstrap":"yes"}' });
  await expect(check()).rejects.toThrow(/bootstrap/);
  runner.run.mockRejectedValueOnce(new Error('private connection data'));
  await expect(check()).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('private') });
  runner.run.mockRejectedValueOnce({ code: 127, stderr: 'private' });
  await expect(check()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/launcher.*build-host/i) });
});

it('reads evidence from the pinned host in mixed batches, preserving order, without installing anything', async () => {
  const scopes = [local, remote].map(workflowRunId => ({ workflowRunId, crewRunId: null }));
  const results = await service.quality(scopes);
  expect(results[0].costTurns).toBe(0);
  expect(results[1].costUsd).toBe(2.5);
  expect(runner.run).toHaveBeenCalledTimes(1);
  expect(runner.run.mock.calls[0][1]).toContain(program);
  expect(runner.run.mock.calls[0][1]).toContain(JSON.stringify(scopes[1]));
  runner.run.mockRejectedValue(new Error('private'));
  await expect(service.activity({ workflowRunId: remote, afterSeq: 0, size: 10 })).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('private') });
  expect(runner.run.mock.calls[1][1]).toContain('activity');
});
