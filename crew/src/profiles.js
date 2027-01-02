/** Machine-wide profiles. Only the first import reads the legacy profiles.json. */
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { openDatabase } from './board/db.js';
import path from 'node:path';
import { adapterOf, PROVIDERS } from './adapters/index.js';
import { ProblemsError } from './errors.js';
import { MODEL, absolute, demand, isObject, text } from './guard.js';

export const REVISION = /^[0-9a-f]{64}$/;
export const PROFILES_FILE = 'profiles.json';
const NAME = /^[a-z0-9-]{1,32}$/;
export { MODEL };
const FIELDS = ['staffing', 'members', 'reporter', 'skipPermissions', 'limits'];
const MEMBER_FIELDS = ['name', 'provider', 'model', 'effort', 'count'];
const REPORTER_FIELDS = ['provider', 'model', 'effort'];

/** Resolve the reporter's member configuration from either a member name string or an explicit { provider, model, effort } object. */
export function reporterConfigOf(profile) {
  if (typeof profile.reporter === 'string') return profile.members.find(one => one.name === profile.reporter);
  return { name: 'reporter', ...profile.reporter, count: 1 };
}
const NO_SKIP = 'must be true: a member runs without a terminal and cannot ask for permission, so its CLI runs with its skip-permissions flag, '
  + 'which gives it your own access to this machine';

export const EXAMPLE = {
  version: 1,
  profiles: {
    standard: {
      staffing: 'fixed',
      members: [
        { name: 'builder', provider: 'claude', model: 'opus', effort: 'high', count: 2 },
        { name: 'second', provider: 'codex', model: 'gpt-6-sol', effort: 'medium', count: 1 },
      ],
      reporter: 'builder',
      skipPermissions: true,
      limits: { active: 3, total: 3, minutes: 240, turnMinutes: 45, turnsPerPiece: 8, tokens: null },
    },
  },
};

/** The problems of one profile, each with its path in the file below `at`. */
export function profileProblems(profile, at = 'profile') {
  const problems = [];
  const bad = (field, what) => { problems.push(`${field}: ${what}`); };
  if (!isObject(profile)) return [`${at}: must be an object`];
  const unknown = (object, prefix, known) => {
    for (const key of Object.keys(object)) if (!known.includes(key)) bad(`${prefix}.${key}`, 'unknown field');
  };
  const whole = (value, field, least, most) => {
    if (!Number.isInteger(value) || value < least || value > most) bad(field, `must be a whole number from ${least} to ${most}`);
  };

  unknown(profile, at, FIELDS);
  if (!['fixed', 'self'].includes(profile.staffing)) bad(`${at}.staffing`, 'must be fixed or self');

  const names = [];
  if (!Array.isArray(profile.members) || profile.members.length === 0) bad(`${at}.members`, 'must be a list of at least one member');
  else {
    profile.members.forEach((member, index) => {
      const here = `${at}.members[${index}]`;
      if (!isObject(member)) { bad(here, 'must be an object'); return; }
      unknown(member, here, MEMBER_FIELDS);
      if (typeof member.name !== 'string' || !NAME.test(member.name)) bad(`${here}.name`, 'must be 1 to 32 of a-z, 0-9 and -');
      else if (names.includes(member.name)) bad(`${here}.name`, 'is used twice');
      names.push(member.name);
      const known = PROVIDERS.includes(member.provider);
      if (!known) bad(`${here}.provider`, `must be one of ${PROVIDERS.join(', ')}`);
      if (typeof member.model !== 'string' || !MODEL.test(member.model)) bad(`${here}.model`, `must match ${MODEL.source}`);
      if (member.effort === undefined) bad(`${here}.effort`, 'is required: an effort or null');
      else if (member.effort !== null && known && !adapterOf(member.provider).efforts.includes(member.effort)) {
        bad(`${here}.effort`, `must be null or one of ${adapterOf(member.provider).efforts.join(', ')}`);
      }
      whole(member.count, `${here}.count`, 1, 8);
    });
  }
  if (isObject(profile.reporter)) {
    const rep = profile.reporter;
    const here = `${at}.reporter`;
    unknown(rep, here, REPORTER_FIELDS);
    const known = PROVIDERS.includes(rep.provider);
    if (!known) bad(`${here}.provider`, `must be one of ${PROVIDERS.join(', ')}`);
    if (typeof rep.model !== 'string' || !MODEL.test(rep.model)) bad(`${here}.model`, `must match ${MODEL.source}`);
    if (rep.effort === undefined) bad(`${here}.effort`, 'is required: an effort or null');
    else if (rep.effort !== null && known && !adapterOf(rep.provider).efforts.includes(rep.effort)) {
      bad(`${here}.effort`, `must be null or one of ${adapterOf(rep.provider).efforts.join(', ')}`);
    }
  } else if (!names.includes(profile.reporter)) {
    bad(`${at}.reporter`, 'must be the name of one entry of members or an object with provider, model and effort');
  }
  if (profile.skipPermissions !== true) bad(`${at}.skipPermissions`, NO_SKIP);

  if (!isObject(profile.limits)) bad(`${at}.limits`, 'must be an object');
  else {
    const limits = profile.limits;
    const here = `${at}.limits`;
    unknown(limits, here, ['active', 'total', 'minutes', 'turnMinutes', 'turnsPerPiece', 'tokens']);
    whole(limits.active, `${here}.active`, 1, 8);
    whole(limits.total, `${here}.total`, Number.isInteger(limits.active) ? limits.active : 1, 32);
    whole(limits.minutes, `${here}.minutes`, 10, 1440);
    whole(limits.turnMinutes, `${here}.turnMinutes`, 5, 180);
    whole(limits.turnsPerPiece, `${here}.turnsPerPiece`, 1, 30);
    if (limits.tokens !== null && !(Number.isSafeInteger(limits.tokens) && limits.tokens >= 100_000)) {
      bad(`${here}.tokens`, 'must be a whole number of at least 100000, or null for no limit');
    }
  }
  return problems;
}

