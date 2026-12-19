import { it, expect } from 'vitest';
import { mkdtemp, writeFile, mkdir, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { repairTransferDispatch, repairTransferInstruction } from '../pipelines/repair-transfer.js';

const hash = (raw) => createHash('sha256').update(raw).digest('hex');
const raw = 'first\nbad\nlast\n';
const diff = '--- a/test.js\n+++ b/test.js\n@@ -1,3 +1,3 @@\n first\n-bad\n+good\n last\n';
async function setup({ patch = diff, fields = {}, location = 'test.js' } = {}) {
  const worktreePath = await mkdtemp(join(tmpdir(), 'transfer-'));
  const notesDir = '.codedeck/runs/aaaaaaaa';
  const run = { host: 'local', worktreePath, definition: { notesDir } };
  const prefix = join(worktreePath, notesDir, 'repair-2-browser');
  await mkdir(join(worktreePath, notesDir), { recursive: true });
  await writeFile(join(worktreePath, 'test.js'), raw);
  await writeFile(prefix + '.patch', patch);
  const proof = JSON.stringify({
    source: hash(raw),
    patch: hash(patch),
    probe: 'fixture-private-probe',
    beforeExit: 1,
    afterExit: 0,
    ...fields,
  });
  await writeFile(prefix + '.json', proof);
  const note = 'REPAIR 2 browser | ' + location + ' | timing race\nPATCH 2 browser ' + hash(proof);
  return { run, note, prefix };
}

it('passes only the verified artifact reference and retest guidance to development', async () => {
  const { run, note } = await setup();
  expect(repairTransferInstruction(run, 2)).toContain('PATCH 2');
  const message = await repairTransferDispatch(run, 2, note);
  expect(message).toContain('.codedeck/runs/aaaaaaaa/repair-2-browser.patch');
  expect(message).toContain(hash(diff));
  expect(message).toContain('git apply --check');
  expect(message).toMatch(/rerun/i);
  expect(message).not.toContain('fixture-private-probe');
  expect(message).not.toContain('good');
  expect(await readFile(join(run.worktreePath, 'test.js'), 'utf8')).toEqual(raw);
  expect(await repairTransferDispatch(run, 3, note)).toBe('');
  expect(repairTransferInstruction({ ...run, host: 'remote' }, 2)).toBe('');
  await expect(repairTransferDispatch({ ...run, host: 'remote' }, 2, note)).rejects.toThrow();
  await expect(repairTransferDispatch(run, 2, note.split('\n')[1])).rejects.toThrow();
  await expect(repairTransferDispatch(run, 2, note + '\n' + note)).rejects.toThrow();
  await expect(
    repairTransferDispatch(run, 2, note.replace('PATCH 2 browser', 'PATCH 2 ../bad')),
  ).rejects.toThrow();
  await expect(repairTransferDispatch(run, 2, note + 'bad')).rejects.toThrow();
  expect(() => repairTransferInstruction(run, 0)).toThrow();
  await expect(repairTransferDispatch(run, 2, null)).rejects.toThrow();
});
it.each([
  { fields: { source: 'x' } },
  { fields: { patch: hash('other') } },
  { fields: { probe: '' } },
  { fields: { afterExit: 1 } },
  { fields: { beforeExit: 0 } },
  { fields: { extra: 1 } },
  { location: '../test.js' },
  { location: '.env' },
  { patch: diff.replace('b/test.js', 'b/other.js') },
  { patch: diff + diff },
  { patch: diff.replace('-bad', '-stale') },
  { patch: 'diff --git a/test.js b/other.js\n' + diff },
  { patch: diff.replace('+good', '+good\nrename to other') },
])('rejects invalid transfer %#', async (options) => {
  const { run, note } = await setup(options);
  await expect(repairTransferDispatch(run, 2, note)).rejects.toThrow();
});
it('rejects tampered artifacts, stale sources and linked paths', async () => {
  for (const target of ['.json', '.patch', 'source']) {
    const { run, note, prefix } = await setup();
    await writeFile(target === 'source' ? join(run.worktreePath, 'test.js') : prefix + target, 'changed');
    await expect(repairTransferDispatch(run, 2, note)).rejects.toThrow();
  }
  const { run, note } = await setup({
    location: 'linked.js',
    patch: diff.replaceAll('test.js', 'linked.js'),
  });
  await symlink('test.js', join(run.worktreePath, 'linked.js'));
  await expect(repairTransferDispatch(run, 2, note)).rejects.toThrow();
});
it('allows a source line beginning with a plus operator inside a valid hunk', async () => {
  const { run, note } = await setup({ patch: diff.replace('+good', '++ good') });
  await expect(repairTransferDispatch(run, 2, note)).resolves.toContain('git apply --check');
});
