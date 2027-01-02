/** Client for `/api/crew-settings`. The crew's own package owns the rules; only the shape is checked here. */
import { validateStarterPage } from '../../../shared/crew-starters.mjs';

const URL = '/api/crew-settings';
const REVISION = /^[0-9a-f]{64}$/;
const LIMITS = ['active', 'total', 'minutes', 'turnMinutes', 'turnsPerPiece'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class CrewSettingsApiError extends Error {
  constructor(message, { status, errors = [] }) {
    super(message);
    this.name = 'CrewSettingsApiError';
    this.status = status;
    this.errors = errors;
  }
}

function parseProfile(profile, at) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid crew settings field ${at}.${field}`); };
  guard(isObject(profile), 'profile');
  guard(['fixed', 'self'].includes(profile.staffing), 'staffing');
  guard(Array.isArray(profile.members) && profile.members.length > 0, 'members');
  profile.members.forEach((member, index) => {
    const here = `members[${index}]`;
    guard(isObject(member), here);
    for (const field of ['name', 'provider', 'model']) guard(typeof member[field] === 'string' && member[field] !== '', `${here}.${field}`);
    guard(member.effort === null || (typeof member.effort === 'string' && member.effort !== ''), `${here}.effort`);
    guard(Number.isInteger(member.count), `${here}.count`);
  });
  // A member by its name, or an agent of its own.
  if (isObject(profile.reporter)) {
    for (const field of ['provider', 'model']) guard(typeof profile.reporter[field] === 'string' && profile.reporter[field] !== '', `reporter.${field}`);
    guard(profile.reporter.effort === null || (typeof profile.reporter.effort === 'string' && profile.reporter.effort !== ''), 'reporter.effort');
  } else guard(typeof profile.reporter === 'string' && profile.reporter !== '', 'reporter');
  guard(profile.skipPermissions === true, 'skipPermissions');
  guard(isObject(profile.limits), 'limits');
  for (const field of LIMITS) guard(Number.isInteger(profile.limits[field]), `limits.${field}`);
  guard(profile.limits.tokens === null || Number.isInteger(profile.limits.tokens), 'limits.tokens');
  return profile;
}

export function parseCrewSettings(value) {
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid crew settings field ${field}`); };
  guard(isObject(value), 'settings');
  guard(typeof value.enabled === 'boolean', 'enabled');
  guard(value.revision === null || (typeof value.revision === 'string' && REVISION.test(value.revision)), 'revision');
  guard(Array.isArray(value.providers) && value.providers.length > 0, 'providers');
  value.providers.forEach((provider, index) => {
    guard(isObject(provider) && typeof provider.id === 'string' && provider.id !== '', `providers[${index}].id`);
    guard(Array.isArray(provider.efforts) && provider.efforts.every(effort => typeof effort === 'string' && effort !== ''), `providers[${index}].efforts`);
  });
  for (const field of ['profiles', 'example']) {
    guard(isObject(value[field]), field);
    for (const [name, profile] of Object.entries(value[field])) parseProfile(profile, `${field}.${name}`);
  }
  const { enabled, revision, providers, profiles, example } = value;
  return { enabled, revision, providers, profiles, example };
}

/** The models each CLI offers, by its id: `{ models, problem }`, where `problem` says why there are none. */
export function parseCrewModels(value) {
  const text = one => typeof one === 'string' && one !== '';
  const guard = (condition, field) => { if (!condition) throw new Error(`Invalid crew models field ${field}`); };
  guard(isObject(value) && Array.isArray(value.data), 'data');
  guard(isObject(value.page) && value.page.hasNextPage === false, 'page');
  return new Map(value.data.map((one, index) => {
    const at = `data[${index}]`;
    guard(isObject(one) && text(one.id), `${at}.id`);
    guard(Array.isArray(one.models) && one.models.every(text), `${at}.models`);
    guard(one.models.length > 0 ? one.problem === null : text(one.problem), `${at}.problem`);
    return [one.id, { models: one.models, problem: one.problem }];
  }));
}

/** The agents of one profile as they take turns to start its runs, all on one page. */
export function parseCrewStarters(value) {
  const page = validateStarterPage(value);
  if (page.page.hasNextPage) throw new Error('Invalid crew starters page');
  return page;
}

async function request(parse, url, options) {
  const response = await fetch(url, options);
  let body;
  try {
    body = await response.json();
  } catch (error) {
    throw new CrewSettingsApiError(`The crew settings could not be read (${response.status})`, { status: response.status, cause: error });
  }
  if (!response.ok) {
    throw new CrewSettingsApiError(body.message || `The crew settings request failed (${response.status})`, {
      status: response.status, errors: Array.isArray(body.errors) ? body.errors : [],
    });
  }
  return parse(body);
}

export const readCrewSettings = () => request(parseCrewSettings, URL);
export const readCrewModels = () => request(parseCrewModels, `${URL}/models?size=100`);
export const readCrewStarters = (profile, { signal } = {}) => request(parseCrewStarters, `${URL}/starters?profile=${encodeURIComponent(profile)}&size=100`, { signal });

export function saveCrewSettings({ enabled, profiles, revision }) {
  return request(parseCrewSettings, URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled, profiles, revision }) });
}
