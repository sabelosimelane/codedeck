// An adaptive run's phases come from its pinned progress file alone. Its notes plan is the member's own.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunProgressReader, readRunPlanBreakdown, readRunProgress } from '../pipelines/run-progress.js';

const NOTES = '.codedeck/runs/abcd1234';
const INTERNAL = '## Phase 7: My own steps\n- [ ] Look at the page\n';
const TODO = '## Phase 1: Login\n- [x] Add the form\n\n## Phase 2: Logout\n- [ ] Add the button\n';
let root;
const write = (name, content) => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), content);
};
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'adaptive-progress-')));
  write(`${NOTES}/plan.md`, INTERNAL);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = ({ progressFile = null, adaptive = true } = {}) => ({
  input: 'docs/todos/shop.md', worktreePath: root, worktreeState: 'external',
  definition: { progressFile, notesDir: NOTES, ...(adaptive && { adaptive: { policy: 'adaptive-v1', intent: 'deliver' } }) },
});
const progress = (of, workflowProgressFile = null) => readRunProgress({ run: of, workflowProgressFile, progressReader: createRunProgressReader() });

describe('an adaptive run without a pinned progress file', () => {
  it('has no progress, although its notes hold a plan with an open task', async () => {
    expect(await progress(run())).toBeNull();
  });

  it('has no plan to review by phases', async () => {
    expect(await readRunPlanBreakdown({ run: run() })).toEqual({ status: 'absent', required: false, phases: [] });
  });

  it('does not take the file its workflow was given after the launch', async () => {
    write('docs/todos/shop.md', TODO);
    expect(await progress(run(), '{input}')).toBeNull();
  });
});

describe('an adaptive run with a pinned progress file', () => {
  it('reads that file in both readers, not its notes plan', async () => {
    write('docs/todos/shop.md', TODO);
    const pinned = run({ progressFile: 'docs/todos/shop.md' });
    expect(await progress(pinned)).toMatchObject({ file: 'docs/todos/shop.md', status: 'in_progress', phaseCount: 2, phase: { number: 2 } });
    const plan = await readRunPlanBreakdown({ run: pinned });
    expect(plan).toMatchObject({ status: 'phased', required: true });
    expect(plan.phases).toHaveLength(2);
  });

  it('reports it missing instead of reading the notes plan', async () => {
    const pinned = run({ progressFile: 'docs/todos/gone.md' });
    expect(await progress(pinned)).toMatchObject({ file: 'docs/todos/gone.md', status: 'missing' });
    expect(await readRunPlanBreakdown({ run: pinned })).toMatchObject({ status: 'absent', required: true });
  });
});

describe('control: a run without the adaptive block', () => {
  it('still reads the plan in its notes', async () => {
    const legacy = run({ adaptive: false });
    expect(await progress(legacy)).toMatchObject({ file: `${NOTES}/plan.md`, status: 'in_progress', phase: { number: 7 } });
    expect(await readRunPlanBreakdown({ run: legacy })).toMatchObject({ status: 'phased', required: false });
  });

  it('still takes the file of its workflow', async () => {
    write('docs/todos/shop.md', TODO);
    expect(await progress(run({ adaptive: false }), '{input}')).toMatchObject({ file: 'docs/todos/shop.md', phase: { number: 2 } });
  });
});
