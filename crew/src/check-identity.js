/**
 * What a focused check's result depends on (Spec §6.3 and §8.4). Beside the risk's name and the
 * paths of the map, an identity holds digests only: no file content and no value of the environment
 * leaves this module.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { dependencyMap, resolveModule, SCRIPT, scriptTokens } from './dependency-map.js';
import { gitOutput } from './git.js';
import { absolute, demand, isObject, text } from './guard.js';
import { snapshotTree } from './snapshot.js';

const RUNNERS = ['node', 'vitest', 'pytest'];
const PURPOSES = ['focused', 'repeat'];
const VERIFIER_PURPOSES = ['final', 'independent', 'heldout'];
const KEBAB = /^[a-z][a-z0-9-]{0,63}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const sha = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');

const isLine = value => typeof value === 'string' && value.trim() !== '' && value.length <= 300 && !CONTROL.test(value);
const isRepoPath = value => typeof value === 'string' && value !== '' && value.length <= 1000 && !CONTROL.test(value)
  && !value.includes('\\') && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');

const CHECK_FIELDS = ['runner', 'cwd', 'file', 'name', 'risk', 'purpose', 'reason', 'reads'];

export function validateCheck(value, at = 'check') {
  demand(isObject(value), `${at} must be an object`);
  for (const key of Object.keys(value)) demand(CHECK_FIELDS.includes(key), `${at}.${key} is not a field of a check`);
  const { runner, cwd, file, name, risk, purpose, reason, reads } = value;
  demand(RUNNERS.includes(runner), `${at}.runner must be ${RUNNERS.join(', ')}`);
  demand(cwd === './' || (typeof cwd === 'string' && cwd.endsWith('/') && isRepoPath(cwd.slice(0, -1))), `${at}.cwd must be ./ or a folder ending in /`);
  demand(isRepoPath(file) && (cwd === './' || file.startsWith(cwd)), `${at}.file must be a repository path under its cwd`);
  demand(isLine(name), `${at}.name must be one line of 1 to 300 characters`);
  demand(typeof risk === 'string' && KEBAB.test(risk), `${at}.risk must be a kebab-case name`);
  demand(!VERIFIER_PURPOSES.includes(purpose), `${at}.purpose ${purpose} belongs to the workflow verifier`);
  demand(PURPOSES.includes(purpose), `${at}.purpose must be ${PURPOSES.join(' or ')}`);
  demand(purpose === 'repeat' ? isLine(reason) : reason === null, `${at}.reason must be one line for a repeat, and null otherwise`);
  demand(Array.isArray(reads) && reads.length <= 20 && reads.every(isRepoPath), `${at}.reads must be at most 20 repository paths`);
  return value;
}

/** Two requests with one key ask for the same execution. */
export function checkKey(check) {
  const { runner, cwd, file, name } = validateCheck(check);
  return sha([runner, cwd, file, name]);
}

/** A file of the worktree, followed through links that stay inside it. */
function read(root, relative) {
  const full = path.join(root, relative);
  if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`readIdentity: ${relative} is not a file of the worktree`);
  const real = path.relative(root, realpathSync(full));
  if (real.split(path.sep)[0] === '..' || path.isAbsolute(real)) throw new Error(`readIdentity: ${relative} leads out of the worktree`);
  return readFileSync(full);
}

/** The plan with its ticks cleared and nothing else changed; a fenced example keeps its own. */
function withoutTicks(source) {
  let fenced = false;
  return source.split('\n').map(line => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    return fenced ? line : line.replace(/^(\s*[-*] )\[[xX]\]/, '$1[ ]');
  }).join('\n');
}

async function materialOf(root, tree, planFile, plan) {
  const listed = (await gitOutput(root, ['ls-tree', '-r', '-z', '--full-tree', tree])).split('\0').filter(Boolean);
  let linked = false;
  const entries = listed.map(line => {
    const tab = line.indexOf('\t');
    const [mode, , object] = line.slice(0, tab).split(' ');
    const file = line.slice(tab + 1);
    linked ||= mode === '160000';
    return [mode, file === planFile ? plan : object, file];
  });
  return { material: sha(entries), linked };
}

const CONFIGURATION = new RegExp(`^(${[
  'package\\.json', 'package-lock\\.json', 'npm-shrinkwrap\\.json', 'yarn\\.lock', 'pnpm-lock\\.yaml', 'pnpm-workspace\\.yaml',
  '\\.npmrc', '\\.nvmrc', '(vite|vitest|jest|babel)\\.config\\..+', 'vitest\\.workspace\\..+', '[tj]sconfig.*\\.json', '\\.babelrc.*', '\\.mocharc.*',
  'conftest\\.py', 'pytest\\.ini', 'pyproject\\.toml', 'setup\\.cfg', 'tox\\.ini', 'requirements.*\\.txt', 'poetry\\.lock', 'Pipfile\\.lock', 'uv\\.lock',
].join('|')})$`);
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|uv\.lock)$/;
const RENAMES_MODULES = /\b(alias|paths|baseUrl|moduleNameMapper|moduleDirectories|modulePaths)\b/;
const PACKAGE_TOOLS = ['jest', 'vitest', 'mocha', 'ava', 'babel'];

