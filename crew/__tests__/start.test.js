import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkNativeModule } from '../src/start-check.js';

const bin = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));
const json = relative => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));

describe('the package', () => {
  it('is a workspace of the repository with one test worker', async () => {
    expect(json('../../package.json').workspaces).toContain('crew');
    expect((await import('../vitest.config.js')).default.test.maxWorkers).toBe(1);
  });

  it('uses the version of better-sqlite3 the server uses', () => {
    expect(json('../package.json').dependencies['better-sqlite3']).toBe(json('../../server/package.json').dependencies['better-sqlite3']);
  });
});

describe('the start check', () => {
  it('loads the native module under the Node that runs the tests', () => {
    expect(() => checkNativeModule()).not.toThrow();
  });

  it('names the Node in use, its module version and the one the module was built for', () => {
    const load = () => {
      throw new Error('The module was compiled against a different Node.js version using\nNODE_MODULE_VERSION 115. This version of Node.js requires\nNODE_MODULE_VERSION 127.');
    };
    expect(() => checkNativeModule({ load, nodeVersion: 'v22.0.0', moduleVersion: '127' }))
      .toThrow(/better-sqlite3 .*Node v22\.0\.0 \(module version 127\).*built for module version 115/);
  });

  it('keeps the reason when the failure is not a version mismatch', () => {
    expect(() => checkNativeModule({ load: () => { throw new Error('no such file'); }, nodeVersion: 'v22.0.0', moduleVersion: '127' }))
      .toThrow(/better-sqlite3 .*Node v22\.0\.0.*no such file/);
  });

  it('refuses a load that is not a function and missing versions', () => {
    expect(() => checkNativeModule({ load: null })).toThrow(/load must be a function/);
    expect(() => checkNativeModule({ nodeVersion: '' })).toThrow(/nodeVersion/);
    expect(() => checkNativeModule({ moduleVersion: '' })).toThrow(/moduleVersion/);
  });
});

describe('the command', () => {
  it('prints its version', () => {
    expect(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' })).toBe(`codedeck-crew ${json('../package.json').version}\n`);
  });

  it.each([[['run', '--profile', 'standard']], [['launch']], [[]]])('refuses %j and says why', (args) => {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/codedeck-crew: /);
  });
});
