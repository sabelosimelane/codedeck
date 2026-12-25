/**
 * The owner's settings as a program reads and changes them (Spec §5.3): whether crews are switched
 * on, and the profiles. They are the whole of `profiles.json`; this package is the only one that
 * knows its rules, so whoever shows them to the owner asks `codedeck-crew settings`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { adapterOf, PROVIDERS } from './adapters/index.js';
import { ProblemsError } from './errors.js';
import { absolute, isObject } from './guard.js';
import { EXAMPLE, parseProfiles, PROFILES_FILE, validateProfiles } from './profiles.js';

const FIELDS = ['enabled', 'profiles', 'revision'];
const REVISION = /^[0-9a-f]{64}$/;
const HEADING = 'the settings were not saved';

/** Someone else changed the file since these settings were read. */
export class ChangedError extends Error {
  constructor() {
    super('the settings were changed since they were read: read them again');
    this.name = 'ChangedError';
  }
}

function sourceOf(home) {
  absolute(home, 'settings: home');
  try {
    return readFileSync(path.join(home, PROFILES_FILE), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

const revisionOf = source => (source === null ? null : createHash('sha256').update(source).digest('hex'));

export function readSettings(home) {
  const source = sourceOf(home);
  // A file from before the switch says nothing about it, and its crews are on.
  const { enabled = true, profiles } = source === null ? { profiles: {} } : parseProfiles(source, path.join(home, PROFILES_FILE));
  return {
    enabled, profiles, revision: revisionOf(source), example: EXAMPLE.profiles,
    providers: PROVIDERS.map(id => ({ id, efforts: [...adapterOf(id).efforts] })),
  };
}

/** Asked once, when a crew starts. One that is at work goes on, its later rounds included. */
export function demandSwitchedOn(home) {
  if (!readSettings(home).enabled) throw new Error('crews are switched off: switch them on in CodeDeck under Settings → Agents');
}

/** Replaces both, when `revision` is still that of the file. Returns the settings as they are now. */
export function saveSettings(home, value) {
  const source = sourceOf(home);
  if (!isObject(value)) throw new ProblemsError(HEADING, ['settings: must be an object']);
  const problems = Object.keys(value).filter(key => !FIELDS.includes(key)).map(key => `${key}: unknown field`);
  if (typeof value.enabled !== 'boolean') problems.push('enabled: must be true or false');
  if (value.revision !== null && !(typeof value.revision === 'string' && REVISION.test(value.revision))) {
    problems.push('revision: must be the one the settings were read with, or null when there was no file');
  }
  const next = { version: 1, enabled: value.enabled, profiles: value.profiles };
  try {
    validateProfiles({ version: 1, profiles: value.profiles });
  } catch (error) {
    if (!(error instanceof ProblemsError)) throw error;
    problems.push(...error.problems);
  }
  if (problems.length > 0) throw new ProblemsError(HEADING, problems);
  if (value.revision !== revisionOf(source)) throw new ChangedError();

  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  // Put in place in one step, so that a crew starting now reads the old file or the new one.
  const temporary = path.join(home, `.${PROFILES_FILE}.${randomUUID()}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path.join(home, PROFILES_FILE));
  } finally {
    rmSync(temporary, { force: true });
  }
  return readSettings(home);
}

/** `codedeck-crew settings`: what to print, and whether it succeeded. A refusal is told as data. */
export function settingsReply(home, input) {
  const refusal = (refused, problems) => ({ ok: false, reply: { refused, problems } });
  if (input === null) {
    try {
      return { ok: true, reply: readSettings(home) };
    } catch (error) {
      return refusal('unreadable', error.problems ?? [error.message]);
    }
  }
  let value;
  try {
    value = JSON.parse(input);
  } catch (error) {
    return refusal('invalid', [`settings: is not JSON: ${error.message}`]);
  }
  try {
    return { ok: true, reply: saveSettings(home, value) };
  } catch (error) {
    if (error instanceof ProblemsError) return refusal('invalid', error.problems);
    if (error instanceof ChangedError) return refusal('changed', [error.message]);
    throw error;
  }
}