/** The profiles of a parsed file, by name. Every problem is reported at once. */
export function validateProfiles(value, source = PROFILES_FILE) {
  const problems = [];
  if (!isObject(value)) throw new ProblemsError(`${source} is not valid`, [`${source}: must be an object`]);
  for (const key of Object.keys(value)) if (!['version', 'enabled', 'profiles'].includes(key)) problems.push(`${key}: unknown field`);
  if (value.version !== 1) problems.push('version: must be 1');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') problems.push('enabled: must be true or false');
  if (!isObject(value.profiles) || Object.keys(value.profiles).length === 0) problems.push('profiles: must be an object with at least one profile');
  else {
    for (const [name, profile] of Object.entries(value.profiles)) {
      if (!NAME.test(name)) problems.push(`profiles.${name}: a name is 1 to 32 of a-z, 0-9 and -`);
      problems.push(...profileProblems(profile, `profiles.${name}`));
    }
  }
  if (problems.length > 0) throw new ProblemsError(`${source} is not valid`, problems);
  return value.profiles;
}

/** The checked content of the file: `enabled` as it stands there, and `profiles`. */
export function parseProfiles(source, file) {
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error(`${file} is not JSON`);
  }
  return { enabled: value?.enabled, profiles: validateProfiles(value, file) };
}

function persist(db, enabled, profiles) {
  const revision = randomBytes(32).toString('hex');
  const source = JSON.stringify({ version: 1, enabled, profiles });
  db.prepare(`INSERT INTO crew_settings (id, settings, revision) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET settings = excluded.settings, revision = excluded.revision`).run(source, revision);
  return { enabled, profiles, revision };
}

function current(db, legacy) {
  const row = db.prepare('SELECT id, settings, revision FROM crew_settings').get();
  if (row) {
    const at = 'crew.db: crew_settings row 1';
    demand(row.id === 1, `${at}: id must be 1`);
    demand(typeof row.revision === 'string' && REVISION.test(row.revision), `${at}: invalid revision`);
    const parsed = parseProfiles(text(row.settings, `${at}: settings`), at);
    demand(typeof parsed.enabled === 'boolean', `${at}: enabled must be true or false`);
    return { ...parsed, revision: row.revision };
  }

  let source;
  try {
    source = readFileSync(legacy, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
  // Legacy files created before the switch existed always allowed crews.
  const { enabled = true, profiles } = parseProfiles(source, legacy);
  return persist(db, enabled, profiles);
}

/** Import, check the revision and write under the same SQLite writer lock.
 * A rejected replacement still commits a successful one-time import. */
export function profileSettings(home, replacement) {
  absolute(home, 'settings: home');
  const database = path.join(home, 'crew.db');
  const legacy = path.join(home, PROFILES_FILE);
  if (replacement === undefined && !statSync(database, { throwIfNoEntry: false }) && !statSync(legacy, { throwIfNoEntry: false })) return null;
  const db = openDatabase(database);
  try {
    return db.transaction(() => {
      const saved = current(db, legacy);
      if (replacement === undefined) return saved;
      if ((saved?.revision ?? null) !== replacement.revision) return null;
      return persist(db, replacement.enabled, replacement.profiles);
    }).immediate();
  } finally {
    db.close();
  }
}

export function loadProfile(home, name) {
  absolute(home, 'loadProfile: home');
  text(name, 'the name of the profile');
  const saved = profileSettings(home);
  if (!saved) throw new Error('there are no Crew settings: `codedeck-crew init-profile` writes an example');
  if (!Object.hasOwn(saved.profiles, name)) throw new Error(`there is no profile ${JSON.stringify(name)} in crew.db: it has ${Object.keys(saved.profiles).join(', ')}`);
  return saved.profiles[name];
}

/** Initialize the global settings only if neither the database nor a legacy import has them. */
export function writeExample(home) {
  absolute(home, 'writeExample: home');
  const created = profileSettings(home, { enabled: true, profiles: EXAMPLE.profiles, revision: null });
  if (!created) throw new Error('the Crew configuration is already there, and it is not replaced');
  return path.join(home, 'crew.db');
}
