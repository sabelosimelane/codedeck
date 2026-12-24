/** Guards for values that enter from outside. Messages name the field, never the value. */
import path from 'node:path';

export function demand(condition, message) {
  if (!condition) throw new TypeError(message);
}

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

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
