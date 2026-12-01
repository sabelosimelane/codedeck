#!/usr/bin/env node
/**
 * Pre-push check: refuse a push whose commits carry a private name (a host, an internal branch,
 * a person, an account) in an added line, a file path or a commit message. The names live in
 * `<git common dir>/private-names`, one per line, so the list itself is never committed or pushed.
 * Run by `.githooks/pre-push` with git's arguments (remote name, URL) and its ref lines on stdin.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_LENGTH = 3;
const NO_COMMIT = /^0+$/;
const SHA = /^[0-9a-f]{40,64}$/;

/** The names in a list file: one per line; blank lines and lines starting with # are skipped. */
export function parseNameList(text, source) {
  if (typeof text !== 'string') throw new TypeError(`${source}: the name list must be text`);
  const names = [];
  text.split('\n').forEach((raw, index) => {
    const name = raw.trim();
    if (!name || name.startsWith('#')) return;
    if (name.length < MIN_LENGTH) throw new Error(`${source} line ${index + 1}: "${name}" is shorter than ${MIN_LENGTH} characters, so it would match almost every line`);
    names.push(name);
  });
  return names;
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const matcher = name => new RegExp(`(?<![A-Za-z0-9])${escape(name)}(?![A-Za-z0-9])`, 'i');

/** The names that appear in `text`, whatever their case, and not only as part of a longer word. */
export function findNames(names, text) {
  if (!Array.isArray(names)) throw new TypeError('findNames: names must be a list');
  if (typeof text !== 'string') throw new TypeError('findNames: text must be a string');
  return names.filter(name => matcher(name).test(text));
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function commitExists(sha) {
  try {
    git(['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch (err) {
    if (err?.status === 1 || err?.status === 128) return false;
    throw err;
  }
}

/** Commits being pushed that the remote does not have yet, as far as this checkout knows. */
function commitsToCheck(remote, localSha, remoteSha) {
  const not = [`--remotes=${remote}`];
  if (!NO_COMMIT.test(remoteSha) && commitExists(remoteSha)) not.push(remoteSha);
  return git(['rev-list', localSha, '--not', ...not]).split('\n').filter(Boolean);
}

/** Where each private name appears in one commit: its message, the paths it adds, the lines it adds. */
function findingsIn(sha, names) {
  const found = new Set();
  for (const name of findNames(names, git(['log', '-1', '--format=%B', sha]))) found.add(`commit message: "${name}"`);
  const diff = git(['show', '--format=', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', '--diff-merges=first-parent', sha]);
  let file = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line === '+++ /dev/null' ? null : line.replace(/^\+\+\+ b\//, '');
      if (file !== null) for (const name of findNames(names, file)) found.add(`${file}: "${name}"`);
    } else if (line.startsWith('+') && file !== null) {
      for (const name of findNames(names, line.slice(1))) found.add(`${file}: "${name}"`);
    }
  }
  return [...found];
}

/** Reads git's pre-push ref lines: `<local ref> <local sha> <remote ref> <remote sha>`. */
export function parseRefLines(text) {
  return text.split('\n').filter(line => line.trim()).map(line => {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 4 || !SHA.test(fields[1]) || !SHA.test(fields[3])) throw new Error(`pre-push: unexpected ref line from git: "${line}"`);
    return { localRef: fields[0], localSha: fields[1], remoteRef: fields[2], remoteSha: fields[3] };
  });
}

function main() {
  const remote = process.argv[2];
  if (!remote) throw new Error('pre-push: git did not pass the remote name');
  const listPath = path.resolve(git(['rev-parse', '--git-common-dir']).trim(), 'private-names');
  if (!existsSync(listPath)) {
    process.stderr.write(`pre-push: refused, there is no list of private names at ${listPath}.\nCreate it with one name per line (hosts, internal branches, people, accounts); an empty file means there are none.\n`);
    return 1;
  }
  const names = parseNameList(readFileSync(listPath, 'utf8'), listPath);
  if (names.length === 0) return 0;
  const findings = [];
  const checked = new Set();
  for (const update of parseRefLines(readFileSync(0, 'utf8'))) {
    if (NO_COMMIT.test(update.localSha)) continue; // a branch deletion pushes no content
    for (const sha of commitsToCheck(remote, update.localSha, update.remoteSha)) {
      if (checked.has(sha)) continue;
      checked.add(sha);
      const short = git(['rev-parse', '--short', sha]).trim();
      for (const finding of findingsIn(sha, names)) findings.push(`  ${short} ${finding}`);
    }
  }
  if (findings.length === 0) return 0;
  process.stderr.write(`pre-push: refused, private names in what you are pushing to ${remote}:\n${findings.join('\n')}\nRemove them from these commits before pushing, or take the name off ${listPath} if it is not private.\n`);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`pre-push: refused, the private-name check failed: ${err?.stderr || err?.message || err}\n`);
    process.exitCode = 1;
  }
}
