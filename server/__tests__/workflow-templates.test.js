import { describe, expect, it } from 'vitest';
import { WORKFLOW_TEMPLATES, BUILT_IN_ROLES, BUILT_IN_STEPS, UX_REVIEWER_ROLE, VERIFICATION_NOTE_PROMPTS, buildTemplateDraft } from '../../shared/workflow-templates.mjs';
import { definitionHash } from '../../shared/workflow-changes.mjs';
import { workflowCapabilities, ownerStops } from '../../shared/workflow-capabilities.mjs';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateStepPresetBody } from '../../shared/pipeline-definitions.mjs';
import { validateWorkflowBody, WORKFLOW_KINDS } from '../../shared/pipeline-definitions.mjs';

const AGENT = '11111111-1111-4111-8111-111111111111';
// The one built-in workflow that starts from a todo file that already exists: it reads its progress from that file and has no planning step.
const TODO_TEMPLATE = 'feature-build-from-spec';


describe('workflow templates', () => {
  it('ships the exact starting workflows and immutable definitions', () => {
    expect(WORKFLOW_TEMPLATES.map(({ id, name, kind, nodes }) => [id, name, kind, nodes.map(node => node.name)])).toEqual([
      ['bug-fix', 'Bug fix', 'bugfix', ['Clarify', 'Analyse', 'Specify', 'Develop', 'Review', 'Test', 'Commit']],
      ['quick-change', 'Quick change', 'build', ['Scope', 'Develop', 'UX verification and fixes', 'Review & Test', 'Commit']],
      ['feature-build', 'Feature build', 'build', ['Plan', 'Develop', 'Review', 'UX verification and fixes', 'Test', 'Commit']],
      ['feature-build-from-spec', 'Feature Build from Spec', 'build', ['Develop', 'Review', 'UX verification and fixes', 'Test']],
      ['feature-from-requirements', 'Feature from requirements', 'build', ['Requirements', 'Specify', 'Develop', 'Review', 'UX verification and fixes', 'Test', 'Commit']],
      ['troubleshoot', 'Troubleshoot', 'troubleshoot', ['Clarify', 'Investigate', 'Prove', 'Fix', 'Verify', 'Commit']],
      ['review-only', 'Review only', 'review', ['Survey', 'Review', 'Report']],
      ['brainstorm-to-spec', 'Brainstorm to spec', 'build', ['Brainstorm', 'Specify', 'Commit']],
    ]);
    expect(Object.isFrozen(WORKFLOW_TEMPLATES)).toBe(true);
    for (const template of WORKFLOW_TEMPLATES) {
      expect(Object.isFrozen(template)).toBe(true);
      expect(WORKFLOW_KINDS).toContain(template.kind);
      expect(template.description.trim().length).toBeGreaterThan(0);
      expect(template.description.length).toBeLessThanOrEqual(280);
      expect(template.nodes.every(node => Object.isFrozen(node) && Object.isFrozen(node.repeat))).toBe(true);
      expect(template.nodes[0].prompt).toContain('{input}');
      for (const node of template.nodes) {
        expect(node.role.trim()).not.toBe('');
        expect(node.role.length).toBeLessThanOrEqual(32);
        expect(node.prompt.length).toBeLessThanOrEqual(8192);
      }
      for (const node of template.nodes) expect(node.prompt).not.toMatch(/(?:^|\s)\/[\w-]+|\$[\w-]+/);
      if (template.id === TODO_TEMPLATE) continue;
      // Only a review and a conversation with the owner leave their decisions to them.
      expect(template.agentsDecide).toBe(!['review-only', 'brainstorm-to-spec'].includes(template.id));
      expect(template.progressFile).toBeNull();
      expect(template.nodes[0]).toMatchObject({ readOnly: true, repeat: { mode: 'once' } });
    }
  });

  it('gates the build and fix workflows on approval and ends them with a commit', () => {
    for (const id of ['bug-fix', 'feature-build']) {
      const template = WORKFLOW_TEMPLATES.find(item => item.id === id);
      expect(template.nodes.some(node => node.readOnly && node.approval)).toBe(true);
      expect(template.nodes.at(-1)).toMatchObject({ name: 'Commit', repeat: { mode: 'once' } });
      expect(template.nodes.find(node => node.name === 'Test').repeat).toEqual({ mode: 'loop_back', to: 'Develop', max: 8 });
    }
    const bugFix = WORKFLOW_TEMPLATES.find(item => item.id === 'bug-fix');
    const featureBuild = WORKFLOW_TEMPLATES.find(item => item.id === 'feature-build');
    expect(bugFix.nodes.find(node => node.name === 'Analyse')).toMatchObject({ readOnly: true, approval: false });
    expect(bugFix.nodes.find(node => node.name === 'Specify')).toMatchObject({ readOnly: true, approval: true });
    expect(featureBuild.nodes[0].prompt).toContain('plan.md');
  });

  it('plans a bug fix in phases sized to its rounds and flags a fix that has outgrown a bug fix', () => {
    const byName = Object.fromEntries(WORKFLOW_TEMPLATES.find(item => item.id === 'bug-fix').nodes.map(node => [node.name, node]));
    // Specify agrees the checks and splits them into phases; a fix that will not fit is flagged before the owner approves it.
    expect(byName.Specify.prompt).toMatch(/Write plan\.md in the run notes folder/);
    expect(byName.Specify.prompt).toMatch(/Size the plan to the fix/);
    expect(byName.Specify.prompt).toMatch(/never a phase that only checks or adds tests/);
    expect(byName.Specify.prompt).toMatch(/at most 4 phases/);
    expect(byName.Specify.prompt).toMatch(/The phases together must cover every agreed check/);
    expect(byName.Specify.prompt).toMatch(/Scope warning:/);
    expect(byName.Specify.prompt).toMatch(/feature workflow/);
    // Develop builds one whole phase per round, never a slice of it.
    expect(byName.Develop.prompt).toMatch(/first phase in plan\.md with unticked tasks/);
    expect(byName.Develop.prompt).toMatch(/all of that phase, not a slice of it/);
    expect(byName.Develop.prompt).toMatch(/tick each task when done/);
    expect(byName.Develop.prompt).toMatch(/do not run git commit/);
    expect(byName.Develop.prompt).not.toMatch(/as small as/);
    expect(byName.Review.prompt).toMatch(/against plan\.md and the Specify note/);
    // Test keeps the bug-fix verification rules and works a phase per round, with two rounds per phase.
    expect(byName.Test.prompt).toMatch(/Untick any task in plan\.md that does not hold/);
    expect(byName.Test.prompt).toMatch(/only the tests for that phase/);
    expect(byName.Test.prompt).toMatch(/full test suite once/);
    expect(byName.Test.prompt).toMatch(/focused/);
    expect(byName.Test.prompt).toMatch(/per changed repository/);
    expect(byName.Test.prompt).toMatch(/run the same command on the recorded base commit/);
    expect(byName.Test.repeat).toEqual({ mode: 'loop_back', to: 'Develop', max: 8 });
  });

  it('troubleshoots by evidence, an approved hypothesis and a failing test before any fix', () => {
    const template = WORKFLOW_TEMPLATES.find(item => item.id === 'troubleshoot');
    const byName = Object.fromEntries(template.nodes.map(node => [node.name, node]));
    expect(byName.Investigate.prompt).toMatch(/evidence against/);
    expect(byName.Investigate).toMatchObject({ readOnly: true, approval: true });
    expect(byName.Prove).toMatchObject({ readOnly: false });
    expect(byName.Prove.prompt).toMatch(/Investigate note/);
    expect(byName.Prove.prompt).toMatch(/Change no production code/);
    expect(byName.Fix.prompt).toMatch(/Do not weaken or delete the test/);
    expect(byName.Verify.repeat).toEqual({ mode: 'loop_back', to: 'Fix', max: 3 });
    expect(template.nodes.at(-1).name).toBe('Commit');
  });

  it.each([['bug-fix', 'Specify', 'Test'], ['quick-change', 'Scope', 'Review & Test'], ['troubleshoot', 'Clarify', 'Verify']])('records acceptance and lets the testing step finish without the owner in %s', (id, source, check) => {
    const { nodes } = buildTemplateDraft(id);
    expect(nodes.find(node => node.name === source).prompt).toMatch(/agreed acceptance checks/i);
    const verify = nodes.find(node => node.name === check);
    expect(verify.askOwner).toBe(false);
    for (const term of ['CONTINUE', 'base commit', 'equivalent conditions', 'smallest comparison', 'COMPLETE', 'owner', 'evidence for each',
      'If still unresolved, treat the failure as caused by this change']) {
      expect(verify.prompt).toContain(term);
    }
    expect(nodes.at(-1).prompt).toMatch(/owner-approved/);
  });

  it.each([['bug-fix', 'Specify', 'Test'], ['quick-change', 'Scope', 'Review & Test'], ['troubleshoot', 'Clarify', 'Verify']])('has %s agree how an agent verifies each check, and leaves only owner-only checks to the owner without waiting for them', (id, source, check) => {
    const { nodes } = buildTemplateDraft(id);
    const agreed = nodes.find(node => node.name === source).prompt;
    expect(agreed).toContain('say how an agent will verify it itself on this machine');
    expect(agreed).toContain('Mark a check owner-only only when it needs what no agent here can have (a physical device, a real account or recipient, production)');
    expect(agreed).toContain('under the heading Owner checks');
    expect(agreed).toContain('no step waits for them');
    expect(agreed).not.toContain('need external evidence');
    const verify = nodes.find(node => node.name === check).prompt;
    expect(verify).toContain('Set up what a check needs yourself');
    expect(verify).toContain('do not ask the owner for an environment or for evidence you can produce');
    expect(verify).toContain('An owner-only check does not wait');
    expect(verify).toContain('do not stop or ask: say what you tried, verify the closest thing you can, record it as not verified and list it there too');
    expect(verify).toContain('Never drop a check, narrow the scope or count a check you could not verify as passed');
    expect(verify).not.toContain('proof needs a device, account or other external access');
    expect(nodes.at(-1).prompt).toContain('under the heading Owner checks, every check the owner still has to carry out');
  });

  it.each(['feature-build', 'feature-from-requirements'])('%s keeps owner-only checks out of the plan\'s tasks and never waits for them', (id) => {
    const byName = Object.fromEntries(WORKFLOW_TEMPLATES.find(item => item.id === id).nodes.map(node => [node.name, node]));
    const planner = (byName.Plan ?? byName.Specify).prompt;
    expect(planner).toContain('Say in each such task how an agent will verify it itself on this machine');
    expect(planner).toContain('is owner-only and is not a task: list it under ## Owner checks at the end of plan.md as a plain bullet without a box');
    expect(planner).toContain('no step waits for them');
    expect(byName.Test.prompt).toContain('Set up what a check needs yourself');
    expect(byName.Test.prompt).toContain('The Owner checks in plan.md do not wait');
    expect(byName.Test.prompt).toContain('move the task to Owner checks in plan.md as a plain bullet without a box, and record it in your note as not verified');
    expect(byName.Test.prompt).not.toContain('waiting for owner evidence');
    expect(byName.Commit.prompt).toContain('under the heading Owner checks, every check the owner still has to carry out');
  });

  it('opens the fix and troubleshoot workflows by checking the report and required repositories, asking the owner only for what is missing', () => {
    for (const id of ['bug-fix', 'troubleshoot']) {
      const first = WORKFLOW_TEMPLATES.find(item => item.id === id).nodes[0];
      expect(first).toMatchObject({ name: 'Clarify', readOnly: true, approval: false, askOwner: true, repeat: { mode: 'once' } });
      expect(first.prompt).toMatch(/First look for each of these yourself/);
      expect(first.prompt).toMatch(/referenced or read-only repository must change/);
      expect(first.prompt).toMatch(/Ask nothing you could find out yourself, and when nothing is missing ask nothing/);
    }
    for (const id of ['feature-build', 'review-only']) {
      const template = WORKFLOW_TEMPLATES.find(item => item.id === id);
      expect(template.nodes.some(node => node.name === 'Clarify')).toBe(false);
      expect(template.nodes.every(node => node.askOwner === false)).toBe(true);
    }
  });

  it('ships Clarify, Requirements, and UX verification and fixes as steps that can be inserted into any workflow', () => {
    expect(BUILT_IN_STEPS.map(step => [step.id, step.name, step.askOwner, step.readOnly])).toEqual([
      ['clarify', 'Clarify', true, true],
      ['requirements', 'Requirements', true, true],
      ['ux-verification-and-fixes', 'UX verification and fixes', false, false],
    ]);
    expect(Object.isFrozen(BUILT_IN_STEPS)).toBe(true);
    for (const step of BUILT_IN_STEPS) {
      expect(Object.isFrozen(step)).toBe(true);
      const { id, ...body } = step;
      expect(validateStepPresetBody(body)).toEqual([]);
    }
  });

  it('gives the four implementation templates an enabled, writable UX check with compatible roles and a complete prompt', () => {
    const expectedRoles = {
      'quick-change': 'UX Reviewer',
      'feature-build': 'UX Reviewer',
      'feature-build-from-spec': 'UX Reviewer',
      'feature-from-requirements': 'UX Reviewer',
    };
    const preset = BUILT_IN_STEPS.find(step => step.id === 'ux-verification-and-fixes');
    expect(preset).toBeDefined();
    expect(BUILT_IN_ROLES).toContainEqual({ name: 'UX Reviewer', description: expect.any(String) });
    expect(BUILT_IN_ROLES).toContain(UX_REVIEWER_ROLE);
    expect(Object.isFrozen(UX_REVIEWER_ROLE)).toBe(true);
    const prompts = new Set();
    for (const [id, role] of Object.entries(expectedRoles)) {
      const template = WORKFLOW_TEMPLATES.find(item => item.id === id);
      const ux = template.nodes.find(node => node.name === 'UX verification and fixes');
      expect(template.nodes.find(node => node.name === (id === 'quick-change' ? 'Review & Test' : 'Review')).role)
        .toBe(id === 'quick-change' ? 'Tester' : 'Reviewer');
      expect(ux).toMatchObject({ role, readOnly: false, approval: false, askOwner: false, repeat: { mode: 'once' } });
      expect(ux.enabled).not.toBe(false);
      expect(buildTemplateDraft(id).nodes.find(node => node.name === 'UX verification and fixes').enabled).not.toBe(false);
      expect(ux.prompt).toMatch(/acceptance.*design conventions/i);
      expect(ux.prompt).toMatch(/current phase.*diff/i);
      expect(ux.prompt).toMatch(/previous UX evidence/i);
      expect(ux.prompt).toMatch(/hierarchy.*copy/i);
      expect(ux.prompt).toMatch(/layout/i);
      expect(ux.prompt).toMatch(/focus order.*keyboard/i);
      expect(ux.prompt).toMatch(/empty.*loading.*error.*success/i);
      expect(ux.prompt).toMatch(/do not run broad test suites/i);
      expect(ux.prompt).toMatch(/unchanged phases/i);
      expect(ux.prompt).toMatch(/running app/);
      expect(ux.prompt).toMatch(/desktop and mobile/);
      expect(ux.prompt).toMatch(/interactions?[, ]/);
      expect(ux.prompt).toMatch(/states?\b/);
      expect(ux.prompt).toMatch(/accessibility/);
      expect(ux.prompt).toMatch(/reproducible.*in-scope.*targeted regression tests/i);
      expect(ux.prompt).toMatch(/recheck/);
      expect(ux.prompt).toMatch(/evidence and limitations/);
      expect(ux.prompt).toMatch(/no user-facing change.*skip.*reason/i);
      expect(ux.prompt).toMatch(/leave.*uncommitted/i);
      expect(ux.prompt).toMatch(/browser.*unavailable/);
      expect(ux.prompt).toMatch(/project.local environment/i);
      prompts.add(ux.prompt);
    }
    expect(prompts.size).toBe(2);
    expect(WORKFLOW_TEMPLATES.find(item => item.id === TODO_TEMPLATE).nodes.find(node => node.name === 'UX verification and fixes').prompt)
      .toContain('the todo file docs/{input}');
    expect(preset).toMatchObject({ role: 'UX Reviewer', readOnly: false, approval: false, askOwner: false });
    expect(preset.enabled).not.toBe(false);
    expect(preset.prompt).toBe(WORKFLOW_TEMPLATES.find(item => item.id === 'feature-build').nodes.find(node => node.name === 'UX verification and fixes').prompt);
    for (const id of ['bug-fix', 'brainstorm-to-spec']) {
      expect(WORKFLOW_TEMPLATES.find(item => item.id === id).nodes.some(node => node.name === 'UX verification and fixes')).toBe(false);
    }
  });

  it.each(['feature-build', 'feature-from-requirements'])('%s sizes its plan to the change and runs the full suite once, at the end', (id) => {
    const byName = Object.fromEntries(WORKFLOW_TEMPLATES.find(item => item.id === id).nodes.map(node => [node.name, node]));
    const planner = byName.Plan ?? byName.Specify;
    // A small change is one phase; a phase is built behaviour, never checking or tests alone.
    expect(planner.prompt).toMatch(/Size the plan to the change/);
    expect(planner.prompt).toMatch(/one phase/);
    expect(planner.prompt).toMatch(/never a phase that only checks or adds tests/);
    expect(planner.prompt).toMatch(/at most 4 phases/);
    expect(planner.prompt).toMatch(/in the phase that builds what it checks/);
    expect(planner.prompt).not.toMatch(/small enough to build and test in one round/);
    // Each round runs the phase's own tests; the whole suite runs once, when nothing is left to build.
    expect(byName.Test.prompt).toMatch(/only the tests for that phase/);
    expect(byName.Test.prompt).toMatch(/full test suite once/);
  });

  it('builds a feature from requirements: asks what is missing, agrees a specification and phased plan, then builds it', () => {
    const template = WORKFLOW_TEMPLATES.find(item => item.id === 'feature-from-requirements');
    const byName = Object.fromEntries(template.nodes.map(node => [node.name, node]));
    // Requirements asks about a feature, not about a fault, and always asks the owner.
    expect(byName.Requirements).toMatchObject({ role: 'Analyst', readOnly: true, approval: false, askOwner: true, repeat: { mode: 'once' } });
    expect(byName.Requirements.prompt).toMatch(/who it is for/);
    expect(byName.Requirements.prompt).toMatch(/out of scope/);
    expect(byName.Requirements.prompt).toMatch(/First look for each of these yourself/);
    expect(byName.Requirements.prompt).toMatch(/Ask nothing you could find out yourself, and when nothing is missing ask nothing/);
    expect(byName.Requirements.prompt).not.toMatch(/reproduce/);
    expect(byName.Requirements).toEqual((({ id, ...step }) => step)(BUILT_IN_STEPS.find(step => step.id === 'requirements')));
    // The specification is a file in the repository and plan.md stays in the run notes; Specify does not wait for approval.
    expect(template.description).toBe('Settle the requirements, agree a specification, plan phases, build each one, review, test and commit.');
    expect(byName.Specify).toMatchObject({ readOnly: false, approval: false, askOwner: false, repeat: { mode: 'once' } });
    expect(byName.Specify.prompt).toMatch(/Read the Requirements note/);
    expect(byName.Specify.prompt).toMatch(/write plan\.md in the run notes folder/i);
    expect(byName.Specify.prompt).toMatch(/Change no code/);
    expect(byName.Specify.prompt).toMatch(/give the path of the file/);
    expect(byName.Develop.prompt).toMatch(/do not run git commit/i);
    expect(byName.Review.prompt).toMatch(/commits since the base commit/i);
    for (const name of ['Develop', 'Review', 'Test']) expect(byName[name].prompt, name).toMatch(/specification named in the Specify note/);
    expect(byName.Test.repeat).toEqual({ mode: 'loop_back', to: 'Develop', max: 8 });
    expect(template.nodes.at(-1)).toMatchObject({ name: 'Commit', repeat: { mode: 'once' } });
    expect(byName.Commit.prompt).toMatch(/Include the specification/);
    expect(template.nodes.filter(node => node.askOwner).map(node => node.name)).toEqual(['Requirements']);
  });

  it('brainstorms an idea with the owner one question at a time, then specifies it as a todo Feature Build from Spec can build', () => {
    const template = WORKFLOW_TEMPLATES.find(item => item.id === 'brainstorm-to-spec');
    expect(template).toMatchObject({ agentsDecide: false, progressFile: null });
    expect(template.nodes.map(({ name, role, repeat, readOnly, approval, askOwner }) => ({ name, role, repeat, readOnly, approval, askOwner }))).toEqual([
      { name: 'Brainstorm', role: 'Thinking partner', repeat: { mode: 'once' }, readOnly: true, approval: false, askOwner: true },
      { name: 'Specify', role: 'Planner', repeat: { mode: 'once' }, readOnly: false, approval: true, askOwner: false },
      { name: 'Commit', role: 'Committer', repeat: { mode: 'once' }, readOnly: false, approval: false, askOwner: false },
    ]);
    const byName = Object.fromEntries(template.nodes.map(node => [node.name, node.prompt]));
    // A conversation, not a questionnaire: one question per pause, built on the last answer, until the owner agrees it has landed.
    expect(byName.Brainstorm).toMatch(/one question at a time/);
    expect(byName.Brainstorm).toMatch(/use NEEDS_INPUT with exactly one question/);
    expect(byName.Brainstorm).toMatch(/the answer you would recommend/);
    expect(byName.Brainstorm).toMatch(/challenge it/);
    expect(byName.Brainstorm).toMatch(/Do not ask what you can find out yourself/);
    expect(byName.Brainstorm).toMatch(/ask whether it is ready to be specified/);
    expect(byName.Brainstorm).toMatch(/Finish only when the owner agrees/);
    expect(byName.Brainstorm).toMatch(/Change nothing/);
    // The specification and a phased todo are files in the repository, shaped for Feature Build from Spec.
    expect(byName.Specify).toMatch(/Read the Brainstorm note/);
    expect(byName.Specify).toMatch(/## Phase N: <title> sections with - \[ \] tasks/);
    expect(byName.Specify).toMatch(/at most 4 phases/);
    expect(byName.Specify).toMatch(/## Session notes/);
    expect(byName.Specify).toMatch(/\*\*Repositories\*\*:/);
    expect(byName.Specify).toMatch(/Change no code/);
    expect(byName.Specify).toMatch(/Feature Build from Spec/);
    expect(byName.Commit).toMatch(/Commit nothing else/);
    expect(byName.Commit).toMatch(/Do not push/);
    expect(byName.Commit).toMatch(/Start your note with one line/);
  });

  it('reviews without changing or committing anything', () => {
    const template = WORKFLOW_TEMPLATES.find(item => item.id === 'review-only');
    expect(template.nodes.every(node => node.readOnly && !node.approval && node.repeat.mode === 'once')).toBe(true);
    expect(template.nodes.every(node => /Change nothing/.test(node.prompt))).toBe(true);
    expect(template.nodes.some(node => /commit/i.test(node.name))).toBe(false);
  });

  it('builds independent drafts that pass validation with roles only', () => {
    for (const template of WORKFLOW_TEMPLATES) {
      const draft = buildTemplateDraft(template.id);
      expect(draft.nodes.every(node => !('agentId' in node))).toBe(true);
      expect(validateWorkflowBody(draft)).toEqual([]);
      // The draft keeps what the template says each step is for, and what the workflow is for.
      expect(draft.nodes.map(node => node.role)).toEqual(template.nodes.map(node => node.role));
      expect(draft).toMatchObject({ kind: template.kind, description: template.description });
      expect(validateWorkflowBody(draft, { template: true })).toEqual([]);
      draft.nodes[0].name = 'Changed';
      expect(template.nodes[0].name).not.toBe('Changed');
    }
  });

  it('keeps files written by read-only steps inside their run notes folder', () => {
    for (const template of WORKFLOW_TEMPLATES) {
      for (const node of template.nodes.filter(item => item.readOnly)) {
        const files = [...node.prompt.matchAll(/\bwrite\s+([^\s]+\.md)\b/gi)].map(match => match[1]);
        for (const file of files) {
          expect(file, `${template.name} / ${node.name}`).toBe('plan.md');
          expect(node.prompt, `${template.name} / ${node.name}`).toMatch(/Write plan\.md in the run notes folder/);
        }
      }
    }
    expect(WORKFLOW_TEMPLATES.find(template => template.id === 'feature-build').nodes[0].prompt).toMatch(/Write plan\.md in the run notes folder/);
  });

  it('uses input in the described steps, no skill invocation, and bounded prompts', () => {
    const inputSteps = { 'bug-fix': ['Clarify', 'Analyse', 'Specify', 'Develop', 'Commit'],
      'quick-change': ['Scope', 'Develop', 'Commit'],
      'feature-build': ['Plan', 'Commit'],
      'feature-build-from-spec': ['Develop', 'Review', 'UX verification and fixes', 'Test'],
      'feature-from-requirements': ['Requirements', 'Specify', 'Commit'],
      troubleshoot: ['Clarify', 'Investigate', 'Prove', 'Commit'], 'review-only': ['Survey'],
      'brainstorm-to-spec': ['Brainstorm', 'Specify', 'Commit'] };
    for (const template of WORKFLOW_TEMPLATES) {
      for (const node of template.nodes) {
        expect(node.prompt.includes('{input}'), `${template.name} / ${node.name}`).toBe(inputSteps[template.id].includes(node.name));
        expect(node.prompt).not.toMatch(/^\s*\/[\w-]+/);
        expect(node.prompt).not.toMatch(/\$[\w-]+/);
        expect(node.prompt.length).toBeLessThanOrEqual(8192);
      }
    }
  });

  it('instructs Review steps to review incrementally on repeat passes and avoid duplicating broad test suites', () => {
    for (const id of ['bug-fix', 'feature-build', 'feature-from-requirements']) {
      const review = WORKFLOW_TEMPLATES.find(item => item.id === id).nodes.find(node => node.name === 'Review');
      expect(review.prompt).toMatch(/On a repeat pass, read your previous Review and Test notes and review only what changed since that pass/);
      expect(review.prompt).toMatch(/do not run broad test suites that the Test step will run next/);
    }
  });

  it('instructs Committer steps to update CHANGELOG.md and write a dated release file under docs/releases/', () => {
    for (const id of ['bug-fix', 'quick-change', 'feature-build', 'feature-from-requirements', 'troubleshoot']) {
      const commit = WORKFLOW_TEMPLATES.find(item => item.id === id).nodes.at(-1);
      expect(commit.role).toBe('Committer');
      expect(commit.prompt).toContain('CHANGELOG.md');
      expect(commit.prompt).toContain('docs/releases/');
      expect(commit.prompt).toContain('YYYY-MM-DD-HHmmss-<short-slug>.md');
    }
  });

  it('builds a feature from its todo file with written-out prompts, one phase per round', () => {
    const template = WORKFLOW_TEMPLATES.find(item => item.id === TODO_TEMPLATE);
    expect(template).toMatchObject({ name: 'Feature Build from Spec', kind: 'build', agentsDecide: true, progressFile: 'docs/{input}' });
    expect(template.description).not.toMatch(/skill/i);
    expect(template.nodes.map(({ name, role, repeat, readOnly, approval, askOwner }) => ({ name, role, repeat, readOnly, approval, askOwner }))).toEqual([
      { name: 'Develop', role: 'Developer', repeat: { mode: 'once' }, readOnly: false, approval: false, askOwner: false },
      { name: 'Review', role: 'Reviewer', repeat: { mode: 'once' }, readOnly: false, approval: false, askOwner: false },
      { name: 'UX verification and fixes', role: 'UX Reviewer', repeat: { mode: 'once' }, readOnly: false, approval: false, askOwner: false },
      { name: 'Test', role: 'Tester', repeat: { mode: 'loop_back', to: 'Develop', max: 40, roundsPerPhase: 3 }, readOnly: false, approval: false, askOwner: false },
    ]);
    const byName = Object.fromEntries(template.nodes.map(node => [node.name, node.prompt]));
    // Every step works from the todo file the run was started with, which is also where its progress is read.
    for (const prompt of Object.values(byName)) expect(prompt).toContain('the todo file docs/{input}');
    expect(byName.Develop).toMatch(/first phase in it with unticked tasks/);
    expect(byName.Develop).toMatch(/Write failing tests first/);
    expect(byName.Develop).toMatch(/tick each task when done/);
    expect(byName.Develop).toMatch(/do not run git commit/);
    expect(byName.Review).toMatch(/On a repeat pass, read your previous Review and Test notes and review only what changed since that pass/);
    expect(byName.Review).toMatch(/do not run broad test suites that the Test step will run next/);
    expect(byName.Test).toMatch(/only the tests for that phase/);
    expect(byName.Test).toContain('Set up what a check needs yourself');
    expect(byName.Test).toContain('move the task to a plain bullet without a box under ## Owner checks in the todo');
    expect(byName.Test).toMatch(/full test suite once/);
    expect(byName.Test).toMatch(/Report COMPLETE only when every task is ticked and the full test suite passes/);
  });

  // A gap in a test or in recorded evidence must not cost a whole Develop, Review and Test round.
  it.each(['feature-build', 'feature-from-requirements', 'feature-build-from-spec'])('%s: Test closes a test-only gap itself and Develop checks a test against its task', (id) => {
    const byName = Object.fromEntries(WORKFLOW_TEMPLATES.find(item => item.id === id).nodes.map(node => [node.name, node.prompt]));
    expect(byName.Develop).toMatch(/Before ticking a task that names a test, read its wording again and check that the test asserts every condition it names/);
    expect(byName.Develop).toMatch(/When the Test note lists repairs, make each one hold exactly as it is worded before anything else/);
    expect(byName.Develop).toMatch(/tick each task when done/);
    expect(byName.Test).toMatch(/whose only gap is a test that does not assert what the task names, or evidence you can produce that is not recorded/);
    expect(byName.Test).toMatch(/correct or add the test, or produce and record the evidence, yourself/);
    expect(byName.Test).toMatch(/leave the task ticked/);
    expect(byName.Test).toMatch(/change no code other than tests/);
    expect(byName.Test).toMatch(/never edit a test the project marks as locked/);
    // A fault in the behaviour itself still goes back to Develop.
    expect(byName.Test).toMatch(/Untick any task whose behaviour does not hold/);
    expect(byName.Test).not.toMatch(/Untick any task that does not hold/);
  });

  it('never has a step that builds, reviews, tests or commits delivered work stop for the owner', () => {
    for (const template of WORKFLOW_TEMPLATES.filter(item => item.agentsDecide)) {
      const stops = ownerStops(template.nodes, workflowCapabilities(template.nodes), template.agentsDecide);
      const planning = ['Clarify', 'Scope', 'Requirements', 'Specify', 'Plan', 'Investigate'];
      expect([...stops.asks, ...stops.approves, ...stops.mayAsk].filter(name => !planning.includes(name)), template.name).toEqual([]);
      for (const node of template.nodes.filter(item => !planning.includes(item.name)))
        expect(node.prompt, `${template.name} / ${node.name}`).not.toContain('NEEDS_INPUT');
    }
    const prove = WORKFLOW_TEMPLATES.find(item => item.id === 'troubleshoot').nodes.find(item => item.name === 'Prove').prompt;
    expect(prove).toContain('If the test passes, that cause is wrong: record what you saw, investigate again starting from the alternatives in that note, and prove the cause the evidence supports instead.');
  });

  it('ships no workflow that needs a skill: every built-in step carries its whole prompt', () => {
    for (const template of WORKFLOW_TEMPLATES) {
      for (const node of template.nodes) {
        expect(node.prompt, `${template.name} / ${node.name}`).not.toMatch(/(?:^|\s)\/[a-z][\w-]*(?=\s|$)/);
        expect(node.prompt.length, `${template.name} / ${node.name}`).toBeGreaterThan(60);
      }
    }
    expect(existsSync(fileURLToPath(new URL('../../skills', import.meta.url)))).toBe(false);
  });

  it('rejects missing and unknown ids', () => {
    expect(() => buildTemplateDraft()).toThrow(/templateId/);
    expect(() => buildTemplateDraft('missing')).toThrow(/Unknown template/);
  });
});

// The wording that had a testing step stop and ask the owner, by the wording that replaced it.
const NO_AGENT = 'a physical device, a real account or recipient, production';
const ASKING = [
  ['do not stop or ask: try it, verify the closest thing you can, move the task to Owner checks in plan.md as a plain bullet without a box, and record it in your note as not verified with what you tried.',
    'use NEEDS_INPUT once with what you tried and the evidence collected so far, and ask whether it becomes an owner check; when the owner says so, move it to Owner checks in plan.md.'],
  ['If still unresolved, treat the failure as caused by this change and report CONTINUE with the evidence.',
    'If still unresolved, use NEEDS_INPUT with the evidence and a specific question.'],
  ['do not stop or ask: say what you tried, verify the closest thing you can, record it as not verified and list it there too. Never drop a check, narrow the scope or count a check you could not verify as passed. Report COMPLETE only when every agreed check has evidence or is listed under Owner checks.',
    'use NEEDS_INPUT once, say what you tried, and ask whether it becomes an owner check. Only the owner may drop a check or narrow scope. Record their decision verbatim. Report COMPLETE only when every agreed check has evidence, was marked owner-only when the checks were agreed or by the owner since, or has an explicit owner-approved scope change.'],
  [`(${NO_AGENT}), do not stop or ask: try it, verify the closest thing you can, move the task to a plain bullet without a box under ## Owner checks in the todo, and record it in your note as not verified with what you tried and what the owner should do and expect.`,
    `(${NO_AGENT}), use NEEDS_INPUT once with what you tried and the evidence collected so far, and ask whether the owner will check it themselves; when the owner says so, tick it, mark it "owner check" in the todo and list it in your note with what the owner should do and expect.`],
  ['A named check that cannot be verified here is recorded as not verified, never dropped.', 'Only the owner can defer a named check.'],
  ['If the test passes, that cause is wrong: record what you saw, investigate again starting from the alternatives in that note, and prove the cause the evidence supports instead. Record the test, the cause it proves and its failing output.',
    'If the test passes, the hypothesis is wrong: record what you saw and report NEEDS_INPUT. Otherwise record the test and its failing output.'],
];
const waiting = prompt => ASKING.reduce((text, [now, before]) => text.replace(now, before), prompt);
const askedTheOwner = { 'bug-fix': ['Test'], 'quick-change': ['Review & Test'], troubleshoot: ['Verify'] };
/** A template as it was while its testing steps still waited for the owner. */
function askingBefore(id) {
  const template = WORKFLOW_TEMPLATES.find(item => item.id === id);
  return { ...template, agentsDecide: id === 'feature-build-from-spec',
    nodes: template.nodes.map(item => ({ ...item, prompt: waiting(item.prompt), askOwner: item.askOwner || Boolean(askedTheOwner[id]?.includes(item.name)) })) };
}

// One example per rule passes while a narrower fault slips through. Each sentence is compared in
// full: a match on a few of its words would still pass with the instruction cut down.
describe('tests aimed at what could look fine and still be wrong', () => {
  const NARROW = 'a value just outside the rule, another field or case the rule covers, a second item';
  const DEVELOP = `Aim each test at what could look fine and still be wrong: beside the obvious example, cover the fault most likely to slip past it (${NARROW}), and assert the result the rule names, not only that an error was thrown or a phrase appears.`;
  const LIMITS = 'In doing so change no code other than tests, and never edit a test the project marks as locked; add one beside it.';
  const PLAN_GAP = `A test has such a gap too when it would still pass if the behaviour broke in a narrower way than its one example (${NARROW}), or asserts only that an error was thrown or a phrase appears.`;
  const CHANGE_GAP = `Check the tests this change added for what could look fine and still be wrong: a test has a gap when it would still pass if the behaviour broke in a narrower way than its one example (${NARROW}), or asserts only that an error was thrown or a phrase appears. Close each gap yourself by correcting the test or adding one beside it, and show in your note that it fails when the behaviour is wrong. ${LIMITS} If a corrected test shows that the behaviour itself is wrong, that is a failed check.`;
  const NONE = { 'bug-fix': [], 'quick-change': [], 'feature-build': [], 'feature-build-from-spec': [], 'feature-from-requirements': [], troubleshoot: [], 'review-only': [], 'brainstorm-to-spec': [] };
  // The steps of each template that carry a sentence, and how often each carries it.
  const carriers = sentence => Object.fromEntries(WORKFLOW_TEMPLATES.map(template => [template.id,
    template.nodes.filter(node => node.prompt.includes(sentence)).map(node => [node.name, node.prompt.split(sentence).length - 1])]));
  const node = (templateId, name) => WORKFLOW_TEMPLATES.find(template => template.id === templateId).nodes.find(item => item.name === name);
  const without = prompt => [DEVELOP, PLAN_GAP, CHANGE_GAP].reduce((text, sentence) => text.replace(' ' + sentence, ''), waiting(prompt));

  it('tells each step that writes tests, and no other step, where a fault hides behind one example', () => {
    expect(carriers(DEVELOP)).toEqual({ ...NONE,
      'bug-fix': [['Develop', 1]], 'quick-change': [['Develop', 1]], 'feature-build': [['Develop', 1]],
      'feature-build-from-spec': [['Develop', 1]], 'feature-from-requirements': [['Develop', 1]] });
  });

  it('has a Test step that works from a plan repair a test that would miss a narrower fault, as it repairs any other test gap', () => {
    expect(carriers(PLAN_GAP)).toEqual({ ...NONE,
      'feature-build': [['Test', 1]], 'feature-build-from-spec': [['Test', 1]], 'feature-from-requirements': [['Test', 1]] });
    for (const id of ['feature-build', 'feature-build-from-spec', 'feature-from-requirements']) {
      // It extends the repair instruction, so it follows that instruction and its limits directly.
      expect(node(id, 'Test').prompt, id).toContain(`do not untick it: correct or add the test, or produce and record the evidence, yourself, show in your note that the test fails when the behaviour is wrong, and leave the task ticked. ${LIMITS} ${PLAN_GAP}`);
    }
  });

  it('has the Bug fix and Quick change test steps close such a gap with tests alone, and count a fault it uncovers as a failed check', () => {
    expect(carriers(CHANGE_GAP)).toEqual({ ...NONE, 'bug-fix': [['Test', 1]], 'quick-change': [['Review & Test', 1]] });
  });

  it('verifies a run started with any wording of its Bug fix Test or Troubleshoot Verify step', () => {
    const current = node('bug-fix', 'Test').prompt;
    const verify = node('troubleshoot', 'Verify').prompt;
    const wordings = [current, waiting(current), without(current), verify, waiting(verify)];
    expect(new Set(wordings).size).toBe(5);
    for (const wording of wordings) expect(VERIFICATION_NOTE_PROMPTS).toContain(wording);
  });

  it('changes nothing but who decides: with the asking wording back, each workflow is the version shipped before', () => {
    const shippedBefore = {
      'bug-fix': '4fbb386472e5f977d8b3b749de241a46885f9520f00120b81c8450ae8ad96a6f',
      'quick-change': 'ca3100c0329ed8befa0d3f10b356be5bc642d454754e6415afa175e3f01b1504',
      'feature-build': '16234dc32db31282168ba2270a4e0feeef0ed93b6d7bd1eb64304e221d2799be',
      'feature-build-from-spec': 'dcbc938b2587523a17b12b4659f74d43ffece62496439c7646a2c6982839e276',
      'feature-from-requirements': 'd09fe31763e83b8850b25eed500d2933230890d8b63a4db559e2c51c0c22583e',
      troubleshoot: '9934b563469f682d48c5f836855dabe322f67e6493a30c19d8025fa021335908',
      'review-only': '17e127e7d9918a705cb14586009f4ce471cd43ef812cdb7cc04d69851383fb14',
      'brainstorm-to-spec': '9f7d1d423745826fe6956d0a51ccaac1b4efa145772652389e970807a5e19a6f',
    };
    for (const [id, hash] of Object.entries(shippedBefore)) expect(definitionHash(askingBefore(id)), id).toBe(hash);
  });

  it('changes nothing else: without the three sentences each workflow is the version shipped before', () => {
    const shippedBefore = {
      'bug-fix': '1797cbaeccef0a2456337d09986f5d9a75266c0e8a339ed5cf53cc2e5575c826',
      'quick-change': '754d65b2e3298edf8d9ccca103e2bff022e912609e316e10a4c2c74b8e0ab27a',
      'feature-build': '463c7d39a97d4bf05ce3b6fe3d2aa20b2854b7c7c09d7a4d821c9e0e4d556116',
      'feature-build-from-spec': '5d0071a920f9acd5c60598baaf03ad246b035a0653fddb1066f46f325bdf243a',
      'feature-from-requirements': '53ed8c150b687a84ba15c407af2281183e4560335a6d15d8f771b593cd6fe9b7',
    };
    for (const [id, hash] of Object.entries(shippedBefore)) {
      const template = WORKFLOW_TEMPLATES.find(item => item.id === id);
      const asking = askingBefore(id);
      const before = { ...asking, nodes: asking.nodes.map(item => ({ ...item, prompt: without(item.prompt) })) };
      expect(definitionHash(before), id).toBe(hash);
      expect(definitionHash(template), id).not.toBe(hash);
    }
  });
});
