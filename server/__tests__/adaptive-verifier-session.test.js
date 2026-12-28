/** Verify of an Adaptive run, diagnosis or delivery, is always a fresh context outside Develop. */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { close, preview, runSteps, start, startStage } from './helpers/adaptive-intake-journey.js';

const allocation = vi.hoisted(() => ({ reuse: false, first: null }));
// Only what the terminal provider hands out differs: it may return the terminal Develop had.
vi.mock('../pipelines/run-engine.js', async original => {
  const actual = await original();
  return { ...actual, createRunEngine: options => actual.createRunEngine({ ...options, async startSession(request) {
    if (allocation.reuse && allocation.first) return allocation.first;
    const id = await options.startSession(request);
    allocation.first ??= id;
    return id;
  } }) };
});

const DIAGNOSE = 'Explain why Save precedes Cancel.';
const DELIVER = 'Move Save beside Cancel.';
const REFUSAL = /independent verification/i;

let stage;
beforeEach(async () => { Object.assign(allocation, { reuse: false, first: null }); stage = await startStage(); });
afterEach(async () => { if (stage) await close(stage); stage = null; });

async function begin(input) {
  const review = await preview(stage, input);
  expect(review.status, JSON.stringify(review.body)).toBe(200);
  const started = await start(stage, input, { review: review.body });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  return started.body.id;
}

const develop = input => async ({ run, note }) => {
  note('The fixture lists Save first.');
  if (input === DELIVER) await writeFile(path.join(run.worktreePath, 'buttons.txt'), 'Cancel Save\n');
};
const verify = async ({ run, prove }) => prove('R1', (await readFile(path.join(run.worktreePath, 'buttons.txt'), 'utf8')).trim());

/** The history now says that Develop had the terminal Verify is in. */
function giveDevelopTheVerifyTerminal(runId) {
  const run = stage.runStore.get(runId);
  const names = run.definition.steps.map(step => step.name);
  const sessionId = run.steps[names.indexOf('Verify')].sessionId;
  stage.runStore.update(runId, { steps: run.steps.map((step, index) => index === names.indexOf('Develop')
    ? { ...step, priorSessionIds: [...step.priorSessionIds, sessionId] } : step) });
}

describe.each([['diagnosis', DIAGNOSE], ['delivery', DELIVER]])('the verifier of an adaptive %s', (_intent, input) => {
  it('stops before Verify when it is handed the terminal of Develop', async () => {
    allocation.reuse = true;
    const runId = await begin(input);
    const result = await runSteps(stage, runId, [develop(input), verify]).catch(error => ({ status: error.message }));

    expect(stage.dispatches.map(one => one.name)).toEqual(['Develop']);
    expect(result.status).not.toBe('complete');
    expect(stage.runStore.get(runId).error).toMatch(REFUSAL);
  });

  it('completes in a terminal of its own', async () => {
    const result = await runSteps(stage, await begin(input), [develop(input), verify]);

    expect(stage.dispatches.map(one => one.name)).toEqual(['Develop', 'Verify']);
    expect(new Set(stage.dispatches.map(one => one.sessionId)).size).toBe(2);
    expect(result.status).toBe('complete');
  });

  it('is refused on Resume once Develop has had its terminal', async () => {
    const runId = await begin(input);
    // The script ends with Develop, so that Verify is still at work when the run is stopped.
    await expect(runSteps(stage, runId, [develop(input)])).rejects.toThrow('Timed out on Verify: running/running');
    await vi.waitFor(() => expect(stage.dispatches).toHaveLength(2));
    await stage.engine.stop(runId);
    giveDevelopTheVerifyTerminal(runId);

    await stage.engine.resume(runId);
    await vi.waitFor(() => expect(stage.runStore.get(runId).error).toMatch(REFUSAL));

    expect(stage.dispatches).toHaveLength(2);
  });

  it('cannot close the run once Develop has had its terminal', async () => {
    const runId = await begin(input);
    const result = await runSteps(stage, runId, [develop(input), async context => {
      giveDevelopTheVerifyTerminal(runId);
      await verify(context);
    }]).catch(error => ({ status: error.message }));

    expect(result.status).not.toBe('complete');
    expect(JSON.stringify([result, stage.runStore.get(runId)])).toMatch(REFUSAL);
  });
});
