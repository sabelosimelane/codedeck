/** The saved crew profile an adaptive step may use (Phase 2, T2), read through the real crew program. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkAdaptiveProfile, createCrewSettings } from '../crew-settings.js';

const profile = (over = {}) => ({
  staffing: 'self',
  members: [{ name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 1 }],
  reporter: 'builder', skipPermissions: true,
  limits: { active: 2, total: 3, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null },
  ...over,
});
const launcher = { id: 'a1', launchCommand: 'codedeck-crew run --profile trial' };
const single = { id: 'a2', launchCommand: 'command claude --model sonnet' };

let user, file, service;
const store = value => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
const enabled = (over = {}) => ({ version: 1, enabled: true, profiles: { trial: profile(over) } });
const select = (over = {}) => service.adaptiveAgent({ host: 'local', agents: [single, launcher], intent: 'deliver', ...over });
const refused = message => ({ name: 'CrewSettingsError', status: 409, message: expect.stringMatching(message) });

beforeEach(() => {
  user = mkdtempSync(path.join(os.tmpdir(), 'adaptive-profile-'));
  mkdirSync(path.join(user, '.codedeck-crew'));
  file = path.join(user, '.codedeck-crew', 'profiles.json');
  service = createCrewSettings({ env: { HOME: user, PATH: '/usr/bin:/bin' } });
});
afterEach(() => rmSync(user, { recursive: true, force: true }));

describe('the profile of an adaptive step', () => {
  it.each(['deliver', 'diagnose'])('gives the adaptive command and the pinned profile for %s', async intent => {
    store(enabled());
    const { agent, profile: pinned } = await select({ intent });
    expect(agent).toEqual({ ...launcher, launchCommand: `${launcher.launchCommand} --auto-checks --policy adaptive-v2 --intent ${intent}` });
    expect(launcher.launchCommand).toBe('codedeck-crew run --profile trial');
    const saved = (await service.read()).profiles.trial;
    expect(pinned).toEqual({
      name: 'trial',
      revision: createHash('sha256').update(JSON.stringify(saved)).digest('hex'),
      limits: profile().limits,
    });
  });

  it.each(['adaptive-v1', 'adaptive-v2'])('keeps the pinned policy %s for a resumed local run', async pinnedPolicy => {
    store(enabled());
    expect((await select({ pinnedPolicy })).agent.launchCommand).toBe(`${launcher.launchCommand} --auto-checks --policy ${pinnedPolicy} --intent deliver`);
  });

  it.each([undefined, null, 1, 'adaptive-v3', 'adaptive-v2 --intent diagnose'])('rejects an invalid pinned policy %s', async pinnedPolicy => {
    store(enabled());
    await expect(select({ pinnedPolicy })).rejects.toThrow(/policy/i);
  });

  it('changes the revision when the profile changes', async () => {
    store(enabled());
    const before = (await select()).profile.revision;
    const read = await service.read();
    await service.save({ enabled: true, profiles: { trial: profile({ limits: { ...profile().limits, minutes: 90 } }) }, revision: read.revision });
    expect((await select()).profile.revision).not.toBe(before);
  });

  it('pins the profile chosen for one run and launches it', async () => {
    store({ ...enabled(), profiles: { trial: profile(), other: profile({ limits: { ...profile().limits, minutes: 90 } }), pair: profile({ staffing: 'fixed' }) } });
    const chosen = await select({ profile: 'other' });
    expect(chosen.agent.launchCommand).toBe('codedeck-crew run --profile other --auto-checks --policy adaptive-v2 --intent deliver');
    expect(chosen.profile).toMatchObject({ name: 'other', limits: { minutes: 90 } });
    await expect(select({ profile: 'pair' })).rejects.toMatchObject(refused(/pair/));
    await expect(select({ profile: 'missing' })).rejects.toMatchObject(refused(/missing.*Settings → Agents/));
  });

  it('refuses switched off and never switches it on', async () => {
    store({ ...enabled(), enabled: false });
    await expect(select()).rejects.toMatchObject(refused(/switched off.*Settings → Agents/));
    expect((await service.read()).enabled).toBe(false);
  });

  it('refuses a machine with no saved profile', async () => {
    await expect(select()).rejects.toMatchObject(refused(/Save .*profile.*Settings → Agents/));
  });

  it('refuses a profile name that was not saved', async () => {
    store(enabled());
    await expect(select({ agents: [{ id: 'a1', launchCommand: 'codedeck-crew run --profile missing' }] }))
      .rejects.toMatchObject(refused(/--profile .*saved profile/));
  });

  it('refuses no launcher and two launchers', async () => {
    store(enabled());
    for (const agents of [[single], [launcher, { ...launcher, id: 'a3' }]]) {
      await expect(select({ agents })).rejects.toMatchObject(refused(/exactly one .*Settings → Agents/));
    }
  });

  it('refuses fixed staffing and leaves it fixed', async () => {
    store(enabled({ staffing: 'fixed' }));
    await expect(select()).rejects.toMatchObject(refused(/staffing .*self.*trial|trial.*staffing .*self/));
    expect((await service.read()).profiles.trial.staffing).toBe('fixed');
  });

  it('refuses an unconfigured host before selection', async () => {
    store('{');
    await expect(select({ host: 'ops' })).rejects.toMatchObject(refused(/host/i));
  });

  it.each([
    'staffing', 'members', 'limits',
  ])('refuses a profile answered without %s', async field => {
    const partial = profile();
    delete partial[field];
    await expect(answering(partial)).rejects.toMatchObject(refused(new RegExp(field)));
  });

  it.each([
    ['active', 0], ['total', 1], ['minutes', 0], ['turnMinutes', 1.5], ['turnsPerPiece', '8'], ['tokens', 0],
    ['active', undefined], ['total', undefined], ['minutes', undefined], ['turnMinutes', undefined],
    ['turnsPerPiece', undefined], ['tokens', undefined],
  ])('refuses the limit %s = %s', async (field, value) => {
    const limits = { ...profile().limits, [field]: value };
    if (value === undefined) delete limits[field];
    await expect(answering(profile({ limits }))).rejects.toMatchObject(refused(new RegExp(`limits\\.${field}`)));
  });

  it('pins a profile whose reporter is an agent of its own', async () => {
    store(enabled({ reporter: { provider: 'claude', model: 'sonnet', effort: null } }));
    expect((await select()).profile.name).toBe('trial');
  });

  it.each([{ model: '' }, { provider: '' }, { effort: '' }, { effort: undefined }, { name: 'extra' }])('refuses an incomplete reporter of its own (%o)', async change => {
    const reporter = { provider: 'claude', model: 'sonnet', effort: null, ...change };
    expect(() => checkAdaptiveProfile('trial', profile({ reporter }))).toThrow(/reporter/);
  });

  it('accepts a token limit', async () => {
    const limits = { ...profile().limits, tokens: 200000 };
    expect((await answering(profile({ limits }))).profile.limits).toEqual(limits);
  });

  it.each([
    [null, /selection/], [{ agents: [], intent: 'deliver' }, /host/],
    [{ host: 'local', intent: 'deliver' }, /agents/], [{ host: 'local', agents: [null], intent: 'deliver' }, /agents\[0\]/],
    [{ host: 'local', agents: [], intent: 'ship' }, /intent/],
  ])('rejects invalid selection input %#', async (input, message) => {
    await expect(service.adaptiveAgent(input)).rejects.toThrow(message);
  });
});

/** The real program refuses these profiles when saving, so a stand-in answers them. */
function answering(saved) {
  const program = path.join(user, 'program.mjs');
  const reply = { enabled: true, profiles: { trial: saved }, example: {}, revision: 'a'.repeat(64), providers: [{ id: 'claude', efforts: [] }] };
  writeFileSync(program, `console.log(${JSON.stringify(JSON.stringify(reply))});`);
  return createCrewSettings({ program }).adaptiveAgent({ host: 'local', agents: [launcher], intent: 'deliver' });
}
