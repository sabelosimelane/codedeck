/** The owner's global switch and profiles, exposed through `codedeck-crew settings`. */
import { adapterOf, PROVIDERS } from './adapters/index.js';
import { ProblemsError } from './errors.js';
import { isObject } from './guard.js';
import { EXAMPLE, profileSettings, REVISION, validateProfiles } from './profiles.js';

const FIELDS = ['enabled', 'profiles', 'revision'];
const HEADING = 'the settings were not saved';

/** Someone else changed the settings since these settings were read. */
export class ChangedError extends Error {
  constructor() {
    super('the settings were changed since they were read: read them again');
    this.name = 'ChangedError';
  }
}

function present({ enabled, profiles, revision }) {
  return {
    enabled, profiles, revision, example: EXAMPLE.profiles,
    providers: PROVIDERS.map(id => ({ id, efforts: [...adapterOf(id).efforts] })),
  };
}

export function readSettings(home) {
  return present(profileSettings(home) ?? { enabled: true, profiles: {}, revision: null });
}

/** Asked once, when a crew starts. One that is at work goes on, its later rounds included. */
export function demandSwitchedOn(home) {
  if (!readSettings(home).enabled) throw new Error('crews are switched off: switch them on in CodeDeck under Settings → Agents');
}

/** Replaces both, when `revision` is still current. Returns the settings as they are now. */
export function saveSettings(home, value) {
  if (!isObject(value)) throw new ProblemsError(HEADING, ['settings: must be an object']);
  const problems = Object.keys(value).filter(key => !FIELDS.includes(key)).map(key => `${key}: unknown field`);
  if (typeof value.enabled !== 'boolean') problems.push('enabled: must be true or false');
  if (value.revision !== null && !(typeof value.revision === 'string' && REVISION.test(value.revision))) {
    problems.push('revision: must be the one the settings were read with, or null when no settings were saved');
  }
  try {
    validateProfiles({ version: 1, profiles: value.profiles });
  } catch (error) {
    if (!(error instanceof ProblemsError)) throw error;
    problems.push(...error.problems);
  }
  if (problems.length > 0) throw new ProblemsError(HEADING, problems);
  const saved = profileSettings(home, value);
  if (!saved) throw new ChangedError();
  return present(saved);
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
