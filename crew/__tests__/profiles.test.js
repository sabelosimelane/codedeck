import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProfile, validateProfiles } from '../src/profiles.js';
import { profile } from '../test-support/profile.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

const bin = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));
const file = (changes = {}) => ({ version: 1, profiles: { standard: { ...profile(), ...changes } } });
const member = changes => file({ members: [{ ...profile().members[0], ...changes }] });
const limit = changes => file({ limits: { ...profile().limits, ...changes } });
const problemsOf = value => {
  try {
    validateProfiles(value);
  } catch (error) {
    return error.problems.join('\n');
  }
  return '';
};

describe('profiles.json', () => {
  it('accepts a full file and returns its profiles', () => {
    expect(validateProfiles(file()).standard).toEqual(profile());
    expect(validateProfiles(limit({ tokens: 100000 })).standard.limits.tokens).toBe(100000);
    expect(validateProfiles(member({ effort: null })).standard.members[0].effort).toBeNull();
  });

  it.each(['staffing', 'members', 'reporter', 'skipPermissions', 'limits'])('refuses a profile without %s', field => {
    const value = file();
    delete value.profiles.standard[field];
    expect(problemsOf(value)).toContain(`profiles.standard.${field}:`);
  });

  it.each(['name', 'provider', 'model', 'effort', 'count'])('refuses a member without %s', field => {
    const value = member({});
    delete value.profiles.standard.members[0][field];
    expect(problemsOf(value)).toContain(`profiles.standard.members[0].${field}:`);
  });

  it.each(['active', 'total', 'minutes', 'turnMinutes', 'turnsPerPiece', 'tokens'])('refuses limits without %s', field => {
    const value = limit({});
    delete value.profiles.standard.limits[field];
    expect(problemsOf(value)).toContain(`profiles.standard.limits.${field}:`);
  });

  it.each([
    ['version', { ...file(), version: 2 }],
    ['profiles', { version: 1, profiles: {} }],
    ['profiles.A b', { version: 1, profiles: { 'A b': profile() } }],
    ['extra', { ...file(), extra: 1 }],
    ['profiles.standard.extra', file({ extra: 1 })],
    ['profiles.standard.staffing', file({ staffing: 'lead' })],
    ['profiles.standard.members', file({ members: [] })],
    ['profiles.standard.members[0].name', member({ name: 'Builder' })],
    ['profiles.standard.members[0].name', member({ name: 'a'.repeat(33) })],
    ['profiles.standard.members[1].name', file({ members: [profile().members[0], profile().members[0]] })],
    ['profiles.standard.members[0].provider', member({ provider: 'aider' })],
    ['profiles.standard.members[0].model', member({ model: '-opus' })],
    ['profiles.standard.members[0].model', member({ model: 'm'.repeat(129) })],
    ['profiles.standard.members[0].effort', member({ effort: 'huge' })],
    ['profiles.standard.members[0].effort', member({ provider: 'codex', effort: 'max' })],
    ['profiles.standard.members[0].count', member({ count: 0 })],
    ['profiles.standard.members[0].count', member({ count: 9 })],
    ['profiles.standard.members[0].extra', member({ extra: 1 })],
    ['profiles.standard.reporter', file({ reporter: 'nobody' })],
    ['profiles.standard.skipPermissions', file({ skipPermissions: 'yes' })],
    ['profiles.standard.limits.extra', limit({ extra: 1 })],
    ['profiles.standard.limits.active', limit({ active: 0 })],
    ['profiles.standard.limits.active', limit({ active: 9, total: 10 })],
    ['profiles.standard.limits.total', limit({ total: 1 })],
    ['profiles.standard.limits.total', limit({ total: 33 })],
    ['profiles.standard.limits.minutes', limit({ minutes: 9 })],
    ['profiles.standard.limits.minutes', limit({ minutes: 1441 })],
    ['profiles.standard.limits.turnMinutes', limit({ turnMinutes: 4 })],
    ['profiles.standard.limits.turnMinutes', limit({ turnMinutes: 181 })],
    ['profiles.standard.limits.turnsPerPiece', limit({ turnsPerPiece: 0 })],
    ['profiles.standard.limits.turnsPerPiece', limit({ turnsPerPiece: 31 })],
    ['profiles.standard.limits.tokens', limit({ tokens: 99999 })],
    ['profiles.standard.limits.tokens', limit({ tokens: '1' })],
  ])('refuses a bad %s by its path', (at, value) => {
    expect(problemsOf(value)).toContain(`${at}:`);
  });

  it('refuses skipPermissions false with the reason, and reports all problems together', () => {
    const found = problemsOf(file({ skipPermissions: false, staffing: 'x' }));
    expect(found).toMatch(/profiles\.standard\.skipPermissions: .*cannot ask for permission.*your own access/);
    expect(found).toContain('profiles.standard.staffing:');
  });

  it('accepts a dedicated reporter object config with provider, model and effort', async () => {
    const { reporterConfigOf } = await import('../src/profiles.js');
    const custom = { provider: 'claude', model: 'sonnet', effort: 'low' };
    const validated = validateProfiles(file({ reporter: custom })).standard;
    expect(validated.reporter).toEqual(custom);
    expect(reporterConfigOf(validated)).toEqual({ name: 'reporter', ...custom, count: 1 });
    expect(problemsOf(file({ reporter: { provider: 'aider', model: 'sonnet', effort: 'low' } }))).toContain('profiles.standard.reporter.provider:');
    expect(problemsOf(file({ reporter: { provider: 'claude', model: 'sonnet', effort: 'huge' } }))).toContain('profiles.standard.reporter.effort:');
  });
});

describe('loading a profile and init-profile', () => {
  let folder, home, env;
  beforeEach(() => {
    folder = temporaryFolder();
    home = path.join(folder.root, 'user', '.codedeck-crew');
    env = { ...process.env, HOME: path.join(folder.root, 'user') };
  });
  afterEach(() => folder.remove());
  const run = args => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8' });

  it('init-profile writes the example, private, and prints the launch line', () => {
    const done = run(['init-profile']);
    expect(done.stderr).toBe('');
    const written = path.join(home, 'crew.db');
    expect(existsSync(path.join(home, 'profiles.json'))).toBe(false);
    expect(done.stdout).toContain(written);
    expect(run(['init-profile']).stderr).toMatch(/already there/);
    expect(statSync(written).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(loadProfile(home, 'standard').limits).toEqual({ active: 3, total: 3, minutes: 240, turnMinutes: 45, turnsPerPiece: 8, tokens: null });
    expect(done.stdout).toContain(`node ${bin} run --profile standard`);
  });

  it('init-profile replaces nothing', () => {
    writeFiles(home, { 'profiles.json': 'mine' });
    const done = run(['init-profile']);
    expect(done.status).toBe(1);
    expect(done.stderr).toMatch(/not JSON/);
    expect(readFileSync(path.join(home, 'profiles.json'), 'utf8')).toBe('mine');
  });

  it('names what is missing', () => {
    expect(() => loadProfile(home, 'standard')).toThrow(/init-profile/);
    writeFiles(home, { 'profiles.json': JSON.stringify(file()) });
    expect(() => loadProfile(home, 'fast')).toThrow(/no profile "fast".*standard/);
    writeFileSync(path.join(home, 'profiles.json'), '{');
    expect(loadProfile(home, 'standard')).toEqual(profile());
  });
});
