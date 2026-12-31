import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isStoredProjectConfig } from '../src/config.js';
import { canBootstrap, CheckDiscoveryError, discoverChecks } from '../src/discover-checks.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

let folder, root;
beforeEach(() => {
  folder = temporaryFolder();
  root = folder.root;
});
afterEach(() => folder.remove());

const put = files => writeFiles(root, files);
const manifest = value => put({ 'package.json': JSON.stringify(value) });
const refused = pattern => {
  expect(() => discoverChecks(root)).toThrow(CheckDiscoveryError);
  expect(() => discoverChecks(root)).toThrow(pattern);
  expect(() => discoverChecks(root)).not.toThrow(/SENSITIVE/);
};

describe('discoverChecks', () => {
  it('uses a dependency-free Node project’s test script for both checks without running or copying it', () => {
    manifest({ scripts: { test: 'node --test', pretest: 'touch SENSITIVE' } });
    put({ 'crew.json': '{' });
    const config = discoverChecks(root);
    expect(isStoredProjectConfig(config)).toBe(true);
    expect(config.setup).toEqual([]);
    expect(config.checks).toEqual({ piece: ['npm test'], final: ['npm test'] });
    expect(existsSync(path.join(root, 'SENSITIVE'))).toBe(false);
  });

  it('opts in only through the root crew:changed script and leaves standalone checks intact', () => {
    manifest({ scripts: { test: 'node --test', 'crew:changed': 'touch SENSITIVE' } });
    const config = discoverChecks(root);
    expect(config.checks).toEqual({ piece: ['npm test'], final: ['npm test'], changed: true });
    expect(isStoredProjectConfig(config)).toBe(true);
    expect(existsSync(path.join(root, 'SENSITIVE'))).toBe(false);
    manifest({ scripts: { test: 'node --test' }, workspaces: ['client'] });
    put({ 'client/package.json': '{"scripts":{"crew:changed":"touch SENSITIVE"}}' });
    expect(discoverChecks(root).checks).not.toHaveProperty('changed');
  });

  it('discovers the repository changed-file check under automatic development', () => {
    expect(discoverChecks(path.resolve(import.meta.dirname, '../..')).checks.changed).toBe(true);
  });

  it('runs npm workspace tests in their own directories, including hoisted Vitest, and builds after merging', () => {
    manifest({ workspaces: ['server', 'client', 'crew'], devDependencies: { vitest: '^4' },
      scripts: { 'check:catches': 'node a.js', 'check:crew': 'node b.js' } });
    put({
      'package-lock.json': '{}',
      'server/package.json': '{}', 'server/vitest.config.js': 'throw Error("SENSITIVE")',
      'client/package.json': '{"scripts":{"build":"vite build"}}', 'client/vitest.config.ts': '',
      'crew/package.json': '{"scripts":{"test":"vitest run --maxWorkers=1"}}',
    });
    const config = discoverChecks(root);
    expect(config.setup).toEqual(['npm ci --no-audit --no-fund']);
    expect(config.checks.piece).toEqual([
      'npm run check:catches', 'npm run check:crew',
      '(cd server && ../node_modules/.bin/vitest run --maxWorkers=1)',
      '(cd client && ../node_modules/.bin/vitest run --maxWorkers=1)',
      'npm test --workspace ./crew',
    ]);
    expect(config.checks.final).toEqual([...config.checks.piece, 'npm run build --workspace ./client']);
  });

  it('expands one-level workspace patterns in declaration order and runs each real package once', () => {
    manifest({ workspaces: ['packages/*', 'apps/*', 'packages/contracts', 'apps/*'],
      scripts: { 'check:repo': 'node check.js', test: 'vitest run --maxWorkers=1' }, devDependencies: { vitest: '^4' } });
    put({
      'package-lock.json': '{}',
      'apps/server/package.json': '{"scripts":{"test":"vitest run","build":"tsc"}}',
      'apps/client/package.json': '{}', 'apps/client/vitest.config.ts': '',
      'packages/contracts/package.json': '{"scripts":{"test":"node --test"}}',
      'packages/README.md': '', 'packages/notes/README.md': '', 'packages/notes/deeper/package.json': '{',
      'apps/.cache/package.json': '{', 'apps/node_modules/package.json': '{',
    });
    const { setup, checks } = discoverChecks(root);
    expect(setup).toEqual(['npm ci --no-audit --no-fund']);
    expect(checks.piece).toEqual(['npm run check:repo', 'npm test', 'npm test --workspace ./packages/contracts',
      '(cd apps/client && ../../node_modules/.bin/vitest run --maxWorkers=1)', 'npm test --workspace ./apps/server -- --maxWorkers=1']);
    expect(checks.final).toEqual([...checks.piece, 'npm run build --workspace ./apps/server']);
  });

  it('discovers only direct packages for * and still requires an actual check', () => {
    manifest({ workspaces: ['*'] });
    put({ 'docs/intro.md': '', 'docs/deep/package.json': '{"scripts":{"test":"node --test"}}' });
    refused(/No supported test/);
    put({ 'web/package.json': '{"scripts":{"test":"node --test"}}' });
    expect(discoverChecks(root).checks.piece).toEqual(['npm test --workspace ./web']);
  });

  it.each(['packages/**', '*/server', '../*', 'packages/*/sub', '/apps/*', 'apps//*', 'apps/../*'])(
    'rejects unsupported or escaping workspace pattern %s', pattern => {
      manifest({ workspaces: [pattern], scripts: { test: 'node --test' } });
      refused(/workspaces\[0\]/);
    });

  it('allows an unmatched wildcard when Git has no directory yet and an actual test exists', () => {
    manifest({ workspaces: ['apps/*', 'packages/library/*'], scripts: { test: 'node --test' } });
    expect(discoverChecks(root).checks.piece).toEqual(['npm test']);
    manifest({ workspaces: ['apps/*'] });
    refused(/No supported test/);
    manifest({ workspaces: ['apps/server'], scripts: { test: 'node --test' } });
    refused(/workspaces/);
  });

  it('validates the names and manifests found by a wildcard', () => {
    manifest({ workspaces: ['apps/*'], scripts: { test: 'node --test' } });
    put({ 'apps/client/package.json': '{' });
    refused(/JSON/);
    put({ 'apps/client/package.json': '{}', 'apps/untrusted;SENSITIVE/package.json': '{}' });
    refused(/workspaces\[0\]/);
  });

  it.each(['apps', 'apps/server', 'apps/server/package.json'])('refuses a symlink at %s in wildcard discovery', name => {
    manifest({ workspaces: ['apps/*'], scripts: { test: 'node --test' } });
    put({ 'other/server/package.json': '{}' });
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    symlinkSync(path.join(root, name.endsWith('.json') ? 'other/server/package.json' : 'other'), path.join(root, name));
    refused(/workspaces\[0\]|regular file/);
  });

  it('keeps the check limit after expanding workspaces', () => {
    manifest({ workspaces: ['packages/*'] });
    put(Object.fromEntries(Array.from({ length: 11 }, (_, i) => ['packages/p' + i + '/package.json', '{"scripts":{"test":"node --test"}}'])));
    refused(/10 checks/);
  });

  it.each([
    ['vitest run', 'npm test -- --maxWorkers=1'],
    ['vitest', 'npm test -- run --maxWorkers=1'],
    ['jest', 'npm test -- --maxWorkers=2'],
    ['jest --runInBand', 'npm test'],
  ])('honours resource limits for %s', (test, command) => {
    manifest({ scripts: { test }, dependencies: { tool: '1' } });
    const config = discoverChecks(root);
    expect(config.setup).toEqual(['npm install --no-package-lock --no-audit --no-fund']);
    expect(config.checks.piece).toEqual([command]);
  });

  it.each([
    [{ 'pom.xml': '', mvnw: '' }, './mvnw test', './mvnw verify'],
    [{ 'build.gradle.kts': '', gradlew: '' }, './gradlew test', './gradlew build'],
    [{ 'build.gradle': '', gradlew: '' }, './gradlew test', './gradlew build'],
    [{ Makefile: '.PHONY: test\ntest: build\n\ttrue\n' }, 'make test', 'make test'],
  ])('uses native build tools %#', (files, piece, final) => {
    put(files);
    expect(discoverChecks(root).checks).toEqual({ piece: [piece], final: [final] });
  });

  it.each([
    '[project]\ndependencies = ["fastapi"]\n[project.optional-dependencies]\ntest = ["pytest"]\n'
      + '[dependency-groups]\ndev = [\n  "pytest==9.2.0",\n  "ruff",\n]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]',
    '[project]\ndependencies = ["PyTest >= 8, < 10"]',
    '[dependency-groups]\ndev = [{include-group = "lint"}, "pytest"]\nlint = ["ruff"]\n[tool.uv]\ndefault-groups = ["dev"]',
  ])('uses locked uv for a declared pytest dependency without executing project code %#', source => {
    put({ 'pyproject.toml': source, 'uv.lock': '', 'conftest.py': 'raise Exception("SENSITIVE")' });
    const config = discoverChecks(root);
    expect(config.setup).toEqual([]);
    expect(config.checks).toEqual({ piece: ['uv run --locked pytest'], final: ['uv run --locked pytest'] });
  });

  it.each([
    { 'pyproject.toml': 'project.dependencies = ["pytest"]' },
    { 'uv.lock': '' },
    { 'uv.lock': '', 'pyproject.toml': 'project.dependencies = ["pytest-cov"] # "pytest"\n[tool.pytest.ini_options]' },
    { 'uv.lock': '', 'pyproject.toml': 'project.optional-dependencies.test = ["pytest"]' },
    { 'uv.lock': '', 'pyproject.toml': 'dependency-groups.dev = ["pytest"]\ntool.uv.default-groups = []' },
    { 'uv.lock': '', 'pyproject.toml': 'dependency-groups.dev = ["pytest"]', 'uv.toml': 'default-groups = []' },
    { 'uv.lock': '', 'pyproject.toml': 'project.dependencies = ["pytest; sys_platform == \'win32\'"]' },
  ])('does not assume uv installs pytest %#', files => {
    put(files);
    refused(/No .*test.*uv/);
  });

  it.each([
    ['[SENSITIVE', /TOML/],
    ['project = "SENSITIVE"', /project/],
    ['project.dependencies = ["pytest", 12]', /project.dependencies/],
    ['dependency-groups = 12', /dependency-groups/],
    ['dependency-groups.dev = "pytest"', /dependency-groups.dev/],
    ['dependency-groups.dev = ["pytest", {include-group = 12}]', /dependency-groups.dev/],
    ['tool = 12', /tool/],
    ['tool.uv = "SENSITIVE"', /tool.uv/],
    ['tool.uv.default-groups = ["dev", 12]', /default-groups/],
    [' '.repeat(262145), /size/],
  ])('rejects invalid uv project metadata even alongside another check %#', (source, pattern) => {
    put({ 'pyproject.toml': source, 'uv.lock': '', Makefile: 'test: build' });
    refused(pattern);
  });

  it.each(['uv.lock', 'pyproject.toml'])('rejects a symlinked %s', file => {
    put({ file: '', [file === 'uv.lock' ? 'pyproject.toml' : 'uv.lock']: '' });
    symlinkSync(path.join(root, 'file'), path.join(root, file));
    refused(/regular file/);
  });

  it.each([null, '', 'relative', '/bad\0path'])('rejects invalid checkout %#', value => {
    expect(() => discoverChecks(value)).toThrow(CheckDiscoveryError);
    expect(() => discoverChecks(value)).toThrow(/absolute/);
  });
  it('requires a directory', () => {
    put({ file: '' });
    expect(() => discoverChecks(path.join(root, 'file'))).toThrow(/directory/);
  });
  it.each([{}, { Makefile: 'test-only: foo' }, { 'package.json': '{"scripts":{"build":"vite"}}' }])('flags missing tests %#', files => {
    put(files);
    refused(/No .*test/);
  });
  it.each([
    ['{SENSITIVE', /JSON/], ['[]', /package.json/], ['{"scripts":null}', /scripts/],
    ['{"scripts":{"test":" "}}', /scripts/], ['{"scripts":{"test":"node --test","build":false}}', /scripts/],
    ['{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}', /test/],
    ['{"scripts":{"test":"vitest run --maxWorkers=9"}}', /worker/i],
    ['{"scripts":{"test":"jest && echo SENSITIVE"}}', /worker/i],
    ['{"scripts":{"check:SENSITIVE;true":"node x","test":"npm run test:unit"}}', /scripts/],
    ['{"workspaces":{}}', /workspaces/], ['{"workspaces":[null]}', /workspaces/],
    ['{"workspaces":["../SENSITIVE"]}', /workspaces/], ['{"workspaces":["x;echo SENSITIVE"]}', /workspaces/],
    ['{"dependencies":null}', /dependencies/], ['{"devDependencies":{"vitest":null}}', /devDependencies/],
  ])('refuses invalid package fields %#', (source, pattern) => {
    put({ 'package.json': source });
    refused(pattern);
  });
  it('will not follow an external manifest or workspace symlink', () => {
    put({ file: '{}' });
    symlinkSync(path.join(root, 'file'), path.join(root, 'package.json'));
    refused(/regular file/);
  });
  it('checks every workspace path component', () => {
    manifest({ workspaces: ['packages/client'] });
    mkdirSync(path.join(root, 'other'));
    symlinkSync(path.join(root, 'other'), path.join(root, 'packages'));
    refused(/workspaces/);
  });
  it('rejects an oversized manifest', () => {
    put({ 'package.json': ' '.repeat(262145) });
    refused(/size/);
  });
  it('does not silently truncate an excessive number of checks', () => {
    manifest({ scripts: Object.fromEntries(Array.from({ length: 11 }, (_, i) => ['check:' + i, 'node a.js'])) });
    refused(/10/);
  });
});

