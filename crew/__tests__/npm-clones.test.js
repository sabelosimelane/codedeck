import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProjectConfig } from '../src/config.js';
import { createMemberWorktree } from '../src/worktrees.js';
import { git, linkedWorktree, repository, temporaryFolder, writeFiles } from '../test-support/repo.js';

const helper = fileURLToPath(new URL('../src/clone-npm.py', import.meta.url));
// macOS getattrlist(2), ATTR_CMNEXT_CLONEID. Identical bytes alone do not prove shared storage.
const cloneIds = files => execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `
import ctypes, os, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
request = struct.pack('=HH5I', 5, 0, 0, 0, 0, 0, 0x100)
for name in sys.argv[1:]:
    result = ctypes.create_string_buffer(12)
    if libc.getattrlist(os.fsencode(name), request, result, len(result), 0x20):
        raise OSError(ctypes.get_errno(), 'getattrlist')
    print(struct.unpack('=IQ', result.raw)[1])
`, ...files], { encoding: 'utf8' }).trim().split('\n');

const contents = Buffer.alloc(256 * 1024, 65);
const file = (member, name = 'tool') => path.join(member.path, 'node_modules', 'pkg', name);
const install = 'npm ci --no-audit --no-fund';
const invoke = cwd => execFileSync('/usr/bin/python3', ['-I', '-B', helper], { cwd, stdio: 'pipe' });

describe.skipIf(process.platform !== 'darwin')('macOS npm member installs', () => {
  let folder, create;
  beforeEach(() => {
    folder = temporaryFolder();
    const home = path.join(folder.root, 'state');
    const runWorktree = linkedWorktree(repository(folder.root, {
      '.gitignore': 'node_modules/\n', 'package.json': '{}', 'package-lock.json': '{}',
    }));
    const commit = git(runWorktree, 'rev-parse', 'HEAD');
    const bin = path.join(folder.root, 'bin');
    writeFiles(bin, { npm: `#!/usr/bin/env node
const fs = require('node:fs');
fs.mkdirSync('node_modules/pkg', { recursive: true });
for (const name of ['tool', 'changed', 'permissions', 'multiple', 'linked']) {
  fs.writeFileSync('node_modules/pkg/' + name, Buffer.alloc(256 * 1024, 65), { mode: 0o755 });
}
fs.writeFileSync('node_modules/pkg/small', 'local');
fs.writeFileSync('node_modules/installed', process.cwd());
` });
    chmodSync(path.join(bin, 'npm'), 0o755);
    const services = {
      preflight: async () => {},
      start: async () => ({ env: { PATH: bin + ':' + process.env.PATH } }),
      init: async () => {},
    };
    create = (memberId, setup = [install]) => createMemberWorktree({
      runWorktree, commit, home, runId: '0a1b2c3d-0000-4000-8000-000000000000', memberId, services,
      config: validateProjectConfig({ version: 1, setup, checks: { piece: ['true'] } }),
    });
  });
  afterEach(() => folder.remove());

  it('shares large files with the first member across concurrent setups, keeping independent files in both directions', async () => {
    const first = await create('m1');
    const [second, third] = await Promise.all([create('m2'), create('m3')]);
    const files = [first, second, third].map(member => file(member));
    for (const member of [first, second, third]) {
      expect(readFileSync(path.join(member.path, 'node_modules/installed'), 'utf8')).toBe(member.path);
      expect(lstatSync(file(member)).isFile()).toBe(true);
      expect(statSync(file(member)).mode & 0o777).toBe(0o755);
    }
    expect(new Set(files.map(name => statSync(name).ino)).size).toBe(3);
    expect(new Set(cloneIds(files)).size).toBe(1);
    writeFileSync(files[0], 'edited by first');
    expect(readFileSync(files[1]).equals(contents)).toBe(true);
    writeFileSync(files[1], 'edited by second');
    expect(readFileSync(files[0], 'utf8')).toBe('edited by first');
    expect(readFileSync(files[2]).equals(contents)).toBe(true);
  });

  it('preserves fresh output when source bytes, permissions or links differ and leaves all existing files alone', async () => {
    const first = await create('m1');
    writeFileSync(file(first, 'changed'), Buffer.alloc(contents.length, 66));
    chmodSync(file(first, 'permissions'), 0o600);
    linkSync(file(first, 'multiple'), file(first, 'alias'));
    renameSync(file(first, 'linked'), file(first, 'real'));
    symlinkSync('real', file(first, 'linked'));
    const second = await create('m2');
    for (const name of ['changed', 'permissions', 'multiple', 'linked', 'small']) {
      expect(new Set(cloneIds([file(first, name), file(second, name)])).size).toBe(2);
      expect(lstatSync(file(second, name)).isFile()).toBe(true);
    }
    expect(readFileSync(file(second, 'changed')).equals(contents)).toBe(true);
    expect(readFileSync(file(first, 'changed'))[0]).toBe(66);
    expect(statSync(file(second, 'permissions')).mode & 0o777).toBe(0o755);
    expect(lstatSync(file(first, 'linked')).isSymbolicLink()).toBe(true);
    expect(new Set(cloneIds([file(first), file(second)])).size).toBe(1);
  });

  it.each(['package.json', 'package-lock.json'])('does not reuse files across a changed %s', async name => {
    const first = await create('m1');
    writeFileSync(path.join(first.path, name), '{"changed":true}');
    const second = await create('m2');
    writeFileSync(second.path + '.unready', '');
    expect(invoke(second.path).toString()).toContain('0 files');
    expect(new Set(cloneIds([file(first), file(second)])).size).toBe(2);
  });

  it('leaves custom setup and unready first members alone', async () => {
    const first = await create('m1');
    const custom = await create('m2', [install, 'true']);
    writeFileSync(first.path + '.unready', '');
    const third = await create('m3');
    expect(new Set(cloneIds([file(first), file(custom), file(third)])).size).toBe(3);
  });

  it('does not follow a symlink through a donor directory or the destination', async () => {
    const first = await create('m1');
    const pkg = path.dirname(file(first));
    renameSync(pkg, pkg + '-elsewhere');
    symlinkSync(pkg + '-elsewhere', pkg);
    const second = await create('m2');
    expect(new Set(cloneIds([file(first), file(second)])).size).toBe(2);
    const installed = path.join(second.path, 'node_modules');
    renameSync(installed, installed + '-elsewhere');
    symlinkSync(installed + '-elsewhere', installed);
    writeFileSync(second.path + '.unready', '');
    expect(() => invoke(second.path)).toThrow(/node_modules/);
    expect(existsSync(file(first))).toBe(true);
  });

  it('never replaces a linked destination or touches the file it references', async () => {
    const first = await create('m1');
    const second = await create('m2', [install, 'true']);
    writeFileSync(second.path + '.unready', '');
    const linked = file(second, 'linked');
    renameSync(linked, linked + '-saved');
    symlinkSync(linked + '-saved', linked);
    linkSync(file(second, 'multiple'), file(second, 'alias'));
    const before = statSync(linked).ino;
    expect(invoke(second.path).toString()).toContain('3 files');
    expect(statSync(linked).ino).toBe(before);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(statSync(file(second, 'multiple')).nlink).toBe(2);
    expect(new Set(cloneIds([file(first), file(second)])).size).toBe(1);
  });

  it('refuses any invocation outside a preparing member, including a ready member', async () => {
    const first = await create('m1');
    const second = await create('m2');
    for (const cwd of [folder.root, first.path, second.path]) expect(() => invoke(cwd)).toThrow(/preparing member/);
  });
});
