import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { loopbackTestServer } from './helpers/loopback-test-server.js';
import { createHostsRouter } from '../routes/hosts.js';
import { createProjectsRouter } from '../routes/projects.js';
import { createFileActions } from '../routes/file-actions.js';
import { registerFileBrowsing } from '../routes/file-browsing.js';
import { createCommandRunner } from '../command-runner.js';

it('preserves the local desktop contracts with no configured hosts', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'local-connectors-'));
  const root = path.join(workspace, 'repo');
  const filePath = path.join(root, 'note.md');
  await fs.mkdir(root);
  await fs.writeFile(filePath, 'hello');
  let projects = [];
  const deps = {
    loadHosts: () => [],
    loadProjects: () => projects,
    saveProjects: next => { projects = next; },
    detectOrigin: async () => null,
    createRunner: vi.fn(host => {
      expect(host).toBeNull();
      return createCommandRunner(host);
    }),
  };
  const spawn = vi.fn(() => {
    const child = new EventEmitter();
    child.unref = vi.fn();
    setImmediate(() => child.emit('spawn'));
    return child;
  });
  const uploadDir = path.join(workspace, 'drops');
  const app = express();
  app.use(createFileActions({ ...deps, spawn, editorCommand: () => null, uploadDir }));
  app.use(express.json());
  app.use(createHostsRouter(deps));
  app.use(createProjectsRouter(deps));
  registerFileBrowsing(app, deps);
  const api = request(await loopbackTestServer(app));

  await api.get('/api/hosts').expect(200, [
    { name: 'local', sshTarget: null, builtIn: true, reachability: 'reachable' },
  ]);
  const project = {
    name: 'demo', path: root, host: 'local', defaultHost: 'local', reachability: 'reachable',
    locations: [{ host: 'local', path: root, repositories: [], reachability: 'reachable' }],
    shelved: false, shelvedAt: null, waiting: false, waitingAt: null, autoSync: true,
    workspaceMode: 'repo', gitUrl: null, repoManifest: [], repositories: [],
  };
  await api.post('/api/projects').send({ name: 'demo', path: root }).expect(201, project);
  expect(projects[0]).not.toHaveProperty('host');
  await api.get('/api/projects').expect(200, [project]);
  const entries = [{ name: 'note.md', type: 'file', path: filePath }];
  for (const query of [{}, { host: 'local' }]) {
    await api.get('/api/browse').query({ path: root, ...query }).expect(200, { current: root, parent: workspace, entries });
    await api.get('/api/files').query({ root, ...query }).expect(200, entries);
    await api.get('/api/file-preview').query({ filePath, ...query }).expect(200, {
      kind: 'text', format: 'markdown', truncated: false, size: 5, content: 'hello',
      name: 'note.md', path: filePath, extension: '.md',
    });
    for (const route of ['open', 'open-vscode', 'open-file']) {
      await api.post('/api/' + route).send({ filePath, ...query }).expect(200, { ok: true });
      expect(spawn).toHaveBeenLastCalledWith('code', ['-r', filePath], { detached: true, stdio: 'ignore' });
    }
    const res = await api.post('/api/upload').field(query).attach('file', Buffer.from('local'), 'my file.txt').expect(201);
    expect(Object.keys(res.body)).toEqual(['path']);
    expect(path.dirname(res.body.path)).toBe(uploadDir);
    expect(path.basename(res.body.path)).toMatch(/^\d+-my_file\.txt$/);
    expect(await fs.readFile(res.body.path, 'utf8')).toBe('local');
  }
  expect(spawn).toHaveBeenCalledTimes(6);
});
