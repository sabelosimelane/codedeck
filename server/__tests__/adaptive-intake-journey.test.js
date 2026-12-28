import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { close, preview, restart, resumeWithOwnedPlan, runSteps, start, startStage, TODO } from './helpers/adaptive-intake-journey.js';

let stage;
beforeEach(async ({ task }) => {
  stage = await startStage({ installAdaptive: task.name !== 'runs the scripted legacy control without loading adaptive' });
});
afterEach(async () => { if (stage) await close(stage); stage = null; });

async function reviewed(input, options) {
  const review = await preview(stage, input, options);
  expect(review.status, JSON.stringify(review.body)).toBe(200);
  expect(review.body).toMatchObject({ ready: true, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  return review.body;
}

async function launch(input, options) {
  const review = await reviewed(input, options);
  const result = await start(stage, input, { ...options, review });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  return result.body;
}

describe('A03 adaptive intake journeys', () => {
  it.each([
    ['qualifiers separated by a comma', 'Please provide a brief, written diagnosis.', 'diagnose'],
    ['diagnosis regarding a subject', 'Please provide a diagnosis regarding Save.', 'diagnose'],
    ['diagnosis with an explanation', 'Please provide a written diagnosis explaining why Save failed.', 'diagnose'],
    ['Please provide a diagnosis. in launch and read-only trial', 'Please provide a diagnosis.', 'diagnose'],
    ['Please provide a diagnosis-only report.', 'Please provide a diagnosis-only report.', 'diagnose'],
    ['Please provide a brief written concise diagnosis only.', 'Please provide a brief written concise diagnosis only.', 'diagnose'],
    ['brief diagnosis only', 'Please provide a brief diagnosis only.', 'diagnose'],
    ['brief written diagnosis only', 'Please provide a brief written diagnosis only.', 'diagnose'],
    ['Move Save beside Cancel.', 'Move Save beside Cancel.', 'deliver'],
    ['bold Diagnosis only', '**Diagnosis only**: Save precedes Cancel.', 'diagnose'],
    ['bold Explain why', '**Explain why Save precedes Cancel.**', 'diagnose'],
    ['Please provide a diagnosis only', 'Please provide a diagnosis only.', 'diagnose'],
    ['plain Diagnosis only', 'Diagnosis only: Save precedes Cancel.', 'diagnose'],
    ['Move Save', 'Move Save beside Cancel', 'deliver'],
  ])('repair proof for %s after a proposed product edit', async (_name, input, intent) => {
    const review = await reviewed(input);
    const options = { review, requestId: 'request-authority' };
    const started = await start(stage, input, options);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const { id } = started.body;
    const stored = stage.runStore.get(id).definition.adaptive;
    const replay = await start(stage, input, options);
    expect([replay.status, replay.body.id]).toEqual([200, id]);
    const replayed = stage.runStore.get(replay.body.id).definition.adaptive;
    expect(stage.runStore.list().map(run => run.id)).toEqual([id]);
    const obligation = { id: 'R1', text: input.replaceAll('**', '') };
    const result = await runSteps(stage, id, [
      async ({ run }) => writeFile(path.join(run.worktreePath, 'buttons.txt'), 'Cancel Save\n'),
      ...(stored.intent === 'deliver' ? [async ({ run, prove }) => {
        expect(await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).toBe('Cancel Save\n');
        prove('R1', 'Cancel is immediately followed by Save');
      }] : []),
    ]);
    expect({
      preview: review.adaptive.intent,
      started: stored.intent,
      replayed: replayed.intent,
      outcome: result.signalRefusal?.stage ?? result.status,
    }).toEqual({ preview: intent, started: intent, replayed: intent, outcome: intent === 'diagnose' ? 'diagnosis' : 'complete' });
    expect(review.adaptive.obligations).toMatchObject([obligation]);
    expect(stored.obligations).toMatchObject([obligation]);
    expect(stage.dispatches.map(({ name }) => name)).toEqual(intent === 'diagnose' ? ['Develop'] : ['Develop', 'Verify']);
    expect(stage.dispatches[0].launchCommand).toContain(`--intent ${intent}`);
    if (intent === 'diagnose') expect(result.signalRefusal.reason).toMatch(/buttons\.txt/);
    expect(await readFile(path.join(stage.repo, 'buttons.txt'), 'utf8')).toBe('Save Cancel\n');
  });

  it('refuses a contradictory diagnosis-only edit in preview and Start', async () => {
    const input = 'Provide a diagnosis-only report and move Save beside Cancel.';
    const review = await reviewed('Move Save beside Cancel.');
    const previewed = await preview(stage, input);
    const started = await start(stage, input, { review });
    const error = {
      field: 'input',
      message: 'Clarify whether you want diagnosis only or a product change',
    };
    const reply = { status: 400, body: { errors: expect.arrayContaining([error]) } };
    expect([previewed, started]).toMatchObject([reply, reply]);
    expect(stage.runStore.list()).toEqual([]);
    expect(stage.dispatches).toEqual([]);
  });

  it('uses one developer and one independent verifier for a small edit, including replay and a SQLite restart', async () => {
    const input = 'Move Save beside Cancel.';
    const review = await reviewed(input);
    const options = { review, requestId: 'button-change' };
    const started = await start(stage, input, options);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const { id } = started.body;
    const replay = await start(stage, input, options);
    expect([replay.status, replay.body.id]).toEqual([200, id]);
    expect(stage.runStore.list().map(run => run.id)).toEqual([id]);
    expect(stage.runStore.quality.objectives.read(id).objectiveId).toBe(id);
    const final = await runSteps(stage, id, [
      async ({ run }) => writeFile(path.join(run.worktreePath, 'buttons.txt'), 'Cancel Save\n'),
      async ({ run, prove }) => {
        expect(await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).toBe('Cancel Save\n');
        prove('R1', 'Cancel is immediately followed by Save');
      },
    ]);
    expect(final.status, final.error ?? final.signalRefusal?.reason).toBe('complete');
    expect(stage.dispatches.map(({ name }) => name)).toEqual(['Develop', 'Verify']);
    expect(stage.dispatches[0].launchCommand).toMatch(/--policy adaptive-v1 --intent deliver(?:\s|$)/);
    expect(stage.dispatches[1].launchCommand).toBe(stage.verifier.launchCommand);
    expect(await readFile(path.join(stage.repo, 'buttons.txt'), 'utf8')).toBe('Save Cancel\n');
    await restart(stage);
    expect(stage.runStore.get(id).definition.adaptive.obligations).toMatchObject([{ id: 'R1', text: input }]);
  });

  it('reports a diagnosis using the isolated checkout and refuses a diagnosis with a product edit', async () => {
    const first = await launch('Explain why Save precedes Cancel.');
    const result = await runSteps(stage, first.id, [
      async ({ run, note }) => {
        expect(await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).toBe('Save Cancel\n');
        note('The fixture lists Save first, and its reader preserves document order.');
      },
      async ({ run, prove }) => {
        expect(await stage.git('status', '--porcelain', { cwd: run.worktreePath })).toBe('');
        expect(await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).toBe('Save Cancel\n');
        prove('R1', 'Save precedes Cancel in the unchanged fixture');
      },
    ]);
    expect(result.status, result.error ?? result.signalRefusal?.reason).toBe('complete');
    expect(result.definition.adaptive.intent).toBe('diagnose');
    const second = await launch('Diagnose the button order only.');
    const refused = await runSteps(stage, second.id, [
      async ({ run }) => writeFile(path.join(run.worktreePath, 'buttons.txt'), 'Cancel Save\n'),
    ]);
    expect(refused.status).not.toBe('complete');
    expect(refused.signalRefusal?.reason ?? refused.error).toMatch(/buttons\.txt/);
    expect(stage.dispatches.filter(dispatch => dispatch.runId === second.id).map(dispatch => dispatch.name)).toEqual(['Develop']);
  });

  it('keeps every grouped report as a distinct anchored obligation and closing check', async () => {
    const input = 'Resolve these reports.\n1. BUG-1: Save is first\n2. BUG-2: Save is first\n3. BUG-3: Label is stale';
    const started = await launch(input);
    const run = await runSteps(stage, started.id, [
      async ({ run }) => writeFile(path.join(run.worktreePath, 'buttons.txt'), 'Cancel Save changes\n'),
      async ({ run, prove }) => {
        const buttons = await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8');
        expect(buttons).toBe('Cancel Save changes\n');
        prove('BUG-1', 'Cancel is first');
        prove('BUG-2', 'Save is second in the same fixture');
        prove('BUG-3', 'The Save button reads Save changes');
      },
    ]);
    expect(run.status, run.error ?? run.signalRefusal?.reason).toBe('complete');
    const ids = ['BUG-1', 'BUG-2', 'BUG-3'];
    const obligations = run.definition.adaptive.obligations;
    expect(obligations.map(({ id, occurrence, source }) => [id, occurrence, source.line]))
      .toEqual([['BUG-1', 1, 2], ['BUG-2', 2, 3], ['BUG-3', 1, 4]]);
    const events = stage.runStore.quality.listEvents(run.id);
    const closing = events.filter(event => event.kind === 'closure').at(-1);
    expect(closing.body).toMatchObject({ stage: 'completion', status: 'verified' });
    const checks = events.filter(event => event.kind === 'check'
      && event.snapshotId === closing.snapshotId && event.body.candidateDigest === closing.body.candidateDigest
      && event.body.attempt === closing.body.attempt && event.body.outcome === 'pass');
    expect(checks.map(event => event.body.checkId)).toEqual(expect.arrayContaining(ids));
    expect(stage.dispatches.map(({ name }) => name)).toEqual(['Develop', 'Verify']);
  });

  it('starts the second phase only after the first independent Verify pass', async () => {
    const review = await reviewed(TODO);
    expect(review.adaptive).toMatchObject({ phase: { number: 1 }, obligationCount: 2 });
    const started = await start(stage, TODO, { review });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const observed = [];
    const finishPhase = async ({ run }, phase) => {
      const file = path.join(run.worktreePath, TODO);
      const text = await readFile(file, 'utf8');
      await writeFile(file, text.replace(`- [ ] AC${phase}`, `- [x] AC${phase}`));
      await writeFile(path.join(run.worktreePath, 'buttons.txt'), phase === 1 ? 'Cancel Save\n' : 'Cancel Save changes\n');
    };
    const result = await runSteps(stage, started.body.id, [
      ctx => finishPhase(ctx, 1),
      async ({ run, signal, prove }) => {
        expect(stage.dispatches.map(({ name }) => name)).toEqual(['Develop', 'Verify']);
        expect(await readFile(path.join(run.worktreePath, TODO), 'utf8')).toContain('- [ ] AC2');
        expect(await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).toBe('Cancel Save\n');
        prove('AC1', 'Cancel precedes Save in phase one');
        observed.push('phase 1 verified');
        signal('CONTINUE');
      },
      async ctx => {
        expect(observed).toEqual(['phase 1 verified']);
        await finishPhase(ctx, 2);
      },
      async ({ run, prove }) => {
        expect(await readFile(path.join(run.worktreePath, TODO), 'utf8')).toContain('- [x] AC2');
        expect(await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).toBe('Cancel Save changes\n');
        prove('AC1', 'Cancel still precedes Save');
        prove('AC2', 'Save retains its phase two label');
      },
    ]);
    expect(result.status, result.error ?? result.signalRefusal?.reason).toBe('complete');
    expect(stage.dispatches.map(({ name }) => name)).toEqual(['Develop', 'Verify', 'Develop', 'Verify']);
  });

  it('refuses changed attachment bytes before it creates or dispatches anything', async () => {
    const input = 'Resolve the attached report.';
    const files = [{ name: 'reports.txt', text: '1. BUG-1: Save is first\n' }];
    const review = await reviewed(input, { files });
    const refused = await start(stage, input, { review, files: [{ ...files[0], text: '1. BUG-1: Cancel is first\n' }] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe('dependency_review_required');
    await expectEmpty();
  });
});

async function expectEmpty() {
  expect(stage.runStore.list()).toEqual([]);
  expect(stage.taskStore.list()).toEqual([]);
  expect(await stage.git('worktree', 'list', '--porcelain')).not.toMatch(/\n\s*\nworktree /);
  expect(stage.dispatches).toEqual([]);
  expect(stage.terminals).toEqual([]);
}

describe('A04 adaptive launch boundaries', () => {
  it.each([
    ['disabled member launcher', { disabled: true }, 'Move Save.', /enable|disabled/i],
    ['missing independent verifier', { missingVerifier: true }, 'Move Save.', /verif/i],
    ['partial profile', { partialProfile: true }, 'Move Save.', /profile/i],
    ['path outside the checkout', {}, '../private.md', /path|relative/i],
    ['another run’s ignored plan', {}, '.codedeck/runs/another/plan.md', /internal plan/i],
    ['conflicting intent', {}, 'Only diagnose, then fix it.', /clarify|diagnosis/i],
    ['conflicting formatted report-only intent', {}, '**Please provide a diagnosis only and move Save beside Cancel.**', /clarify|diagnosis/i],
    ['permission boundary', { blocked: true }, 'Move Save.', /permission|allow/i],
  ])('refuses %s before work', async (_label, restrictions, input, message) => {
    const options = { newTask: { title: 'Refused adaptive task' } };
    const review = await reviewed('Move Save.', options);
    Object.assign(stage.restrictions, restrictions);
    for (const refused of [await preview(stage, input, options), await start(stage, input, { ...options, review })]) {
      expect([400, 409]).toContain(refused.status);
      expect(JSON.stringify(refused.body)).toMatch(message);
      await expectEmpty();
    }
  });

  it('resumes the owning run without ingesting its ignored internal plan', async () => {
    const started = await launch('Move Save beside Cancel.');
    const before = stage.runStore.get(started.id).definition.adaptive;
    const resumed = await resumeWithOwnedPlan(stage, started.id);
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(stage.runStore.get(started.id).definition.adaptive).toEqual(before);
    const done = await runSteps(stage, started.id, [
      async ({ run }) => writeFile(path.join(run.worktreePath, 'buttons.txt'), 'Cancel Save\n'),
      async ({ run, prove }) => {
        expect(await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).toBe('Cancel Save\n');
        prove('R1', 'Cancel is first and Save is second');
      },
    ]);
    expect(done.status, done.error ?? done.signalRefusal?.reason).toBe('complete');
    expect(done.definition.adaptive.obligations.map(({ id }) => id)).toEqual(['R1']);
  });

  it('keeps the legacy definition, command and prompt when adaptive is also installed', async () => {
    const input = 'Show the fixture.';
    const options = { workflowId: stage.legacy.id };
    const review = await reviewed(input, options);
    expect(review).not.toHaveProperty('adaptive');
    const started = await start(stage, input, { ...options, review });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const result = await runSteps(stage, started.body.id, [async () => {}]);
    expect(result.status, result.error ?? result.signalRefusal?.reason).toBe('complete');
    expect(result.definition).not.toHaveProperty('adaptive');
    expect(stage.runStore.quality.objectives.read(result.id)).toBeNull();
    expect(result.definition.steps.at(-1).prompt).toBe('Legacy: Show the fixture.');
    expect(stage.dispatches).toMatchObject([{ name: 'Legacy', launchCommand: stage.verifier.launchCommand }]);
    expect(stage.dispatches[0].prompt).toContain('Legacy: Show the fixture.');
  });
});

it('runs the scripted legacy control without loading adaptive', async () => {
  const result = await launch('Show the fixture.', { workflowId: stage.legacy.id });
  const run = await runSteps(stage, result.id, [async () => {}]);
  expect(run.status, run.error ?? run.signalRefusal?.reason).toBe('complete');
  expect(stage.dispatches.map(({ name }) => name)).toEqual(['Legacy']);
});