describe('canBootstrap', () => {
  it('accepts a docs-only Git project, without manufacturing checks', () => {
    mkdirSync(path.join(root, '.git'));
    put({ 'AGENTS.md': 'Follow the plan.', 'docs/schema/schema.dbml': 'Table user {}',
      'docs/reference/example.json': '{}', 'docs/todos/build.md': '# Build', '.codedeck/runs/id/obligations.json': '{}' });
    expect(canBootstrap(root)).toBe(true);
    refused(/No supported test/);
  });

  it.each(['package.json', 'package-lock.json', 'crew.json', 'src/app.js', 'main.go', 'docs/app.py', 'docs/package.json', 'Makefile'])(
    'does not mistake %s for a new project', name => {
      put({ '.git': 'gitdir: /repo', 'README.md': 'Plans', [name]: '{' });
      expect(canBootstrap(root)).toBe(false);
    },
  );

  it('requires a Git root and refuses symlinks or a malformed path', () => {
    put({ 'README.md': 'Plans' });
    expect(canBootstrap(root)).toBe(false);
    put({ '.git': 'gitdir: /repo' });
    symlinkSync('README.md', path.join(root, 'docs'));
    expect(canBootstrap(root)).toBe(false);
    expect(() => canBootstrap('relative')).toThrow(/absolute/);
  });
});
