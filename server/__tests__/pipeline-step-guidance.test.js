import { describe, expect, it } from 'vitest';
import { LARGEST_PLANNED_CHECK, buildStepGuidance } from '../pipelines/step-guidance.js';
import { coveredList } from '../pipelines/review-scope.js';
import { GUIDANCE_MAX, buildPrompt } from '../terminal-workflow.js';
import { composePrompt } from '../../shared/pipeline-definitions.mjs';

const agent = { id: 'c410a1b2-3456-4789-8abc-def012345678', name: 'codex', launchCommand: 'codex', resetCommand: '/clear' };
const step = (name, repeat = { mode: 'once' }, kind = 'node') => ({ kind, name, prompt: `do ${name}`, repeat, agent });
const definition = (agentsDecide, ...steps) => ({
  workflowId: 'a2d0b1c2-3456-4789-8abc-def012345678', workflowName: 'Feature', workflowRevision: 1, agentsDecide, progressFile: null, notesDir: null, steps,
});
const loop = toStepIndex => ({ mode: 'loop_back', toStepIndex, max: 20 });

const LOOP_HEAD = 'This step closes a loop: CodeDeck repeats the steps from "Develop" to "Test" in order, round after round.';
const LOOP_CONTINUE = 'Use CONTINUE only when a step of the loop has work left.';
// A loop followed by more steps: their work (a commit, say) is no reason for another round.
const loopThen = next => `${LOOP_HEAD} Use COMPLETE when no step of the loop has work left, even when work remains for "${next}" or a later step: those steps run only after you report COMPLETE. ${LOOP_CONTINUE}`;
// A loop that ends the workflow.
const LOOP = `${LOOP_HEAD} Use COMPLETE when no step of the loop has work left; the run then ends. ${LOOP_CONTINUE}`;
const DECIDE = 'The owner is not available during this run. Do not stop for a decision you can make yourself: choose the option you would recommend, write down the decision and your reason where this project keeps such notes, and continue. Use NEEDS_INPUT only when you cannot continue at all.';
const OPTIONS = { worktreePath: '/tmp/worktrees/run' };
const OWN = 'You own the test environment: whatever a check needs that this machine can give (the app running from this worktree on ports nothing else uses, test data, a test sign-in, an emulator or simulator, a browser), set it up yourself and stop what you started. Do not ask the owner for an environment, a test harness or evidence you can produce yourself: use NEEDS_INPUT for one only after you tried, and say what you tried and what failed.';
// A step that verifies asks nobody: it decides, and records what no agent here can check.
const ALONE = 'You own the test environment: whatever a check needs that this machine can give (the app running from this worktree on ports nothing else uses, test data, a test sign-in, an emulator or simulator, a browser), set it up yourself and stop what you started. Nobody answers or decides anything while this run works, so this step never waits. This replaces everything in your instructions about asking the owner, using NEEDS_INPUT, or a decision only the owner may take: decide yourself, with the option you would recommend. Make your best attempt at every check. When a check needs what no agent here can have (a physical device, a real account or recipient, production), verify the closest thing you can here and record the check as not verified: what you tried, what you verified instead, and exactly what the owner should do and expect after the run. Never count it as passed.';
const MOVE = 'When a task of the plan or todo is only such a check, move it to a plain bullet without a box under ## Owner checks in that file, so that it does not keep the run open.';
const RECIPE = 'How this worktree is tested and run is recorded in .codedeck/runs/abcdef12/environment.md; when that file is missing or wrong, work it out and write it there.';
const RECORDED = 'What can be tested and run in this worktree is recorded in .codedeck/runs/abcdef12/environment.md, when that file exists.';
// Setup's task is its own instructions, never the owner's request that later steps work on.
const SETUP_DONE = "This step only prepares the worktree for the steps after it: its task is what your instructions ask of it, not the owner's request, which later steps of the run work on. Use COMPLETE once your instructions are done, also when something you could not make work is recorded rather than fixed. Use CONTINUE only when part of what your instructions ask is unfinished.";
const SETUP_RECORD = `Write the test environment record your instructions ask for to .codedeck/runs/abcdef12/environment.md. ${SETUP_DONE}`;
const BOUNDARY = "Work only inside this run's worktree, /tmp/worktrees/run, which is your current directory. Do not create, change or delete files outside it. You may read files outside it that your instructions, your skills or the project's documents refer to. If the files of the task itself are not in the worktree, do not look for them in other repositories: use NEEDS_INPUT and say what is missing.";

