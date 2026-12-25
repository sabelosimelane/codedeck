import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

const bin = fileURLToPath(new URL('../bin/codedeck-crew.mjs', import.meta.url));
let folder;
beforeEach(() => { folder = temporaryFolder(); });
afterEach(() => folder.remove());

/** Runs `codedeck-crew models` for an owner whose only programs are the ones a test puts in `bin`. */
function models(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [bin, 'models', ...args], {
    encoding: 'utf8', env: { HOME: folder.root, PATH: `${path.join(folder.root, 'bin')}:/usr/bin:/bin` },
  });
  return { status, stderr, of: id => JSON.parse(stdout).find(one => one.id === id) };
}
const codexKnows = value => writeFiles(folder.root, { '.codex/models_cache.json': typeof value === 'string' ? value : JSON.stringify(value) });
function opencode(script) {
  writeFiles(folder.root, { 'bin/opencode': `#!/bin/sh\n${script}\n` });
  chmodSync(path.join(folder.root, 'bin/opencode'), 0o755);
}

describe('codedeck-crew models', () => {
  it('lists what each CLI offers', () => {
    codexKnows({ models: [{ slug: 'gpt-new', visibility: 'list' }, { slug: 'internal', visibility: 'hide' }, { slug: 'gpt-old', visibility: 'list' }] });
    // Its own server ends with it; the shared one would stay behind.
    opencode('[ "$*" = "models --standalone" ] || exit 9; echo lab/one; echo "lab/~latest"; echo lab/two');
    const found = models();
    expect(found.status).toBe(0);
    expect(found.of('claude')).toEqual({ id: 'claude', models: ['fable', 'opus', 'sonnet', 'haiku'], problem: null });
    expect(found.of('codex')).toEqual({ id: 'codex', models: ['gpt-new', 'gpt-old'], problem: null });
    // `lab/~latest` is no name a profile may hold.
    expect(found.of('opencode')).toEqual({ id: 'opencode', models: ['lab/one', 'lab/two'], problem: null });
  });

  it('says why one CLI has no list, and still lists the others', () => {
    const found = models();
    expect(found.status).toBe(0);
    expect(found.of('codex')).toEqual({ id: 'codex', models: [], problem: expect.stringMatching(/^Codex has not stored its models/) });
    expect(found.of('opencode')).toEqual({ id: 'opencode', models: [], problem: expect.stringMatching(/not installed/) });
    expect(found.of('claude').models).toContain('opus');
  });

  it.each([
    ['{', /not JSON/],
    [{ models: {} }, /models must be a list/],
    [{ models: [{ visibility: 'list' }] }, /models\[0\]\.slug/],
    [{ models: [{ slug: 'gpt-new' }] }, /models\[0\]\.visibility/],
    [{ models: [] }, /no model/],
  ])('refuses a Codex list it cannot read: %j', (stored, problem) => {
    codexKnows(stored);
    expect(models().of('codex')).toEqual({ id: 'codex', models: [], problem: expect.stringMatching(problem) });
  });

  it('reports an OpenCode that fails or lists nothing', () => {
    opencode('echo broken >&2; exit 3');
    expect(models().of('opencode')).toEqual({ id: 'opencode', models: [], problem: expect.stringMatching(/broken/) });
    opencode('exit 0');
    expect(models().of('opencode').problem).toMatch(/no model/);
  });

  it('takes no options', () => {
    const { status, stderr } = models('--all');
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/takes no options/);
  });
});
