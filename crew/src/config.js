/** `crew.json`: what a project needs to run several copies of itself (Spec §5.2). */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ProblemsError } from './errors.js';
import { absolute, isObject } from './guard.js';
import { templateReferences } from './services/templates.js';

export const CONFIG_FILE = 'crew.json';
const SMALLEST = { version: 1, checks: { piece: ['npm test'] } };
const PORT_NAME = /^[A-Z_][A-Z0-9_]*$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateProjectConfig(value) {
  const problems = [];
  const bad = (at, what) => { problems.push(`${at}: ${what}`); };
  if (!isObject(value)) throw new ProblemsError(`${CONFIG_FILE} is not valid`, [`${CONFIG_FILE}: must be an object`]);

  const unknown = (object, prefix, known) => {
    for (const key of Object.keys(object)) if (!known.includes(key)) bad(`${prefix}${key}`, 'unknown field');
  };
  const list = (given, at, least, most, item) => {
    if (!Array.isArray(given)) { bad(at, 'must be a list'); return []; }
    if (given.length < least || given.length > most) bad(at, `must have ${least} to ${most} entries`);
    given.forEach((entry, index) => item(entry, `${at}[${index}]`, index));
    return given;
  };
  const command = (entry, at) => {
    if (typeof entry !== 'string' || entry.trim() === '' || entry.length > 1000 || /[\n\r\0]/.test(entry)) {
      bad(at, 'must be a command of 1 to 1000 characters on one line');
    }
  };
  const relative = (entry, at) => {
    if (typeof entry !== 'string' || entry === '' || /[\n\r\0]/.test(entry) || path.isAbsolute(entry) || entry.startsWith('~')
      || entry.split('/').includes('..') || path.normalize(entry) === '.') {
      bad(at, 'must be a relative path inside the repository');
    }
  };
  const optional = (key, least, most, item) => (value[key] === undefined ? [] : list(value[key], key, least, most, item));
  const distinct = pattern => (entry, at, index, all) => {
    if (typeof entry !== 'string' || !pattern.test(entry)) bad(at, `must match ${pattern.source}`);
    else if (all.indexOf(entry) !== index) bad(at, 'is listed twice');
  };

  unknown(value, '', ['version', 'setup', 'copy', 'ports', 'env', 'services', 'checks', 'sharedPaths', 'knownPortUses']);
  if (value.version !== 1) bad('version', 'must be 1');
  const setup = optional('setup', 0, 10, command);
  const copy = optional('copy', 0, 50, relative);
  const portName = distinct(PORT_NAME);
  const ports = optional('ports', 0, 10, (entry, at, index) => portName(entry, at, index, value.ports));

  let services = null;
  if (value.services !== undefined) {
    if (!isObject(value.services)) bad('services', 'must be an object');
    else {
      const given = value.services;
      unknown(given, 'services.', ['compose', 'include', 'memoryMb', 'init']);
      relative(given.compose, 'services.compose');
      const serviceName = distinct(SERVICE_NAME);
      const include = list(given.include, 'services.include', 1, 10, (entry, at, index) => serviceName(entry, at, index, given.include));
      if (!Number.isInteger(given.memoryMb) || given.memoryMb < 128 || given.memoryMb > 16384) {
        bad('services.memoryMb', 'must be a whole number from 128 to 16384');
      }
      const init = given.init === undefined ? [] : list(given.init, 'services.init', 0, 10, command);
      services = { compose: given.compose, include, memoryMb: given.memoryMb, init };
    }
  }

  const env = {};
  if (value.env !== undefined) {
    if (!isObject(value.env)) bad('env', 'must be an object');
    else {
      const entries = Object.entries(value.env);
      if (entries.length > 50) bad('env', 'must have 0 to 50 variables');
      for (const [name, template] of entries) {
        const at = `env.${name}`;
        if (!VARIABLE.test(name)) bad(at, 'is not a variable name');
        else if (ports.includes(name)) bad(at, 'is also the name of a port');
        if (typeof template !== 'string' || template.includes('\0')) { bad(at, 'must be text'); continue; }
        const { references, malformed } = templateReferences(template);
        for (const written of malformed) bad(at, `${written} is neither \${services.<service>.<container port>} nor \${ports.<NAME>}`);
        for (const reference of references) {
          if (reference.kind === 'port' && !ports.includes(reference.name)) bad(at, `${reference.written} names no port of \`ports\``);
          if (reference.kind === 'service' && value.services === undefined) bad(at, `${reference.written} needs \`services\``);
        }
        env[name] = template;
      }
    }
  }

  let checks = null;
  if (!isObject(value.checks)) bad('checks', 'is required and must be an object');
  else {
    unknown(value.checks, 'checks.', ['piece', 'final', 'changed']);
    const piece = list(value.checks.piece, 'checks.piece', 1, 10, command);
    const final = value.checks.final === undefined ? piece : list(value.checks.final, 'checks.final', 1, 10, command);
    checks = { piece, final };
    if (Object.hasOwn(value.checks, 'changed')) {
      if (typeof value.checks.changed !== 'boolean') bad('checks.changed', 'must be a boolean');
      else checks.changed = value.checks.changed;
    }
  }

  const sharedPaths = optional('sharedPaths', 0, 30, relative);
  const knownPortUses = optional('knownPortUses', 0, 50, (entry, at) => {
    if (!isObject(entry)) { bad(at, 'must be an object'); return; }
    unknown(entry, `${at}.`, ['path', 'reason']);
    relative(entry.path, `${at}.path`);
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') bad(`${at}.reason`, 'must say why');
  });

  if (problems.length > 0) throw new ProblemsError(`${CONFIG_FILE} is not valid`, problems);
  return { version: 1, setup, copy, ports, env, services, checks, sharedPaths, knownPortUses };
}

const STORED = ['version', 'setup', 'copy', 'ports', 'env', 'services', 'checks', 'sharedPaths', 'knownPortUses'];

/** Whether a value is what `validateProjectConfig` returns, as a crew run keeps it: every field, each valid. */
export function isStoredProjectConfig(value) {
  if (!isObject(value) || !STORED.every(key => Object.hasOwn(value, key)) || !Array.isArray(value.checks?.final)) return false;
  const { services, ...rest } = value;
  try {
    validateProjectConfig(services === null ? rest : value);
    return true;
  } catch (error) {
    if (error instanceof ProblemsError) return false;
    throw error;
  }
}

export function loadProjectConfig(root) {
  absolute(root, 'loadProjectConfig: root');
  const file = path.join(root, CONFIG_FILE);
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`no ${CONFIG_FILE} at ${file}. The smallest valid file:\n${JSON.stringify(SMALLEST, null, 2)}`);
  }
  let value;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error.message}`);
  }
  try {
    return validateProjectConfig(value);
  } catch (error) {
    if (error instanceof ProblemsError) throw new ProblemsError(`${file} is not valid`, error.problems);
    throw error;
  }
}
