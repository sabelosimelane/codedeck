import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { execFile, execFileSync } from 'node:child_process';
import { createHostFs } from '../host-fs.js';
import { buildCandidateManifest } from '../pipelines/candidate-manifest.js';

async function remote(runner) {
  const { createRemoteVerification } = await import('../pipelines/remote-verification.js');
  return createRemoteVerification(runner);
}

function fixtureRunner() {
  return { kind: 'ssh', host: 'worker', run: vi.fn(async (cmd, args, options) => {
    expect(cmd).toBe('node');
    expect(args.join(' ')).not.toContain('private test contents');
    expect(options.input).toBeInstanceOf(Buffer);
    const stdout = execFileSync(process.execPath, args, { ...options, encoding: 'utf8', stdio: 'pipe' });
    return {stdout};
  }) };
}

it('reads the exact target of a remote link, preserving whitespace and not resolving the destination', async () => {
  const target = "/tmp/server 'link'";
  const runner = {kind:'ssh', host:'worker', run:vi.fn(async () => ({ stdout: '../dev scripts/server.sh \n\n' }))};
  const host = createHostFs(runner);
  expect(await host.readlink(target)).toBe('../dev scripts/server.sh \n');
  expect(runner.run).toHaveBeenCalledWith('readlink', [target]);
  for (const bad of [null, '', 'relative', 'a\0b']) await expect(host.readlink(bad)).rejects.toThrow(/readlink path/);
  expect(runner.run).toHaveBeenCalledTimes(1);
  for (const stdout of [null, '', '\n', 'missing terminator', 'bad\0target\n']) {
    runner.run.mockResolvedValueOnce({stdout});
    await expect(host.readlink(target)).rejects.toThrow(/readlink result/);
  }
  expect(typeof createHostFs().readlink).toBe('function');
});

it('executes the same manifest and isolated correction on the host, with stale write protection', async t => {
  const runner = fixtureRunner();
  const { remoteManifest, verifyWorkspace: api } = await remote(runner);
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'remote-verify-')));
  t.onTestFinished(() => fs.rm(root, { recursive:true, force:true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding:'utf8' }).trim();
  git('init', '-q');
  await fs.writeFile(join(root,'.gitignore'), '.verify/\nnode_modules/\n');
  const file = join(root,'app.test.js');
  await fs.writeFile(file,'original');
  await fs.symlink('/home/owner/git/dev-scripts/server.sh', join(root,'server.sh'));
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.org','commit','-qm','base');
  await fs.writeFile(file,'dirty');
  await fs.mkdir(join(root,'node_modules'));
  await fs.writeFile(join(root,'node_modules/dep.js'),'locked');
  const repositories = [{repository:'app', worktreePath:root, baseCommit:git('rev-parse','HEAD')}];
  expect(await remoteManifest({repositories})).toEqual(await buildCandidateManifest({repositories}));
  const options = { worktreePath:root, notesDir:'.verify', stepIndex:2, attempt:3, repositories, execFile };
  const {places} = await api.openVerifyWorkspace(options);
  expect(places[0].path).toBe(join(root,'.verify/workspace-2-3/app'));
  const copy = join(places[0].path, 'app.test.js');
  await fs.writeFile(copy, 'private test contents');
  expect((await api.openVerifyWorkspace(options)).places).toEqual(places);
  const changes = await api.readWorkspaceChanges({places, execFile});
  expect(changes).toHaveLength(1);
  expect(changes[0].before).toEqual(Buffer.from('dirty'));
  expect(changes[0].after).toEqual(Buffer.from('private test contents'));
  expect(await fs.readFile(file,'utf8')).toBe('dirty');
  await api.promoteWorkspaceChanges({places, changes});
  expect(await fs.readFile(file,'utf8')).toBe('private test contents');
  await fs.writeFile(file, 'concurrent edit');
  await expect(api.promoteWorkspaceChanges({places, changes})).rejects.toThrow(/unchanged|promote/);
  expect(await fs.readFile(file,'utf8')).toBe('concurrent edit');
  await fs.writeFile(join(places[0].path,'node_modules/dep.js'),'changed');
  const edits = await api.readWorkspaceChanges({places, execFile});
  expect(edits.map(e=>e.path)).toContain('node_modules/dep.js');
  await expect(api.promoteWorkspaceChanges({places, changes:edits})).rejects.toThrow(/node_modules/);
  expect(await fs.readFile(join(root,'node_modules/dep.js'),'utf8')).toBe('locked');
  expect(runner.run).toHaveBeenCalledTimes(8);
}, 20000);

it('rejects missing SSH tools and invalid or misdirected remote workspace responses', async () => {
  for (const invalid of [null, {}, {kind:'local', run:vi.fn()}, {kind:'ssh'}]) await expect(remote(invalid)).rejects.toThrow(/SSH runner/);
  const options = { worktreePath:'/app', notesDir:'.verify', stepIndex:2, attempt:1, repositories:[{repository:'app',worktreePath:'/app'}] };
  const runner = fixtureRunner();
  const { verifyWorkspace: api } = await remote(runner);
  const root = '/app/.verify/workspace-2-1';
  const places = [{repository:'app',worktreePath:'/app',path:root+'/app'}];
  for (const stdout of ['', 'null', '{"places":[]}', JSON.stringify({root,places:[{...places[0],path:'/unrelated'}]})]) {
    runner.run.mockResolvedValueOnce({stdout});
    await expect(api.openVerifyWorkspace(options)).rejects.toThrow(/remote Verify/i);
  }
  for (const bad of [null, {}, [{path:'../app',kind:'modified'}], [{repository:'app',path:'app',kind:'added',after:'bad'}]]) {
    runner.run.mockResolvedValueOnce({stdout:JSON.stringify(bad)});
    await expect(api.readWorkspaceChanges({places})).rejects.toThrow(/remote Verify/i);
  }
  runner.run.mockResolvedValueOnce({stdout:'false'});
  await expect(api.promoteWorkspaceChanges({places,changes:[]})).rejects.toThrow(/remote Verify/i);
});

it('reports a failed host command in fixed words, without what Git printed', async t => {
  const { verifyWorkspace: api } = await remote(fixtureRunner());
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'not-a-repository-')));
  t.onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const error = await api.openVerifyWorkspace({
    worktreePath: root, notesDir: '.verify', stepIndex: 2, attempt: 1, repositories: [{ repository: 'app', worktreePath: root }],
  }).catch(reason => reason);
  expect(error.message).toBe('Remote Verify open: Host operation failed');
});
