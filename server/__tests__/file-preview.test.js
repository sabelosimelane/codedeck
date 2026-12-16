import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { readFilePreview } from '../file-preview.js';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'codedeck-file-preview-'));
}

describe('readFilePreview', () => {
  const tempDirs = [];

  afterEach(async () => {
    await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it('returns UTF-8 text content for previewable files', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);

    const filePath = path.join(root, 'notes.md');
    await fs.writeFile(filePath, '# Preview\nhello world\n');

    const preview = await readFilePreview({ kind: 'local' }, filePath);

    expect(preview).toEqual({
      kind: 'text',
      format: 'markdown',
      truncated: false,
      size: 22,
      content: '# Preview\nhello world\n',
    });
  });

  it('marks previews as truncated when the file exceeds the byte budget', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);

    const filePath = path.join(root, 'large.txt');
    await fs.writeFile(filePath, 'abcdefghij');

    const preview = await readFilePreview({ kind: 'local' }, filePath, { maxBytes: 5 });

    expect(preview.kind).toBe('text');
    expect(preview.format).toBe('text');
    expect(preview.truncated).toBe(true);
    expect(preview.content).toBe('abcde');
    expect(preview.size).toBe(10);
  });

  it('returns a binary sentinel when null bytes are present', async () => {
    const root = await makeTempDir();
    tempDirs.push(root);

    const filePath = path.join(root, 'image.bin');
    await fs.writeFile(filePath, Buffer.from([0x89, 0x50, 0x00, 0x4e]));

    const preview = await readFilePreview({ kind: 'local' }, filePath);

    expect(preview).toEqual({
      kind: 'binary',
      format: 'binary',
      truncated: false,
      size: 4,
      content: null,
    });
  });

  it('reads preview using remote runner', async () => {
    const fakeRunner = {
      kind: 'remote',
      run: async (cmd, args) => {
        const fullCmd = `${cmd} ${args.join(' ')}`;
        if (fullCmd === 'test -f /var/www/notes.md') {
          return { exitCode: 0 };
        } else if (fullCmd === "wc -c /var/www/notes.md") {
          return { stdout: '22 /var/www/notes.md\n' };
        } else if (fullCmd.startsWith('head -c ')) {
          return { stdout: '# Preview\nhello world\n' };
        }
        throw new Error('Unexpected command: ' + fullCmd);
      }
    };

    const preview = await readFilePreview(fakeRunner, '/var/www/notes.md');

    expect(preview).toEqual({
      kind: 'text',
      format: 'markdown',
      truncated: false,
      size: 22,
      content: '# Preview\nhello world\n',
    });
  });
});

it.each(['test', 'wc', 'head'])('preserves transport failure at %s', async stage => {
  const failure = Object.assign(new Error('offline'), { code: 255 });
  const runner = { kind: 'remote', async run(cmd) {
    if (cmd === stage) throw failure;
    return { stdout: '1' };
  } };
  await expect(readFilePreview(runner, '/file')).rejects.toBe(failure);
});

it.each([null, '', 'bogus', '12junk', '99999999999999999999'])('rejects malformed wc output %s', async stdout => {
  const runner = { kind: 'remote', run: async () => ({ stdout }) };
  await expect(readFilePreview(runner, '/file')).rejects.toThrow(/size/);
});

it('rejects malformed head response', async () => {
  const runner = { kind: 'remote', run: async cmd => ({ stdout: cmd === 'head' ? null : '2' }) };
  await expect(readFilePreview(runner, '/file')).rejects.toThrow(/content/);
});
