import { it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { registerFileBrowsing } from '../routes/file-browsing.js';

async function fixture(fail, code = 255) {
  const app = express();
  const run = vi.fn(async (cmd, args) => {
    if (cmd === fail) throw Object.assign(new Error('private detail'), { code });
    if (cmd === 'pwd') return { stdout: '/work\n' };
    if (cmd === 'test') return {};
    if (cmd === 'ls') return { stdout: args[1].endsWith('/src') ? '' : 'src/\n.git/\nnote.md\n' };
    if (cmd === 'wc') return { stdout: '2 note.md' };
    if (cmd === 'head') return { stdout: 'hi' };
    throw new Error('unexpected command');
  });
  const createRunner = vi.fn(host => host ? { kind: 'remote', run } : { kind: 'local' });
  registerFileBrowsing(app, { loadHosts: () => [{ name: 'box' }], createRunner });
  const api = request(await loopbackTestServer(app));
  return { get: (route, query) => api.get('/api/' + route).query(query), run, createRunner };
}

const queries = { browse: { path: '/work' }, files: { root: '/work' }, 'file-preview': { filePath: '/work/note.md' } };
it('matches local browse, tree and preview exactly and uses the selected runner', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'browse-test-'));
  await fs.mkdir(path.join(root, 'src'));
  await fs.mkdir(path.join(root, '.git'));
  await fs.writeFile(path.join(root, 'note.md'), 'hi');
  const { get, createRunner, run } = await fixture();
  for (const [route, query] of Object.entries(queries)) {
    const input = { [Object.keys(query)[0]]: route === 'file-preview' ? root + '/note.md' : root };
    const local = await get(route, input).expect(200);
    expect(createRunner).toHaveBeenLastCalledWith(null);
    const remote = await get(route, { ...input, host: 'box' }).expect(200);
    expect(createRunner).toHaveBeenLastCalledWith({ name: 'box' });
    expect(remote.body).toEqual(local.body);
  }
  expect(run.mock.calls.map(([cmd]) => cmd)).toEqual(['test','ls','ls','ls','test','wc','head']);
});

it('starts at remote pwd, filters, and preserves parent', async () => {
  const { get } = await fixture();
  expect((await get('browse', { host: 'box', filter: 'NOTE' }).expect(200)).body).toEqual({
    current: '/work', parent: '/', entries: [{ name: 'note.md', type: 'file', path: '/work/note.md' }],
  });
});

it.each(Object.keys(queries))('rejects unknown and repeated hosts before %s', async route => {
  const { get, createRunner } = await fixture();
  for (const [host, status] of [['unknown', 404], [['box','local'],400], ['',400]]) {
    const res = await get(route, { ...queries[route], host }).expect(status);
    expect(res.type).toBe('application/problem+json');
    expect(res.body.traceId).toBeTruthy();
  }
  expect(createRunner).not.toHaveBeenCalled();
});

it.each([['browse','test'],['browse','ls'],['files','ls'],['file-preview','test'],['file-preview','wc'],['file-preview','head']])('maps %s %s failure to 503', async (route, cmd) => {
  const { get } = await fixture(cmd);
  const res = await get(route, { ...queries[route], host:'box' }).expect(503);
  expect(res.body).toMatchObject({ error:'host unreachable', host:'box', traceId:expect.any(String) });
  expect(res.text).not.toContain('private detail');
});

it.each(['browse','file-preview'])('maps %s missing path to 400', async route => {
  const { get } = await fixture('test', 1);
  const res = await get(route, { ...queries[route], host:'box' }).expect(400);
  expect(res.body.errors[0].field).toBe(Object.keys(queries[route])[0]);
});

it.each(['browse','files'])('pages %s by type with deterministic names', async route => {
  const { get } = await fixture();
  const query = { ...queries[route], host:'box', sort:'type,asc', size:1 };
  for (const page of [0,1]) {
    const res = await get(route, { ...query, page }).expect(200);
    expect(res.body.page).toMatchObject({ currentPage:page, totalElements:2, hasNextPage:page === 0 });
    expect(res.body.data.map(x => x.name)).toEqual([page ? 'note.md' : 'src']);
  }
  expect((await get(route, { ...query, type:'file', size:100 }).expect(200)).body.page.totalElements).toBe(1);
  for (const invalid of [{size:0},{size:101},{page:-1},{page:100001},{sort:'oops'},{type:'other'},{filter:['a','b']}]) {
    await get(route, { ...query, ...invalid }).expect(400);
  }
});

it.each([['files',{}],['file-preview',{}],['files',{root:['/','/tmp']}],['file-preview',{filePath:''}],['browse',{path:['a','b']}],['browse',{path:''}],['browse',{path:'-l'}],['browse',{path:'a\0b'}]])('rejects malformed paths on %s', async (route, input) => {
  const { get, createRunner } = await fixture();
  const res = await get(route, { ...input, host:'box' }).expect(400);
  expect(res.body.errors).toHaveLength(1);
  expect(createRunner).not.toHaveBeenCalled();
});

it.each([null,'','relative'])('refuses invalid remote pwd %s', async stdout => {
  const { run, get } = await fixture();
  run.mockResolvedValueOnce({ stdout });
  await get('browse', { host:'box' }).expect(500);
  expect(run).toHaveBeenCalledTimes(1);
});
it.each([{}, { host: 'local' }])('treats an empty local browse path as home for %j', async query => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'browse-home-'));
  const { get } = await fixture();
  const spy = vi.spyOn(os, 'homedir').mockReturnValue(home);
  try {
    const omitted = await get('browse', query).expect(200);
    expect(omitted.body).toEqual({ current: home, parent: path.dirname(home), entries: [] });
    expect((await get('browse', { ...query, path: '' }).expect(200)).body).toEqual(omitted.body);
  } finally {
    spy.mockRestore();
  }
});

it.each([{}, { host: 'local' }])('preserves the missing local preview response for %j', async query => {
  const { get } = await fixture();
  const filePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'preview-test-')), 'private-name.md');
  const res = await get('file-preview', { ...query, filePath }).expect(503);
  expect(res.type).toBe('application/problem+json');
  expect(res.body).toMatchObject({
    status: 503, error: 'host unreachable', host: 'local', detail: 'Host unavailable',
    path: '/api/file-preview', traceId: expect.any(String), timestamp: expect.any(String),
    message: 'host unreachable',
  });
  expect(res.headers['x-trace-id']).toBe(res.body.traceId);
  expect(res.text).not.toContain('private-name.md');
});
