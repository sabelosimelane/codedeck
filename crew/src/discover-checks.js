/** Read repository metadata only. The commands run later in each member's checkout. */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse, TomlError } from 'smol-toml';
import { validateProjectConfig } from './config.js';
import { isObject } from './guard.js';

export class CheckDiscoveryError extends Error {}

function requireCheck(condition, message) {
  if (!condition) throw new CheckDiscoveryError(message);
}

/** Only a new repository of plans and supporting reference material may defer discovery. */
export function canBootstrap(root) {
  requireCheck(typeof root === 'string' && path.isAbsolute(root) && !root.includes('\0'), 'Expected an absolute checkout path.');
  requireCheck(lstatSync(root, { throwIfNoEntry: false })?.isDirectory(), 'Expected a checkout directory.');
  const git = lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
  if (!git?.isFile() && !git?.isDirectory()) return false;
  const docsOnly = folder => readdirSync(folder, { withFileTypes: true }).every(entry => {
    const { name } = entry;
    if (folder === root) {
      if (name === '.git') return true;
      if (entry.isDirectory()) return name === '.codedeck' || (name === 'docs' && docsOnly(path.join(folder, name)));
      return entry.isFile() && (/\.(md|rst|txt)$/i.test(name) || ['LICENSE', '.gitignore', '.gitattributes', '.editorconfig'].includes(name));
    }
    if (entry.isDirectory()) return !name.startsWith('.') && docsOnly(path.join(folder, name));
    return entry.isFile() && !/^(package(-lock)?|npm-shrinkwrap|crew)\.json$/i.test(name)
      && /\.(md|rst|txt|json|dbml|png|jpe?g|svg|pdf|csv|webp|drawio|mmd)$/i.test(name);
  });
  return docsOnly(root);
}

function regular(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  requireCheck(stat.isFile(), 'A check manifest or runner must be a regular file.');
  return true;
}

function readText(file) {
  requireCheck(lstatSync(file).size <= 262144, 'Check manifest exceeds the size limit of 256 KiB.');
  return readFileSync(file, 'utf8');
}

function readPackage(folder) {
  const file = path.join(folder, 'package.json');
  requireCheck(regular(file), 'Each listed workspace needs a package.json.');
  let value;
  try {
    value = JSON.parse(readText(file));
  } catch (error) {
    if (error instanceof SyntaxError) throw new CheckDiscoveryError('Invalid JSON in package.json.');
    throw error;
  }
  requireCheck(isObject(value), 'Expected an object in package.json.');
  for (const field of ['scripts', 'dependencies', 'devDependencies']) {
    if (!Object.hasOwn(value, field)) continue;
    requireCheck(isObject(value[field]) && Object.values(value[field]).every(entry =>
      typeof entry === 'string' && entry.trim() && !entry.includes('\0')), 'Invalid package.json field ' + field + '.');
  }
  return value;
}

// Use only literal workspace directories. Check each component before descending into it.
function workspaces(root, pkg) {
  if (!Object.hasOwn(pkg, 'workspaces')) return [];
  requireCheck(Array.isArray(pkg.workspaces), 'Expected a list of package.json workspaces.');
  return pkg.workspaces.map((name, index) => {
    const error = 'Expected a literal directory inside the checkout at package.json workspaces[' + index + '].';
    requireCheck(typeof name === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*$/.test(name), error);
    let folder = root;
    for (const part of name.split('/')) {
      folder = path.join(folder, part);
      requireCheck(lstatSync(folder, { throwIfNoEntry: false })?.isDirectory(), error);
    }
    return { name, folder, pkg: readPackage(folder) };
  });
}

/** Do not append runner arguments to an unrelated command in a compound script. */
function limitWorkers(script) {
  const runner = /(?:^|[\s/])(vitest|jest)(?=\s|$)/.exec(script)?.[1];
  if (!runner) return '';
  const vitest = runner === 'vitest';
  const cap = vitest ? 1 : 2;
  const unsafe = 'Use an explicit safe worker limit in the package.json test script.';
  requireCheck(!/[;&|<>\n\r]/.test(script), unsafe);
  if (!vitest && /\s--runInBand(?:\s|$)/.test(script)) return '';
  if (script.includes('--maxWorkers')) {
    const matches = script.match(/--maxWorkers/g);
    const value = /\s--maxWorkers[= ]([12])(?=\s|$)/.exec(script);
    requireCheck(matches.length === 1 && value && Number(value[1]) <= cap, unsafe);
    return '';
  }
  const run = vitest && !/\s(?:run|--run)(?:\s|$)/.test(script) ? 'run ' : '';
  return ' -- ' + run + '--maxWorkers=' + cap;
}

