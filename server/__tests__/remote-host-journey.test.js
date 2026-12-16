import { EventEmitter } from 'node:events';
import express from 'express';
import multer from 'multer';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { createHostsRouter } from '../routes/hosts.js';
import { createProjectsRouter } from '../routes/projects.js';
import { createFileActions } from '../routes/file-actions.js';
import { createHostReachabilityManager } from '../host-reachability.js';
import { createHostRuntimeResolver } from '../host-runtime-resolver.js';
import { createHostTerminalRuntime } from '../terminal-runtime.js';
import { handleWsConnection, reseedRemoteDetachedSessions } from '../ws-handler.js';

function fakeSSH() {
  let created = false, incarnation;
  const ssh = {
    online: true,
    run: vi.fn(async (cmd, args) => {
      if (!ssh.online) throw Object.assign(new Error('connection timed out'), { code: 255 });
      if (cmd === 'tmux' && args[0] === 'has-session' && !created) {
        throw Object.assign(new Error('no session'), { code: 1 });
      }
      if (args[0] === 'new-session') created = true;
      if (args[0] === 'set-option' && args[1] === '-oq') incarnation ??= args.at(-1);
      if (args[0] === 'show-options') return { stdout: incarnation, stderr: '' };
      return { stdout: args[0] === 'capture-pane' ? 'after reconnect\n' : '', stderr: '' };
    }),
    spawnPty: vi.fn(() => {
      const events = new EventEmitter();
      return {
        write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
        onData: cb => events.on('data', cb),
        onExit: cb => events.on('exit', cb),
        drop: () => events.emit('exit', { exitCode: 255 }),
      };
    }),
    copyTo: vi.fn(),
  };
  return ssh;
}

// Exercise the multipart parser and real filename callback without writing a drop.
function inMemoryDrop() {
  const storage = multer.memoryStorage();
  const save = storage._handleFile.bind(storage);
  return vi.spyOn(multer, 'diskStorage').mockImplementationOnce(({ filename }) => ({
    ...storage,
    _handleFile(req, file, done) {
      save(req, file, (error, info) => {
        if (error) return done(error);
        filename(req, file, (err, name) => done(err, { ...info, filename: name, path: '/staging/' + name }));
      });
    },
  }));
}

it('keeps a remote project and its waiting terminal usable through an SSH outage', async () => {
  const ssh = fakeSSH();
  const sessions = new Map();
  let hosts = [], projects = [], probe;
  const reach = createHostReachabilityManager({
    setTimeoutFn: callback => { probe = callback; return callback; },
    probeHost: () => ssh.run('true', []),
    onRecovered: (host, descriptor) => reseedRemoteDetachedSessions({
      sessions, host, hostRuntime: resolver.getHostRuntime(descriptor),
    }),
  });
  const deps = {
    loadHosts: () => hosts, saveHosts: value => { hosts = value; },
    loadProjects: () => projects, saveProjects: value => { projects = value; },
    getReachability: reach.getReachability,
    createRunner: host => reach.wrapRunner(host, ssh),
  };
  const resolver = createHostRuntimeResolver({
    ...deps, createRuntime: host => createHostTerminalRuntime(deps.createRunner(host), host.name),
  });
  const spawn = vi.fn(() => {
    const child = new EventEmitter();
    child.unref = vi.fn();
    setImmediate(() => { child.emit('spawn'); child.emit('exit', 0); });
    return child;
  });
  const app = express();
  app.use(express.json(), createHostsRouter(deps), createProjectsRouter(deps));
  const storage = inMemoryDrop();
  try {
    app.use(createFileActions({ ...deps, spawn }));
  } finally {
    storage.mockRestore();
  }
  const api = request(await loopbackTestServer(app));
  await api.post('/api/hosts').send({ name: 'box', sshTarget: 'dev@lab' }).expect(201);
  const project = { name: 'app', host: 'box', path: '/srv/app' };
  await api.post('/api/projects').send(project).expect(201);
  expect(ssh.run).toHaveBeenCalledWith('test', ['-d', project.path], expect.anything());

  const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), close: vi.fn() });
  const url = '/ws/terminal?protocol=2&sessionId=app-1&cwd=/srv/app&cols=100&rows=40';
  await handleWsConnection(ws, { url }, sessions, { type: 'tmux' }, new Set(), new Set(), {
    resolveHostRuntime: resolver.resolveHostRuntime, getReachability: reach.getReachability,
  });
  expect(sessions.get('app-1')).toMatchObject({ host: 'box', alive: true });
  expect(ssh.run).toHaveBeenCalledWith('tmux', expect.arrayContaining(['new-session', project.path]), expect.anything());

  ssh.online = false;
  ssh.spawnPty.mock.results[0].value.drop();
  await vi.waitFor(() => expect(sessions.get('app-1').remoteDetached).toBe(true));
  expect(ws.close).not.toHaveBeenCalled();
  const addAnother = () => api.post('/api/projects').send({ name: 'other', host: 'box', path: '/srv/other' });
  await addAnother().expect(503);
  await addAnother().expect(503);
  expect((await api.get('/api/projects').expect(200)).body).toMatchObject([
    { ...project, reachability: 'unreachable', locations: [{ host: 'box', reachability: 'unreachable' }] },
  ]);
  ssh.run.mockClear();
  await addAnother().expect(503);
  expect(ssh.run).not.toHaveBeenCalled();

  ws.send.mockClear();
  ssh.online = true;
  await probe();
  expect(sessions.get('app-1').alive).toBe(true);
  expect(ssh.spawnPty).toHaveBeenCalledTimes(2);
  expect(ws.send.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual(
    expect.objectContaining({ type: 'snapshot', data: expect.stringContaining('after reconnect') }),
  );

  const { body } = await api.post('/api/upload').field('host', 'box').attach('file', Buffer.from('paste'), 'a b.txt').expect(201);
  expect(body.path).toMatch(/^\/tmp\/codedeck-drops\/\d+-a_b.txt$/);
  expect(ssh.copyTo).toHaveBeenCalledWith('/staging/' + body.path.split('/').at(-1), body.path, {});
  const quoted = '"' + body.path + '"';
  ws.emit('message', JSON.stringify({ type: 'claim_control', requestId: 'paste', cols: 100, rows: 40 }));
  const control = await vi.waitFor(() => {
    const state = ws.send.mock.calls.map(([raw]) => JSON.parse(raw))
      .find(msg => msg.type === 'control_state' && msg.requestId === 'paste');
    expect(state?.controllerId).toBeTruthy();
    return state;
  });
  ws.emit('message', JSON.stringify({ type: 'input', data: quoted, controlRevision: control.controlRevision }));
  await vi.waitFor(() => expect(ssh.spawnPty.mock.results[1].value.write).toHaveBeenCalledWith(quoted));
  expect(ssh.spawnPty.mock.results[0].value.write).not.toHaveBeenCalledWith(quoted);

  await api.post('/api/open-file').send({ host: body.host, filePath: body.path }).expect(200);
  expect(spawn).toHaveBeenCalledWith('code', ['--remote', 'ssh-remote+dev@lab', body.path], { detached: true, stdio: 'ignore' });
});