/** Folders from the repository root down to each of `folders`. */
const lineage = folders => [...new Set(folders.flatMap(folder => {
  const parts = folder === '.' ? [] : folder.split('/').filter(Boolean);
  return [...Array(parts.length + 1).keys()].map(count => parts.slice(0, count).join('/'));
}))];

/** What a configuration file says in quotes: the files it may name. */
function quotedIn(file, source) {
  if (LOCKFILE.test(file)) return [];
  if (path.basename(file) === 'package.json') {
    let value;
    try {
      value = JSON.parse(source);
    } catch {
      return [];
    }
    const tools = JSON.stringify(PACKAGE_TOOLS.map(tool => value?.[tool] ?? null));
    return [...tools.matchAll(/"([^"\\]+)"/g)].map(match => match[1]);
  }
  if (SCRIPT.test(file)) {
    try {
      return scriptTokens(source).filter(token => token.type === 'string').map(token => token.value);
    } catch {
      return [];
    }
  }
  return [...source.matchAll(/["']([^"'\n]+)["']|=\s*(\S+)/g)].map(match => match[1] ?? match[2]);
}

/**
 * Whether a script configuration says where to look in a way that is not followed here: another
 * root, or a setup file that is not written out as a file of the worktree.
 */
function steersElsewhere(root, file, source) {
  let tokens;
  try {
    tokens = scriptTokens(source);
  } catch {
    return true;
  }
  const from = path.join(root, path.posix.dirname(file));
  const written = token => token?.type === 'string' && resolveModule(root, from, `./${token.value}`) !== null;
  return tokens.some((token, index) => {
    if (tokens[index + 1]?.value !== ':') return false;
    if (['root', 'projects', 'workspace'].includes(token.value)) return true;
    if (!['setupFiles', 'setupFilesAfterEnv', 'globalSetup', 'globalTeardown'].includes(token.value)) return false;
    let at = index + 2;
    if (tokens[at]?.value !== '[') return !written(tokens[at]);
    for (at += 1; tokens[at]?.value !== ']'; at += 1) {
      if (tokens[at]?.value !== ',' && !written(tokens[at])) return true;
    }
    return false;
  });
}

/** The runner and compiler settings that apply to the check, and the files they name. */
function configurationOf(root, check) {
  const found = new Set();
  const queue = [];
  const add = relative => { if (!found.has(relative)) { found.add(relative); queue.push(relative); } };
  for (const folder of lineage([check.cwd === './' ? '.' : check.cwd, path.posix.dirname(check.file)])) {
    const full = path.join(root, folder);
    if (!existsSync(full)) continue;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (!entry.isDirectory() && CONFIGURATION.test(entry.name)) add(path.posix.join(folder, entry.name));
    }
  }
  let renames = false;
  while (queue.length > 0) {
    const file = queue.shift();
    const source = read(root, file).toString('utf8');
    renames ||= !LOCKFILE.test(file) && RENAMES_MODULES.test(source);
    renames ||= SCRIPT.test(file) && /(^|\/)(vite|vitest|jest)\./.test(file) && steersElsewhere(root, file, source);
    for (const named of quotedIn(file, source)) {
      const relative = path.posix.join(path.posix.dirname(file), named);
      if (!isRepoPath(relative) || relative.split('/').includes('node_modules') || relative === check.file) continue;
      const full = path.join(root, relative);
      if (existsSync(full) && statSync(full).isFile()) add(relative);
      else if (SCRIPT.test(file) && /^\.{1,2}\//.test(named)) {
        const resolved = resolveModule(root, path.join(root, path.posix.dirname(file)), named);
        if (resolved) add(resolved.split(path.sep).join('/'));
      }
    }
  }
  return { files: [...found].sort(), renames };
}

const INSTALL_RECORDS = ['.package-lock.json', '.modules.yaml', '.pnpm/lock.yaml', '.yarn-state.yml', '.yarn-integrity'];

/** What is installed, as the package managers record it, in every folder a package can be found from. */
function installedUnder(folder) {
  const found = [];
  for (let at = folder; ; at = path.dirname(at)) {
    for (const name of INSTALL_RECORDS) {
      const record = path.join(at, 'node_modules', name);
      if (existsSync(record)) found.push([name, sha(readFileSync(record))]);
    }
    if (at === path.dirname(at)) return found;
  }
}

const PYTHON_PACKAGES = 'import sys,importlib.metadata as m;print(sys.version);'
  + 'print(sorted(str(d.metadata["Name"])+"=="+d.version for d in m.distributions()))';

