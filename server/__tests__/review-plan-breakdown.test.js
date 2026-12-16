import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRunPlanBreakdown } from '../pipelines/run-progress.js';

const NOTES = '.codedeck/runs/12345678';
let root;
const run = (progressFile, notesDir = NOTES) => ({ worktreePath: root, input: 'docs/todo.md', definition: { progressFile, notesDir } });

beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), 'plan-breakdown-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('readRunPlanBreakdown', () => {
  it('reads every phase of a required progress file', async () => {
    mkdirSync(path.join(root, 'docs'));
    writeFileSync(path.join(root, 'docs/todo.md'), '## Phase 1: A\n- [x] a\n## Phase 2: B\n- [ ] b\n- [x] c\n');
    expect(await readRunPlanBreakdown({ run: run('docs/todo.md') })).toEqual({
      status: 'phased', required: true,
      phases: [{ number: 1, title: 'A', done: 1, total: 1 }, { number: 2, title: 'B', done: 1, total: 2 }],
    });
  });
  it('says an optional run-notes plan is absent when it does not exist', async () => {
    expect(await readRunPlanBreakdown({ run: run(null) })).toEqual({ status: 'absent', required: false, phases: [] });
  });
  it('reads the optional plan.md in the run notes', async () => {
    mkdirSync(path.join(root, NOTES), { recursive: true });
    writeFileSync(path.join(root, NOTES, 'plan.md'), '## Phase 1: Only\n- [ ] x\n');
    expect(await readRunPlanBreakdown({ run: run(null) })).toMatchObject({ status: 'phased', required: false });
  });
  it('a run without notes and progress file has no plan', async () => {
    expect(await readRunPlanBreakdown({ run: run(null, null) })).toEqual({ status: 'absent', required: false, phases: [] });
  });
  it('reports a required file that is missing as absent and required', async () => {
    expect(await readRunPlanBreakdown({ run: run('docs/none.md') })).toEqual({ status: 'absent', required: true, phases: [] });
  });
  it('reports no_phases for a file without phase headings', async () => {
    writeFileSync(path.join(root, 'spec.md'), '# Spec\n- [ ] x\n');
    expect(await readRunPlanBreakdown({ run: run('spec.md') })).toEqual({ status: 'no_phases', required: true, phases: [] });
  });
  it('reports a file that escapes the worktree through a symlink as unreadable', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'plan-outside-'));
    writeFileSync(path.join(outside, 'todo.md'), '## Phase 1\n- [ ] x\n');
    symlinkSync(path.join(outside, 'todo.md'), path.join(root, 'todo.md'));
    try {
      expect(await readRunPlanBreakdown({ run: run('todo.md') })).toMatchObject({ status: 'unreadable', required: true, detail: 'outside worktree real path' });
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
  it('names why a plan larger than 1 MiB cannot be read', async () => {
    writeFileSync(path.join(root, 'big.md'), '## Phase 1\n' + 'x'.repeat(1_048_600));
    expect(await readRunPlanBreakdown({ run: run('big.md') })).toEqual({ status: 'unreadable', required: true, phases: [], detail: 'file exceeds 1 MiB' });
  });
  it('rejects a run without an absolute worktree path', async () => {
    await expect(readRunPlanBreakdown({ run: { worktreePath: 'rel', input: 'x', definition: { progressFile: null, notesDir: null } } })).rejects.toThrow(/worktreePath/);
  });
});
