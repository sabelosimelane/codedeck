import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { planned } from '../test-support/board.js';
import { mergeRun, PLAN } from '../test-support/merge.js';
import { profile } from '../test-support/profile.js';
import { git, writeFiles } from '../test-support/repo.js';

let run;
afterEach(() => run?.close());
const read = (folder, name) => readFileSync(path.join(folder, name), 'utf8');
const form = { 'src/form/form.js': 'export const form = 1;\n' };

describe('crew finish', () => {
  it('requires a real change from each automatic developer', async () => {
    run = await mergeRun({ paired: true });
    const other = run.board.addMember(run.runId, { config: profile().members[0], worktree: path.join(run.folder.root, 'm2') });
    run.board.claim(run.who, { id: 'P1' });
    run.board.claim({ runId: run.runId, memberId: other.id }, { id: 'P2' });
    await expect(run.finish('Only looked')).rejects.toThrow(/no files changed/);
    expect(run.piece('P1').status).toBe('claimed');
    expect(run.integration()).toBe(run.commit);
  });

  it('merges with both parents, ticks in the same commit and leaves the work uncommitted in the run worktree', async () => {
    run = await mergeRun();
    const branch = git(run.worktree, 'rev-parse', 'HEAD');
    const index = git(run.worktree, 'ls-files', '-s');
    run.build('P1', form);
    const head = git(run.member, 'rev-parse', 'HEAD');

    const done = await run.finish('the form');

    const merged = run.integration();
    expect(done).toMatchObject({ merged, piece: 'P1', outdated: [] });
    expect(git(run.worktree, 'rev-list', '--parents', '-n1', merged).split(' ')).toEqual([merged, run.commit, head]);
    expect(git(run.worktree, 'show', `${merged}:docs/todo.md`)).toContain('- [x] Add the form\n- [ ] Check the password');
    expect(run.piece('P1')).toMatchObject({ status: 'merged', merged_commit: merged, summary: 'the form' });
    expect(run.board.read(run.runId).units.map(unit => unit.done)).toEqual([1, 0]);
    expect(read(run.worktree, 'src/form/form.js')).toBe(form['src/form/form.js']);
    expect(read(run.worktree, 'docs/todo.md')).toContain('- [x] Add the form');
    expect(git(run.worktree, 'rev-parse', 'HEAD')).toBe(branch);
    expect(git(run.worktree, 'ls-files', '-s')).toBe(index);
    expect(git(run.worktree, 'status', '--porcelain', '-uall')).toContain('src/form/form.js');
    expect(run.run()).toMatchObject({ integration_commit: merged, last_applied_tree: git(run.worktree, 'rev-parse', `${merged}^{tree}`) });
    expect(run.environments[0]).toEqual({ cwd: run.member, options: { identity: { run: run.runId.slice(0, 8), member: 'm1' }, config: run.run().project_config } });
  });

  it('ticks a task with a second line, and ticks a unit only when every piece covering it is merged', async () => {
    run = await mergeRun({ pieces: [planned('a', ['T1', 'T2'], ['a/']), planned('b', ['T2'], ['b/'])] });
    run.build('P1', { 'a/x': '1' });
    await run.finish();
    expect(run.board.read(run.runId).units.map(unit => unit.done)).toEqual([1, 0]);
    await run.merge.update(run.who);
    run.build('P2', { 'b/x': '1' });
    await run.finish();
    expect(read(run.worktree, 'docs/todo.md')).toContain('- [x] Check the password\n  with a hash\n\n## Phase 2: Logout\n- [ ] Add the button');
  });

  describe('refuses, in this order', () => {
    const refused = async pattern => {
      await expect(run.finish()).rejects.toThrow(pattern);
      expect(run.piece('P1')).toMatchObject({ status: 'claimed', claimed_by: 'm1' });
      expect(run.integration()).toBe(run.commit);
    };

    it('uncommitted changes, then a missing integration, paths, checks and the run worktree', async () => {
      run = await mergeRun();
      run.build('P1', { ...form, 'src/form/broken': 'x', 'docs/todo.md': `${PLAN}more\n`, 'other.js': 'x' });
      // Integration moves past the member: an owner's change taken in.
      writeFiles(run.member, { 'left.txt': 'x' });
      run.owner('owner.txt', 'mine\n');
      const outside = git(run.worktree, 'commit-tree', `${run.commit}^{tree}`, '-p', run.commit, '-m', 'outside');
      git(run.worktree, 'update-ref', run.ref, outside, run.commit);
      run.board.setRun(run.runId, { integration_commit: outside });
      const still = async pattern => {
        await expect(run.finish()).rejects.toThrow(pattern);
        expect(run.piece('P1').status).toBe('claimed');
        expect(run.integration()).toBe(outside);
      };
      await still(/uncommitted changes/);
      rmSync(path.join(run.member, 'left.txt'));
      await still(/crew update/);
      await run.merge.update(run.who);
      await still(/outside the piece's paths.*other\.js|plan file/s);
      git(run.member, 'rm', '-q', 'other.js');
      writeFiles(run.member, { 'docs/todo.md': PLAN });
      git(run.member, 'commit', '-q', '-am', 'back');
      await still(/check `test ! -f src\/form\/broken` failed/);
      git(run.member, 'rm', '-q', 'src/form/broken');
      git(run.member, 'commit', '-q', '-m', 'fixed');
      // The run worktree holds the owner's file, which was never taken in.
      await expect(run.finish()).rejects.toThrow(/changed by someone else/);
      expect(run.piece('P1').status).toBe('claimed');
    });

    it('a change to the plan file, also inside the paths', async () => {
      run = await mergeRun({ pieces: [planned('all', ['T1', 'T2'], ['./'])] });
      run.build('P1', { 'docs/todo.md': '## Phase 1: Login\n- [x] Add the form\n' });
      await refused(/plan file docs\/todo\.md/);
    });

    it('with the last 100 lines of a failing check', async () => {
      run = await mergeRun({ checks: ['i=0; while [ $i -lt 150 ]; do echo line $i; i=$((i+1)); done; echo $FROM_SERVICES; exit 1'] });
      run.build('P1', form);
      const message = await run.finish().catch(error => error.message);
      // 150 lines and one more: the last 100 start at the 52nd, "line 51".
      expect(message).toContain('line 51\n');
      expect(message).not.toContain('line 50\n');
      expect(message).toContain('yes');
    });
  });

  it('takes no summary that is missing and no piece that is not held', async () => {
    run = await mergeRun();
    expect(() => run.merge.finish(run.who, { summary: '' })).toThrow(/summary/);
    expect(() => run.merge.finish(run.who, { summary: 's' })).toThrow(/you hold no piece/);
  });

  it('fails when the integration ref moved unexpectedly, overwriting nothing', async () => {
    run = await mergeRun();
    run.build('P1', form);
    const other = git(run.worktree, 'commit-tree', `${run.commit}^{tree}`, '-p', run.commit, '-m', 'other');
    git(run.worktree, 'update-ref', run.ref, other);
    await expect(run.finish()).rejects.toThrow(/update-ref/);
    expect(run.integration()).toBe(other);
    expect(run.piece('P1').status).toBe('claimed');
  });

  it('ticks a plan Git ignores once, in the run worktree', async () => {
    run = await mergeRun({ planIgnored: true });
    run.build('P1', form);
    await run.finish();
    const ticked = read(run.worktree, 'notes/plan.md');
    expect(ticked).toContain('- [x] Add the form\n- [ ] Check the password');
    expect(git(run.worktree, 'ls-tree', '-r', '--name-only', run.integration())).not.toContain('plan.md');
    run.merge.tickIgnoredPlan();
    expect(read(run.worktree, 'notes/plan.md')).toBe(ticked);
  });

  it('marks the notes about merged files and shows them', async () => {
    run = await mergeRun();
    run.board.noteAdd(run.who, { kind: 'fact', body: 'Form posts JSON', paths: ['src/form/'] });
    run.build('P1', form);
    expect((await run.finish()).outdated).toEqual([expect.objectContaining({ id: 'N1', possibly_outdated_by: 'P1' })]);
  });
});

describe('crew update', () => {
  it('leaves a conflict for the member to resolve in its own worktree, and the merge then succeeds', async () => {
    run = await mergeRun({ sharedPaths: ['package.json'] });
    run.build('P1', { ...form, 'package.json': '{"a":1}\n' });
    run.owner('package.json', '{"b":2}\n');
    await expect(run.finish()).rejects.toThrow(/changed by someone else/);

    expect(await run.merge.update(run.who)).toEqual({ updated: true, conflicts: ['package.json'] });
    await expect(run.finish()).rejects.toThrow(/uncommitted changes/);
    writeFileSync(path.join(run.member, 'package.json'), '{"a":1,"b":2}\n');
    git(run.member, 'commit', '-q', '--no-verify', '-am', 'resolved');
    await run.finish();

    expect(read(run.worktree, 'package.json')).toBe('{"a":1,"b":2}\n');
  });

  it('says when there is nothing new, and refuses uncommitted changes', async () => {
    run = await mergeRun();
    expect(await run.merge.update(run.who)).toEqual({ updated: false, conflicts: [] });
    writeFiles(run.member, { 'x.txt': 'x' });
    await expect(run.merge.update(run.who)).rejects.toThrow(/uncommitted changes/);
  });
});

describe('the run worktree', () => {
  /** An integration commit that edits a binary file, deletes a file and adds one, recorded but not applied. */
  const moved = async () => {
    run = await mergeRun();
    writeFiles(run.member, { 'bin.dat': Buffer.from([0, 255, 0, 7]), 'new.txt': 'n\n' });
    git(run.member, 'rm', '-q', 'README.md');
    git(run.member, 'add', '-A');
    git(run.member, 'commit', '-q', '-m', 'change');
    const commit = git(run.member, 'rev-parse', 'HEAD');
    git(run.worktree, 'update-ref', run.ref, commit, run.commit);
    run.board.setRun(run.runId, { integration_commit: commit });
    return git(run.worktree, 'rev-parse', `${commit}^{tree}`);
  };
  const applied = want => {
    expect([...readFileSync(path.join(run.worktree, 'bin.dat'))]).toEqual([0, 255, 0, 7]);
    expect(existsSync(path.join(run.worktree, 'README.md'))).toBe(false);
    expect(read(run.worktree, 'new.txt')).toBe('n\n');
    expect(run.run().last_applied_tree).toBe(want);
  };

  it('that a crash left behind before applying is brought up to date, binary files and deletions included', async () => {
    const want = await moved();
    await run.merge.applyIntegration();
    applied(want);
  });

  it('that already holds the work after a crash has only its record updated', async () => {
    const want = await moved();
    await run.merge.applyIntegration();
    run.board.setRun(run.runId, { last_applied_tree: run.tree });
    await run.merge.applyIntegration();
    applied(want);
  });

  it('that the owner changed is taken in first, as a commit of its own, and nothing is lost', async () => {
    run = await mergeRun();
    run.build('P1', form);
    run.owner('owner.txt', 'mine\n');
    await expect(run.finish()).rejects.toThrow(/changed by someone else/);
    const outside = run.integration();
    expect(git(run.worktree, 'rev-list', '--parents', '-n1', outside)).toBe(`${outside} ${run.commit}`);
    expect(run.run().last_applied_tree).toBe(git(run.worktree, 'rev-parse', `${outside}^{tree}`));
    expect(run.db.prepare("SELECT count(*) FROM events WHERE kind = 'outside_change'").pluck().get()).toBe(1);
    await run.merge.update(run.who);
    await run.finish();
    expect(read(run.worktree, 'owner.txt')).toBe('mine\n');
    expect(read(run.worktree, 'src/form/form.js')).toBe(form['src/form/form.js']);
  });

  it('that no longer fits is left as it is, with the files named', async () => {
    await moved();
    run.owner('new.txt', 'the owner’s own\n');
    await expect(run.merge.applyIntegration()).rejects.toThrow(/does not fit|new\.txt/);
    expect(read(run.worktree, 'new.txt')).toBe('the owner’s own\n');
    expect(existsSync(path.join(run.worktree, 'README.md'))).toBe(true);
  });
});

describe('the final check', () => {
  it('runs at the integration commit in a member worktree, keeping what was left there', async () => {
    run = await mergeRun({ checks: ['test -f src/form/form.js && test ! -f junk'] });
    run.build('P1', form);
    await run.finish();
    writeFiles(run.member, { junk: 'x' });
    expect(await run.merge.finalCheck(run.who)).toMatchObject({ passed: true });
    expect(git(run.member, 'rev-parse', 'HEAD')).toBe(run.integration());
    const kept = git(run.member, 'for-each-ref', '--format=%(refname)', `refs/codedeck-crew/${run.runId.slice(0, 8)}/kept`);
    expect(git(run.member, 'show', `${kept}:junk`)).toBe('x');
  });

  it('gives the command and its output when it fails', async () => {
    run = await mergeRun({ checks: ['echo nope; false'] });
    expect(await run.merge.finalCheck(run.who)).toMatchObject({ passed: false, command: 'echo nope; false', output: expect.stringContaining('nope') });
  });
});

describe('the check queue (Spec §9.7)', () => {
  const logged = 'echo start >> ../check.log; sleep 0.3; echo end >> ../check.log';
  const second = () => {
    const folder = path.join(run.folder.root, 'm2');
    git(run.worktree, 'worktree', 'add', '-q', '--detach', folder, run.commit);
    return { runId: run.runId, memberId: run.board.addMember(run.runId, { config: profile().members[0], worktree: folder }).id };
  };

  it('runs `crew check` and the checks of a merge one at a time', async () => {
    run = await mergeRun({ checks: [logged] });
    const other = second();
    run.build('P1', form);

    const [done, ...checked] = await Promise.all([run.finish(), run.merge.check(other), run.merge.check(other)]);

    expect(done.piece).toBe('P1');
    expect(checked).toEqual([{ passed: true }, { passed: true }]);
    expect(read(run.folder.root, 'check.log')).toBe('start\nend\n'.repeat(3));
  });

  it('refuses a check that fails, with what it printed', async () => {
    run = await mergeRun({ checks: ['echo nothing works; false'] });
    await expect(run.merge.check(run.who)).rejects.toThrow(/echo nothing works; false.*exit code 1[\s\S]*nothing works/);
    expect(run.board.read(run.runId).pieces.find(piece => piece.id === 'P1').status).toBe('open');
  });

  it('is not the reporter’s', async () => {
    run = await mergeRun();
    await expect(run.merge.check({ runId: run.runId, memberId: 'reporter' })).rejects.toThrow(/reporter does not check/);
  });
});
