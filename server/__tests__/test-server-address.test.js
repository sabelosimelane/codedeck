import { afterEach, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';

// Every test file gets this from the setup file named in vitest.config.js, with nothing to import.
const open = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});

it('binds a server started without a host to 127.0.0.1, before listen returns', () => {
  const server = createServer((_req, res) => res.end('fixture'));
  open.push(server);
  server.listen(0);
  expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  expect(server.address().port).toBeGreaterThan(0);
});

it('gives supertest a server on the address it sends its requests to', async () => {
  const app = express();
  app.get('/items', (_req, res) => res.json({ items: ['fixture'] }));
  const pending = request(app).get('/items');
  expect(pending._server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  expect(pending.url).toBe('http://127.0.0.1:' + pending._server.address().port + '/items');
  const result = await pending;
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ items: ['fixture'] });
});

it('refuses a port another server on 127.0.0.1 holds instead of sharing it', async () => {
  const holder = createServer((_req, res) => res.end('other'));
  open.push(holder);
  holder.listen(0, '127.0.0.1');
  await once(holder, 'listening');
  const second = createServer((_req, res) => res.end('intended'));
  const failure = once(second, 'error');
  second.listen(holder.address().port);
  expect((await failure)[0]).toMatchObject({ code: 'EADDRINUSE' });
});

it('leaves a named host and a socket path as they were asked for', async () => {
  const named = createServer();
  open.push(named);
  named.listen(0, '0.0.0.0');
  await once(named, 'listening');
  expect(named.address()).toMatchObject({ address: '0.0.0.0', family: 'IPv4' });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'address-'));
  try {
    const socketPath = path.join(dir, 'fixture.sock');
    const local = createSocketServer();
    local.listen(socketPath);
    await once(local, 'listening');
    expect(local.address()).toBe(socketPath);
    await new Promise(resolve => local.close(resolve));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
