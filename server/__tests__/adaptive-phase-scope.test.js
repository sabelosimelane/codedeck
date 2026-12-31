// A request that names its phases is held to them: at intake, in what the run pins, and in its progress.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, promises as fs, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { obligationsFile, validateAdaptiveBlock } from '../../shared/adaptive-workflow.mjs';
import { bindRequest, pinnedBlock, withObligations } from '../pipelines/adaptive-launch.js';
import { requestedPhases } from '../pipelines/adaptive-intake.js';
import { createRunProgressReader, readRunPlanBreakdown, readRunProgress } from '../pipelines/run-progress.js';
import { selectReviewScope } from '../pipelines/review-scope.js';

const TODO = 'docs/todos/shop.md';
const TEXT = `# Shop

## Phase 1: Login
- [x] Add the form

## Phase 2: Logout
- [ ] Add the button
- [ ] Clear the session

## Phase 3: Reset
- [ ] Add the mail

## Phase 4: Audit
- [ ] Log each reset
`;
const sha = value => createHash('sha256').update(value).digest('hex');
const phases = (input, text = TEXT) => requestedPhases({ input, progressFile: TODO, progressText: text });

describe('the phases a request names', () => {
  it.each([
    [`Phase 2 of ${TODO} ("Clear the session") and nothing more, so the trial stays bounded.`, [2]],
    [`Phase 2 of ${TODO}`, [2]],
    [`Please build phase 2 of \`${TODO}\`.`, [2]],
    [`Build only Phase 3 from ${TODO}.`, [3]],
    [`${TODO}: phase 2 only`, [2]],
    [`Work through ${TODO}, just phase 4.`, [4]],
    [`Phases 2 and 3 of ${TODO}`, [2, 3]],
    [`Phases 2, 3 and 4 of ${TODO}`, [2, 3, 4]],
    [`Phases 2-4 of ${TODO}`, [2, 3, 4]],
    [`Phase 2 of ${TODO}. Do not start Phase 3.`, [2]],
    [`Phases 1 and 2 of ${TODO}`, [1, 2]],
  ])('%s', (input, expected) => expect(phases(input)).toEqual(expected));

  // One obligation too many is seen in the preview; a lost one never is.
  it.each([
    TODO,
    `Build ${TODO}.`,
    `Start with phase 2 of ${TODO}`,
    `Phase 2 of ${TODO}, then the rest`,
    `Phase 2 of ${TODO} and after that phase 3.`,
    `Only phase 1 is done, continue with ${TODO}`,
    `Build ${TODO}, not only phase 2.`,
    `Build ${TODO} without phase 2 only`,
    `Build ${TODO}. The note says "phase 2 only".`,
    `Continue ${TODO}. Phase 2 needs care.`,
  ])('are the whole todo for: %s', input => expect(phases(input)).toBeNull());

  it.each([
    [`Build Phase 2: Logout of ${TODO}`, [2]],
    [`${TODO} phase 2`, [2]],
    [`${TODO} - Phase 2`, [2]],
    [`Build phase 2 of ${TODO}. Phase 3 comes later.`, [2]],
    [`Build phase 2 of ${TODO}. Phase 3 is out of scope.`, [2]],
    [`Build ${TODO} (phase 2 only)`, [2]],
    [`${TODO} (Phase 2)`, [2]],
    [`Phase 2 of ${TODO}, then stop.`, [2]],
    [`Phase 2 of ${TODO}. Then stop.`, [2]],
    [`Phase 2 of ${TODO}, test-first.`, [2]],
    [`Phase 2 of ${TODO} and nothing more. Write the test first, then the code.`, [2]],
    [`Build phase 2 of ${TODO} with a test for every rule.`, [2]],
    [`Phase 2 of ${TODO}. The rest is out of scope.`, [2]],
    [`Build all tasks of phase 2 of ${TODO}`, [2]],
    [`Build the remaining tasks of phase 2 of ${TODO}`, [2]],
    [`Do the phase 2 tasks in ${TODO}`, [2]],
    [`- Phase 2 of ${TODO}\n- Phase 3 of ${TODO}`, [2, 3]],
    [`${TODO} phase 2 and 3`, [2, 3]],
    [`lets do phase 3 of ${TODO}`, [3]],
    [`do phase 2, ${TODO}`, [2]],
    [`phase 2 ${TODO}`, [2]],
    [`Phase 2 — ${TODO}`, [2]],
    [`implement ${TODO} phase 2, don't touch phase 3`, [2]],
    [`Implement Phase 2 (${TODO})`, [2]],
    [`Ok, build phase 2 of ${TODO}`, [2]],
    [`Could you finish phase 2 of ${TODO}? Leave the rest.`, [2]],
    [`Build phase 2 of ${TODO}.\n\nRules:\n- Keep the export as it is\n- Write the test first`, [2]],
    [`Work on phase 2 of ${TODO} using two agents`, [2]],
    [`Fix phase 2 of ${TODO}: the button is missing`, [2]],
    [`Implement Phase 2: Logout from ${TODO}. Stop when its tasks are ticked.`, [2]],
  ])('are the limit in: %s', (input, expected) => expect(phases(input)).toEqual(expected));

  // A remark about a phase asks for nothing: taken as a limit, it would drop the other phases.
  it.each([
    `Phase 1 of ${TODO} is done. Build the todo.`,
    `Only phase 2 of ${TODO} has tests. Finish the todo.`,
    `Finish ${TODO}. Just phase 1 got built so far.`,
    `Finish ${TODO}. So far we have only phase 1.`,
    `Build ${TODO}. Verify may read only phase 2.`,
    `Build ${TODO}. Use two agents for phase 2 only.`,
    `Build ${TODO}. Phase 2 needs nothing more.`,
    `Build ${TODO}. For phase 2, nothing else may change in the API.`,
    `Build ${TODO}. Do phase 2 only after the migration ran.`,
    `Build ${TODO}. Build phase 2 only with the old API.`,
    `Build ${TODO}. Do phase 2 only in the server.`,
    `Build ${TODO}, only phase 2 in parallel.`,
    `Build ${TODO}. Only phase 2 with two agents.`,
    `Build ${TODO}. Only phase 2, the logout, changes the API.`,
    `Build ${TODO}. Phase 2 only needs the button.`,
    `Build ${TODO}. Only phases 2 and 3 are left.`,
    `Phase 2 of ${TODO}. Do not skip phase 3.`,
    `Phase 2 of ${TODO} (and phase 3)`,
    `Phase 2 of ${TODO}, and everything after it`,
    `Build phase 2 of ${TODO} and the next one`,
    `Build phase 2 of ${TODO} and the phases after it, all phases in order`,
    `Phase 2 of ${TODO} took a week. Finish it.`,
    `Phase 2 of ${TODO}, built last week, is done. Finish the todo.`,
    `Phase 2 of ${TODO}. It is done. Build what is left.`,
    `Build phase 2 of ${TODO}. Finish the todo.`,
    `Phase 2 of ${TODO}\nis merged, finish the others.`,
    `Build ${TODO}. Fix phase 2, nothing else may change there.`,
    `Only phase 2.5 of ${TODO}`,
    `Build ${TODO}. Stop after phase 4 only if tests fail.`,
    `Build ${TODO}. Only phase 2 and its tests touch the API.`,
    `Build ${TODO}. Phase 2 alone takes a day.`,
    `Build ${TODO}. Phase 2 alone may take a day.`,
    `Build ${TODO}. Phase 2 is the hard one, nothing else is.`,
    `Build ${TODO}. Give phase 2 to one agent and nothing else to it.`,
    `Build ${TODO}. Only phase 3 may touch the mail.`,
    `Build ${TODO}. Only phase 3 sends mail.`,
    `Build ${TODO}. Verify checks phase 2 and nothing else.`,
    `Build ${TODO}. In phase 2 only, use the old API.`,
    `Build ${TODO}. During phase 2 only the server changes.`,
    `Build ${TODO}. Commit only phase 2 before lunch.`,
    `Build ${TODO}. Review only phase 2 by hand.`,
    `Phase 2 of ${TODO} plus everything still open`,
    `Phase 2 of ${TODO} and whatever is left`,
    `Phase 2 of ${TODO}. When it is done, go on.`,
    `Phase 2 of ${TODO} is where I stopped. Finish the todo.`,
    `Phase 2 of ${TODO} failed last time. Try again.`,
    `Is only phase 2 of ${TODO} open?`,
    `I think only phase 2 of ${TODO} is open, build what is open.`,
    `Build ${TODO}. If phase 2 fails, do nothing more.`,
    `Build ${TODO}. After phase 2, nothing more may be merged by hand.`,
    `Build ${TODO}, but do phase 2 alone, before the others.`,
  ])('are no limit in: %s', input => expect(phases(input)).toBeNull());

  it.each([
    [`Phase 9 of ${TODO}`, /Phase 9/], [`Phases 2 and 9 of ${TODO}`, /Phase 9/], [`Phase 1 of ${TODO}`, /no open tasks/], [`Phases 4-2 of ${TODO}`, /Phases/],
  ])('are refused when they cannot be built: %s', (input, message) => {
    expect(() => phases(input)).toThrow(expect.objectContaining({ status: 400, errors: [{ field: 'input', message: expect.stringMatching(message) }] }));
  });
});

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'phase-scope-')));
  mkdirSync(path.join(root, 'docs/todos'), { recursive: true });
  writeFileSync(path.join(root, TODO), TEXT);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const LIMITS = { active: 1, total: 1, minutes: 60, turnMinutes: 30, turnsPerPiece: 8, tokens: null };
