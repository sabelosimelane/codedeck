import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { loopbackTestServer } from './helpers/loopback-test-server.js';

it('binds the same IPv4 loopback address that Supertest requests', async () => {
  const server = await loopbackTestServer((_req, res) => res.end('fixture'));
  expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  const result = await request(server).get('/');
  expect(result.status).toBe(200); expect(result.text).toBe('fixture');
});
it('fails rather than routing tests to another IPv4 listener on the same port', async () => {
  const other = await loopbackTestServer((_req, res) => { res.setHeader('X-Test-Responder', 'other'); res.writeHead(401); res.end('fixture auth'); });
  const port = other.address().port;
  await expect(loopbackTestServer((_req, res) => res.end('intended fixture'), { port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  const result = await request(other).get('/');
  expect(result.status).toBe(401); expect(result.headers['x-test-responder']).toBe('other');
});
it.each([null, {}, 'app'])('rejects invalid request listener %j', async app => {
  await expect(loopbackTestServer(app)).rejects.toThrow('listener');
});
it.each([-1, 65536, '0', null])('rejects invalid port %j', async port => {
  await expect(loopbackTestServer((_req, res) => res.end(), { port })).rejects.toThrow('port');
});

// The helper closes its servers after each test. These tests run in order: the first leaves
// work for that cleanup, the second sees what it did.
describe('cleanup after each test', () => {
  let left = null;
  let reset = null;

  it('lets a test end while a request it made is still unanswered', async () => {
    const received = Promise.withResolvers();
    left = await loopbackTestServer(() => { received.resolve(); });
    const client = httpRequest({ host: '127.0.0.1', port: left.address().port, path: '/' });
    reset = once(client, 'error');
    client.end();
    await received.promise;
    expect(left.listening).toBe(true);
  });

  it('has closed that server and ended its connection before the next test', async () => {
    expect(left.listening).toBe(false);
    const [error] = await reset;
    expect(error.code).toBe('ECONNRESET');
  });

  it('accepts a server its test already closed', async () => {
    const server = await loopbackTestServer((_req, res) => res.end('fixture'));
    await new Promise(resolve => server.close(resolve));
    expect(server.listening).toBe(false);
  });

  it('still runs after a test closed its own server', async () => {
    const server = await loopbackTestServer((_req, res) => res.end('fixture'));
    expect((await request(server).get('/')).text).toBe('fixture');
  });
});