function npmChecks(root, piece, builds, setup) {
  const pkg = readPackage(root);
  const packages = [{ name: '', folder: root, pkg }, ...workspaces(root, pkg)];
  const declares = (item, tool) => Boolean(item.devDependencies?.[tool] || item.dependencies?.[tool]);
  const locked = regular(path.join(root, 'package-lock.json')) || regular(path.join(root, 'npm-shrinkwrap.json'));
  if (locked) setup.push('npm ci --no-audit --no-fund');
  else if (packages.some(item => Object.keys(item.pkg.dependencies ?? {}).length || Object.keys(item.pkg.devDependencies ?? {}).length)) {
    setup.push('npm install --no-package-lock --no-audit --no-fund');
  }
  for (const item of packages) {
    const { folder, name } = item;
    const workspace = name ? ' --workspace ./' + name : '';
    const scripts = item.pkg.scripts ?? {};
    for (const check of Object.keys(scripts).filter(key => key === 'check' || key.startsWith('check:'))) {
      requireCheck(/^check(?::[a-zA-Z0-9_.-]+)*$/.test(check), 'Invalid package.json check name in scripts.');
      piece.push('npm run ' + check + workspace + limitWorkers(scripts[check]));
    }
    if (scripts.test) {
      requireCheck(!/no test specified/i.test(scripts.test), 'Replace the placeholder package.json test script.');
      piece.push('npm test' + workspace + limitWorkers(scripts.test));
    } else if ((declares(pkg, 'vitest') || declares(item.pkg, 'vitest'))
      && ['js', 'ts', 'mjs', 'mts', 'cjs', 'cts'].some(ext => regular(path.join(folder, 'vitest.config.' + ext)))) {
      const prefix = name && declares(pkg, 'vitest') ? '../'.repeat(name.split('/').length) : './';
      const command = prefix + 'node_modules/.bin/vitest run --maxWorkers=1';
      piece.push(name ? '(cd ' + name + ' && ' + command + ')' : command);
    }
    if (scripts.build) builds.push('npm run build' + workspace);
  }
  // Only the root can opt into the workflow-only changed-file hook.
  return Boolean(pkg.scripts?.['crew:changed']);
}

function readToml(root, name) {
  try {
    return parse(readText(path.join(root, name)));
  } catch (error) {
    if (error instanceof TomlError) throw new CheckDiscoveryError('Invalid TOML in ' + name + '.');
    throw error;
  }
}

// Recognise direct, unconditional requirements only. Never put manifest text into the command.
function uvPytest(root) {
  const doc = readToml(root, 'pyproject.toml');
  for (const field of ['project', 'dependency-groups', 'tool', 'tool.uv']) {
    const value = field === 'tool.uv' ? doc.tool?.uv : doc[field];
    requireCheck(value === undefined || (isObject(value) && !(value instanceof Date)),
      'Expected a table at pyproject.toml ' + field + '.');
  }
  const text = value => typeof value === 'string' && value.trim() && !value.includes('\0');
  const dependencies = doc.project?.dependencies;
  const dev = doc['dependency-groups']?.dev;
  requireCheck(dependencies === undefined || (Array.isArray(dependencies) && dependencies.every(text)),
    'Expected a list of requirements at pyproject.toml project.dependencies.');
  requireCheck(dev === undefined || (Array.isArray(dev) && dev.every(entry => text(entry)
    || (isObject(entry) && Object.keys(entry).length === 1 && text(entry['include-group'])))),
    'Expected a list of requirements or group references at pyproject.toml dependency-groups.dev.');

  // A separate uv.toml takes precedence over [tool.uv]. By default uv installs the dev group.
  const settings = regular(path.join(root, 'uv.toml')) ? readToml(root, 'uv.toml') : doc.tool?.uv;
  const groups = settings?.['default-groups'];
  requireCheck(groups === undefined || groups === 'all' || (Array.isArray(groups) && groups.every(text)),
    'Expected uv default-groups to be "all" or a list of group names.');
  const installsDev = groups === undefined || groups === 'all' || groups.includes('dev');
  const pytest = entry => {
    if (typeof entry !== 'string') return false;
    const match = /^pytest\b(.*)$/i.exec(entry.trim());
    return match && (!match[1] || match[1].split(',').every(spec => /^(?:[!<>=~]=|[<>])\s*[\w.*+!-]+$/.test(spec.trim())));
  };
  return dependencies?.some(pytest) || (installsDev && dev?.some(pytest));
}

export function discoverChecks(root) {
  requireCheck(typeof root === 'string' && path.isAbsolute(root) && !root.includes('\0'), 'Expected an absolute checkout path.');
  const setup = [], piece = [], builds = [];
  try {
    requireCheck(lstatSync(root, { throwIfNoEntry: false })?.isDirectory(), 'Expected a checkout directory.');
    const has = file => regular(path.join(root, file));
    const changed = has('package.json') && npmChecks(root, piece, builds, setup);
    const final = [...piece, ...builds];
    if (has('pom.xml') && has('mvnw')) {
      piece.push('./mvnw test');
      final.push('./mvnw verify');
    }
    if ((has('build.gradle') || has('build.gradle.kts')) && has('gradlew')) {
      piece.push('./gradlew test');
      final.push('./gradlew build');
    }
    if (has('Makefile') && /^test\s*:/m.test(readText(path.join(root, 'Makefile')))) {
      piece.push('make test');
      final.push('make test');
    }
    if (has('pyproject.toml') && has('uv.lock') && uvPytest(root)) {
      piece.push('uv run --locked pytest');
      final.push('uv run --locked pytest');
    }
    requireCheck(piece.length, 'No supported test command found. Define an npm test script, Maven or Gradle wrapper, Makefile test target, or pytest dependency in a locked uv project.');
    requireCheck(final.length <= 10, 'Use at most 10 checks. Group related checks in a project test script.');
    return validateProjectConfig({ version: 1, setup, checks: { piece, final, ...(changed ? { changed } : {}) } });
  } catch (error) {
    if (error instanceof CheckDiscoveryError) throw error;
    throw new CheckDiscoveryError('Could not read or validate the repository’s test and build commands.');
  }
}