const bind = input => bindRequest({
  input, request: { intent: 'deliver', reason: 'asked', progressFile: TODO }, roots: [root], host: 'local', fs,
  attachments: [], attachedText: [], profile: { name: 'solo', revision: sha('p'), limits: LIMITS }, verifier: { agentId: 'v', name: 'Checker', revision: 1 },
});

describe('what a bounded request binds', () => {
  it('takes only the tasks of its phases, and pins the phases', async () => {
    const { reviewed, pinned } = await bind(`Phase 3 of ${TODO} and nothing more.`);
    expect(reviewed).toMatchObject({ phases: [3], phase: { number: 3 } });
    expect(pinned.filter(one => one.source.path === TODO).map(one => [one.phase, one.text])).toEqual([[3, 'Add the mail']]);
    const block = pinnedBlock({ adaptive: reviewed, obligations: pinned });
    expect(block.phases).toEqual([3]);
    expect(validateAdaptiveBlock(block)).toEqual([]);
    const file = obligationsFile({ intent: 'deliver', progressFile: TODO, phases: [3], obligations: pinned, decisions: 'owner-v1' });
    expect(JSON.parse(file).phases).toEqual([3]);
    expect(block.obligationsDigest).toBe(sha(file));
  });

  it('is what it was for a request of the whole todo', async () => {
    const { reviewed, pinned } = await bind(TODO);
    expect(reviewed).not.toHaveProperty('phases');
    expect(pinned.map(one => one.phase)).toEqual([2, 2, 3, 4]);
    const block = pinnedBlock({ adaptive: reviewed, obligations: pinned });
    expect(block).not.toHaveProperty('phases');
    expect(block.obligationsDigest).toBe(sha(`${JSON.stringify({ version: 1, intent: 'deliver', progressFile: TODO, obligations: pinned, decisions: 'owner-v1' })}\n`));
  });

  it('accepts zero as a phase number in both the pinned scope and its tasks', async () => {
    const { reviewed, pinned } = await bind(TODO);
    const block = pinnedBlock({ adaptive: { ...reviewed, phases: [0] }, obligations: [{ ...pinned[0], phase: 0 }] });
    expect(validateAdaptiveBlock(block)).toEqual([]);
  });

  it.each([[[]], [[-1]], [[0, 0]], [[0.5]], [[3, 2]], [[2, 2]], ['2'], [null]])('refuses pinned phases %j', async value => {
    const { reviewed, pinned } = await bind(`Phase 3 of ${TODO}`);
    const block = { ...pinnedBlock({ adaptive: reviewed, obligations: pinned }), phases: value };
    expect(validateAdaptiveBlock(block)).toContainEqual({ field: 'phases', message: expect.any(String) });
  });

  it('does not take the tasks of another phase back from the documents', async () => {
    const { reviewed } = await bind(`Phase 3 of ${TODO}`);
    const item = (id, file, phase, line) => ({ id, source: { path: file, line }, phase });
    const extracted = { requirements: [item('A1', TODO, 4, 14), item('A2', TODO, null, 90), item('A3', 'docs/spec.md', 4, 1)], coverage: { status: 'complete' } };
    const ids = withObligations(extracted, reviewed.obligations, { progressFile: TODO, phases: reviewed.phases }).requirements.map(one => one.id);
    expect(ids).toEqual(expect.arrayContaining(['A2', 'A3']));
    expect(ids).not.toContain('A1');
  });
});

