import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/board/db.js';
import { openCrew } from '../src/crew.js';
import { loadProfile, validateProfiles } from '../src/profiles.js';
import { demandSwitchedOn, readSettings, saveSettings } from '../src/settings.js';
import { profile } from '../test-support/profile.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

const bin = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));
let folder, home, file;
beforeEach(() => {
  folder = temporaryFolder();
  home = path.join(folder.root, 'user', '.codedeck-crew');
  file = path.join(home, 'profiles.json');
});
afterEach(() => folder.remove());

const store = (more = {}) => writeFiles(home, { 'profiles.json': JSON.stringify({ version: 1, profiles: { standard: profile() }, ...more }) });
const database = query => {
  const db = openDatabase(path.join(home, 'crew.db'));
  try { return query(db); } finally { db.close(); }
};
const stored = () => database(db => JSON.parse(db.prepare('SELECT settings FROM crew_settings').pluck().get()));
const change = (more = {}) => ({ enabled: true, profiles: { standard: profile() }, revision: readSettings(home).revision, ...more });

describe('the settings of a crew', () => {
  it('imports a legacy file once, preserving its original contents and its old default', () => {
    store();
    expect(readSettings(home)).toMatchObject({ enabled: true, profiles: { standard: profile() }, revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.parse(readFileSync(file, 'utf8')).enabled).toBeUndefined();
    store({ enabled: false });
    expect(readSettings(home).enabled).toBe(true);
    expect(stored().enabled).toBe(true);
    expect(() => validateProfiles({ version: 1, enabled: 'no', profiles: { standard: profile() } })).toThrow(/enabled: must be true or false/);
  });

  it('name the providers a member can have, with their efforts', () => {
    store();
    const { providers } = readSettings(home);
    expect(providers.map(one => one.id)).toEqual(['claude', 'codex', 'opencode', 'agy', 'cursor', 'grok']);
    for (const one of providers) {
      if (one.id === 'cursor') expect(one.efforts).toEqual([]);
      else expect(one.efforts).toContain('high');
    }
  });

  it('round-trips both new CLIs in a self-staffed profile, including reporter selection', () => {
    const members = [
      { name: 'first', provider: 'agy', model: 'gemini-4-neon-medium', effort: 'medium', count: 1 },
      { name: 'second', provider: 'cursor', model: 'auto', effort: null, count: 1 },
    ];
    const team = profile({ staffing: 'self', members, reporter: 'second' });
    saveSettings(home, change({ profiles: { team } }));
    expect(loadProfile(home, 'team')).toEqual(team);
    members[1].effort = 'high';
    expect(() => validateProfiles({ version: 1, profiles: { team } })).toThrow(/effort/);
  });

  it('without a file have no profile and offer the example to start from', () => {
    const found = readSettings(home);
    expect(found).toMatchObject({ enabled: true, profiles: {}, revision: null });
    expect(() => validateProfiles({ version: 1, profiles: found.example })).not.toThrow();
    expect(existsSync(home)).toBe(false);
  });

  it('are saved whole and private, and give the next revision', () => {
    store();
    const limits = { ...profile().limits, active: 1, total: 1 };
    const saved = saveSettings(home, change({ profiles: { standard: profile({ limits }) } }));
    expect(saved).toEqual(readSettings(home));
    expect(stored()).toEqual({ version: 1, enabled: true, profiles: { standard: profile({ limits }) } });
    expect(loadProfile(home, 'standard').limits).toEqual(limits);
    expect(statSync(path.join(home, 'crew.db')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, profiles: { standard: profile() } });
    expect(database(db => db.prepare('SELECT COUNT(*) FROM crew_settings').pluck().get())).toBe(1);
  });

  it('are created by the first save', () => {
    saveSettings(home, change());
    expect(stored().profiles.standard).toEqual(profile());
    expect(readdirSync(home)).toEqual(['crew.db']);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  it('are not saved over a change made since they were read', () => {
    store();
    const mine = change({ enabled: false });
    const before = saveSettings(home, change({ profiles: { standard: profile(), other: profile() } }));
    expect(() => saveSettings(home, mine)).toThrow(expect.objectContaining({ name: 'ChangedError' }));
    expect(readSettings(home)).toEqual(before);
  });

  it.each([
    ['enabled', { enabled: undefined }, 'enabled:'],
    ['enabled', { enabled: 'yes' }, 'enabled:'],
    ['profiles', { profiles: undefined }, 'profiles:'],
    ['profiles', { profiles: { standard: profile({ limits: { ...profile().limits, active: 9 } }) } }, 'profiles.standard.limits.active:'],
    ['revision', { revision: undefined }, 'revision:'],
    ['revision', { revision: 7 }, 'revision:'],
    ['another field', { extra: 1 }, 'extra:'],
  ])('are refused with a bad %s, and nothing is written', (_what, more, at) => {
    store();
    const before = readSettings(home);
    expect(() => saveSettings(home, change(more))).toThrow(at);
    expect(readSettings(home)).toEqual(before);
  });

  it('refuses stale revisions even after the same values are restored', () => {
    const initial = saveSettings(home, change());
    saveSettings(home, change({ enabled: false }));
    saveSettings(home, change());
    expect(() => saveSettings(home, change({ revision: initial.revision }))).toThrow(/changed/);
  });

  it('validates a legacy file before import and never overwrites it', () => {
    store({ enabled: null });
    expect(() => readSettings(home)).toThrow(/enabled/);
    expect(database(db => db.prepare('SELECT COUNT(*) FROM crew_settings').pluck().get())).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).enabled).toBeNull();
    store({ enabled: false });
    expect(readSettings(home).enabled).toBe(false);
  });

  it.each([
    ['id', 2, /id/],
    ['revision', 'bad', /revision/],
    ['revision', null, /revision/],
    ['settings', null, /settings/],
    ['settings', 'not-json', /not JSON/],
    ['settings', JSON.stringify({ version: 1, profiles: { standard: profile() } }), /enabled/],
    ['settings', JSON.stringify({ enabled: true, profiles: { standard: profile() } }), /version/],
    ['settings', JSON.stringify({ version: 1, enabled: true, profiles: {} }), /profiles/],
    ['settings', JSON.stringify({ version: 1, enabled: false, profiles: { standard: profile({ reporter: null }) } }), /reporter/],
  ])('rejects a corrupt %s on every read and save even with a valid legacy file %#', (field, value, error) => {
    store();
    const next = change();
    database(db => {
      db.pragma('ignore_check_constraints = ON');
      db.prepare(`UPDATE crew_settings SET ${field} = ?`).run(value);
    });
    expect(() => readSettings(home)).toThrow(error);
    expect(() => loadProfile(home, 'standard')).toThrow(error);
    expect(() => saveSettings(home, next)).toThrow(error);
  });

  it('that are not an object are refused', () => {
    for (const value of [null, [], 'x']) expect(() => saveSettings(home, value)).toThrow(/must be an object/);
  });
});

describe('a crew that is switched off', () => {
  it('does not start, and says where to switch it on', async () => {
    store();
    expect(() => demandSwitchedOn(home)).not.toThrow();
    saveSettings(home, change({ enabled: false }));
    expect(() => demandSwitchedOn(home)).toThrow(/switched off.*Settings → Agents/);
    await expect(openCrew({ worktree: folder.root, home, profileName: 'standard', print: () => {} })).rejects.toThrow(/switched off/);
  });

  // An edit counts from the next round, and a crew at work must be able to take its next one.
  it('is only asked about at the start: the profile of a round is still read', () => {
    store({ enabled: false });
    expect(loadProfile(home, 'standard')).toEqual(profile());
  });
});

describe('codedeck-crew settings', () => {
  const run = (args, input) => spawnSync(process.execPath, [bin, 'settings', ...args], {
    env: { ...process.env, HOME: path.join(folder.root, 'user') }, encoding: 'utf8', input,
  });

  it('prints them, and saves what it is given', () => {
    store();
    const read = run([]);
    expect({ status: read.status, stderr: read.stderr }).toEqual({ status: 0, stderr: '' });
    expect(JSON.parse(read.stdout)).toEqual(readSettings(home));
    const saved = run(['--save'], JSON.stringify(change({ enabled: false })));
    expect(saved.status).toBe(0);
    expect(JSON.parse(saved.stdout)).toEqual(readSettings(home));
    expect(stored().enabled).toBe(false);
  });

  it('says what is wrong in a form a program can read', () => {
    store();
    const refused = run(['--save'], JSON.stringify(change({ enabled: 'x', profiles: {} })));
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout)).toEqual({ refused: 'invalid', problems: [expect.stringMatching(/^enabled: /), expect.stringMatching(/^profiles: /)] });
    const late = run(['--save'], JSON.stringify(change({ revision: 'a'.repeat(64) })));
    expect(late.status).toBe(1);
    expect(JSON.parse(late.stdout)).toEqual({ refused: 'changed', problems: [expect.any(String)] });
    database(db => db.prepare('UPDATE crew_settings SET settings = ?').run('{'));
    const broken = run([]);
    expect(broken.status).toBe(1);
    expect(JSON.parse(broken.stdout)).toEqual({ refused: 'unreadable', problems: [expect.stringMatching(/not JSON/)] });
  });

  it('refuses input that is not JSON, and an unknown option', () => {
    store();
    expect(JSON.parse(run(['--save'], '{').stdout)).toMatchObject({ refused: 'invalid' });
    const unknown = run(['--all']);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/unknown option/);
  });
});
