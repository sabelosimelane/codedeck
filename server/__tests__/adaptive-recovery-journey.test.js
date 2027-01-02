/**
 * One defect that keeps coming back, from Verify's finding to the owner's answer (Phase 5, Spec §12 A09 and
 * A10), through local HTTP, SQLite on both sides and the real member program.
 * helpers/adaptive-recovery-journey.js says what is real and what is scripted.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  action, advance, answer, board, close, describe as state, holdRecords, recovery, restart, run, start, startStage, tries, turns, until, verify, view, waitForRun, whileWorking,
} from './helpers/adaptive-recovery-journey.js';

let stage;
afterEach(async () => { if (stage) await close(stage); stage = null; });

const stagesOfA = async () => (await recovery(stage, 'repair_attempt')).filter(row => row.subject === 'R1').map(row => row.body.stage);
const AUTOMATIC = ['repair', 'redesign', 'specialist'];

/** Verify refuses the three parts; A fails its three automatic attempts and is held. */
async function held() {
  start(stage);
  await verify(stage, 'fail');
  await waitForRun(stage, ['needs_input', 'complete', 'stopped', 'error']);
  expect(stage.repairPrompt).toMatch(/^REPAIR_RECOVERY \{/m);
  expect(run(stage).status, await state(stage)).toBe('needs_input');
  const shown = await until(async () => { const now = await view(stage); return now.holds?.length && now.ready === 0 && now; }, 'the hold to be shown', 15_000, () => state(stage));
  expect(shown.holds).toHaveLength(1);
  return shown;
}

describe('A09 and A10: one rule cannot be repaired', () => {
  it('holds A and B while C is merged, keeps the hold over a restart and uses one answer once', async () => {
    stage = await startStage({ succeed: [4], agentsDecide: false });
    const shown = await held();
    const [hold] = shown.holds;
    const { a, b, c, eventId } = board(stage);

    // Three attempts by the owner, the owner again and somebody else; then only the question.
    expect(await stagesOfA()).toEqual(AUTOMATIC);
    const [first, second, third] = (await recovery(stage, 'repair_attempt')).filter(row => row.subject === 'R1').map(row => row.body.assignee);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(hold).toMatchObject({ state: 'open', generation: 1, attempts: [{ stage: 'repair' }, { stage: 'redesign' }, { stage: 'specialist' }] });
    expect(shown).toMatchObject({ ready: 0, held: 2, state: 'open', outcome: { verification: { status: 'blocked' } } });
    expect([a.status, b.status, c.status]).toEqual(['open', 'open', 'merged']);
    expect(eventId('claim', b.id)).toBeUndefined();

    // The workflow waits for the owner, and time passes: nobody answers for the owner and nothing starts.
    expect(run(stage).definition.agentsDecide).toBe(false);
    const spent = turns(stage).length;
    advance(stage, 120);
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect(stage.backend.decisionStore.list(stage.runId, { offset: 0, limit: 10, direction: 'asc' })).toEqual([]);
    expect([turns(stage).length, await stagesOfA()]).toEqual([spent, AUTOMATIC]);
    expect(run(stage)).toMatchObject({ status: 'needs_input', currentStepIndex: 0 });

    // What the specialist sent after its attempt had ended was refused, and it charged nothing.
    expect(tries(stage)).toHaveLength(3);
    for (const one of tries(stage)) for (const late of [one.again, one.lateFinish]) expect(late).toEqual(expect.any(String));
    const outcomes = async () => (await recovery(stage, 'repair_outcome')).filter(row => row.subject === 'R1').map(row => [row.body.n, row.body.result]);
    const failed = await outcomes();
    expect(new Set(failed.map(([n]) => n))).toEqual(new Set([1, 2, 3]));
    expect(failed).toHaveLength(3);

    // Both die. The server knows the hold at once; the members take it up again when the owner resumes.
    await restart(stage);
    expect((await view(stage)).holds).toEqual(shown.holds);
    expect(run(stage).status).toBe('interrupted');
    expect((await action(stage, 'resume')).status).toBe(200);
    await until(() => run(stage).status === 'needs_input' && run(stage).inputRequest?.questions, 'the question to come back', 40_000, () => state(stage));
    expect(run(stage).inputRequest.questions).toContain('Repair blocked: R1');
    const after = await view(stage);
    expect(after.holds).toEqual(shown.holds);
    expect(after).toMatchObject({ ready: 0, held: 2, outcome: { verification: { status: 'blocked' } } });
    expect([turns(stage).length, await stagesOfA()]).toEqual([spent, AUTOMATIC]);

    // The same answer twice and another one beside it, at once.
    const same = randomUUID();
    const told = 'Read the draft again before every write.';
    const replies = await Promise.all([answer(stage, hold, same, told), answer(stage, hold, same, told), answer(stage, hold, randomUUID(), 'Leave it as it is.')]);
    const codes = replies.map(reply => reply.status);
    expect(codes.filter(code => code === 201)).toHaveLength(1);
    // Whichever came first counts. The other text is refused; the same one is a replay.
    expect(codes).toEqual(codes[2] === 201 ? [409, 409, 201] : expect.arrayContaining([200, 201, 409]));
    const won = codes[2] === 201 ? 'Leave it as it is.' : told;

    await whileWorking(stage, () => run(stage).currentStepIndex === 1, 'Verify had its turn');
    expect((await recovery(stage, 'repair_answer')).map(row => row.body)).toMatchObject([{ generation: 1, answer: won, via: 'host' }]);
    expect(stage.backend.runStore.quality.objectives.answers(stage.runId)).toHaveLength(1);
    expect(await stagesOfA()).toEqual([...AUTOMATIC, 'owner']);
    expect((await outcomes()).slice(0, 3)).toEqual(failed);
    const now = board(stage);
    expect([now.a.status, now.b.status, now.c.status]).toEqual(['merged', 'merged', 'merged']);
    expect(now.c.merged_commit).toBe(c.merged_commit);
    expect(now.eventId('claim', b.id)).toBeGreaterThan(now.eventId('merged', a.id));

    // Everything is merged, and still nothing counts before Verify has passed.
    expect(run(stage).status).toBe('running');
    expect((await view(stage)).outcome.verification.status).not.toBe('verified');
    await verify(stage, 'pass');
    await waitForRun(stage, ['complete', 'stopped', 'error', 'needs_input'], 60_000);
    expect(run(stage).status, await state(stage)).toBe('complete');
    expect(await view(stage)).toMatchObject({ state: 'complete', outcome: { verification: { status: 'verified' } } });
    const [record] = (await holdRecords(stage)).filter(row => row.questionId === hold.questionId && row.state === 'applied');
    expect(record).toMatchObject({ generation: 1 });
  }, 300_000);

  it('keeps the answer of an owner who stopped the run until they resume it', async () => {
    stage = await startStage({ succeed: [4], agentsDecide: false });
    const { holds: [hold] } = await held();
    const spent = turns(stage).length;

    expect((await action(stage, 'stop')).status).toBe(200);
    await waitForRun(stage, ['stopped'], 30_000);
    expect((await answer(stage, hold, randomUUID(), 'Read the draft again before every write.')).status).toBe(201);
    // Several rounds of the relay, which has the answer and must keep it.
    await new Promise(resolve => setTimeout(resolve, 3000));
    expect(await recovery(stage, 'repair_answer')).toEqual([]);
    expect([turns(stage).length, await stagesOfA()]).toEqual([spent, AUTOMATIC]);
    expect(run(stage).status).toBe('stopped');
    expect((await view(stage)).holds).toMatchObject([{ questionId: hold.questionId, state: 'answered' }]);

    expect((await action(stage, 'resume')).status).toBe(200);
    await whileWorking(stage, async () => (await stagesOfA()).length > 3, 'the answered attempt started');
    expect(await stagesOfA()).toEqual([...AUTOMATIC, 'owner']);
    expect(await recovery(stage, 'repair_answer')).toHaveLength(1);
  }, 240_000);

  it('handles a repair hold autonomously when agents decide and stops cleanly once bounded retries are exhausted', async () => {
    stage = await startStage({ succeed: [], agentsDecide: true });
    start(stage);
    await verify(stage, 'fail');
    await waitForRun(stage, ['stopped', 'complete', 'error', 'needs_input'], 180_000);
    expect(run(stage), await state(stage)).toMatchObject({ status: 'stopped', stopReason: 'no_progress' });
    expect(run(stage).steps[0].detail).toMatch(/Autonomous repair hold retry limit reached/i);
    expect(await stagesOfA()).toEqual([...AUTOMATIC, 'owner']);
    expect(await recovery(stage, 'repair_answer')).toHaveLength(1);
    expect(stage.backend.decisionStore.list(stage.runId, { offset: 0, limit: 10, direction: 'asc' })).toHaveLength(1);
  }, 240_000);
});
