import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCaseFiles, assertCaseReadable, listCaseFiles } from '../evals/case-files.js';
import { buildEvalRepository, repoCommitCount } from '../evals/eval-repository.js';
import { runChecks } from '../evals/check-runner.js';
import { normalizeManifest, validateCreateBody } from '../../shared/eval-cases.mjs';

const COMMIT_LEN = 40;
const cleanups = [];
afterEach(() => {
  vi.unstubAllEnvs();
  cleanups.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codedeck-eval-'));
  cleanups.push(dir);
  return dir;
};

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(repo, name, content, message) {
  const target = path.join(repo, name);
  const { mkdirSync, writeFileSync } = process.getBuiltinModule('node:fs');
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** A repository with A (value 1), then B (value 2 plus a hidden file). */
function fixture() {
  const repo = temp();
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.email', 'eval@test.local');
  git(repo, 'config', 'user.name', 'Eval Test');
  const source = commitFile(repo, 'value.txt', '1\n', 'source');
  const solution = commitFile(repo, 'value.txt', '2\n', 'solution');
  git(repo, 'show', `${solution}:value.txt`);
  const hidden = commitFile(repo, 'expected.txt', 'hidden\n', 'hidden');
  return { repo, source, solution, hidden };
}

const soundCheck = (overrides = {}) => ({
  id: 'value-check',
  label: 'value is two',
  command: 'test "$(cat value.txt)" = 2',
  patch: false,
  expect: 'pass',
  before: 'fail',
  required: true,
  timeoutSec: 60,
  ...overrides,
});

const value = (overrides = {}) => validateCreateBody({
  name: 'Value case',
  role: 'Developer',
  kind: 'developer',
  project: 'shop',
  repository: 'api',
  sourceCommit: overrides.sourceCommit ?? fixturesSource(),
  seed: null,
  seedCommitted: false,
  solution: null,
  hidden: { commit: fixturesHidden(), paths: [] },
  prompt: 'Set the value to two.',
  readOnly: false,
  progressFile: null,
  notes: [],
  setup: false,
  checks: [soundCheck()],
  checkPatches: {},
  ticks: [],
  signal: null,
  referenceSec: 60,
  timeLimitSec: 120,
  ...overrides,
});

let fixturesSource = () => { throw new Error('no fixture'); };
let fixturesHidden = () => { throw new Error('no fixture'); };

function setupCase(overrides = {}) {
  const { repo, source, solution, hidden } = fixture();
  fixturesSource = () => source;
  fixturesHidden = () => hidden;
  const casesRoot = temp();
  const body = value({ sourceCommit: source, solution: { from: source, to: solution }, hidden: { commit: hidden, paths: [] }, ...overrides });
  return { repo, source, solution, hidden, casesRoot, body };
}

describe('buildCaseFiles', () => {
  it('writes exactly the files the manifest names', async () => {
    const { repo, casesRoot, body } = setupCase();
    const files = await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    const names = files.map((file) => file.name);
    expect(names).toEqual(['solution.patch', 'source.tar']);
    for (const file of files) expect(file.bytes).toBeGreaterThan(0);
    expect(listCaseFiles(casesRoot, 'case-1').map((file) => file.name)).toEqual(names);
  });

  it('writes seed, hidden, check patches and notes alongside', async () => {
    const seedPatch = 'diff --git a/seeded.txt b/seeded.txt\nnew file mode 100644\nindex 0000000..3be9c85\n--- /dev/null\n+++ b/seeded.txt\n@@ -0,0 +1 @@\n+seed\n';
    const checkPatch = 'diff --git a/patched.txt b/patched.txt\nnew file mode 100644\nindex 0000000..3be9c85\n--- /dev/null\n+++ b/patched.txt\n@@ -0,0 +1 @@\n+patched\n';
    const { repo, casesRoot, body } = setupCase({
      seed: { patch: seedPatch },
      checks: [soundCheck({ patch: true, id: 'p1' })],
      checkPatches: { p1: checkPatch },
      notes: [{ name: '01-develop.md', content: 'notes here' }],
    });
    const files = await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    expect(files.map((file) => file.name).sort()).toEqual(
      ['checks/p1.patch', 'notes/01-develop.md', 'seed.patch', 'solution.patch', 'source.tar'].sort());
    expect(readFileSync(path.join(casesRoot, 'case-1', 'notes', '01-develop.md'), 'utf8')).toBe('notes here');
  });

  it('an unknown commit returns 422 and leaves no case and no folder', async () => {
    const { repo, casesRoot } = setupCase();
    const body = value({ sourceCommit: '0'.repeat(COMMIT_LEN) });
    await expect(buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' }))
      .rejects.toMatchObject({ status: 422 });
    expect(listCaseFiles(casesRoot, 'case-1')).toEqual([]);
  });

  it('a missing hidden path returns 422 and leaves no folder', async () => {
    const { repo, casesRoot, hidden, source, solution } = setupCase();
    const body = value({ sourceCommit: source, solution: { from: source, to: solution }, hidden: { commit: hidden, paths: ['nope.txt'] } });
    await expect(buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' }))
      .rejects.toMatchObject({ status: 422 });
    expect(listCaseFiles(casesRoot, 'case-1')).toEqual([]);
  });

  it('a patch that does not apply returns 422 and leaves no folder', async () => {
    const { repo, casesRoot } = setupCase();
    const body = value({ seed: { patch: 'not a patch at all' } });
    await expect(buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' }))
      .rejects.toMatchObject({ status: 422 });
    expect(listCaseFiles(casesRoot, 'case-1')).toEqual([]);
  });

  it('rejects a non-applying solution even when no check has a patch', async () => {
    const { repo, casesRoot, body } = setupCase({ solution: { patch: 'not a patch at all' } });
    await expect(buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' }))
      .rejects.toMatchObject({ status: 422 });
    expect(listCaseFiles(casesRoot, 'case-1')).toEqual([]);
  });
});

// `tar` stops reading at the end marker of an archive. What is left in a pipe then fails the call (EPIPE)
// although everything was unpacked, and how much is left depends on how busy the machine is.
describe('a tar that stops reading early', () => {
  it('still unpacks the snapshot a new case is checked against', async () => {
    const { repo, casesRoot, body } = setupCase();
    const tar = execFileSync('/bin/sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
    const bin = temp();
    writeFileSync(path.join(bin, 'tar'), `#!/bin/sh\nexec '${tar}' "$@" < /dev/null\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
    const files = await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    expect(files.map((file) => file.name)).toEqual(['solution.patch', 'source.tar']);
  });

  it('still unpacks a stored case for its run', async () => {
    const { repo, casesRoot, body } = setupCase();
    await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    // More padding behind the end marker than any pipe holds.
    appendFileSync(path.join(casesRoot, 'case-1', 'source.tar'), Buffer.alloc(1024 * 1024));
    const { repoPath } = await buildEvalRepository({ casesRoot, caseId: 'case-1', manifest: normalizeManifest(body), workDir: path.join(temp(), 'w1') });
    expect(readFileSync(path.join(repoPath, 'value.txt'), 'utf8')).toBe('1\n');
  });
});

describe('assertCaseReadable', () => {
  it('a missing or extra file is unreadable, naming it', async () => {
    const { repo, casesRoot, body } = setupCase();
    await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    const manifest = normalizeManifest(body);
    rmSync(path.join(casesRoot, 'case-1', 'solution.patch'));
    await expect(assertCaseReadable(casesRoot, 'case-1', manifest)).rejects.toThrow(/solution\.patch/);
  });

  it('an extra file is unreadable, naming it', async () => {
    const { repo, casesRoot, body } = setupCase();
    await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    const { writeFileSync } = process.getBuiltinModule('node:fs');
    writeFileSync(path.join(casesRoot, 'case-1', 'stowaway.txt'), 'x');
    const manifest = normalizeManifest(body);
    await expect(assertCaseReadable(casesRoot, 'case-1', manifest)).rejects.toThrow(/stowaway\.txt/);
  });
});

describe('buildEvalRepository', () => {
  it('holds the snapshot commit and the seed, and no other commit', async () => {
    const { repo, casesRoot, body } = setupCase({ seed: null });
    await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    const manifest = normalizeManifest(body);
    const workRoot = temp();
    const { repoPath } = await buildEvalRepository({ casesRoot, caseId: 'case-1', manifest, workDir: path.join(workRoot, 'w1') });
    expect(repoCommitCount(repoPath)).toBe(1);
    expect(git(repoPath, 'remote')).toBe('');
    expect(readFileSync(path.join(repoPath, 'value.txt'), 'utf8')).toBe('1\n');
  });

  it('refuses a solution that conflicts with the seed when the cases folder is inside another Git repository', async () => {
    // A staging folder inside a repository makes `git apply` skip every path outside
    // it without an error, so nothing would be checked (a dotfiles home, a worktree).
    const seedPatch = 'diff --git a/value.txt b/value.txt\nindex 257cc56..0cfbf08 100644\n--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-1\n+1-seeded\n';
    const { repo, body } = setupCase({ seed: { patch: seedPatch } });
    const casesRoot = path.join(repo, 'home', '.codedeck', 'evals', 'cases');
    await expect(buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' }))
      .rejects.toThrow('patch does not apply (solution)');
  });

  it('refuses a seed patch that writes outside the case snapshot and writes nothing there', async () => {
    const escape = 'diff --git a/../../escaped.txt b/../../escaped.txt\nnew file mode 100644\nindex 0000000..3be9c85\n--- /dev/null\n+++ b/../../escaped.txt\n@@ -0,0 +1 @@\n+seed\n';
    const { repo, casesRoot, body } = setupCase({ seed: { patch: escape } });
    await expect(buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' }))
      .rejects.toThrow('patch does not apply (seed)');
    const { existsSync } = process.getBuiltinModule('node:fs');
    expect(existsSync(path.join(casesRoot, 'escaped.txt'))).toBe(false);
    expect(existsSync(path.join(path.dirname(casesRoot), 'escaped.txt'))).toBe(false);
  });

  it('applies a seed that the solution builds on when the cases folder is inside another Git repository', async () => {
    const seedPatch = 'diff --git a/seeded.txt b/seeded.txt\nnew file mode 100644\nindex 0000000..3be9c85\n--- /dev/null\n+++ b/seeded.txt\n@@ -0,0 +1 @@\n+seed\n';
    const { repo, body } = setupCase({ seed: { patch: seedPatch } });
    const casesRoot = path.join(repo, 'home', '.codedeck', 'evals', 'cases');
    const files = await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
    expect(files.map((file) => file.name)).toEqual(['seed.patch', 'solution.patch', 'source.tar']);
  });

  it('commits the seed when asked and leaves it uncommitted otherwise', async () => {
    const seedPatch = 'diff --git a/seeded.txt b/seeded.txt\nnew file mode 100644\nindex 0000000..3be9c85\n--- /dev/null\n+++ b/seeded.txt\n@@ -0,0 +1 @@\n+seed\n';
    for (const seedCommitted of [true, false]) {
      const { repo, casesRoot, body } = setupCase({ seed: { patch: seedPatch }, seedCommitted });
      await buildCaseFiles({ checkoutPath: repo, value: body, casesRoot, caseId: 'case-1' });
      const manifest = normalizeManifest(body);
      const workRoot = temp();
      const { repoPath } = await buildEvalRepository({ casesRoot, caseId: 'case-1', manifest, workDir: path.join(workRoot, 'w1') });
      const dirty = git(repoPath, 'status', '--porcelain');
      expect(repoCommitCount(repoPath)).toBe(seedCommitted ? 2 : 1);
      expect(dirty === '').toBe(seedCommitted);
      expect(readFileSync(path.join(repoPath, 'seeded.txt'), 'utf8')).toBe('seed\n');
    }
  });
});

describe('runChecks', () => {
  it('runs one check with its outcome, exit code and time', async () => {
    const { repo } = fixture();
    const results = await runChecks({ repoPath: repo, checks: [soundCheck()], patchesDir: temp() });
    // The fixture is at the solution commit, so the value already reads 2.
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ checkId: 'value-check', expected: 'pass', observed: 'pass', exitCode: 0, timedOut: false });
    expect(results[0].ms).toBeGreaterThanOrEqual(0);
  });

  it('fails a check that times out and records it', async () => {
    const { repo } = fixture();
    const results = await runChecks({ repoPath: repo, checks: [soundCheck({ id: 'slow', command: 'sleep 30', timeoutSec: 1 })], patchesDir: temp() });
    expect(results[0]).toMatchObject({ checkId: 'slow', observed: 'fail', timedOut: true });
  });

  it('applies a check patch for the command and reverses it after', async () => {
    const repo = temp();
    git(repo, 'init', '-qb', 'main');
    git(repo, 'config', 'user.email', 'eval@test.local');
    git(repo, 'config', 'user.name', 'Eval Test');
    commitFile(repo, 'value.txt', '1\n', 'source');
    const patchesDir = temp();
    const { writeFileSync } = process.getBuiltinModule('node:fs');
    writeFileSync(path.join(patchesDir, 'p1.patch'), 'diff --git a/value.txt b/value.txt\nindex 257cc56..0cfbf08 100644\n--- a/value.txt\n+++ b/value.txt\n@@ -1 +1 @@\n-1\n+P\n');
    const results = await runChecks({
      repoPath: repo,
      checks: [soundCheck({ id: 'p1', patch: true, command: 'test "$(cat value.txt)" = P', timeoutSec: 60 })],
      patchesDir,
    });
    expect(results[0]).toMatchObject({ observed: 'pass' });
    expect(readFileSync(path.join(repo, 'value.txt'), 'utf8')).toBe('1\n');
  });

  it('a patch that does not apply fails an expect-fail check and scores a failure for expect-pass', async () => {
    const { repo } = fixture();
    const patchesDir = temp();
    const { writeFileSync } = process.getBuiltinModule('node:fs');
    writeFileSync(path.join(patchesDir, 'p1.patch'), 'not a patch');
    const results = await runChecks({
      repoPath: repo,
      checks: [
        soundCheck({ id: 'p1', patch: true, expect: 'fail', command: 'exit 1' }),
        soundCheck({ id: 'p2', patch: true, expect: 'pass', command: 'exit 0' }),
      ],
      patchesDir,
    });
    expect(results[0]).toMatchObject({ checkId: 'p1', observed: 'fail' });
    expect(results[0].scoringFailed).not.toBe(true);
    expect(results[1]).toMatchObject({ checkId: 'p2', observed: 'fail', scoringFailed: true });
  });

  it('keeps the last 4 KiB of output', async () => {
    const { repo } = fixture();
    const results = await runChecks({ repoPath: repo, checks: [soundCheck({ id: 'loud', command: 'seq 1 20000', expect: 'pass', before: 'pass' })], patchesDir: temp() });
    expect(results[0].tail.length).toBeLessThanOrEqual(4096);
    expect(results[0].tail).toMatch(/20000\n?$/);
  });
});
