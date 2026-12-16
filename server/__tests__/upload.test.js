import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import request from 'supertest';
import { createSshRunner } from '../command-runner.js';
import { createFileActions, sanitizeFilename } from '../routes/file-actions.js';

describe('POST /api/upload', () => {
  let app, uploadDir, execFile, fail;
  beforeEach(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'upload-test-'));
    uploadDir = path.join(root, 'drops');
    fail = null;
    execFile = vi.fn((cmd, args, options, done) => {
      if (fail === cmd) done(Object.assign(new Error('private stderr'), { code: 1 }));
      else done(null, { stdout: '', stderr: '' });
    });
    const api = express();
    api.use(createFileActions({
      uploadDir, loadHosts: () => [{ name: 'box', sshTarget: 'test-box' }],
      createRunner: host => createSshRunner(host, { socketDir: root, execFile }),
    }));
    app = await loopbackTestServer(api);
  });

  function upload(host = 'box') {
    return request(app).post('/api/upload').field('host', host).attach('file', Buffer.from('abc'), 'my pic.png');
  }

  it('creates the directory before copying the saved bytes to the selected host', async () => {
    const { body } = await upload().expect(201);
    expect(body.host).toBe('box');
    expect(body.path).toMatch(/^\/tmp\/codedeck-drops\/\d+-my_pic\.png$/);
    const local = path.join(uploadDir, path.basename(body.path));
    expect(await fs.readFile(local, 'utf8')).toBe('abc');
    const [mkdir, copy] = execFile.mock.calls;
    expect(execFile.mock.calls.map(([cmd]) => cmd)).toEqual(['ssh','scp']);
    expect(mkdir[1].slice(-3)).toEqual(['--', 'test-box', "'mkdir' '-p' '/tmp/codedeck-drops'"]);
    expect(copy[1].slice(-3)).toEqual(['--', local, 'test-box:' + body.path]);
    expect(copy[2].timeout).toBeGreaterThan(0);
  });

  it.each(['ssh', 'scp'])('does not return the saved local path after failed %s', async cmd => {
    fail = cmd;
    const res = await upload().expect(502);
    expect(res.body).toMatchObject({ error:'upload to host failed', host:'box', detail:expect.any(String), traceId:expect.any(String) });
    expect(res.body).not.toHaveProperty('path', expect.stringContaining(uploadDir));
    expect(res.text).not.toContain('private stderr');
    expect(execFile).toHaveBeenCalledTimes(cmd === 'ssh' ? 1 : 2);
  });

  it.each([['',400], [['local','box'],400], ['missing',404], ['a'.repeat(65),400]])('rejects invalid destination %j', async (host, status) => {
    const res = await upload(host).expect(status);
    expect(res.type).toBe('application/problem+json');
    if (status === 400) expect(res.body.errors[0].field).toBe('host');
    expect(execFile).not.toHaveBeenCalled();
  });

  it('keeps concurrent same-name uploads distinct even in the same millisecond', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1800000000000);
    try {
      const uploads = await Promise.all([upload().expect(201), upload().expect(201)]);
      expect(uploads[0].body.path).not.toBe(uploads[1].body.path);
    } finally { now.mockRestore(); }
  });

  it('refuses broken multipart input before copying', async () => {
    const res = await request(app).post('/api/upload').set('Content-Type', 'multipart/form-data').send('bad').expect(400);
    expect(res.body.errors[0].field).toBe('file');
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([[-1,201],[0,413],[1,413]])('preserves the multer limit at 20 MiB plus %i bytes', async (offset, status) => {
    await request(app).post('/api/upload').field('host', 'box')
      .attach('file', Buffer.alloc(20 * 1024 * 1024 + offset), 'boundary.bin').expect(status);
    expect(execFile).toHaveBeenCalledTimes(status === 201 ? 2 : 0);
  });

  it('uploads a valid file and returns 201 with path', async () => {
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from('hello world'), 'test.txt');

    expect(res.status).toBe(201);
    expect(path.dirname(res.body.path)).toBe(uploadDir);
    expect(path.basename(res.body.path)).toMatch(/^\d+-test\.txt$/);
    expect(execFile).not.toHaveBeenCalled();

    // Verify file was actually written
    const content = await fs.readFile(res.body.path, 'utf-8');
    expect(content).toBe('hello world');
  });

  it('uploads a binary file (image)', async () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const res = await request(app)
      .post('/api/upload')
      .attach('file', pngHeader, 'screenshot.png');

    expect(res.status).toBe(201);
    expect(res.body.path).toMatch(/screenshot\.png$/);
  });

  it('returns 400 when no file is attached', async () => {
    const res = await request(app)
      .post('/api/upload')
      .send();

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'No file provided' });
  });

  it('returns 413 when file exceeds 20MB', async () => {
    const bigBuffer = Buffer.alloc(21 * 1024 * 1024, 'x');
    const res = await request(app)
      .post('/api/upload')
      .attach('file', bigBuffer, 'huge.bin');

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ error: 'File too large (max 20MB)' });
  });

  it('sanitizes filenames — replaces unsafe characters with underscore', async () => {
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from('data'), 'my file (1) @#$.txt');

    expect(res.status).toBe(201);
    // Spaces, parens, @, #, $ should all become _
    expect(res.body.path).toMatch(/my_file__1_____.txt$/);
  });

  it('preserves safe filename characters', async () => {
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from('data'), 'valid-name_2024.tar.gz');

    expect(res.status).toBe(201);
    expect(res.body.path).toMatch(/valid-name_2024\.tar\.gz$/);
  });

  it('creates the upload directory on demand', async () => {
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from('test'), 'auto-dir.txt');

    expect(res.status).toBe(201);

    // Directory should now exist
    const stat = await fs.stat(uploadDir);
    expect(stat.isDirectory()).toBe(true);
  });
});

describe('sanitizeFilename', () => {
  it('keeps alphanumeric, dots, hyphens, underscores', () => {
    expect(sanitizeFilename('hello-world_v2.0.txt')).toBe('hello-world_v2.0.txt');
  });

  it('replaces spaces and special characters', () => {
    expect(sanitizeFilename('my file (copy).txt')).toBe('my_file__copy_.txt');
  });

  it('replaces unicode characters', () => {
    expect(sanitizeFilename('résumé.pdf')).toBe('r_sum_.pdf');
  });

  it('handles empty string', () => {
    expect(sanitizeFilename('')).toBe('');
  });
});
