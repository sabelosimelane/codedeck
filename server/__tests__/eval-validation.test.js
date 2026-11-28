import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCaseFiles } from '../evals/case-files.js';
import { validateCase } from '../evals/validation.js';
import { normalizeManifest, validateCreateBody, validateValidationRecord } from '../../shared/eval-cases.mjs';

const cleanups = [];
afterEach(() => cleanups.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codedeck-eval-'));
  cleanups.push(dir);
  return dir;
};

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(repo, name, content, message) {
  const { mkdirSync, writeFileSync } = process.getBuiltinModule('node:fs');
  mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  writeFileSync(path.join(repo, name), content);
  git(repo, 'add', name);
  git(repo, 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** Source has value 1; the solution sets it to 2; hidden commit holds the hidden file. */
function fixture() {
  const repo = temp();
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.email', 'eval@test.local');
  git(repo, 'config', 'user.name', 'Eval Test');
  const source = commitFile(repo, 'value.txt', '1\n', 'source');
  const solution = commitFile(repo, 'value.txt', '2\n', 'solution');
  const hidden = commitFile(repo, 'expected.txt', 'hidden\n', 'hidden');
  return { repo, source, solution, hidden };
}

const check = (overrides = {}) => ({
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

function makeCase(fixtureParts, overrides = {}) {
  const { repo, source, solution, hidden } = fixtureParts;
  return validateCreateBody({
    name: 'Value case',
    role: 'Developer',
    kind: 'developer',
    project: 'shop',
    repository: 'api',
    sourceCommit: source,
    seed: null,
    seedCommitted: false,
    solution: { from: source, to: solution },
    hidden: { commit: hidden, paths: ['expected.txt'] },
    prompt: 'Set the value to two.',
    readOnly: false,
    progressFile: null,
    notes: [],
    setup: false,
    checks: [check()],
    checkPatches: {},
    ticks: [],
    signal: null,
    referenceSec: 60,
    timeLimitSec: 120,
    ...overrides,
  });
}

async function builtCase(overrides = {}) {
  const parts = fixture();
  const body = makeCase(parts, overrides);
  const casesRoot = temp();
  await buildCaseFiles({ checkoutPath: parts.repo, value: body, casesRoot, caseId: 'case-1' });
  return { casesRoot, manifest: normalizeManifest(body) };
}

describe('validateCase', () => {
  it('records a timed out validation check as timed out', async () => {
    const { casesRoot, manifest } = await builtCase({ kind: 'tester', solution: null, checks: [check({ command: 'sleep 10', timeoutSec: 5 })] });
    const record = await validateCase({ casesRoot, caseId: 'case-1', kind: 'tester', manifest, revision: 1, workRoot: temp() });
    expect(record.before[0]).toMatchObject({ observed: 'fail', timedOut: true });
    // The timed-out record survives the storage guard, so storage and response keep it.
    expect(validateValidationRecord(record).before[0]).toMatchObject({ observed: 'fail', timedOut: true });
  }, 15000);

  it('a sound case reports each check before and after, and passes', async () => {
    const { casesRoot, manifest } = await builtCase();
    const workRoot = temp();
    const record = await validateCase({ casesRoot, caseId: 'case-1', kind: 'developer', manifest, revision: 3, workRoot, now: () => '2026-11-28T10:20:40.000Z' });
    expect(record.revision).toBe(3);
    expect(record.passed).toBe(true);
    expect(record.problems).toEqual([]);
    expect(record.before).toEqual([{ checkId: 'value-check', expected: 'fail', observed: 'fail', exitCode: 1, ms: expect.any(Number), timedOut: false }]);
    expect(record.after).toEqual([{ checkId: 'value-check', expected: 'pass', observed: 'pass', exitCode: 0, ms: expect.any(Number), timedOut: false }]);
    // The throw-away repositories are removed, including their work root.
    expect(existsSync(workRoot)).toBe(false);
  });

  it('a check whose outcome differs from before or expect leaves draft with the problem in words', async () => {
    // The solution sets the wrong value: after stays fail.
    const parts = fixture();
    const wrong = commitFile(parts.repo, 'value.txt', '3\n', 'wrong solution');
    const body = makeCase(parts, { solution: { from: parts.source, to: wrong } });
    const casesRoot = temp();
    await buildCaseFiles({ checkoutPath: parts.repo, value: body, casesRoot, caseId: 'case-1' });
    const record = await validateCase({ casesRoot, caseId: 'case-1', manifest: normalizeManifest(body), revision: 1, workRoot: temp(), now: () => '2026-11-28T10:20:40.000Z' });
    expect(record.passed).toBe(false);
    expect(record.problems.join(' ')).toMatch(/value-check/);
  });

  it('a case where no required check can fail reports it in words', async () => {
    const { casesRoot, manifest } = await builtCase({ checks: [check({ before: 'pass', expect: 'pass' })] });
    const record = await validateCase({ casesRoot, caseId: 'case-1', kind: 'developer', manifest, revision: 1, workRoot: temp(), now: () => '2026-11-28T10:20:40.000Z' });
    expect(record.passed).toBe(false);
    expect(record.problems.join(' ')).toMatch(/cannot fail/i);
  });

  it('a developer case without a solution reports it in words', async () => {
    const { casesRoot, manifest } = await builtCase({ kind: 'developer', solution: null });
    const record = await validateCase({ casesRoot, caseId: 'case-1', kind: 'developer', manifest, revision: 1, workRoot: temp(), now: () => '2026-11-28T10:20:40.000Z' });
    expect(record.passed).toBe(false);
    expect(record.problems.join(' ')).toMatch(/solution/);
  });

  it('copies the hidden files in before scoring', async () => {
    const { casesRoot, manifest } = await builtCase({
      checks: [check(), check({ id: 'hidden-check', label: 'hidden file present', command: 'test "$(cat expected.txt)" = hidden', expect: 'pass', before: 'pass' })],
    });
    const record = await validateCase({ casesRoot, caseId: 'case-1', kind: 'developer', manifest, revision: 1, workRoot: temp(), now: () => '2026-11-28T10:20:40.000Z' });
    expect(record.before).toEqual([
      { checkId: 'value-check', expected: 'fail', observed: 'fail', exitCode: 1, ms: expect.any(Number), timedOut: false },
      { checkId: 'hidden-check', expected: 'pass', observed: 'pass', exitCode: 0, ms: expect.any(Number), timedOut: false },
    ]);
    expect(record.passed).toBe(true);
  });
});
