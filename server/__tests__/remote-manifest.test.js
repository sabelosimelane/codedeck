import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCandidateManifest } from '../pipelines/candidate-manifest.js';
import { createLocalManifest } from '../pipelines/review-protocol.js';

const wire = value => JSON.parse(JSON.stringify(value));
const remote = async options => wire(await buildCandidateManifest(wire(options)));
let root, worktrees, run, local;
const listRunPlaces = async () => ({ worktrees });
const qualityStore = { listSnapshots: () => [{ body: {
  identity: { roots: ['app', 'api'] }, sources: [{ path: '1/contract.txt' }, { path: '0/plan.md' }],
} }] };
const options = { listRunPlaces, qualityStore };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'remote-manifest-'));
  worktrees = ['app', 'api'].map(repository => {
    const path = join(root, repository);
    const git = (...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();
    execFileSync('git', ['init', '-q', '-b', 'main', path]);
    writeFileSync(join(path, 'contract.txt'), 'original');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'start');
    writeFileSync(join(path, 'app.js'), 'export const value = 2;');
    return { repository, path, baseCommit: git('rev-parse', 'HEAD') };
  });
  writeFileSync(join(worktrees[0].path, 'plan.md'), '## Phase 1\n- [ ] Work\n');
  run = { id: 'run', host: 'build-host', worktreePath: worktrees[0].path,
    definition: { closureCapability: 'delivery-v1', progressFile: 'plan.md', steps: [{ commitCapability: 'commit-v1' }] } };
  local = await createLocalManifest(options)(run);
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

