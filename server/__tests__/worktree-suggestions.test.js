import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findWorktreeProgressSuggestions } from '../pipelines/worktree-suggestions.js';

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function worktree(files = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codedeck-suggestions-'));
  roots.push(root);
  for (const [relative, value] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, value);
  }
  return root;
}

const workflow = (name, progressFile, id = name.toLowerCase().replace(/\W+/g, '-')) => ({ id, name, progressFile });

const PHASED = [
  '# Example work',
  '',
  '## Phase 1: First',
  '- [x] One',
  '- [x] Two',
  '## Phase 2: Next',
  '- [ ] Three',
  '- [x] Four',
  '## Phase 3: Last',
  '- [ ] Five',
  '',
].join('\n');

describe('worktree progress suggestions', () => {
  it('matches a path template, derives its input and reports phase progress', async () => {
    const root = await worktree({ 'docs/todos/example.md': PHASED });
    expect(await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Build from spec', 'docs/{input}')],
    })).toEqual([{
      workflowId: 'build-from-spec',
      workflowName: 'Build from spec',
      input: 'todos/example.md',
      progressFile: 'docs/todos/example.md',
      modifiedAt: expect.any(String),
      progress: {
        phaseCount: 3,
        tasksDone: 3,
        tasksTotal: 5,
        phase: { number: 2, position: 2, title: 'Next' },
      },
    }]);
  });

  it('orders by file modification time, then workflow name', async () => {
    const root = await worktree({ 'docs/older.md': PHASED, 'docs/newer.md': PHASED });
    const old = new Date('2026-01-01T00:00:00.000Z');
    const recent = new Date('2026-02-01T00:00:00.000Z');
    await utimes(path.join(root, 'docs/older.md'), old, old);
    await utimes(path.join(root, 'docs/newer.md'), recent, recent);
    const suggestions = await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Z build', 'docs/{input}'), workflow('A build', 'docs/{input}'), workflow('Outside', 'plans/{input}')],
    });
    expect(suggestions.map(entry => `${entry.progressFile} · ${entry.workflowName}`)).toEqual([
      'docs/newer.md · A build',
      'docs/newer.md · Z build',
      'docs/older.md · A build',
      'docs/older.md · Z build',
    ]);
  });

  it('offers a phased todo before an ordinary note changed more recently', async () => {
    const root = await worktree({ 'docs/todo.md': PHASED, 'docs/design.md': '# Design\n\nNo phases.\n' });
    const old = new Date('2026-01-01T00:00:00.000Z');
    const recent = new Date('2026-02-01T00:00:00.000Z');
    await utimes(path.join(root, 'docs/todo.md'), old, old);
    await utimes(path.join(root, 'docs/design.md'), recent, recent);
    expect((await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Build from spec', 'docs/{input}')],
    })).map(entry => entry.input)).toEqual(['todo.md', 'design.md']);
  });

  it('uses only path templates and only files the template matches', async () => {
    const root = await worktree({
      'docs/todos/example.md': PHASED,
      'docs/notes.txt': PHASED,
    });
    expect(await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [
        workflow('Descriptive', null),
        workflow('Fixed file', 'docs/todos/example.md'),
        workflow('Other folder', 'plans/{input}'),
      ],
    })).toEqual([]);
    expect((await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Any Markdown', '{input}')],
    })).map(entry => entry.input).sort()).toEqual(['docs/todos/example.md']);
  });

  it('keeps a todo without phase sections but reports no progress', async () => {
    const root = await worktree({ 'docs/plain.md': '# A note\n\nNo phases here.\n' });
    expect((await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Build from spec', 'docs/{input}')],
    }))[0]).toMatchObject({ input: 'plain.md', progress: null });
  });

  it('never follows a symlinked file or folder out of the worktree', async () => {
    const outside = await worktree({ 'secret.md': PHASED });
    const root = await worktree({ 'docs/todos/.keep': '' });
    await symlink(path.join(outside, 'secret.md'), path.join(root, 'docs/todos/leak.md'));
    await symlink(outside, path.join(root, 'docs/elsewhere'));
    expect(await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Build from spec', 'docs/{input}')],
    })).toEqual([]);
  });

  it('skips files larger than one MiB', async () => {
    const root = await worktree({
      'docs/large.md': `# Large\n\n## Phase 1: One\n- [ ] item\n${'x'.repeat(1_048_577)}`,
      'docs/small.md': PHASED,
    });
    const suggestions = await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Build from spec', 'docs/{input}')],
    });
    expect(suggestions.map(entry => entry.input)).toEqual(['small.md']);
  });

  it('does not leave a symlinked leading folder that points elsewhere', async () => {
    const outside = await worktree({ 'todos/example.md': PHASED });
    const root = await worktree({ 'readme.txt': '' });
    await symlink(outside, path.join(root, 'docs'));
    expect(await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Build from spec', 'docs/{input}')],
    })).toEqual([]);
  });

  it('takes the whole path as the input of a template that is only the placeholder', async () => {
    const root = await worktree({ 'plan.md': PHASED });
    const suggestions = await findWorktreeProgressSuggestions({ worktreePath: root, workflows: [workflow('Any file', '{input}')] });
    expect(suggestions.map(entry => entry.input)).toEqual(['plan.md']);
  });

  it('finds an input used twice even when it contains the text between the placeholders', async () => {
    const root = await worktree({ 'docs/a-b-a-b.md': PHASED, 'docs/a-b-a-c.md': PHASED });
    const suggestions = await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Twice', 'docs/{input}-{input}.md')],
    });
    expect(suggestions.map(entry => [entry.input, entry.progressFile])).toEqual([['a-b', 'docs/a-b-a-b.md']]);
  });

  it('does not slow down with the number of placeholders in a template', async () => {
    const root = await worktree({ [`${'a'.repeat(200)}.txt`]: PHASED });
    const startedAt = performance.now();
    const suggestions = await findWorktreeProgressSuggestions({
      worktreePath: root,
      workflows: [workflow('Many', `${Array(5).fill('{input}').join('a')}.md`)],
    });
    expect(suggestions).toEqual([]);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  }, 30_000);

  it('rejects an invalid path or workflow list', async () => {
    await expect(findWorktreeProgressSuggestions({ worktreePath: 'relative', workflows: [] })).rejects.toThrow('absolute path');
    const root = await worktree({});
    await expect(findWorktreeProgressSuggestions({ worktreePath: root, workflows: null })).rejects.toThrow('workflows must be an array');
  });
});