/** The interpreter a pytest check finds and what is installed for it. Asked from `/`, so that no file of a worktree is loaded. */
const pythonOf = env => new Promise((resolve, reject) => {
  execFile('python3', ['-c', PYTHON_PACKAGES], { cwd: '/', env, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
    (error, stdout) => (error ? reject(new Error('readIdentity: python3 could not list its packages')) : resolve(sha(stdout))));
});

const UNSTABLE = /^(CREW_.*|PWD|OLDPWD|SHLVL|_|TMUX.*)$/;

function environmentOf(env) {
  demand(isObject(env), 'readIdentity: env must be an object');
  const entries = Object.keys(env).filter(name => !UNSTABLE.test(name)).sort().map(name => {
    demand(typeof env[name] === 'string', `readIdentity: env.${name} must be text`);
    return [name, env[name]];
  });
  return sha(entries);
}

export async function readIdentity({ worktree, check, planFile, integration, env }) {
  const root = realpathSync(absolute(worktree, 'readIdentity: worktree'));
  validateCheck(check);
  demand(planFile === null || isRepoPath(planFile), 'readIdentity: planFile must be a repository path or null');
  text(integration, 'readIdentity: integration');
  demand(!integration.startsWith('-'), 'readIdentity: integration must be a commit or a branch');
  const environment = environmentOf(env);

  const tree = await snapshotTree(root);
  const base = (await gitOutput(root, ['merge-base', 'HEAD', integration])).trim();
  const plan = planFile === null ? null : sha(withoutTicks(read(root, planFile).toString('utf8')));
  const { material, linked } = await materialOf(root, tree, planFile, plan);

  const reads = [...new Set(check.reads)].sort();
  const test = sha(read(root, check.file));
  const fixtures = sha(reads.map(file => [file, sha(read(root, file))]));
  const settings = configurationOf(root, check);
  const configuration = sha(settings.files.map(file => [file, sha(read(root, file))]));
  const entries = [check.file, ...reads, ...settings.files.filter(file => SCRIPT.test(file))];
  const map = linked || settings.renames ? null : dependencyMap({ worktree: root, entries });
  const counted = new Set([check.file, ...reads, ...settings.files]);
  // A file the map lists only so that its appearing counts has no content yet.
  const dependencies = map && sha(map.filter(file => !counted.has(file))
    .map(file => [file, existsSync(path.join(root, file)) ? sha(read(root, file)) : null]));
  const python = check.runner === 'pytest' ? await pythonOf(env) : null;

  return {
    tree, material, base, test, fixtures, configuration,
    toolchain: sha([process.version, process.platform, process.arch, installedUnder(path.join(root, check.cwd)), python]),
    environment, dependencies, map,
    risk: check.risk,
    coverage: sha([check.cwd, check.file, check.name, reads, plan]),
  };
}

const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST = /^[0-9a-f]{64}$/;
const commit = value => typeof value === 'string' && COMMIT.test(value);
const digest = value => typeof value === 'string' && DIGEST.test(value);
const IDENTITY = {
  tree: commit, material: digest, base: commit, test: digest, fixtures: digest, configuration: digest, toolchain: digest,
  environment: digest, dependencies: value => value === null || digest(value),
  map: value => value === null || (Array.isArray(value) && value.every(isRepoPath)), risk: value => typeof value === 'string' && KEBAB.test(value), coverage: digest,
};

function validateIdentity(value, at) {
  demand(isObject(value), `${at} must be an object`);
  for (const key of Object.keys(value)) demand(Object.hasOwn(IDENTITY, key), `${at}.${key} is not a field of an identity`);
  for (const [key, valid] of Object.entries(IDENTITY)) demand(Object.hasOwn(value, key) && valid(value[key]), `${at}.${key} is missing or wrong`);
  demand((value.map === null) === (value.dependencies === null), `${at}.dependencies and ${at}.map must both be null or neither`);
}

const COMPARED = [
  ['test', 'test'], ['fixture', 'fixtures'], ['dependency', 'dependencies'], ['configuration', 'configuration'],
  ['toolchain', 'toolchain'], ['environment', 'environment'], ['risk', 'risk'], ['coverage', 'coverage'], ['base', 'base'],
];

/**
 * Whether a result found for `before` holds for `after`. `changedFiles` are the files that differ
 * between their `tree`s. Other bytes are equivalent only when both maps are complete and none of the
 * changed files is in them; the comparison that shows it is returned to be recorded.
 */
export function compareIdentity({ before, after, changedFiles }) {
  validateIdentity(before, 'before');
  validateIdentity(after, 'after');
  demand(Array.isArray(changedFiles) && changedFiles.every(isRepoPath), 'compareIdentity: changedFiles must be repository paths');
  const mapped = before.map !== null && after.map !== null;
  const changed = COMPARED
    .filter(([, field]) => (field !== 'dependencies' || mapped) && before[field] !== after[field])
    .map(([dimension]) => dimension);
  const other = before.material !== after.material;
  const oneSided = (before.map === null) !== (after.map === null);
  if (oneSided || (other && (!mapped || changedFiles.length === 0))) changed.push('dependency_map');
  else if (other && changed.length === 0 && changedFiles.some(file => before.map.includes(file) || after.map.includes(file))) changed.push('dependency');
  if (changed.length > 0) return { same: false, changed, comparison: null };
  if (!other) return { same: true, changed, comparison: null };
  const files = [...changedFiles].sort();
  const [from, to] = [before.material, after.material];
  return { same: true, changed, comparison: { from, to, files, digest: sha([from, to, files]) } };
}
