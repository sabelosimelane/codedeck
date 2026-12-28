// The notes README of an adaptive run: its phases come from its pinned progress file, not from a plan in the notes.
import { expect, it } from 'vitest';
import { buildReadme } from '../pipelines/run-notes.js';

const NOTES = '.codedeck/runs/abcd1234';
const PLAN = `If the work has phases, keep ${NOTES}/plan.md with ## Phase N: <title> sections and - [ ] or - [x] tasks. CodeDeck shows the current phase from it.`;
const definition = (more = {}) => ({
  workflowName: 'Adaptive Workflow', notesDir: NOTES, progressFile: null, inputMode: 'descriptive',
  steps: [{ kind: 'node', name: 'Develop', agent: { name: 'Builder' } }], ...more,
});
const adaptive = { policy: 'adaptive-v1', intent: 'deliver' };
const readme = more => buildReadme(definition(more), 'Move the button').split('\n');

it.each([null, 'docs/todos/shop.md'])('does not ask an adaptive run for a plan in its notes (progress file %s)', progressFile => {
  expect(readme({ adaptive, progressFile }).join('\n')).not.toContain('plan.md');
});

it('control: a run without the block is told word for word as before, and nothing else differs', () => {
  const legacy = readme();
  expect(legacy).toContain(PLAN);
  expect(readme({ adaptive })).toEqual(legacy.filter(line => line !== PLAN));
});