describe('remote candidate manifest', () => {
  it('builds once with only the serializable options and returns the same multi-repository evidence', async () => {
    const remoteManifest = vi.fn(remote);
    const execFile = vi.fn(() => { throw new Error('Unexpected local Git'); });
    const actual = await createLocalManifest({ ...options, remoteManifest, execFile, fs: {} })(run);
    expect(remoteManifest).toHaveBeenCalledExactlyOnceWith({
      repositories: worktrees.map(({ repository, path, baseCommit }, i) => ({
        repository, worktreePath: path, baseCommit, originalBaseCommit: baseCommit,
        requiredInputs: i ? ['contract.txt'] : ['plan.md'], progressFile: i ? null : 'plan.md',
      })),
      environment: { host: run.host, node: process.version, platform: process.platform, arch: process.arch },
      releaseNotes: true,
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(actual).toEqual(local);
    expect(actual.complete).toBe(true);
    expect(actual.repositories.map(repo => repo.repository)).toEqual(['api', 'app']);
    expect(actual.progressRetryDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('keeps non-delivery options absent and a missing HEAD incomplete', async () => {
    const plain = { ...run, definition: { progressFile: null } };
    const places = async () => ({ worktrees: [{ repository: 'missing', path: join(root, 'missing') }] });
    const remoteManifest = vi.fn(remote);
    const actual = await createLocalManifest({ listRunPlaces: places, remoteManifest })(plain);
    expect(Object.keys(remoteManifest.mock.calls[0][0])).toEqual(['repositories']);
    expect(actual).toEqual(await createLocalManifest({ listRunPlaces: places })(plain));
    expect(actual).toMatchObject({ complete: false, missingInputs: ['missing:HEAD'], manifestDigest: null });
  });

  it('propagates remote failure without local work and rejects a non-callable transport', async () => {
    expect(() => createLocalManifest({ ...options, remoteManifest: null })).toThrow(/remoteManifest/);
    const remoteManifest = vi.fn(async () => { throw new Error('Remote scan failed'); });
    await expect(createLocalManifest({ ...options, remoteManifest })(run)).rejects.toThrow('Remote scan failed');
    expect(remoteManifest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['worktreePath', { path: '../wrong' }], ['baseCommit', { baseCommit: 'HEAD' }],
    ['originalBaseCommit', { originalBaseCommit: 'no' }], ['repository', { repository: 'bad\nname' }],
  ])('checks %s before contacting the remote', async (field, change) => {
    const remoteManifest = vi.fn();
    const places = async () => ({ worktrees: [{ ...worktrees[0], ...change }, worktrees[1]] });
    await expect(createLocalManifest({ ...options, listRunPlaces: places, remoteManifest })(run)).rejects.toThrow(field);
    expect(remoteManifest).not.toHaveBeenCalled();
  });

  it.each([
    ['progressFile', { definition: { progressFile: '../plan.md' } }],
    ['host', { host: '' }],
  ])('rejects a malformed %s before transfer', async (field, change) => {
    const remoteManifest = vi.fn();
    await expect(createLocalManifest({ ...options, remoteManifest })({ ...run, ...change })).rejects.toThrow(field);
    expect(remoteManifest).not.toHaveBeenCalled();
  });

  it('rejects untrusted paths from the required inputs', async () => {
    const remoteManifest = vi.fn();
    const qualityStore = { listSnapshots: () => [{ body: { sources: [{ path: '../escape' }] } }] };
    await expect(createLocalManifest({ listRunPlaces, qualityStore, remoteManifest })(run)).rejects.toThrow('requiredInputs');
    expect(remoteManifest).not.toHaveBeenCalled();
  });

  it.each([
    ['version', 2], ['complete', 'true'], ['complete', false], ['missingInputs', [null]],
    ['manifestDigest', '0'.repeat(64)], ['manifestDigest', null], ['progressRetryDigest', 'wrong'],
    ['repositories', []], ['repositories', null],
  ])('rejects invalid reply field %s (%j)', async (field, value) => {
    const remoteManifest = async () => ({ ...local, [field]: value });
    await expect(createLocalManifest({ ...options, remoteManifest })(run)).rejects.toThrow(field);
  });

  it.each([
    ['repository', 'unknown'], ['worktreePath', '/other'], ['baseCommit', 'a'.repeat(40)],
    ['originalBaseCommit', 'b'.repeat(40)], ['headCommit', null], ['movedCommit', 'not a commit'],
    ['baseChanged', true], ['upstreamOnlyCommits', ['bad']], ['inheritedUncommitted', false],
    ['committedFiles', undefined], ['stagedFiles', {}], ['unstagedFiles', [null]],
    ['untrackedFiles', [{ path: '../file', digest: 'DELETED' }]],
    ['sourceDigest', null], ['testDigest', 'bad'], ['contractDigest', null], ['acceptanceDigest', false],
    ['complete', null], ['inputFiles', [{ path: '/file', digest: 'UNCOMPARED' }]],
    ['inputFiles', [{ path: 'file', digest: 'bad' }]],
  ])('rejects invalid repository field %s (%j)', async (field, value) => {
    const reply = structuredClone(local);
    reply.repositories[0][field] = value;
    const remoteManifest = async () => reply;
    await expect(createLocalManifest({ ...options, remoteManifest })(run)).rejects.toThrow(field);
  });

  it.each([
    ['repositories', reply => reply.repositories.reverse()],
    ['missingInputs', reply => reply.missingInputs.push('unknown:HEAD')],
    ['inputFiles', reply => reply.repositories[0].inputFiles.push(reply.repositories[0].inputFiles[0])],
    ['inputFiles', reply => { reply.repositories[0].inputFiles = []; }],
    ['manifestDigest', reply => { reply.repositories[0].testDigest = 'a'.repeat(64); }],
    ['acceptanceDigest', reply => { reply.repositories[0].acceptanceDigest = 'a'.repeat(64); }],
  ])('checks consistent %s against the request', async (field, damage) => {
    const reply = structuredClone(local);
    damage(reply);
    await expect(createLocalManifest({ ...options, remoteManifest: async () => reply })(run)).rejects.toThrow(field);
  });

  it('rejects a response from another environment', async () => {
    await expect(createLocalManifest({ ...options, remoteManifest: async () => local })({ ...run, host: 'other' }))
      .rejects.toThrow('manifestDigest');
  });
});