describe('the progress of a bounded run', () => {
  const run = (scope = [2]) => ({
    input: 'x', worktreePath: root, worktreeState: 'external',
    definition: { progressFile: TODO, notesDir: null, adaptive: { policy: 'adaptive-v1', intent: 'deliver', ...(scope && { phases: scope }) } },
  });
  const progress = of => readRunProgress({ run: of, workflowProgressFile: null, progressReader: createRunProgressReader() });

  it('counts its phases alone, and is done when they are', async () => {
    expect(await progress(run())).toMatchObject({ status: 'in_progress', phaseCount: 1, tasksDone: 0, tasksTotal: 2, phase: { number: 2, position: 1 } });
    writeFileSync(path.join(root, TODO), TEXT.replace('[ ] Add the button', '[x] Add the button').replace('[ ] Clear', '[x] Clear'));
    expect(await progress(run())).toMatchObject({ status: 'all_done', phaseCount: 1, tasksDone: 2, tasksTotal: 2, phase: null });
    const plan = await readRunPlanBreakdown({ run: run() });
    expect(plan.phases.map(one => one.number)).toEqual([2]);
    expect(selectReviewScope({ plan })).toMatchObject({ scope: 'whole_change', reason: 'all_ticked' });
  });

  it('leaves a run without pinned phases as it was', async () => {
    expect(await progress(run(null))).toMatchObject({ phaseCount: 4, phase: { number: 2, position: 2 } });
    expect((await readRunPlanBreakdown({ run: run(null) })).phases).toHaveLength(4);
  });

  it('cannot be judged when its phase is gone from the todo', async () => {
    writeFileSync(path.join(root, TODO), '## Phase 5: Other\n- [ ] Else\n');
    expect(await progress(run())).toMatchObject({ status: 'no_phases', phase: null });
    const plan = await readRunPlanBreakdown({ run: run() });
    expect(selectReviewScope({ plan })).toMatchObject({ completionBlocked: true });
  });
});
