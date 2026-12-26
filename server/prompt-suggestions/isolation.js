import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { decisionProviders } from '../../shared/naming-providers.mjs';

const SANDBOX = '/usr/bin/sandbox-exec';
const STATE_PATHS = ['.codedeck', '.codedeck.db', '.codedeck.db-wal', '.codedeck.db-shm', '.codedeck-crew'];
const BASE_PROFILE = `
(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "WORK")) (literal "/dev/null"))
(deny network-outbound (remote unix-socket))
(allow network-outbound (literal "/private/var/run/mDNSResponder"))
(deny appleevent-send)
(deny lsopen)
(deny job-creation)
(deny signal)
`;

export class IsolationError extends Error {
  constructor(field) {
    super(`Cannot enforce advisor process isolation (${field}).`);
    this.name = 'IsolationError';
    this.code = 'isolation_unavailable';
  }
}

function requireIsolation(condition, field) {
  if (!condition) throw new IsolationError(field);
}

function isString(value) {
  return typeof value === 'string' && !value.includes('\0');
}

function isAbsolutePath(value) {
  return isString(value) && isAbsolute(value);
}

function canonicalDirectory(path, field) {
  try {
    const canonical = realpathSync(path);
    requireIsolation(statSync(canonical).isDirectory(), field);
    return canonical;
  } catch {
    throw new IsolationError(field);
  }
}

function statePaths(home) {
  const paths = new Set();
  for (const name of STATE_PATHS) {
    const state = join(home, name);
    paths.add(state);
    try {
      paths.add(realpathSync(state));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new IsolationError('home state paths');
    }
  }
  return [...paths];
}

function containsPath(directory, path) {
  const remainder = relative(directory, path);
  return !isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith(`..${sep}`);
}

function matchesProfile(args, expected) {
  const modelFlag = expected.indexOf('--model');
  const matches = (reference, modelIndex) => args.length === reference.length && reference.every((arg, index) => (
    index === modelIndex ? args[index].length > 0 && !args[index].startsWith('-') : args[index] === arg
  ));
  return matches(expected, modelFlag + 1) || matches(expected.toSpliced(modelFlag, 2), -1);
}

export function isolateInvocation(invocation, options) {
  requireIsolation(invocation && typeof invocation === 'object', 'invocation');
  const { mode, provider, command, args, isolation } = invocation;
  requireIsolation(mode === 'auto' || mode === 'explicit', 'mode');
  requireIsolation(mode === 'auto' ? isolation === 'provider' : isolation === 'sandbox', 'isolation');
  requireIsolation(mode === 'auto' ? provider === 'claude' || provider === 'codex' : provider === null, 'provider');
  requireIsolation(isAbsolutePath(command), 'command');
  requireIsolation(Array.isArray(args) && Array.from(args).every(isString), 'args');

  requireIsolation(options && typeof options === 'object', 'options');
  const { workDir, home, platform, blockedPorts } = options;
  requireIsolation(isAbsolutePath(workDir), 'workDir');
  requireIsolation(isAbsolutePath(home), 'home');
  requireIsolation(isString(platform) && platform.length > 0, 'platform');
  requireIsolation(Array.isArray(blockedPorts) && Array.from(blockedPorts).every(port => (
    Number.isInteger(port) && port >= 1 && port <= 65535
  )), 'blockedPorts');

  if (isolation === 'provider') {
    const profile = decisionProviders.find(candidate => candidate.id === provider);
    requireIsolation(profile && basename(command) === profile.command && matchesProfile(args, profile.args), 'provider profile');
    return { command, args };
  }

  requireIsolation(platform === 'darwin', 'platform');
  try {
    accessSync(SANDBOX, constants.X_OK);
  } catch {
    throw new IsolationError('sandbox executable');
  }

  const work = canonicalDirectory(workDir, 'workDir');
  const canonicalHome = canonicalDirectory(home, 'home');
  const protectedPaths = statePaths(canonicalHome);
  requireIsolation(!containsPath(work, canonicalHome) && protectedPaths.every(path => (
    !containsPath(work, path) && !containsPath(path, work)
  )), 'workDir overlaps protected state');

  const parameters = ['-D', `WORK=${work}`];
  const rules = [BASE_PROFILE];
  for (const [index, path] of protectedPaths.entries()) {
    const name = `STATE_${index}`;
    parameters.push('-D', `${name}=${path}`);
    rules.push(`(deny file-read* (subpath (param "${name}")))`);
  }
  for (const [index, port] of [...new Set(blockedPorts)].entries()) {
    const name = `PORT_${index}`;
    parameters.push('-D', `${name}=*:${port}`);
    rules.push(`(deny network-outbound (remote ip (param "${name}")))`);
  }
  return { command: SANDBOX, args: [...parameters, '-p', rules.join('\n'), command, ...args] };
}