describe('buildStepGuidance', () => {
  // Every pass of a step that builds phase after phase starts in a cleared session.
  const fileMap = file => `Each pass of this step starts in a fresh session that has to read earlier work again. Keep one file map in the session notes of ${file}: each file later passes build on, with the exports or commands they need and a line on what it does. Correct that map each pass instead of adding another. Start from it: read the files it names and the parts you change, and read further only where it does not answer.`;
  const phased = (...steps) => ({ ...definition(false, ...steps), progressFile: 'docs/todos/feature.md', notesDir: '.codedeck/runs/abcdef12' });

  it('asks a step built over several fresh passes to keep a file map for the next pass', () => {
    const def = phased(step('Develop', { mode: 'until_complete', max: 8 }), step('Verify', loop(0)));
    const guidance = buildStepGuidance(def, 0, OPTIONS);
    expect(guidance).toContain(`${RECIPE} ${fileMap('docs/todos/feature.md')}`);
    expect(buildStepGuidance(def, 1, OPTIONS)).not.toContain('file map');
  });

  it.each([
    ['runs once', phased(step('Develop')), {}],
    ['is limited to one pass', phased(step('Develop', { mode: 'until_complete', max: 1 })), {}],
    ['has no progress file', { ...phased(step('Develop', { mode: 'until_complete', max: 8 })), progressFile: null }, {}],
    ['prepares the worktree', phased(step('Setup', { mode: 'until_complete', max: 3 }, 'setup')), {}],
    ['is measured in an eval', phased(step('Develop', { mode: 'until_complete', max: 8 })), { purpose: 'eval' }],
  ])('asks for no file map from a step that %s', (_, def, options) => {
    expect(buildStepGuidance(def, 0, { ...OPTIONS, ...options })).not.toContain('file map');
  });

  it.each([undefined, '', '  ', 7, 'docs/todos/a\nb.md'])('refuses a definition whose progress file is %j', (progressFile) => {
    const def = { ...phased(step('Develop', { mode: 'until_complete', max: 8 })), progressFile };
    expect(() => buildStepGuidance(def, 0, OPTIONS)).toThrow(/definition\.progressFile must be null or a path on one line/);
  });

  it.each([step('Specify'), step('Plan'), { ...step('Draft'), prompt: '/feature-spec {input}' },
    { ...step('Draft'), prompt: '$feature-spec {input}' }])('settles local verification when authoring $name', node => {
    const def = definition(false, node);
    const guidance = buildStepGuidance(def, 0, OPTIONS);
    for (const instruction of ['## Dependency decisions', 'Local check:', 'expected result', 'Contract:',
      'Optional dependency:', 'Required dependency:', 'Spec:', 'plan.md']) {
      expect(guidance).toContain(instruction);
    }
    expect(buildStepGuidance(def, 0, { ...OPTIONS, purpose: 'eval' })).not.toContain('## Dependency decisions');
  });

  it('asks the owner about unresolved dependencies while settling requirements', () => {
    for (const name of ['Brainstorm', 'Requirements']) {
      const guidance = buildStepGuidance(definition(false, step(name)), 0, OPTIONS);
      expect(guidance).toContain('local checks');
      expect(guidance).toContain('rollout');
    }
  });

  it('places feedback and read-only rules after notes', () => {
    const def = { ...definition(false, { ...step('Analyse'), readOnly: true, approval: true }), notesDir: '.codedeck/runs/abcdef12' };
    const guidance = buildStepGuidance(def, 0, { ...OPTIONS, feedbackPath: '.codedeck/runs/abcdef12/00-analyse.feedback.md' });
    expect(guidance).toContain('The owner sent this step back: read .codedeck/runs/abcdef12/00-analyse.feedback.md before you start. This step is read-only: change nothing in the worktree except files in the run notes folder, .codedeck/runs/abcdef12.');
    expect(buildStepGuidance({ ...def, notesDir: null }, 0, OPTIONS)).toBe(`${BOUNDARY} This step is read-only: change nothing in the worktree.`);
  });
  it('places run notes directly after the worktree boundary', () => {
    const def = { ...definition(true, step('Setup', { mode: 'once' }, 'setup'), step('Build')), notesDir: '.codedeck/runs/abcdef12' };
    expect(buildStepGuidance(def, 0, OPTIONS)).toBe(SETUP_RECORD);
    expect(buildStepGuidance(def, 1, OPTIONS)).toContain(`${BOUNDARY} Run notes: read .codedeck/runs/abcdef12/README.md before you start, and before your final signal write your note to .codedeck/runs/abcdef12/01-build.md. ${OWN} ${RECIPE}`);
    expect(() => buildStepGuidance({ ...def, notesDir: undefined }, 1, OPTIONS)).toThrow(/notesDir/);
  });
  it('tells the last step of a run with notes that its note is the summary of the change', () => {
    const SUMMARY = "This is the run's last step, and the owner reads your note in their list of changes. Start the note with one line that says what this run changed, in plain words, then summarize what changed and why before anything else you record.";
    const def = { ...definition(false, step('Setup', { mode: 'once' }, 'setup'), step('Build'), step('Commit')), notesDir: '.codedeck/runs/abcdef12' };
    expect(buildStepGuidance(def, 2, OPTIONS)).toBe(`${BOUNDARY} Run notes: read .codedeck/runs/abcdef12/README.md before you start, and before your final signal write your note to .codedeck/runs/abcdef12/02-commit.md. ${OWN} ${RECIPE} ${SUMMARY}`);
    expect(buildStepGuidance(def, 1, OPTIONS)).not.toContain('list of changes');
    // Without run notes there is no note to read the summary from.
    expect(buildStepGuidance({ ...def, notesDir: null }, 2, OPTIONS)).toBe(`${BOUNDARY} ${OWN}`);
  });
  it('does not tell a step that always asks the owner to decide for them', () => {
    const def = definition(true, { ...step('Clarify'), askOwner: true }, step('Fix'));
    expect(buildStepGuidance(def, 0, OPTIONS)).toBe(`${BOUNDARY} ${OWN}`);
    expect(buildStepGuidance(def, 1, OPTIONS)).toBe(`${BOUNDARY} ${OWN} ${DECIDE}`);
  });
  it('has a step that verifies decide alone, whatever the workflow or the step says about asking', () => {
    for (const [agentsDecide, askOwner] of [[true, false], [false, false], [false, true], [true, true]]) {
      const def = definition(agentsDecide, step('Develop'), { ...step('Test'), askOwner }, { ...step('Audit'), askOwner, reviewCapability: 'independent', readOnly: true });
      expect(buildStepGuidance(def, 1, OPTIONS)).toBe(`${BOUNDARY} ${ALONE} ${MOVE}`);
      // A read-only step sets nothing up and edits no plan, but it waits for nobody either.
      const review = buildStepGuidance(def, 2, OPTIONS);
      expect(review).toContain(ALONE.slice(ALONE.indexOf('Nobody answers')));
      expect(review).not.toContain(MOVE);
      expect(review).not.toContain(DECIDE);
    }
    // In delivery runs the capability says which step verifies, not its name.
    const delivery = { ...definition(false, { ...step('Prove it'), testCapability: 'test-v1' }), closureCapability: 'delivery-v1' };
    expect(buildStepGuidance(delivery, 0, OPTIONS)).toContain('Nobody answers or decides anything');
    // No one answers for an agent that an eval run measures.
    expect(buildStepGuidance(definition(false, step('Test')), 0, { ...OPTIONS, purpose: 'eval' })).not.toContain('Nobody answers or decides anything');
  });
  it('makes the test environment the agent\'s own in every step that may change the worktree', () => {
    const def = definition(false, step('Develop'), { ...step('Review'), readOnly: true }, step('Setup', { mode: 'once' }, 'setup'));
    expect(buildStepGuidance(def, 0, OPTIONS)).toBe(`${BOUNDARY} ${OWN}`);
    // A read-only step sets nothing up, and Setup follows its own instructions.
    expect(buildStepGuidance(def, 1, OPTIONS)).not.toContain('You own the test environment');
    // Without notes Setup still learns that its own instructions are its whole task.
    expect(buildStepGuidance(def, 2, OPTIONS)).toBe(SETUP_DONE);
  });
  it('names the record of the test environment in the run notes: Setup writes it, a working step keeps it right, a read-only step reads it', () => {
    const def = { ...definition(false, step('Setup', { mode: 'once' }, 'setup'), { ...step('Plan'), readOnly: true }, step('Test')), notesDir: '.codedeck/runs/abcdef12' };
    expect(buildStepGuidance(def, 0, OPTIONS)).toBe(SETUP_RECORD);
    expect(buildStepGuidance(def, 1, OPTIONS)).toContain(`write your note to .codedeck/runs/abcdef12/01-plan.md. ${RECORDED} This step is read-only`);
    expect(buildStepGuidance(def, 1, OPTIONS)).not.toContain(RECIPE);
    expect(buildStepGuidance(def, 2, OPTIONS)).toContain(`write your note to .codedeck/runs/abcdef12/02-test.md. ${ALONE} ${MOVE} ${RECIPE}`);
    // Without run notes there is nowhere to keep the record.
    expect(buildStepGuidance({ ...def, notesDir: null }, 2, OPTIONS)).not.toContain('environment.md');
  });
  it('gives boundary guidance to a plain node', () => {
    const def = definition(false, step('Develop'), step('Test', { mode: 'until_complete', max: 5 }));
    expect(buildStepGuidance(def, 0, OPTIONS)).toBe(`${BOUNDARY} ${OWN}`);
    expect(buildStepGuidance(def, 1, OPTIONS)).toBe(`${BOUNDARY} ${ALONE} ${MOVE}`);
    expect(BOUNDARY).not.toContain('do not look for it elsewhere');
    expect(BOUNDARY.startsWith("Work only inside this run's worktree")).toBe(true);
  });

  it('tells the step that closes a loop what COMPLETE and CONTINUE mean for the loop', () => {
    const def = definition(false, step('Setup', { mode: 'until_complete', max: 3 }, 'setup'), step('Develop'), step('Test', loop(1)), step('Review'));
    expect(buildStepGuidance(def, 2, OPTIONS)).toBe(`${BOUNDARY} ${ALONE} ${MOVE} ${loopThen('Review')}`);
    // The steps inside and after the loop get nothing.
    expect(buildStepGuidance(def, 1, OPTIONS)).toBe(`${BOUNDARY} ${OWN}`);
    expect(buildStepGuidance(def, 3, OPTIONS)).toBe(`${BOUNDARY} ${OWN}`);
  });

  it('tells a loop step on a repeat pass to read its previous note and focus on what changed', () => {
    const def = {
      ...definition(false, step('Plan'), step('Develop'), step('Review'), step('Test', loop(1)), step('Commit')),
      notesDir: '.codedeck/runs/abcdef12',
    };
    expect(buildStepGuidance(def, 2, { ...OPTIONS, attempt: 1 })).not.toContain('in this loop: read your previous note');
    expect(buildStepGuidance(def, 2, { ...OPTIONS, attempt: 2 })).toContain(
      'Pass 2 of Review in this loop: read your previous note in .codedeck/runs/abcdef12 and focus on what changed since that pass instead of re-auditing already-verified work.',
    );
    expect(buildStepGuidance(def, 0, { ...OPTIONS, attempt: 2 })).not.toContain('in this loop: read your previous note');
    expect(buildStepGuidance(def, 4, { ...OPTIONS, attempt: 2 })).not.toContain('in this loop: read your previous note');
    expect(() => buildStepGuidance(def, 2, { ...OPTIONS, attempt: 0 })).toThrow('step guidance: attempt must be a positive integer');
  });

  it('tells every node, but not Setup, to decide for itself when agents decide', () => {
    const def = definition(true, step('Setup', { mode: 'until_complete', max: 3 }, 'setup'), step('Develop'), step('Review'));
    expect(buildStepGuidance(def, 0, OPTIONS)).toBe(SETUP_DONE);
    expect(buildStepGuidance(def, 1, OPTIONS)).toBe(`${BOUNDARY} ${OWN} ${DECIDE}`);
    expect(buildStepGuidance(def, 2, OPTIONS)).toBe(`${BOUNDARY} ${OWN} ${DECIDE}`);
  });

  it('gives both to a step that closes a loop in a workflow whose agents decide', () => {
    const def = definition(true, step('Develop'), step('Test', loop(0)));
    expect(buildStepGuidance(def, 1, OPTIONS)).toBe(`${BOUNDARY} ${ALONE} ${MOVE} ${LOOP}`);
  });

  it('stays on one line and within what the loop engine accepts, whatever the step names', () => {
    const long = 'N'.repeat(64);
    const def = definition(true, step(long), step(`${long}2`.slice(0, 64), loop(0)), step(`${long}3`.slice(0, 64)));
    const guidance = buildStepGuidance(def, 1, OPTIONS);
    expect(guidance.length).toBeLessThanOrEqual(2000);
    const fixedLength = guidance.length - OPTIONS.worktreePath.length;
    expect(fixedLength).toBe(1137 + OWN.length + 1);
    expect(guidance).not.toMatch(/[\x00-\x1f\x7f]/);
  });
  it('includes read-only and feedback text in the worst-case guidance budget', () => {
    const def = { ...definition(true, { ...step('Analyse'), readOnly: true, approval: true }), notesDir: '.codedeck/runs/abcdef12' };
    const plain = buildStepGuidance(def, 0, OPTIONS);
    const worst = buildStepGuidance(def, 0, { ...OPTIONS, feedbackPath: '.codedeck/runs/abcdef12/00-analyse.feedback.md' });
    expect(worst.length).toBeGreaterThan(plain.length);
    expect(worst.length).toBeLessThanOrEqual(2000);
    const fixedLength = worst.length - OPTIONS.worktreePath.length;
    expect(fixedLength).toBe(1251 + RECORDED.length + 1);
    expect(worst).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it.each([
    ['a definition that is not an object', null, 0, 'step guidance: definition must be an object'],
    ['a definition without steps', { agentsDecide: false }, 0, 'step guidance: definition.steps must be an array'],
    ['a definition without agentsDecide', { steps: [step('Develop')] }, 0, 'step guidance: definition.agentsDecide must be true or false'],
    ['a step index out of range', definition(false, step('Develop')), 1, 'step guidance: stepIndex 1 is not a step of the definition'],
    ['a fractional step index', definition(false, step('Develop')), 0.5, 'step guidance: stepIndex 0.5 is not a step of the definition'],
    ['a loop whose first step is missing', definition(false, step('Develop'), step('Test', loop(5))), 1, 'step guidance: step 1 loops back to step 5, which is not an earlier step'],
  ])('throws on %s', (_label, def, index, message) => {
    expect(() => buildStepGuidance(def, index, OPTIONS)).toThrow(message);
  });

  it.each([undefined, {}, Object.assign([], OPTIONS), { worktreePath: '' }, { worktreePath: 'relative' }, { worktreePath: 12 }])('rejects invalid worktree options %s', options => {
    expect(() => buildStepGuidance(definition(false, step('Develop')), 0, options)).toThrow('worktreePath must be a non-empty absolute path');
  });
});


describe('buildStepGuidance attachment instructions', () => {
  const NOTES = '.codedeck/runs/abcdef12';
  const attachments = [
    { name: 'a.txt', path: `${NOTES}/attachments/01-a.txt`, sizeBytes: 1, digest: 'a'.repeat(64) },
  ];
  const POINT = `Attachments for this run are listed under Attachments in ${NOTES}/README.md and ${NOTES}/brief.md; open each checkout-relative path under ${NOTES}/attachments/.`;

  it('points Setup and every node at the attachment manifest when the run has files', () => {
    const def = { ...definition(true, step('Setup', { mode: 'once' }, 'setup'), step('Build')), notesDir: NOTES };
    expect(buildStepGuidance(def, 0, { ...OPTIONS, attachments })).toBe(`${SETUP_RECORD} ${POINT}`);
    expect(buildStepGuidance(def, 1, { ...OPTIONS, attachments })).toContain(POINT);
    expect(buildStepGuidance(def, 1, { ...OPTIONS, attachments })).toContain(BOUNDARY);
  });

  it('omits the instruction for attachment-free runs', () => {
    const def = { ...definition(true, step('Setup', { mode: 'once' }, 'setup'), step('Build')), notesDir: NOTES };
    expect(buildStepGuidance(def, 0, OPTIONS)).toBe(SETUP_RECORD);
    expect(buildStepGuidance(def, 0, { ...OPTIONS, attachments: [] })).toBe(SETUP_RECORD);
    expect(buildStepGuidance(def, 1, OPTIONS)).not.toContain('Attachments for this run');
    expect(buildStepGuidance(def, 1, { ...OPTIONS, attachments: [] })).not.toContain('Attachments for this run');
  });

  it('counts the attachment instruction inside the existing guidance bound', () => {
    const def = { ...definition(true, { ...step('Analyse'), readOnly: true, approval: true }), notesDir: NOTES };
    const withAttachments = buildStepGuidance(def, 0, {
      ...OPTIONS,
      feedbackPath: `${NOTES}/00-analyse.feedback.md`,
      attachments,
    });
    expect(withAttachments).toContain(POINT);
    expect(withAttachments.length).toBeLessThanOrEqual(4000);
    expect(withAttachments).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(withAttachments.split('\n')).toHaveLength(1);
  });
});

describe('buildStepGuidance for a task or a project with several repositories', () => {
  const FOLDER = '/group/worktrees/replies-7a000000';
  const places = {
    current: 'mobile-app',
    worktrees: [{ repository: 'mobile-app', path: `${FOLDER}/mobile-app` }, { repository: 'backend', path: `${FOLDER}/backend` }],
    readOnly: [{ repository: 'frontend', path: '/group/worktrees/frontend-main' }],
  };
  const options = { worktreePath: `${FOLDER}/mobile-app`, places };
  const def = definition(false, step('Develop'));

  it('names every worktree of the task as a place to work, and the other repositories as places to read', () => {
    expect(buildStepGuidance(def, 0, options)).toBe(
      `Work only inside this task's worktrees: mobile-app at ${FOLDER}/mobile-app, backend at ${FOLDER}/backend. Your current directory is the mobile-app one. `
      + 'Each is a separate Git repository on its own branch: run Git inside the worktree it concerns, commit each separately and switch no branch. '
      + 'Do not create, change or delete files anywhere else. '
      + 'These repositories of the project are not part of this task: frontend at /group/worktrees/frontend-main. Read them there when a document refers to them and never change them. '
      + 'If a repository that is not part of this task must change, or the files of the task are in none of these places, use NEEDS_INPUT and say what is missing.'
      + ` ${OWN}`,
    );
  });

  it('says only what applies: one worktree with other repositories to read, or several worktrees and nothing else', () => {
    const one = buildStepGuidance(def, 0, { worktreePath: '/group/backend', places: { current: 'backend', worktrees: [{ repository: 'backend', path: '/group/backend' }], readOnly: [{ repository: 'mobile-app', path: '/group/mobile-app' }] } });
    expect(one).toBe(
      "Work only inside this run's worktree, /group/backend, which is your current directory and the backend repository. Do not create, change or delete files outside it. "
      + 'These repositories of the project are not part of this run: mobile-app at /group/mobile-app. Read them there when a document refers to them and never change them. '
      + 'If a repository that is not part of this run must change, or the files of the task are in none of these places, use NEEDS_INPUT and say what is missing.'
      + ` ${OWN}`,
    );
    const several = buildStepGuidance(def, 0, { ...options, places: { ...places, readOnly: [] } });
    expect(several).not.toContain('are not part of this task:');
    expect(several).toContain('If a repository that is not part of this task must change, or the files of the task are in none of these places, use NEEDS_INPUT');
  });

  it('keeps the sentence a run always had where there is one repository and nothing else to name', () => {
    const single = { current: 'demo', worktrees: [{ repository: 'demo', path: '/tmp/worktrees/run' }], readOnly: [] };
    expect(buildStepGuidance(def, 0, { worktreePath: '/tmp/worktrees/run', places: single })).toBe(`${BOUNDARY} ${OWN}`);
    expect(buildStepGuidance(def, 0, { worktreePath: '/tmp/worktrees/run' })).toBe(`${BOUNDARY} ${OWN}`);
  });

  it('tells a read-only step to change nothing in any of the task\'s worktrees', () => {
    const readOnly = { ...definition(false, { ...step('Review'), readOnly: true }), notesDir: '.codedeck/runs/abcdef12' };
    expect(buildStepGuidance(readOnly, 0, options)).toContain("This step is read-only: change nothing in any of the task's worktrees except files in the run notes folder, .codedeck/runs/abcdef12.");
    expect(buildStepGuidance({ ...readOnly, notesDir: null }, 0, options)).toContain("This step is read-only: change nothing in any of the task's worktrees.");
  });

  it.each([
    ['places that are not an object', 'x'],
    ['no current repository', { worktrees: places.worktrees, readOnly: [] }],
    ['no worktrees', { current: 'mobile-app', worktrees: [], readOnly: [] }],
    ['a worktree without a path', { current: 'mobile-app', worktrees: [{ repository: 'mobile-app' }], readOnly: [] }],
    ['a relative path', { current: 'mobile-app', worktrees: [{ repository: 'mobile-app', path: 'x' }], readOnly: [] }],
    ['a current repository that is not one of the worktrees', { current: 'frontend', worktrees: places.worktrees, readOnly: [] }],
    ['a current worktree that is not the working directory', { current: 'backend', worktrees: places.worktrees, readOnly: [] }],
    ['read-only places that are not a list', { current: 'mobile-app', worktrees: places.worktrees, readOnly: 'x' }],
    ['a read-only place without a name', { current: 'mobile-app', worktrees: places.worktrees, readOnly: [{ path: '/x' }] }],
  ])('refuses %s', (_name, value) => {
    expect(() => buildStepGuidance(def, 0, { worktreePath: `${FOLDER}/mobile-app`, places: value })).toThrow(/step guidance: places/);
  });
});

describe('buildStepGuidance — independent closing review (Spec §5.2)', () => {
  const notes = '.codedeck/runs/abcdef12';
  const def = { ...definition(false, step('Develop'), { ...step('Review'), role: 'Reviewer', reviewCapability: 'independent' }, step('Test', loop(0))), notesDir: notes };
  it('withholds the README pointer and the repeat instruction, keeping the note path', () => {
    const guidance = buildStepGuidance(def, 1, { ...OPTIONS, attempt: 2, independentReview: true });
    expect(guidance).not.toContain('README.md before you start');
    expect(guidance).not.toContain('re-auditing already-verified work');
    expect(guidance).toContain(`write your note to ${notes}/01-review.md`);
  });
  it('keeps both on a phase-scope pass of the same step', () => {
    const guidance = buildStepGuidance(def, 1, { ...OPTIONS, attempt: 2 });
    expect(guidance).toContain('README.md before you start');
    expect(guidance).toContain('re-auditing already-verified work');
  });
  it('rejects a non-boolean independentReview and one on a step without the capability', () => {
    expect(() => buildStepGuidance(def, 1, { ...OPTIONS, independentReview: 'yes' })).toThrow(/independentReview/);
    expect(() => buildStepGuidance(def, 0, { ...OPTIONS, independentReview: true })).toThrow(/independentReview/);
  });
});

describe('buildStepGuidance — planned checks (Spec §7.5)', () => {
  const REPLACES = 'This replaces whatever the instructions of this step say about when the work is checked, whether repairs and a new phase share a pass, and how much one check covers.';
  const SAVED = 'Build {input}. You run once, after every phase is built: make the repairs, then build the next phase.';
  const phase = (number, title = `Part ${number}`) => ({ position: number, number, title, turn: number });
  const planned = (...covered) => ({ kind: 'planned', covered, finished: covered });
  const paced = (checks = { everyPhases: 3, verifyRepairs: true }, max = 8) => ({
    ...definition(false, { ...step('Develop', { mode: 'until_complete', max }), role: 'Developer', prompt: SAVED }, { ...step('Test', loop(0)), role: 'Tester', prompt: SAVED }, step('Commit')),
    notesDir: '.codedeck/runs/abcdef12', ...(checks && { checks }) });
  const check = (plannedCheck, options = {}) => buildStepGuidance(paced(), 1, { ...OPTIONS, attempt: 4, plannedCheck, ...options });
  const sent = (def, index, options) => buildPrompt(composePrompt(def.steps[index].prompt, 'docs/todos/app.md'), 'abcdef12-1', buildStepGuidance(def, index, options));

  it('overrules a saved Develop prompt that says otherwise, in the prompt that is sent, and leaves the saved one alone', () => {
    const def = paced();
    const before = structuredClone(def);
    const prompt = sent(def, 0, OPTIONS);
    expect(prompt.startsWith('Build docs/todos/app.md. You run once, after every phase is built')).toBe(true);
    expect(prompt.indexOf(REPLACES)).toBeGreaterThan(prompt.indexOf('You run once'));
    expect(prompt).toContain('each time 3 phases were built since the last check');
    expect(prompt).toContain('Build one phase per pass');
    expect(prompt).toContain('Use CONTINUE as long as a phase is open');
    expect(def).toEqual(before);
  });

  it('says after every phase when a check follows each one', () => {
    expect(buildStepGuidance(paced({ everyPhases: 1, verifyRepairs: true }), 0, OPTIONS)).toContain('each time a phase was built');
  });

  it('tells a planned check what it covers, which tests run and the one line to write', () => {
    const def = paced();
    const before = structuredClone(def);
    const prompt = sent(def, 1, { ...OPTIONS, attempt: 4, plannedCheck: planned(phase(2, 'Store'), phase(3, 'Routes')) });
    expect(prompt.indexOf(REPLACES)).toBeGreaterThan(prompt.indexOf('You run once'));
    expect(prompt).toContain('it covers Phase 2 "Store", Phase 3 "Routes", the repairs made since the last passed check, and what those touch');
    expect(prompt).toContain('the tests of the covered phases and the build or type check of each changed package, not the full suite');
    expect(prompt).toContain('exactly one line that reads CHECK 4 PASSED or CHECK 4 REPAIRS');
    expect(prompt).toContain('CodeDeck goes back to "Develop"');
    expect(def).toEqual(before);
  });

  it('says so when no phase was finished since the last passed check', () => {
    const text = check(planned());
    expect(text).toContain('no phase was finished since the last passed check');
    expect(text).toContain('CHECK 4 PASSED or CHECK 4 REPAIRS');
  });

  it('has the final check cover the whole change with the full suite, and asks for no result line', () => {
    const text = check({ kind: 'final', covered: [], finished: [] }, { attempt: undefined });
    expect(text).toContain(REPLACES);
    expect(text).toContain('it covers the whole change, and the full suite runs now');
    expect(text).not.toMatch(/CHECK \d/);
  });

  it('works for a Develop step that runs once per round', () => {
    const def = paced({ verifyRepairs: true });
    def.steps[0].repeat = { mode: 'once' };
    def.steps[1].repeat = { ...loop(0), roundsPerPhase: 3 };
    expect(buildStepGuidance(def, 0, OPTIONS)).not.toContain(REPLACES);
    expect(buildStepGuidance(def, 1, { ...OPTIONS, attempt: 1, plannedCheck: planned(phase(1)) })).toContain('CHECK 1 PASSED');
  });

  it('adds nothing without check settings, to the other steps or to an eval run', () => {
    const plain = index => buildStepGuidance(paced(null), index, OPTIONS);
    expect(plain(0)).not.toContain(REPLACES);
    expect(buildStepGuidance(paced(), 1, OPTIONS)).toBe(plain(1));
    expect(buildStepGuidance(paced(), 2, OPTIONS)).toBe(plain(2));
    const evaluated = { ...OPTIONS, purpose: 'eval', attempt: 1 };
    expect(buildStepGuidance(paced(), 0, evaluated)).toBe(buildStepGuidance(paced(null), 0, evaluated));
    expect(buildStepGuidance(paced(), 1, { ...evaluated, plannedCheck: planned(phase(1)) })).toBe(buildStepGuidance(paced(null), 1, evaluated));
  });

  it('leaves the titles out where the other instructions of the step leave no room for them', () => {
    const plannedCheck = planned(...Array.from({ length: 5 }, (_, index) => phase(index + 1, 'T'.repeat(120))));
    const at = length => {
      const worktreePath = `/${'w'.repeat(length)}`;
      return buildStepGuidance(paced(), 1, { ...OPTIONS, attempt: 4, plannedCheck, worktreePath, places: { current: 'app', worktrees: [{ repository: 'app', path: worktreePath }], readOnly: [] } });
    };
    expect(at(40)).toContain('Phase 5 "TTT');
    expect(at(900)).toContain('covers Phases 1 to 5, the repairs');
    expect(at(900).length).toBeLessThanOrEqual(4000);
  });

  it('stays on one line and short, naming every phase by its number when the titles do not fit', () => {
    expect(check(planned(phase(1, 'Tab\there\nand there'), phase(2, '')))).toContain('covers Phase 1 "Tab here and there", Phase 2, the repairs');
    const many = check(planned(...Array.from({ length: 60 }, (_, index) => phase(index + 1, 'T'.repeat(120)))));
    expect(many).toContain('covers Phases 1 to 60, the repairs');
    expect(many).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(many.length - buildStepGuidance(paced(), 1, { ...OPTIONS, attempt: 4 }).length).toBeLessThanOrEqual(1900);
  });

  const many = (count, number = index => index + 1) => planned(...Array.from({ length: count }, (_, index) => ({ position: index + 1, number: number(index), title: `Part ${index + 1}`, turn: 1 })));
  it.each([152, 153, 154, 250, 400])('names %i phases in a row within the limit', count => {
    const text = check(many(count));
    expect(text).toContain(`covers Phases 1 to ${count}, the repairs`);
    expect(text.length).toBeLessThanOrEqual(GUIDANCE_MAX);
    expect(coveredList(many(count).covered, text)).toBeNull();
  });

  it('names single phases and runs of them, and leaves none out', () => {
    const numbers = [0, 2, 3, 5, 6, 7, 11, ...Array.from({ length: 80 }, (_, index) => 20 + index)];
    expect(check(many(numbers.length, index => numbers[index]))).toContain('covers Phases 0, 2, 3, 5 to 7, 11, 20 to 99, the repairs');
  });

  it('names phases by their place where two of them have the same number', () => {
    expect(check(many(120, index => index % 60 + 1))).toContain('covers the phases in places 1 to 120 of the plan, counted from its top, the repairs');
  });

  it('points to the exact list in the brief of the step where not even the numbers fit', () => {
    const covered = many(400, index => index * 2 + 1);
    const text = check(covered);
    expect(text.length).toBeLessThanOrEqual(GUIDANCE_MAX);
    expect(text).toContain('it covers the 400 phases listed after "Covered phases of this check:" in the brief of this step, the repairs');
    const list = coveredList(covered.covered, 'another text', text);
    expect(list.startsWith('Covered phases of this check: Phases 1, 3, 5, ')).toBe(true);
    expect(list.match(/\d+/g).map(Number)).toEqual(covered.covered.map(item => item.number));
  });

  it('has room for every planned check where the largest one fits at the start', () => {
    const at = (length, options) => { const worktreePath = `/${'w'.repeat(length)}`; return buildStepGuidance(paced(), 1, { ...OPTIONS, worktreePath, places: { current: 'app', worktrees: [{ repository: 'app', path: worktreePath }], readOnly: [] }, ...options }).length; };
    let length = 1;
    while (at(length + 1, LARGEST_PLANNED_CHECK) <= GUIDANCE_MAX) length += 1;
    for (const covered of [many(0), many(1), many(20), many(154), many(400), many(400, index => index * 2), many(4000, index => index * 7)]) {
      expect(at(length, { attempt: 999, plannedCheck: covered })).toBeLessThanOrEqual(GUIDANCE_MAX);
    }
  });

  it.each([
    ['null', null, /plannedCheck must be an object/],
    ['a list', [], /plannedCheck must be an object/],
    ['an unknown kind', { kind: 'recheck', covered: [] }, /plannedCheck\.kind/],
    ['no covered list', { kind: 'planned' }, /plannedCheck\.covered must be a list/],
    ['a phase that is null', planned(null), /plannedCheck\.covered\[0\]/],
    ['a position of 0', planned({ ...phase(1), position: 0 }), /covered\[0\]\.position/],
    ['a negative number', planned(phase(1), { ...phase(2), number: -1 }), /covered\[1\]\.number/],
    ['no title', planned({ ...phase(1), title: null }), /covered\[0\]\.title/],
    ['a title that is too long', planned(phase(1, 'T'.repeat(121))), /covered\[0\]\.title/],
  ])('refuses %s', (_name, value, message) => {
    expect(() => check(value)).toThrow(TypeError);
    expect(() => check(value)).toThrow(message);
  });

  it('refuses a planned check without its attempt, or on a step that is not the check', () => {
    expect(() => check(planned(phase(1)), { attempt: undefined })).toThrow(/attempt is required for a planned check/);
    expect(() => buildStepGuidance(paced(), 0, { ...OPTIONS, attempt: 1, plannedCheck: planned(phase(1)) })).toThrow(/plannedCheck belongs to the step that checks/);
  });

  it.each([null, {}, { everyPhases: 0 }, { everyPhases: '3' }])('refuses the check settings %j on a Develop step', checks => {
    expect(() => buildStepGuidance({ ...paced(), checks }, 0, OPTIONS)).toThrow(/definition\.checks\.everyPhases/);
  });
});
