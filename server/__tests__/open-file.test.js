import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import { it, expect, vi } from 'vitest';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { createFileActions } from '../routes/file-actions.js';

const local = fileURLToPath(import.meta.url);
const remote = { filePath: '/work/a "quote" & space.md', host: 'box' };

async function setup({ exit = 0, failure, sshTarget = 'dev@box' } = {}) {
  const app = express();
  const editorCommand = vi.fn(() => 'open -a "My Editor"');
  const spawn = vi.fn(() => {
    const child = new EventEmitter();
    child.unref = vi.fn();
    setImmediate(() => {
      if (failure) return child.emit('error', Object.assign(new Error('private contents'), { code: failure }));
      child.emit('spawn');
      child.emit('exit', exit);
    });
    return child;
  });
  app.use(createFileActions({ loadHosts: () => [{ name:'box', sshTarget }], spawn, editorCommand }));
  const api = request(await loopbackTestServer(app));
  return { spawn, editorCommand, post: (body, route = 'open-file') => api.post('/api/' + route).send(body) };
}

it.each(['open-file','open','open-vscode'])('launches local VS Code for remote files through %s', async route => {
  const { post, spawn, editorCommand } = await setup();
  await post(remote, route).expect(200, {ok:true});
  expect(spawn).toHaveBeenCalledWith('code', ['--remote','ssh-remote+dev@box',remote.filePath], {detached:true,stdio:'ignore'});
  expect(editorCommand).not.toHaveBeenCalled();
});

it.each(['open-file','open','open-vscode'])('preserves local editor choice on %s', async route => {
  const { post, spawn } = await setup();
  await post({ filePath: local }, route).expect(200);
  const argv = route === 'open-vscode' ? ['code','-r'] : ['open','-a','My Editor'];
  expect(spawn).toHaveBeenCalledWith(argv[0], [...argv.slice(1),local], expect.any(Object));
});

it.each([[{failure:'ENOENT'}, /not found/i], [{failure:'EACCES'}, /permission/i], [{exit:1}, /Remote-SSH.*1/]])('reports launch failure %j', async (options, detail) => {
  const { post } = await setup(options);
  const res = await post(remote).expect(500);
  expect(res.body.detail).toMatch(detail);
  expect(res.text).not.toContain('private contents');
});

it.each([null,'','-arg','bad target'])('rejects corrupt stored target %j', async sshTarget => {
  const { post, spawn } = await setup({sshTarget});
  await post(remote).expect(500);
  expect(spawn).not.toHaveBeenCalled();
});

it.each([{}, {filePath:null}, {filePath:42}, {filePath:[]}, {filePath:''}, {filePath:'-option'}, { filePath:'/a\0b' }, { filePath:'/missing-file-path' }, { ...remote, host:'' }, { ...remote, host:null }, { ...remote, host:[] }, { ...remote, host:'x'.repeat(65) }])('rejects invalid input %j', async body => {
  const { post, spawn } = await setup();
  const res = await post(body).expect(400);
  expect(res.body.errors.length).toBeGreaterThan(0);
  expect(res.body.traceId).toBe(res.headers['x-trace-id']);
  expect(spawn).not.toHaveBeenCalled();
});

it('rejects malformed JSON and unknown hosts without launching', async () => {
  const { post, spawn } = await setup();
  const malformed = await post('{').type('json').expect(400);
  expect(malformed.body.errors[0].field).toBe('body');
  const unknown = await post({...remote,host:'unknown'}).expect(404);
  expect(unknown.type).toBe('application/problem+json');
  expect(spawn).not.toHaveBeenCalled();
});

it('rejects oversized editor JSON with a trace, without launching', async () => {
  const { post, spawn } = await setup();
  const res = await post({ ...remote, filePath: '/'+ 'a'.repeat(110000) }).expect(413);
  expect(res.body.traceId).toBeTruthy();
  expect(spawn).not.toHaveBeenCalled();
});

it('launches two independent requests without splitting special characters', async () => {
  const { post, spawn } = await setup();
  const filePath = '/repo/<script> (one); --.txt';
  await Promise.all([1,2].map(() => post({ ...remote, filePath }).expect(200)));
  expect(spawn).toHaveBeenCalledTimes(2);
  for (const [,argv] of spawn.mock.calls) expect(argv).toEqual(['--remote','ssh-remote+dev@box',filePath]);
});
