import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { replacedDelivery, sameDeliveryTree } from '../pipelines/delivery-preimage.js';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// commit-tree lets us construct independent boards and merges without touching HEAD.
function repository(path = 'service.js') {
  const cwd = mkdtempSync(join(tmpdir(), 'delivery-proof-'));
  roots.push(cwd);
  const git = (...args) =>
    execFileSync('git', ['--literal-pathspecs', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  const commit = (parents, text, filename = path) => {
    if (text !== undefined) writeFileSync(join(cwd, filename), text);
    git('add', '-A');
    return git('commit-tree', git('write-tree'), ...parents.flatMap((p) => ['-p', p]), '-m', 'snapshot');
  };
  const input = (candidate, commit, parentCommit, sources) => ({
    cwd,
    path,
    candidate,
    fix: { commit, parentCommit },
    sources,
  });
  return { cwd, git, commit, input };
}

it('attributes disjoint removed lines to the integration merge across boards with identical content', async () => {
  const { cwd, git, commit, input } = repository('item[1].js');
  const root = commit([], 'const keep = 2;\n');
  const body = 'const start = 1;\nconst keep = 2;\n// old\nreturn start;\n';
  const member = commit([root], body);
  const delivery = commit([root, member]);
  const candidate = commit([delivery], 'return 7;', 'item1.js');
  const base = commit([]);
  const parent = commit([base], 'return 8;', 'item1.js');
  const patch = commit([parent], 'const start = 3;\nconst keep = 2;\nreturn 4;\n');
  const fix = commit([parent, patch]);
  git('config', 'diff.external', 'false');
  git('config', 'diff.poison.textconv', 'false');
  writeFileSync(join(cwd, '.gitattributes'), '*.js diff=poison\n');
  await expect(sameDeliveryTree(cwd, candidate, base)).resolves.toBe(true);
  await expect(sameDeliveryTree(cwd, candidate, parent)).resolves.toBe(false);
  await expect(replacedDelivery(input(candidate, fix, parent, [root, delivery, candidate]))).resolves.toBe(
    delivery,
  );
  await expect(replacedDelivery(input(candidate, fix, parent, [member]))).resolves.toBeNull();
  await expect(replacedDelivery(input(candidate, fix, patch, [delivery]))).rejects.toThrow(
    /fix.parentCommit/,
  );
});

it('requires the reported line to have been replaced when a verifier supplied one', async () => {
  const { commit, input } = repository();
  const a = commit([], 'const left = 1;\nreturn bad;');
  const fix = commit([a], 'const left = 1;\nreturn good;');
  const proof = input(a, fix, a, [a]);
  await expect(replacedDelivery({ ...proof, line: 2 })).resolves.toBe(a);
  await expect(replacedDelivery({ ...proof, line: 1 })).resolves.toBeNull();
});
it('rejects invalid verifier line numbers', async () => {
  const { input } = repository();
  const sha = 'a'.repeat(40);
  for (const line of [0, -1, 1.5, '1', undefined]) {
    await expect(replacedDelivery({ ...input(sha, sha, sha, []), line })).rejects.toThrow(/line/);
  }
});

it('requires a single eligible owner of every removed line, including comments', async () => {
  const { commit, input } = repository();
  const a = commit([], 'return bad;\n');
  const b = commit([a], '// added later\nreturn bad;\n');
  const fix = commit([b], 'return good;\n');
  for (const sources of [[a, b], [a], [b], []])
    await expect(replacedDelivery(input(b, fix, b, sources))).resolves.toBeNull();
  // Even when the relevant line survived, an intervening edit makes the blobs unequal.
  await expect(replacedDelivery(input(a, fix, b, [a]))).resolves.toBeNull();
});

it('recognises deletion of substantive code, including the last line without a newline', async () => {
  const { commit, input } = repository();
  const a = commit([], 'const left = 1;\nreturn bad;');
  const fix = commit([a], 'const left = 1;\n');
  await expect(replacedDelivery(input(a, fix, a, [a]))).resolves.toBe(a);
});

it.each([
  ['only additions', 'return x;\n', 'const x = 1;\nreturn x;\n'],
  ['line comments', '// return bad;\n', '// fixed\n'],
  ['block comments', '/*\nreturn bad;\n*/\n', '/*\nreturn good;\n*/\n'],
  ['trailing comments', 'return x; // bad\n', 'return x; // good\n'],
  ['whitespace', '  return x;\n', 'return x;\n'],
  ['punctuation', '}\n', '};\n'],
  ['binary data', 'bad\0before', 'good\0after'],
  ['no changes', 'return bad;\n', 'return bad;\n'],
])('withholds attribution for %s', async (_, before, after) => {
  const { commit, input } = repository();
  const a = commit([], before);
  const fix = commit([a], after);
  await expect(replacedDelivery(input(a, fix, a, [a]))).resolves.toBeNull();
});

it('does not attribute symlinks, unavailable checkouts, absent files or missing commits', async () => {
  const { cwd, commit, input } = repository();
  symlinkSync('target', join(cwd, 'link'));
  const a = commit([], 'return bad;');
  const fix = commit([a], 'return good;');
  const proof = input(a, fix, a, [a]);
  const missing = 'a'.repeat(40);
  for (const fields of [
    { path: 'link' },
    { path: 'absent.js' },
    { candidate: missing },
    { fix: { commit: missing, parentCommit: a } },
    { cwd: join(cwd, 'gone') },
  ])
    await expect(replacedDelivery({ ...proof, ...fields })).resolves.toBeNull();
  await expect(sameDeliveryTree(cwd, missing, missing)).resolves.toBe(false);
  await expect(sameDeliveryTree(cwd, a, missing)).resolves.toBe(false);
});

const sha = 'b'.repeat(40);
const valid = {
  cwd: tmpdir(),
  path: 'ok.js',
  fix: { commit: sha, parentCommit: sha },
  candidate: sha,
  sources: [],
};
it.each([
  ['cwd', { cwd: 'relative' }],
  ['cwd', { cwd: '/tmp\0bad' }],
  ['fix', { fix: null }],
  ['fix.commit', { fix: { ...valid.fix, commit: 'HEAD' } }],
  ['fix.parentCommit', { fix: { commit: sha } }],
  ['candidate', { candidate: '--help' }],
  ['sources', { sources: null }],
  ['sources', { sources: [sha, sha] }],
  ['sources', { sources: [sha, 1] }],
  ['sources', { sources: Array(2) }],
])('guards %s before reading history', async (field, fields) => {
  await expect(replacedDelivery({ ...valid, ...fields })).rejects.toThrow(field);
});
it.each([
  null,
  '',
  '/',
  '/etc/passwd',
  '..',
  'a//b',
  './a',
  'a/../b',
  '.git/config',
  'a\\b',
  'a\nb',
  '*.js',
  ':(glob)x',
])('rejects unsafe path %j', async (path) => {
  await expect(replacedDelivery({ ...valid, path })).rejects.toThrow(/path/);
});
it('validates the request and both tree endpoints', async () => {
  await expect(replacedDelivery(null)).rejects.toThrow(/request/);
  await expect(sameDeliveryTree(null, sha, sha)).rejects.toThrow(/cwd/);
  await expect(sameDeliveryTree(tmpdir(), 'HEAD', sha)).rejects.toThrow(/priorCommit/);
  await expect(sameDeliveryTree(tmpdir(), sha, null)).rejects.toThrow(/baseCommit/);
});
