import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createSafeDocReader } from '../pipelines/safe-doc-reader.js';

const root = '/project';
const notesDir = '.codedeck/runs/012aef89';
const relative = notesDir + '/evidence/check.json';
const body = Buffer.from('{"ok":true}');
function setup(options = {}, stat = {}) {
  const fs = {
    lstat: vi.fn(async () => ({isSymbolicLink: () => false, isFile: () => true, nlink: 1, size: body.length, ...stat})),
    readFile: vi.fn(async () => body),
    realpath: vi.fn(async value => value),
  };
  const read = createSafeDocReader({roots: ['/other', root], host: 'test', fs, label: 'evidence',
    runEvidence: {root, notesDir}, ...options});
  return {fs, read};
}

it('reads run evidence under the bound worktree only and preserves its source and digest', async () => {
  const {fs, read} = setup();
  expect(await read(relative)).toEqual({text:body.toString(),
    source:{path:'1/'+relative, digest:createHash('sha256').update(body).digest('hex')}});
  expect(fs.readFile).toHaveBeenCalledWith(root + '/' + relative);
  expect(fs.lstat.mock.calls[0][0]).toBe(root + '/.codedeck');
  expect((await read('test.js')).source.path).toBe('0/test.js');
});
it('leaves run files inaccessible without explicit scope', async () => {
  await expect(setup({runEvidence:undefined}).read(relative)).rejects.toThrow('Unsafe');
});
it.each([null, {}, {root}, {notesDir}, {root:'/else',notesDir}, {root,notesDir:notesDir+'/..'},
  {root,notesDir:123}, {root,notesDir:notesDir+'x'}])('fails closed on invalid run scope %#', runEvidence => {
  expect(() => setup({runEvidence})).toThrow(/scope/);
});
it('requires evidence reader', () => {
  expect(() => setup({label:'document'})).toThrow(/scope/);
});
it.each(['.codedeck/runs/ffffffff/check.json', notesDir+'/../check.json', notesDir+'/.hidden/check.json',
  notesDir+'/secret.json', notesDir+'/check.env.json', notesDir+'/unexpected.bin',
  notesDir+'/evidence/.codedeck/runs/12345678/doc.md'])('rejects unsafe references %# before IO', async file => {
  const {read, fs} = setup();
  await expect(read(file)).rejects.toThrow('Unsafe');
  expect(fs.lstat).not.toHaveBeenCalled();
});
it('rejects symlinks in the hidden prefix', async () => {
  const {read, fs} = setup();
  fs.lstat.mockResolvedValueOnce({isSymbolicLink:()=>true});
  await expect(read(relative)).rejects.toThrow('symlink');
  expect(fs.readFile).not.toHaveBeenCalled();
});
it.each([{nlink:2}, {size:1_048_577}])('guards size and hard links %#', async stat => {
  const {read, fs} = setup({}, stat);
  await expect(read(relative)).rejects.toThrow('single regular');
  expect(fs.readFile).not.toHaveBeenCalled();
});
