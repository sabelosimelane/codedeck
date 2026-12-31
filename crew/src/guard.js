/** Guards for values that enter from outside. Messages name the field, never the value. */
import path from 'node:path';

export function demand(condition, message) {
  if (!condition) throw new TypeError(message);
}

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Crew runs independently of the host. Validate its plugin names again at the wire boundary.
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}@[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export function checkedPluginsOff(value) {
  demand(Array.isArray(value) && value.length <= 20, 'workflow plugins must be a list of at most 20 entries');
  const plugins = [...value];
  for (const [index, id] of plugins.entries()) {
    demand(typeof id === 'string' && PLUGIN_ID.test(id), `workflow plugin ${index} must be name@marketplace`);
    demand(plugins.indexOf(id) === index, `workflow plugin ${index} is duplicated`);
  }
  return plugins;
}

export function text(value, what) {
  demand(typeof value === 'string' && value !== '' && !value.includes('\0'), `${what} must be text`);
  return value;
}

export function integer(value, what, least, most) {
  demand(Number.isInteger(value) && value >= least && value <= most, `${what} must be a whole number from ${least} to ${most}`);
  return value;
}

export function absolute(value, what) {
  demand(typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0'), `${what} must be an absolute path`);
  return value;
}

export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const isModel = value => typeof value === 'string' && MODEL.test(value);
