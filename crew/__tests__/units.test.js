import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { readUnits } from '../src/board/units.js';
import { temporaryFolder, writeFiles } from '../test-support/repo.js';

let folder;
let root;
beforeEach(() => {
  folder = temporaryFolder();
  root = path.join(folder.root, 'fix');
  writeFiles(root, { 'README.md': '# App\n' });
});
afterEach(() => folder.remove());

const sha = text => createHash('sha256').update(text).digest('hex');
const plan = [
  '# Plan', '',
  '## Phase 1: Done', '- [x] Old task', '',
  '## Phase 2: Login', '> Notes', '- [x] Built already', '- [ ] Add the form', '- [ ] Check the password,',
  '      including the empty one', '', '```', '- [ ] an example, not a task', '```', '',
  '## Phase 3: Logout', '- [ ] Add the button', '',
  '## Session notes', '- [ ] not in a phase',
].join('\n');
const everything = { source: null, heading: null, later: [], units: [{ id: 'B1', text: 'Everything the brief asks for', line: null, digest: sha('Everything the brief asks for') }] };

describe('units', () => {
  it('takes the unticked tasks of the first phase that has one', () => {
    writeFiles(root, { 'docs/todos/login.md': plan });
    expect(readUnits({ brief: 'Read docs/todos/login.md and build it.', worktree: root })).toEqual({
      source: 'docs/todos/login.md',
      heading: 'Phase 2: Login',
      later: ['Phase 3: Logout'],
      units: [
        { id: 'T1', text: 'Add the form', line: 9, digest: sha('Add the form') },
        { id: 'T2', text: 'Check the password, including the empty one', line: 10, digest: sha('Check the password, including the empty one') },
      ],
    });
  });

  it('is one unit when every task is ticked', () => {
    writeFiles(root, { 'todo.md': '## Phase 1\n- [x] Done\n' });
    expect(readUnits({ brief: 'Read `todo.md`.', worktree: root })).toEqual(everything);
  });

  it('is one unit when the brief names no plan', () => {
    expect(readUnits({ brief: 'Fix the login of README.md, see missing.md', worktree: root })).toEqual(everything);
  });

  it('takes the first of several named files that has an unticked task in a phase', () => {
    writeFiles(root, { 'a.md': '- [ ] no phase', 'b.md': '## Phase 1\n- [x] Done', 'c.md': '## Phase 4\n- [ ] Third', 'd.md': '## Phase 1\n- [ ] Fourth' });
    const found = readUnits({ brief: 'See README.md, missing.md, a.md, b.md, (c.md) and d.md.', worktree: root });
    expect([found.source, found.units.map(unit => unit.text)]).toEqual(['c.md', ['Third']]);
  });

  it('falls back to plan.md of the notes folder the brief names', () => {
    writeFiles(root, { '.codedeck/runs/ab12/plan.md': '## Phase 1: Fix\n- [ ] Repair it\n', 'todo.md': '## Phase 1\n- [x] Done' });
    const found = readUnits({ brief: 'Read todo.md. Write your note to .codedeck/runs/ab12/00-develop.md.', worktree: root });
    expect([found.source, found.heading, found.units.map(unit => unit.text)]).toEqual(['.codedeck/runs/ab12/plan.md', 'Phase 1: Fix', ['Repair it']]);
  });

  it('reads a plan named by its full path inside the worktree', () => {
    writeFiles(root, { 'todo.md': '## Phase 1\n- [ ] Task\n' });
    expect(readUnits({ brief: `Read ${root}/todo.md`, worktree: root }).source).toBe('todo.md');
  });

  it('never reads a path outside the worktree, by name or through a link', () => {
    writeFiles(folder.root, { 'outside.md': '## Phase 1\n- [ ] Elsewhere\n' });
    symlinkSync(path.join(folder.root, 'outside.md'), path.join(root, 'link.md'));
    const brief = `Read ../outside.md and ${folder.root}/outside.md and link.md`;
    expect(readUnits({ brief, worktree: root })).toEqual(everything);
  });

  it('refuses a task too long to keep, naming the line', () => {
    writeFiles(root, { 'todo.md': `## Phase 1\n- [ ] ${'x'.repeat(2001)}\n` });
    expect(() => readUnits({ brief: 'todo.md', worktree: root })).toThrow('todo.md:2');
  });

  it.each([['brief', { brief: '', worktree: '/srv/app' }], ['worktree', { brief: 'x', worktree: 'app' }]])('refuses a bad %s', (name, given) => {
    expect(() => readUnits(given)).toThrow(name);
  });
});
