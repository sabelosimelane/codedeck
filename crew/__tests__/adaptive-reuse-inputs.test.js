import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { checkKey, compareIdentity, readIdentity, validateCheck } from '../src/check-identity.js';
import { dependencyMap } from '../src/dependency-map.js';
import { git, linkedWorktree, repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

const PLAN = '# Plan\n\n## Phase 1\n\n- [ ] Refuse an empty name\n- [ ] Refuse a long name\n';
const FILES = {
  '.gitignore': 'node_modules/\nnotes/\n',
  'package.json': '{"type":"module"}\n',
  'vitest.config.js': "export default { test: { setupFiles: ['./test/setup.js'] } };\n",
  'test/setup.js': "globalThis.ready = true;\n",
  'test/name.test.js': "import assert from 'node:assert';\nimport { check } from '../src/name.js';\n",
  'test/names.json': '["ops"]\n',
  'src/name.js': "import { limit } from './limit';\nexport const check = value => value.length <= limit;\n",
  'src/limit.js': 'export const limit = 10;\n',
  'src/other.js': 'export const other = 1;\n',
  'plan.md': PLAN,
};
const CHECK = {
  runner: 'vitest', cwd: './', file: 'test/name.test.js', name: 'refuses a long name', risk: 'input-validation',
  purpose: 'focused', reason: null, reads: ['test/names.json'],
};
const ENV = { PATH: '/usr/bin', API_TOKEN: 'sentinel-secret-value' };

let folder, main, worktree;
beforeEach(() => {
  folder = temporaryFolder();
  main = repository(folder.root, FILES);
  git(main, 'branch', 'integration');
  worktree = linkedWorktree(main);
});
afterEach(() => folder.remove());

const identity = (over = {}) => readIdentity({ worktree, check: CHECK, planFile: 'plan.md', integration: 'integration', env: ENV, ...over });
const filesBetween = (before, after) => git(worktree, 'diff', '--name-only', '--no-renames', before.tree, after.tree).split('\n').filter(Boolean);
const compare = (before, after) => compareIdentity({ before, after, changedFiles: filesBetween(before, after) });
/** Reads the identity, changes something, reads it again and compares. */
async function changing(change, over = {}) {
  const before = await identity();
  await change();
  return compare(before, await identity(over));
}
const invalid = changed => ({ same: false, changed, comparison: null });
const unchanged = { same: true, changed: [], comparison: null };

describe('each material input invalidates on its own', () => {
  it.each([
    ['test', { 'test/name.test.js': "import assert from 'node:assert';\nimport { check } from '../src/name.js';\nassert(check);\n" }],
    ['fixture', { 'test/names.json': '["admin"]\n' }],
    ['dependency', { 'src/limit.js': 'export const limit = 11;\n' }],
    ['configuration', { 'vitest.config.js': "export default { test: { setupFiles: ['./test/setup.js'], retry: 1 } };\n" }],
    ['configuration', { 'test/setup.js': 'globalThis.ready = false;\n' }],
    ['configuration', { '.npmrc': 'engine-strict=true\n' }],
    ['toolchain', { 'node_modules/.package-lock.json': '{"lockfileVersion":3}\n' }],
  ])('%s: %o', async (dimension, files) => {
    expect(await changing(() => writeFiles(worktree, files))).toEqual(invalid([dimension]));
  });

  it('environment', async () => {
    expect(await changing(() => {}, { env: { ...ENV, API_TOKEN: 'another' } })).toEqual(invalid(['environment']));
  });

  it('risk', async () => {
    expect(await changing(() => {}, { check: { ...CHECK, risk: 'security' } })).toEqual(invalid(['risk']));
  });

  it('coverage: another selector', async () => {
    expect(await changing(() => {}, { check: { ...CHECK, name: 'refuses an empty name' } })).toEqual(invalid(['coverage']));
  });

  it('coverage: a meaningful edit of the plan, even when the map is complete', async () => {
    const result = await changing(() => writeFiles(worktree, { 'plan.md': PLAN.replace('long name', 'name over 10 characters') }));
    expect(result).toEqual(invalid(['coverage']));
  });

  it('base', async () => {
    const result = await changing(() => {
      git(main, 'checkout', '-q', 'integration');
      git(main, 'commit', '-q', '--allow-empty', '-m', 'merged');
      git(worktree, 'merge', '-q', '--ff-only', 'integration');
    });
    expect(result).toEqual(invalid(['base']));
  });

  it('missing map: the same unrelated edit refuses reuse', async () => {
    writeFiles(worktree, { 'src/limit.js': "export const limit = Number((await import(process.env.LIMIT)).default);\n" });
    const before = await identity();
    expect(before.map).toBeNull();
    expect(before.dependencies).toBeNull();
    writeFiles(worktree, { 'src/other.js': 'export const other = 2;\n' });
    expect(compare(before, await identity())).toEqual(invalid(['dependency_map']));
  });
});

describe('what changes nothing', () => {
  it('a tick in the plan file', async () => {
    expect(await changing(() => writeFiles(worktree, { 'plan.md': PLAN.replace('[ ] Refuse an', '[x] Refuse an') }))).toEqual(unchanged);
  });

  it('an ignored progress note', async () => {
    expect(await changing(() => writeFiles(worktree, { 'notes/progress.md': 'half way\n' }))).toEqual(unchanged);
  });

  it('variables of the crew and of the shell', async () => {
    const env = { ...ENV, CREW_MEMBER: 'm9', PWD: '/srv/app', OLDPWD: '/srv', SHLVL: '3', _: '/usr/bin/env', TMUX_PANE: '%1' };
    expect(await changing(() => {}, { env })).toEqual(unchanged);
  });

  it('an unrelated file under a complete map, with the comparison returned', async () => {
    const before = await identity();
    expect(before.map).toEqual(['src/limit.js', 'src/name.js', 'test/name.test.js', 'test/names.json', 'test/setup.js', 'vitest.config.js']);
    writeFiles(worktree, { 'src/other.js': 'export const other = 2;\n' });
    const after = await identity();
    expect(compare(before, after)).toEqual({
      same: true, changed: [],
      comparison: { from: before.material, to: after.material, files: ['src/other.js'], digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
  });

  it('the risk is named as the check names it', async () => {
    expect((await identity()).risk).toBe('input-validation');
  });

  it('another worktree at the same content', async () => {
    const other = linkedWorktree(main, 'second');
    expect(await identity({ worktree: other })).toEqual(await identity());
  });
});

describe('secrets', () => {
  it('no environment value appears in the identity', async () => {
    expect(JSON.stringify(await identity())).not.toContain('sentinel-secret-value');
  });

  it.each([
    [{ ...ENV, BROKEN: 7 }],
    [{ ...ENV, API_TOKEN: ['sentinel-secret-value'] }],
  ])('nor in an error', async env => {
    const error = await identity({ env }).then(() => null, caught => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain('sentinel-secret-value');
  });
});

describe('the dependency map is null when it is not proven complete', () => {
  const map = source => {
    writeFiles(worktree, { 'src/probe.js': source });
    return dependencyMap({ worktree, entries: ['src/probe.js'] });
  };

  it.each([
    "await import(name);", "await import(`./${name}.js`);", "const a = require(name);", "const r = require; r('./limit.js');",
    "import.meta.glob('./*.js');", "import fs from 'node:fs';", "import { readFile } from 'fs/promises';",
    "import { spawn } from 'node:child_process';", "import { Worker } from 'node:worker_threads';",
    "import { createRequire } from 'node:module';", "import x from './missing.js';", "import x from 'not-installed';",
    "import x from '../../outside.js';", "eval('1');", "const s = 'unterminated;",
  ])('%s', source => {
    expect(map(source)).toBeNull();
  });

  it('follows static, re-exported, literal dynamic and required files, not comments or strings', () => {
    expect(map([
      "// import './missing.js'", "/* require(name) */", "const text = \"import './missing.js'\";", 'const pattern = /import\\(/;',
      "import './limit.js';", "export * from './other.js';", "const later = () => import('./name.js');",
    ].join('\n'))).toEqual(['src/limit.js', 'src/name.js', 'src/other.js', 'src/probe.js']);
  });

  it('accepts an installed package and refuses one linked into the repository', () => {
    writeFiles(worktree, { 'node_modules/kit/package.json': '{}', 'lib/package.json': '{}', 'lib/index.js': '' });
    expect(map("import 'kit';")).toEqual(['src/probe.js']);
    symlinkSync(path.join(worktree, 'lib'), path.join(worktree, 'node_modules', 'mine'));
    expect(map("import 'mine';")).toBeNull();
  });

  it('is null for a runner that is not JavaScript', () => {
    writeFiles(worktree, { 'test_name.py': 'def test_name(): pass\n' });
    expect(dependencyMap({ worktree, entries: ['test_name.py'] })).toBeNull();
  });

  it('is null when a configuration renames modules', async () => {
    writeFiles(worktree, { 'vitest.config.js': "export default { resolve: { alias: { kit: './src' } } };\n" });
    expect((await identity()).map).toBeNull();
  });
});

describe('doubts the map must not pass over', () => {
  const map = (source, extra = {}) => {
    writeFiles(worktree, { 'src/probe.js': source, ...extra });
    return dependencyMap({ worktree, entries: ['src/probe.js'] });
  };

  it('keeps the snapshot file in the map, there or not', () => {
    expect(map('export const a = 1;')).toEqual(['src/probe.js']);
    expect(map('expect(a).toMatchSnapshot();')).toEqual(['src/__snapshots__/probe.js.snap', 'src/probe.js']);
  });

  it.each([
    'expect(a).toMatchFileSnapshot(file);', "vi.mock('./limit.js');", "jest.doMock('./limit.js');",
    "const x = (a) / 2 + '/'; import(name);", "if (a) /'/.test(a); import(name); //'", "{} /`/.test(a); import(name); //`",
    "import p from 'glob/sync';", "import f from 'fs-extra/esm';", 'process.loadEnvFile();', "process['bind' + 'ing']('fs');",
    "globalThis['req' + 'uire']('fs');", "process.binding('fs');",
  ])('%s', source => {
    expect(map(source)).toBeNull();
  });

  it('follows a mock that brings its own factory, and reads a plain division', () => {
    expect(map("vi.mock('./limit.js', () => ({}));\nconst half = (a + b) / 2;")).toEqual(['src/limit.js', 'src/probe.js']);
  });

  it('is null for a file of a kind it cannot read', () => {
    expect(map("import App from './App.vue';", { 'src/App.vue': '<template/>' })).toBeNull();
    expect(map("import data from './data.json';", { 'src/data.json': '{}' })).toEqual(['src/data.json', 'src/probe.js']);
  });

  it.each([
    "export default { test: { setupFiles: [path.join(here, 'setup.js')] } };",
    "export default { test: { setupFiles: './missing' } };",
    "export default { test: { root: './src' } };",
    "export default { test: { globalSetup: setup } };",
  ])('is null for the configuration %s', async config => {
    writeFiles(worktree, { 'vitest.config.js': config });
    expect((await identity()).map).toBeNull();
  });

  it('follows a setup file named without its extension', async () => {
    writeFiles(worktree, { 'vitest.config.js': "export default { test: { setupFiles: './test/setup' } };\n" });
    expect((await identity()).map).toContain('test/setup.js');
    expect(await changing(() => writeFiles(worktree, { 'test/setup.js': 'globalThis.ready = 2;\n' }))).toEqual(invalid(['configuration']));
  });

  it.each(['node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml', 'node_modules/.yarn-state.yml', 'node_modules/.yarn-integrity'])(
    'counts %s as part of the toolchain', async record => {
      expect(await changing(() => writeFiles(worktree, { [record]: 'changed\n' }))).toEqual(invalid(['toolchain']));
    });

  it('counts the installed Python packages of a pytest check', async () => {
    writeFiles(worktree, { 'test_a.py': 'def test_a(): pass\n' });
    const over = { check: { ...CHECK, runner: 'pytest', file: 'test_a.py', reads: [] }, env: { PATH: `${folder.root}/bin:/usr/bin:/bin` } };
    const python = version => {
      writeFiles(folder.root, { 'bin/python3': `#!/bin/sh\necho '${version}'\n` });
      chmodSync(path.join(folder.root, 'bin/python3'), 0o755);
    };
    python('pytest==1');
    const before = await identity(over);
    python('pytest==2');
    expect((await identity(over)).toolchain).not.toBe(before.toolchain);
  });
});

describe('a check', () => {
  it('is keyed by runner, folder, file and name only', () => {
    expect(checkKey({ ...CHECK, risk: 'other', purpose: 'repeat', reason: 'flaky', reads: [] })).toBe(checkKey(CHECK));
    expect(checkKey({ ...CHECK, name: 'another' })).not.toBe(checkKey(CHECK));
    expect(validateCheck(CHECK)).toBe(CHECK);
  });

  it.each([
    ['runner', { runner: 'jest' }], ['cwd', { cwd: 'test' }], ['file', { file: '/srv/app/a.test.js' }], ['file', { file: '../a.test.js' }],
    ['file', { cwd: 'src/' }], ['name', { name: ' ' }], ['name', { name: 'a\nb' }], ['risk', { risk: 'Not Kebab' }],
    ['purpose', { purpose: 'other' }], ['reason', { reason: 'why' }], ['reason', { purpose: 'repeat' }],
    ['reads', { reads: null }], ['reads', { reads: ['../x'] }], ['reads', { reads: Array.from({ length: 21 }, (_, n) => `f${n}`) }],
    ['extra', { extra: 1 }],
  ])('refuses a wrong %s: %o', (field, over) => {
    expect(() => validateCheck({ ...CHECK, ...over })).toThrow(new RegExp(`check\\.${field}`));
  });

  it.each(['final', 'independent', 'heldout'])('refuses the purpose %s, which belongs to the verifier', purpose => {
    expect(() => validateCheck({ ...CHECK, purpose })).toThrow(/belongs to the workflow verifier/);
  });

  it('cannot read a test file that is not there', async () => {
    rmSync(path.join(worktree, 'test/name.test.js'));
    await expect(identity()).rejects.toThrow(/test\/name\.test\.js/);
  });

  it('cannot be compared with an identity that lacks a field', async () => {
    const whole = await identity();
    const { toolchain: _, ...rest } = whole;
    expect(() => compareIdentity({ before: rest, after: whole, changedFiles: [] })).toThrow(/before\.toolchain/);
    expect(() => compareIdentity({ before: whole, after: whole, changedFiles: null })).toThrow(/changedFiles/);
  });
});
