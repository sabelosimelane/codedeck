import { describe, it, expect } from 'vitest';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  buildCandidateManifest,
  evaluateEvidenceApplicability,
} from '../pipelines/candidate-manifest.js';
import { validateTestChanges } from '../pipelines/test-protocol.js';

const execFile = promisify(execFileCb);

async function git(cwd, ...args) {
  const { stdout } = await execFile('git', ['-C', cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

async function initRepo(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await git(dir, 'init', '-b', 'main');
  await fs.writeFile(path.join(dir, 'app.js'), 'export const v = 1;\n');
  await fs.writeFile(path.join(dir, 'app.test.js'), 'test("v", () => {});\n');
  await fs.writeFile(path.join(dir, 'docs-todo.md'), '## Phase 1\n- [ ] Task A\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'init');
  const baseCommit = await git(dir, 'rev-parse', 'HEAD');
  return { dir, baseCommit };
}

describe('candidate-manifest', () => {
  it('captures deterministic multi-repo manifest, excludes logs, separates progress markers, and skips secrets', async () => {
    const repoA = await initRepo('manifest-a-');
    const repoB = await initRepo('manifest-b-');

    await fs.writeFile(path.join(repoA.dir, 'app.js'), 'export const v = 2;\n');
    await fs.mkdir(path.join(repoA.dir, '.codedeck/runs/abcd1234'), { recursive: true });
    await fs.writeFile(path.join(repoA.dir, '.codedeck/runs/abcd1234/execution.log'), 'noisy log 1');
    await fs.writeFile(path.join(repoA.dir, '.env.local'), 'SECRET=topsecret');
    await fs.writeFile(path.join(repoB.dir, 'new-fixture.json'), '{"ok":true}\n');

    const m1 = await buildCandidateManifest({
      repositories: [
        { repository: 'repo-a', worktreePath: repoA.dir, baseCommit: repoA.baseCommit, progressFile: 'docs-todo.md' },
        { repository: 'repo-b', worktreePath: repoB.dir, baseCommit: repoB.baseCommit, progressFile: null },
      ],
    });

    expect(m1.complete).toBe(true);
    expect(m1.repositories).toHaveLength(2);
    expect(m1.manifestDigest).toMatch(/^[a-f0-9]{64}$/);
    const aEntry = m1.repositories.find(r => r.repository === 'repo-a');
    expect(aEntry.unstagedFiles.map(f => f.path)).toContain('app.js');
    expect(aEntry.untrackedFiles.map(f => f.path)).not.toContain('.codedeck/runs/abcd1234/execution.log');
    expect(aEntry.untrackedFiles.map(f => f.path)).not.toContain('.env.local');
    expect(aEntry.acceptanceDigest).toMatch(/^[a-f0-9]{64}$/);

    // Changing only an execution log does not change manifestDigest
    await fs.writeFile(path.join(repoA.dir, '.codedeck/runs/abcd1234/execution.log'), 'noisy log 2');
    const m2 = await buildCandidateManifest({
      repositories: [
        { repository: 'repo-a', worktreePath: repoA.dir, baseCommit: repoA.baseCommit, progressFile: 'docs-todo.md' },
        { repository: 'repo-b', worktreePath: repoB.dir, baseCommit: repoB.baseCommit, progressFile: null },
      ],
    });
    expect(m2.manifestDigest).toBe(m1.manifestDigest);

    // Ticking a checkbox in progressFile changes acceptanceDigest but keeps source input hashes distinct
    await fs.writeFile(path.join(repoA.dir, 'docs-todo.md'), '## Phase 1\n- [x] Task A\n');
    const m3 = await buildCandidateManifest({
      repositories: [
        { repository: 'repo-a', worktreePath: repoA.dir, baseCommit: repoA.baseCommit, progressFile: 'docs-todo.md' },
        { repository: 'repo-b', worktreePath: repoB.dir, baseCommit: repoB.baseCommit, progressFile: null },
      ],
    });
    expect(m3.repositories.find(r => r.repository === 'repo-a').acceptanceDigest).not.toBe(aEntry.acceptanceDigest);
    expect(m3.repositories.find(r => r.repository === 'repo-a').sourceDigest).toBe(aEntry.sourceDigest);
  });

  it('detects inherited uncommitted work and separates upstream-only commits after rebase', async () => {
    const repo = await initRepo('manifest-rebase-');
    // Feature branch commit
    await git(repo.dir, 'checkout', '-b', 'feature/x');
    await fs.writeFile(path.join(repo.dir, 'app.js'), 'export const v = 2;\n');
    await git(repo.dir, 'add', 'app.js');
    await git(repo.dir, 'commit', '-m', 'feature work');

    // Upstream advances on main
    await git(repo.dir, 'checkout', 'main');
    await fs.writeFile(path.join(repo.dir, 'upstream.js'), 'export const u = 1;\n');
    await git(repo.dir, 'add', 'upstream.js');
    await git(repo.dir, 'commit', '-m', 'upstream change');
    const newBase = await git(repo.dir, 'rev-parse', 'HEAD');

    // Rebase feature branch onto new main
    await git(repo.dir, 'checkout', 'feature/x');
    await git(repo.dir, 'rebase', 'main');
    // Add uncommitted work inherited by a later run
    await fs.writeFile(path.join(repo.dir, 'wip.js'), 'export const wip = true;\n');

    const manifest = await buildCandidateManifest({
      repositories: [
        {
          repository: 'app',
          worktreePath: repo.dir,
          baseCommit: newBase,
          originalBaseCommit: repo.baseCommit,
          priorRunBaseCommit: repo.baseCommit,
        },
      ],
    });

    const entry = manifest.repositories[0];
    expect(entry.originalBaseCommit).toBe(repo.baseCommit);
    expect(entry.baseCommit).toBe(newBase);
    expect(entry.baseChanged).toBe(true);
    expect(entry.upstreamOnlyCommits.length).toBeGreaterThanOrEqual(1);
    expect(entry.inheritedUncommitted).toBe(true);
    expect(entry.untrackedFiles.map(f => f.path)).toContain('wip.js');
  });

  it('names the commit that holds changes moved from Main, and none for other work', async () => {
    const repo = await initRepo('manifest-moved-');
    const build = () => buildCandidateManifest({ repositories: [{ repository: 'app', worktreePath: repo.dir, baseCommit: repo.baseCommit }] });
    expect((await build()).repositories[0].movedCommit).toBeNull();
    await fs.writeFile(path.join(repo.dir, 'app.js'), 'export const v = 2;\n');
    await git(repo.dir, 'commit', '-am', 'Uncommitted changes moved from Main');
    const moved = await git(repo.dir, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo.dir, 'app.js'), 'export const v = 3;\n');
    const manifest = await build();
    expect(manifest.complete).toBe(true);
    expect(manifest.repositories[0]).toMatchObject({ movedCommit: moved, baseCommit: repo.baseCommit });
  });

  it('evaluates evidence applicability and invalidates stale checks on edited source, test, rebase, or missing inputs', () => {
    const baseManifest = {
      complete: true,
      manifestDigest: 'a'.repeat(64),
      repositories: [
        {
          repository: 'app',
          baseCommit: '1'.repeat(40),
          originalBaseCommit: '1'.repeat(40),
          baseChanged: false,
          sourceDigest: 'b'.repeat(64),
          testDigest: 'c'.repeat(64),
          contractDigest: 'd'.repeat(64),
        },
      ],
    };
    const evidence = {
      checkId: 'AC-1',
      candidateDigest: baseManifest.manifestDigest,
      snapshotDigest: 'e'.repeat(64),
      repositoryDigests: {
        app: {
          baseCommit: '1'.repeat(40),
          sourceDigest: 'b'.repeat(64),
          testDigest: 'c'.repeat(64),
          contractDigest: 'd'.repeat(64),
        },
      },
    };
    const snapshot = { digest: 'e'.repeat(64) };

    expect(evaluateEvidenceApplicability(evidence, baseManifest, snapshot)).toEqual({
      applicable: true,
      staleReasons: [],
    });

    // Edited test file invalidates proof even with identical sourceDigest
    const testEdited = {
      ...baseManifest,
      manifestDigest: '9'.repeat(64),
      repositories: [{ ...baseManifest.repositories[0], testDigest: 'f'.repeat(64) }],
    };
    const resTest = evaluateEvidenceApplicability(evidence, testEdited, snapshot);
    expect(resTest.applicable).toBe(false);
    expect(resTest.staleReasons).toContain('test_changed');

    // Rebased base invalidates proof
    const rebased = {
      ...baseManifest,
      manifestDigest: '8'.repeat(64),
      repositories: [{ ...baseManifest.repositories[0], baseCommit: '2'.repeat(40), baseChanged: true }],
    };
    const resRebase = evaluateEvidenceApplicability(evidence, rebased, snapshot);
    expect(resRebase.applicable).toBe(false);
    expect(resRebase.staleReasons).toContain('base_rebased');

    // Missing required input prevents reuse
    const incomplete = { ...baseManifest, complete: false, missingInputs: ['contracts/schema.json'] };
    const resIncomplete = evaluateEvidenceApplicability(evidence, incomplete, snapshot);
    expect(resIncomplete.applicable).toBe(false);
    expect(resIncomplete.staleReasons).toContain('missing_input');
  });
});

it('binds acceptance text before and after commit, with stable identity for unchanged inputs', async () => {
  const {dir,baseCommit} = await initRepo('closure-');
  const inspect = () => buildCandidateManifest({repositories:[{repository:'app',worktreePath:dir,baseCommit,progressFile:'docs-todo.md'}]});
  const first = await inspect();
  await fs.writeFile(path.join(dir,'docs-todo.md'),'## Phase 1\n- [x] Task B\n');
  const second = await inspect();
  expect(second.manifestDigest).not.toBe(first.manifestDigest);
  await git(dir,'commit','-am','accepted');
  expect((await inspect()).manifestDigest).toBe(second.manifestDigest);
});

describe('opt-in generated release notes', () => {
  const note = 'docs/releases/2026-12-16-110525-test-note.md';
  const entry = '## [2026-12-16] - Save retry selection\n\nPreserve the requested mode.\n';
  const old = '## Earlier release\nOriginal details.\n';
  async function setup({existing = true, priorNote = false} = {}) {
    const {dir} = await initRepo('release-notes-');
    const write = (file, body) => fs.writeFile(path.join(dir,file),body);
    await fs.mkdir(path.join(dir,'docs/releases'),{recursive:true});
    if (existing) await write('CHANGELOG.md',old);
    if (priorNote) await write(note,'original note\n');
    if (existing || priorNote) {
      await git(dir,'add','.');
      await git(dir,'commit','-m','prior release');
    }
    const baseCommit = await git(dir,'rev-parse','HEAD');
    const inspect = (releaseNotes = true, requiredInputs = []) => buildCandidateManifest({releaseNotes,
      repositories:[{repository:'app',worktreePath:dir,baseCommit,requiredInputs}]});
    return {dir,write,inspect,initial:await inspect()};
  }

  it('preserves the same identity for only an exact dated note and prepend before and after commit',async()=>{
    const {dir,write,inspect,initial} = await setup();
    await write(note,entry);
    await write('CHANGELOG.md',entry+'\n'+old);
    expect((await inspect(false)).manifestDigest).not.toBe(initial.manifestDigest);
    const current = await inspect();
    expect(current.manifestDigest).toBe(initial.manifestDigest);
    expect(current.repositories[0].untrackedFiles.map(f=>f.path)).toContain(note);
    await git(dir,'add','.');
    await git(dir,'commit','-m','release');
    expect((await inspect()).manifestDigest).toBe(initial.manifestDigest);
    await write('app.js','unexpected hook edit');
    expect((await inspect()).manifestDigest).not.toBe(initial.manifestDigest);
  });

  it.each([true,false])('preserves append or first changelog, but still binds explicit inputs (prior=%s)',async existing=>{
    const {write,inspect,initial} = await setup({existing});
    await write(note,entry);
    await write('CHANGELOG.md',(existing ? old : '')+entry);
    expect((await inspect()).manifestDigest).toBe(initial.manifestDigest);
    expect((await inspect(true,[note])).manifestDigest).not.toBe(initial.manifestDigest);
    expect((await inspect(true,['CHANGELOG.md'])).manifestDigest).not.toBe(initial.manifestDigest);
  });

  it.each([
    [note, entry, entry+old+'changed',false],
    [note, entry, entry+'extra\n'+old,false],
    [note, '  ', '  '+old,false],
    [note, entry, entry+old,true],
    [note.replace('12-16','12-17'),entry,entry+old,false],
    [note.replace('110525','250525'),entry,entry+old,false],
    [note.replace('test-note',''),entry,entry+old,false],
    [note, '2026-12-16\n', '2026-12-16\n'+old,false],
  ])('keeps nonconforming pair %s %s %s %s',async (file,body,log,priorNote)=>{
    const {write,inspect,initial} = await setup({priorNote});
    await write(file,body);
    await write('CHANGELOG.md',log);
    expect((await inspect()).manifestDigest).not.toBe(initial.manifestDigest);
  });
  it('rejects malformed policy and refuses multiple release additions',async()=>{
    const {write,inspect,initial} = await setup();
    await expect(inspect('yes')).rejects.toThrow(/releaseNotes/);
    await write(note,entry);
    await write(note.replace('110525','110526'),entry);
    await write('CHANGELOG.md',entry+old);
    expect((await inspect()).manifestDigest).not.toBe(initial.manifestDigest);
  });
});

it('permits one clean retry only for commentary in the progress file while preserving exact verification digests', async()=>{
  const {dir,baseCommit} = await initRepo('progress-retry-');
  const file = path.join(dir,'docs-todo.md');
  const original = await fs.readFile(file,'utf8');
  const summary = '\n## Session notes\nChecked the change locally.\n';
  const schema = path.join(dir,'schema.json');
  await fs.writeFile(schema,'{"v":1}');
  const repositories = [{repository:'app',worktreePath:dir,baseCommit,progressFile:'docs-todo.md',requiredInputs:['docs-todo.md','schema.json']}];
  const manifest = options => buildCandidateManifest({repositories,...options});
  const before = await manifest();
  expect(before.progressRetryDigest).toMatch(/^[a-f0-9]{64}$/);
  await fs.writeFile(file,original+summary);
  const next = await manifest();
  expect(next.progressRetryDigest).toBe(before.progressRetryDigest);
  expect(next.manifestDigest).not.toBe(before.manifestDigest);
  expect(next.repositories[0].contractDigest).not.toBe(before.repositories[0].contractDigest);
  expect(next.repositories[0].acceptanceDigest).not.toBe(before.repositories[0].acceptanceDigest);
  for(const option of [{environment:{node:'other'}},{checkParameters:{host:'changed'}}])
    expect((await manifest(option)).progressRetryDigest).not.toBe(before.progressRetryDigest);
  for(const content of [original.replace('Task A','Task B'),original.replace('[ ]','[x]'),
    original+summary+'## Phase 2\n- [ ] More',original+summary+'- [ ] New check',
    original+summary+'Spec: docs/different.md',original+summary+'[Acceptance](change.md)']) {
    await fs.writeFile(file,content);
    expect((await manifest()).progressRetryDigest).not.toBe(before.progressRetryDigest);
  }
  await fs.writeFile(file,original+summary);
  await fs.writeFile(schema,'{"v":2}');
  expect((await manifest()).progressRetryDigest).not.toBe(before.progressRetryDigest);
  await fs.writeFile(schema,'{"v":1}');
  await fs.writeFile(path.join(dir,'app.test.js'),'throw Error()');
  expect((await manifest()).progressRetryDigest).not.toBe(before.progressRetryDigest);
});

describe('test-runner output in an unignored folder', () => {
  // A browser run deletes and rewrites its whole output folder. A project that does
  // not git-ignore it used to have every such run read as a change made by Test.
  async function manifestOf(repo) {
    return buildCandidateManifest({
      repositories: [{ repository: 'app', worktreePath: repo.dir, baseCommit: repo.baseCommit, progressFile: null }],
    });
  }
  async function browserRun(dir, results, failures) {
    await fs.rm(path.join(dir, results), { recursive: true, force: true });
    for (const name of failures) {
      await fs.mkdir(path.join(dir, results, name), { recursive: true });
      await fs.writeFile(path.join(dir, results, name, 'error-context.md'), 'failed: ' + name + '\n');
    }
    await fs.writeFile(path.join(dir, results, '.last-run.json'), JSON.stringify({ status: 'failed', failedTests: failures }));
  }

  it.each(['test-results', 'web/test-results'])('keeps the candidate unchanged when Test reruns the browser suite into %s', async results => {
    const repo = await initRepo('manifest-artifacts-');
    await browserRun(repo.dir, results, ['settings-edit', 'pause-timeout']);
    const before = await manifestOf(repo);

    await browserRun(repo.dir, results, ['pause-timeout', 'pause-retry']);
    const after = await manifestOf(repo);

    expect(after.manifestDigest).toBe(before.manifestDigest);
    expect(() => validateTestChanges(before.repositories, after.repositories, [], false)).not.toThrow();
  });

  it('still blocks an untracked source file that Test adds beside the runner output', async () => {
    const repo = await initRepo('manifest-artifacts-');
    await browserRun(repo.dir, 'test-results', ['pause-timeout']);
    const before = await manifestOf(repo);

    await fs.writeFile(path.join(repo.dir, 'helper.js'), 'export const added = true;\n');
    const after = await manifestOf(repo);

    expect(after.manifestDigest).not.toBe(before.manifestDigest);
    expect(() => validateTestChanges(before.repositories, after.repositories, [], false))
      .toThrow('Test must limit changes to documented test repairs');
  });

  // Leaving the whole folder out would let code that the task loads sit outside every
  // verification digest, so only runner artifacts (reports, screenshots, traces) are skipped.
  it.each(['test-results/helper.js', 'web/test-results/run/setup.ts', 'test-results/run/hook.sh', 'test-results/Makefile'])(
    'still blocks untracked %s that Test adds inside the runner output', async added => {
      const repo = await initRepo('manifest-artifacts-');
      await browserRun(repo.dir, added.startsWith('web/') ? 'web/test-results' : 'test-results', ['pause-timeout']);
      const before = await manifestOf(repo);

      await fs.mkdir(path.dirname(path.join(repo.dir, added)), { recursive: true });
      await fs.writeFile(path.join(repo.dir, added), 'loaded by the task\n');
      const after = await manifestOf(repo);

      expect(after.manifestDigest).not.toBe(before.manifestDigest);
      expect(() => validateTestChanges(before.repositories, after.repositories, [], false))
        .toThrow('Test must limit changes to documented test repairs');
    });

  it('still counts a tracked file inside a folder named test-results', async () => {
    const repo = await initRepo('manifest-artifacts-');
    await fs.mkdir(path.join(repo.dir, 'test-results'));
    await fs.writeFile(path.join(repo.dir, 'test-results/expected.json'), '{"v":1}\n');
    await git(repo.dir, 'add', '.');
    await git(repo.dir, 'commit', '-m', 'pin expected results');
    const before = await manifestOf(repo);

    await fs.writeFile(path.join(repo.dir, 'test-results/expected.json'), '{"v":2}\n');
    const after = await manifestOf(repo);

    expect(after.manifestDigest).not.toBe(before.manifestDigest);
    expect(() => validateTestChanges(before.repositories, after.repositories, [], false))
      .toThrow('Test must limit changes to documented test repairs');
  });
});
